import type { ChildProcessWithoutNullStreams } from 'node:child_process'
// vela-boundary: allow
import { createInterface } from 'node:readline'
import {
  checkGitRepo,
  type ExecutionEnv,
  type ExecutionError,
  executionEnvOs,
  type FileError,
  hydrateWorktree,
  type InternalExecutionEnv,
  inspectWorktreeLinks,
  type Result,
  type ShellExecOptions,
  type WorkspaceInventorySnapshot,
  type WorktreeHydration,
  workspaceDiscovery,
} from '../../shared/execution.ts'

type Failure = FileError | ExecutionError
function failure<C extends Failure['code']>(code: C, message: string) {
  return {
    ok: false as const,
    error: Object.assign(new Error(message), { code }),
  }
}

const GUEST_STOP_GRACE_MS = 1500

// Each docker exec has its own stdin/stdout pair. Process output stays inside labeled JSON
// records, so a command cannot be mistaken for the Docker client's status or control data.
class Exchange {
  private readonly lines
  readonly done: Promise<void>
  private stderr = ''
  private stopping = false
  private closed = false
  private deadline?: ReturnType<typeof setTimeout>
  private readonly finish: () => void
  forced = false
  constructor(
    private child: ChildProcessWithoutNullStreams,
    finished: () => void,
  ) {
    const output = createInterface({ input: child.stdout, terminal: false })
    this.lines = output[Symbol.asyncIterator]()
    child.stderr.on('data', (buf) => {
      this.stderr = (this.stderr + buf.toString()).slice(-4096)
    })
    child.on('error', (err) => {
      this.stderr = err.message
    })
    child.stdin.on('error', (err) => {
      this.stderr ||= err.message
    })
    const done = Promise.withResolvers<void>()
    this.done = done.promise
    this.finish = () => {
      if (this.closed) return
      this.closed = true
      clearTimeout(this.deadline)
      output.close()
      finished()
      done.resolve()
    }
    child.once('close', this.finish)
  }
  private armDeadline() {
    if (this.deadline || this.closed) return
    this.deadline = setTimeout(() => {
      this.forced = true
      this.child.kill('SIGKILL')
      // A descendant can retain a pipe even after the local Docker client exits.
      this.child.stdin.destroy()
      this.child.stdout.destroy()
      this.child.stderr.destroy()
      this.finish()
    }, GUEST_STOP_GRACE_MS)
  }
  stop() {
    if (!this.stopping && !this.closed) {
      this.armDeadline()
      this.stopping = true
      this.child.stdin.end()
    }
    return this.done
  }
  async cleanup() {
    await this.stop()
    if (!this.forced && this.child.exitCode !== 0)
      throw new Error(
        this.stderr.trim() || 'Docker guest cleanup could not be confirmed',
      )
  }
  teardownError(): string | undefined {
    if (this.child.exitCode === 0 && !this.child.signalCode) return undefined
    return (
      this.stderr.trim() ||
      (this.child.signalCode
        ? `Docker guest killed by ${this.child.signalCode}`
        : `Docker guest exited with status ${this.child.exitCode}`)
    )
  }
  async request<T, E extends Failure>(
    args: unknown[],
    signal?: AbortSignal,
    onOutput?: ShellExecOptions['onOutput'],
  ): Promise<Result<T, E>> {
    const abort = () => {
      this.armDeadline()
      if (!this.child.stdin.destroyed && !this.child.stdin.writableEnded)
        this.child.stdin.write('cancel\n')
    }
    let callbackError: Error | undefined
    try {
      if (signal?.aborted)
        return failure('aborted', 'Operation aborted') as Result<T, E>
      if (this.stopping) throw Error('Docker operation closed')
      this.child.stdin.write(`${JSON.stringify(args)}\n`)
      signal?.addEventListener('abort', abort, { once: true })
      for (;;) {
        const item = await this.lines.next()
        if (item.done) {
          await this.stop()
          throw Error(
            this.stderr.trim() || 'Docker exec closed without a result',
          )
        }
        const record = JSON.parse(item.value)
        if (record.stream === 'stdout' || record.stream === 'stderr') {
          if (!callbackError && !signal?.aborted)
            try {
              onOutput?.(record.text, signal, { stream: record.stream })
            } catch (e) {
              callbackError = e instanceof Error ? e : new Error(String(e))
              abort()
            }
          continue
        }
        if (typeof record.ok !== 'boolean')
          throw Error('Invalid Docker exec result')
        if (callbackError) {
          await this.cleanup()
          const spillPath = record.ok
            ? record.value.spillPath
            : record.error.spillPath
          return {
            ok: false,
            error: Object.assign(callbackError, {
              name: 'ExecutionError',
              code: 'callback_error',
              ...(spillPath ? { spillPath } : {}),
            }) as E,
          }
        }
        if (!record.ok)
          record.error = Object.assign(
            new Error(record.error.message),
            record.error,
          )
        return record.ok ? { ok: true, value: record.value } : record
      }
    } catch (e) {
      void this.stop()
      if (this.forced)
        return failure('aborted', 'Docker operation aborted') as Result<T, E>
      return failure('unavailable', String(e)) as Result<T, E>
    } finally {
      if (!this.stopping) {
        clearTimeout(this.deadline)
        this.deadline = undefined
      }
      signal?.removeEventListener('abort', abort)
    }
  }
}

function bytes(
  result: Result<string, FileError>,
): Result<Uint8Array, FileError> {
  return result.ok
    ? { ok: true, value: new Uint8Array(Buffer.from(result.value, 'base64')) }
    : result
}

export const withDockerCwd = Symbol.for('vela.private.withDockerCwd')

type ScopedDockerExecutionEnv = InternalExecutionEnv & {
  [withDockerCwd]?: (cwd: string) => ExecutionEnv
}

export function dockerOperations(
  id: string,
  cwd: string,
  spawnGuest: (op: string, cwd: string) => ChildProcessWithoutNullStreams,
): ExecutionEnv {
  const active = new Set<Exchange>()
  function createEnv(viewCwd: string, ownsCleanup: boolean): ExecutionEnv {
    function start(op: string) {
      const channel = new Exchange(spawnGuest(op, viewCwd), () =>
        active.delete(channel),
      )
      active.add(channel)
      return channel
    }
    async function file<T>(
      op: string,
      args: unknown[],
      signal?: AbortSignal,
    ): Promise<Result<T, FileError>> {
      if (signal?.aborted) return failure('aborted', 'Operation aborted')
      let channel: Exchange | undefined
      try {
        channel = start(op)
        return await channel.request<T, FileError>(args, signal)
      } catch (e) {
        return failure('unavailable', String(e))
      } finally {
        await channel?.stop()
      }
    }
    const env: ScopedDockerExecutionEnv = {
      [executionEnvOs]: 'linux',
      async [inspectWorktreeLinks](checkout, links) {
        const result = await file<string[]>('inspectWorktreeLinks', [
          checkout,
          links,
        ])
        if (!result.ok) throw result.error
        return result.value
      },
      async [hydrateWorktree](repo, checkout, shared, setup) {
        const result = await file<WorktreeHydration>('hydrateWorktree', [
          repo,
          checkout,
          shared,
          setup,
        ])
        if (!result.ok) throw result.error
        return result.value
      },
      async [checkGitRepo](path, signal) {
        const result = await file<boolean>('insideGitRepo', [path], signal)
        if (!result.ok) throw result.error
        return result.value
      },
      async [workspaceDiscovery](
        contextEnabled,
        signal,
        declaredSkills = [],
        declaredPrompts = [],
      ) {
        const result = await file<WorkspaceInventorySnapshot>(
          'discoverWorkspace',
          [contextEnabled, [...declaredSkills], [...declaredPrompts]],
          signal,
        )
        if (!result.ok) throw result.error
        return result.value
      },
      [withDockerCwd]: (nextCwd: string) =>
        nextCwd === viewCwd ? env : createEnv(nextCwd, false),
      id,
      cwd: viewCwd,
      absolutePath: (p, s) => file('absolutePath', [p], s),
      joinPath: (p, s) => file('joinPath', [p], s),
      canonicalPath: (p, s) => file('canonicalPath', [p], s),
      exists: (p, s) => file('exists', [p], s),
      readTextFile: (p, s) => file('readTextFile', [p], s),
      readBinaryFile: async (p, s) =>
        bytes(await file('readBinaryFile', [p], s)),
      writeFile: (p, data, s) =>
        file('writeFile', [p, Buffer.from(data).toString('base64')], s),
      renameFile: (a, b, s) => file('renameFile', [a, b], s),
      fileInfo: (p, s) => file('fileInfo', [p], s),
      listDir: (p, s) => file('listDir', [p], s),
      createDir: (p, o, s) => file('createDir', [p, o ?? {}], s),
      createTempFile: (o, s) => file('createTempFile', [o ?? {}], s),
      remove: (p, o, s) => file('remove', [p, o ?? {}], s),
      async openBinaryReader(p, o, s) {
        if (s?.aborted) return failure('aborted', 'Operation aborted')
        let channel: Exchange
        try {
          channel = start('openBinaryReader')
        } catch (e) {
          return failure('unavailable', String(e))
        }
        const opened = await channel.request<null, FileError>([p, o], s)
        if (!opened.ok) {
          await channel.stop()
          return opened
        }
        let closed = false
        let queue = Promise.resolve()
        function call<T>(
          args: unknown[],
          signal?: AbortSignal,
        ): Promise<Result<T, FileError>> {
          const task = queue.then(() =>
            closed
              ? failure('invalid', 'Binary reader closed')
              : channel.request<T, FileError>(args, signal),
          )
          queue = task.then(() => {})
          return task
        }
        return {
          ok: true,
          value: {
            info: (signal) => call(['info'], signal),
            read: async (offset, length, signal) =>
              bytes(await call(['read', offset, length], signal)),
            scanLines: (opts, signal) =>
              call(
                [
                  'scanLines',
                  opts.endLine === Infinity
                    ? { startLine: opts.startLine }
                    : opts,
                ],
                signal,
              ),
            async close() {
              closed = true
              await channel.stop()
            },
          },
        }
      },
      async exec(command, options = {}, signal) {
        if (signal?.aborted) return failure('aborted', 'Operation aborted')
        let channel: Exchange
        try {
          channel = start('exec')
        } catch (e) {
          return failure('unavailable', String(e))
        }
        const { onOutput, ...settings } = options
        // Let the guest return its timeout and spill path first. A stalled transport
        // must also have a host-side bound when the caller supplied a timeout.
        const timeoutMs = (settings.timeout ?? 0) * 1000
        const watchdog = new AbortController()
        const timer =
          timeoutMs > 0 && timeoutMs + GUEST_STOP_GRACE_MS <= 2147483647
            ? setTimeout(
                () => watchdog.abort(),
                timeoutMs + GUEST_STOP_GRACE_MS,
              )
            : undefined
        const requestSignal =
          timer && signal
            ? AbortSignal.any([signal, watchdog.signal])
            : timer
              ? watchdog.signal
              : signal
        let result: Awaited<ReturnType<Exchange['request']>>
        try {
          result = await channel.request(
            [command, settings],
            requestSignal,
            onOutput,
          )
        } finally {
          clearTimeout(timer)
          await channel.stop()
        }
        if (watchdog.signal.aborted && !signal?.aborted)
          return failure('timeout', 'Docker operation timed out')
        if (channel.forced)
          return failure('aborted', 'Docker operation aborted')
        if (result.ok) {
          const teardown = channel.teardownError()
          if (teardown) return failure('unavailable', teardown)
        }
        return result as Result<
          Awaited<ReturnType<ExecutionEnv['exec']>> extends Result<
            infer T,
            unknown
          >
            ? T
            : never,
          ExecutionError
        >
      },
      async cleanup() {
        if (!ownsCleanup) return
        await Promise.all([...active].map((channel) => channel.cleanup()))
      },
    }
    return env
  }
  return createEnv(cwd, true)
}
