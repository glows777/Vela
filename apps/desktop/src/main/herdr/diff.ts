/**
 * Main-process local and remote Git diff reader for Herdr terminals.
 * Reuses `@glows777/vela/internal/runtime/worktrees/diff` (`readSessionDiff`)
 * with `createLocalExecutionEnv` for local terminals and a narrow `ExecutionEnv`
 * adapter over `HerdrClient.machineExec` for remote terminals.
 */

import { posix } from 'node:path'
import type {
  ExecutionEnv,
  ExecutionError,
  ExecutionErrorCode,
  FileError,
  FileErrorCode,
  FileInfo,
  Result,
  ShellExecOptions,
  ShellExecResult,
} from '@glows777/vela/internal/shared/execution'
import type {
  HerdrExecOptions,
  HerdrExecResult,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import type { SessionDiff, SessionDiffOptions } from '../../shared/worktree.ts'

const EMPTY_HIDDEN_LINKS: ReadonlySet<string> = new Set()
const DEFAULT_REMOTE_TIMEOUT_SEC = 30
const METADATA_TIMEOUT_SEC = 15

export type HerdrDiffClient = {
  getSnapshot(): HerdrSnapshot
  get(terminal: string): Promise<HerdrTerminal>
  machineExec(opts: HerdrExecOptions): Promise<HerdrExecResult>
}

function makeFileError(
  code: FileErrorCode,
  message: string,
  targetPath?: string,
): FileError {
  const err = new Error(message) as FileError
  err.code = code
  if (targetPath !== undefined) err.path = targetPath
  return err
}

function makeExecError(
  code: ExecutionErrorCode,
  message: string,
): ExecutionError {
  const err = new Error(message) as ExecutionError
  err.code = code
  return err
}

function unsupportedFile<T>(method: string): Promise<Result<T, FileError>> {
  return Promise.resolve({
    ok: false,
    error: makeFileError(
      'not_supported',
      `Remote Herdr diff env does not support ${method}`,
    ),
  })
}

function isNotGitRepoError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /not a git repository/i.test(message)
}

/**
 * Narrow `ExecutionEnv` adapter backed by `HerdrClient.machineExec`.
 * Uses `stdoutBytes`/`stderrBytes` so NUL bytes from `git -z` remain intact,
 * strictly accepts `argv` arrays (never invokes a shell), and guards paths with `--`.
 */
export function createRemoteHerdrExecutionEnv(
  client: Pick<HerdrDiffClient, 'machineExec'>,
  machine: string,
  cwd: string,
): ExecutionEnv {
  const env: ExecutionEnv = {
    id: `herdr:${machine}`,
    cwd,
    async exec(
      command: string | readonly string[],
      options?: ShellExecOptions,
      signal?: AbortSignal,
    ): Promise<Result<ShellExecResult, ExecutionError>> {
      if (!Array.isArray(command) || command.length === 0) {
        return {
          ok: false,
          error: makeExecError(
            'spawn_error',
            'Remote Herdr diff exec requires a non-empty argv array',
          ),
        }
      }
      if (signal?.aborted) {
        return { ok: false, error: makeExecError('aborted', 'Aborted') }
      }
      try {
        const result = await client.machineExec({
          argv: [...command],
          on: machine,
          cwd: options?.cwd ?? cwd,
          env: options?.env,
          timeout: options?.timeout ?? DEFAULT_REMOTE_TIMEOUT_SEC,
        })
        if (signal?.aborted) {
          return { ok: false, error: makeExecError('aborted', 'Aborted') }
        }
        if (result.timed_out) {
          return {
            ok: false,
            error: makeExecError('timeout', 'Remote git command timed out'),
          }
        }
        if (options?.onOutput) {
          if (result.stdoutBytes.byteLength > 0) {
            const stdoutText = Buffer.from(result.stdoutBytes).toString('utf8')
            options.onOutput(stdoutText, signal, { stream: 'stdout' })
          }
          if (result.stderrBytes.byteLength > 0) {
            const stderrText = Buffer.from(result.stderrBytes).toString('utf8')
            options.onOutput(stderrText, signal, { stream: 'stderr' })
          }
        }
        if (signal?.aborted) {
          return { ok: false, error: makeExecError('aborted', 'Aborted') }
        }
        const exitCode =
          result.code ?? (result.signal !== null ? 128 + result.signal : 1)
        return { ok: true, value: { exitCode } }
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause)
        return { ok: false, error: makeExecError('unavailable', message) }
      }
    },

    async canonicalPath(
      targetPath: string,
      signal?: AbortSignal,
    ): Promise<Result<string, FileError>> {
      if (signal?.aborted) {
        return {
          ok: false,
          error: makeFileError('aborted', 'Aborted', targetPath),
        }
      }
      try {
        const result = await client.machineExec({
          argv: ['realpath', '--', targetPath],
          on: machine,
          cwd,
          timeout: METADATA_TIMEOUT_SEC,
        })
        if (result.timed_out) {
          return {
            ok: false,
            error: makeFileError(
              'unavailable',
              `realpath timed out for ${targetPath}`,
              targetPath,
            ),
          }
        }
        if (result.code !== 0) {
          const detail =
            Buffer.from(result.stderrBytes).toString('utf8').trim() ||
            `exit ${result.code ?? 1}`
          return {
            ok: false,
            error: makeFileError('not_found', detail, targetPath),
          }
        }
        const resolved = Buffer.from(result.stdoutBytes)
          .toString('utf8')
          .replace(/\r?\n$/, '')
        return { ok: true, value: resolved }
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause)
        return {
          ok: false,
          error: makeFileError('unavailable', message, targetPath),
        }
      }
    },

    async fileInfo(
      targetPath: string,
      signal?: AbortSignal,
    ): Promise<Result<FileInfo, FileError>> {
      if (signal?.aborted) {
        return {
          ok: false,
          error: makeFileError('aborted', 'Aborted', targetPath),
        }
      }
      try {
        const result = await client.machineExec({
          argv: ['ls', '-ld', '--', targetPath],
          on: machine,
          cwd,
          timeout: METADATA_TIMEOUT_SEC,
        })
        if (result.timed_out) {
          return {
            ok: false,
            error: makeFileError(
              'unavailable',
              `ls timed out for ${targetPath}`,
              targetPath,
            ),
          }
        }
        if (result.code !== 0) {
          const detail =
            Buffer.from(result.stderrBytes).toString('utf8').trim() ||
            `exit ${result.code ?? 1}`
          return {
            ok: false,
            error: makeFileError('not_found', detail, targetPath),
          }
        }
        const line = Buffer.from(result.stdoutBytes).toString('utf8')
        const kind: FileInfo['kind'] =
          line[0] === 'l' ? 'symlink' : line[0] === 'd' ? 'directory' : 'file'
        return {
          ok: true,
          value: {
            name: posix.basename(targetPath),
            path: targetPath,
            kind,
            size: 0,
            mtimeMs: 0,
          },
        }
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause)
        return {
          ok: false,
          error: makeFileError('unavailable', message, targetPath),
        }
      }
    },

    absolutePath: (p) =>
      Promise.resolve({ ok: true, value: posix.resolve(cwd, p) }),
    joinPath: (parts) =>
      Promise.resolve({ ok: true, value: posix.join(...parts) }),
    exists: () => unsupportedFile('exists'),
    readTextFile: () => unsupportedFile('readTextFile'),
    readBinaryFile: () => unsupportedFile('readBinaryFile'),
    openBinaryReader: () => unsupportedFile('openBinaryReader'),
    writeFile: () => unsupportedFile('writeFile'),
    renameFile: () => unsupportedFile('renameFile'),
    remove: () => unsupportedFile('remove'),
    listDir: () => unsupportedFile('listDir'),
    createDir: () => unsupportedFile('createDir'),
    createTempFile: () => unsupportedFile('createTempFile'),
    cleanup: async () => {},
  }
  return env
}

/** Reads Git working-tree changes for a local or remote Herdr terminal. */
export async function readHerdrTerminalDiff(
  client: HerdrDiffClient,
  terminalAddress: string,
  options: SessionDiffOptions,
): Promise<SessionDiff> {
  const cached = client
    .getSnapshot()
    .terminals.find((item) => item.address === terminalAddress)
  const terminal = cached ?? (await client.get(terminalAddress))
  const cwd = terminal.foreground?.cwd || terminal.cwd
  if (!cwd) {
    return { files: [] }
  }
  const [{ readSessionDiff }, localModule] = await Promise.all([
    import('@glows777/vela/internal/runtime/worktrees/diff'),
    terminal.machine === null
      ? import('@glows777/vela/internal/driver/execution/local')
      : Promise.resolve(null),
  ])
  const env =
    localModule !== null
      ? localModule.createLocalExecutionEnv({ cwd })
      : createRemoteHerdrExecutionEnv(client, terminal.machine!, cwd)
  try {
    return await readSessionDiff(
      env,
      cwd,
      { scope: 'working', path: options.path },
      EMPTY_HIDDEN_LINKS,
    )
  } catch (error) {
    if (isNotGitRepoError(error)) {
      if (options.path === undefined) return { files: [] }
      throw new Error('Not a git repository')
    }
    throw error
  } finally {
    await env.cleanup()
  }
}
