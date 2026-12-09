import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getBoundChannelForSession } from '../../runtime/channel-binding-lookup.ts'
import type { AgentDriver, DriverTurnRequest } from '../../runtime/driver.ts'
import { externalDriverLocation } from '../../runtime/external-driver-location.ts'
import type { VelaRuntimeEngine } from '../../runtime/runtime.ts'
import type { CreateChildSession } from '../../runtime/worktrees/sessions.ts'
import type { ExternalDriverId } from '../../shared/external-drivers.ts'
import type { VelaLogger } from '../../shared/logger.ts'
import { createLocalExecutionEnv } from '../execution/local.ts'
import { formatInboxItemText } from '../runtime-turn.ts'
import { updateSessionColumn } from '../session/db-store.ts'
import { openAcp } from './acp.ts'
import { nativeDecisions } from './decisions.ts'
import { openPi } from './pi.ts'
import { projectInput, projectResult } from './projection.ts'
import {
  type ExternalPeer,
  type ExternalPrompt,
  type Launcher,
  type NativeToolUpdate,
  startExternalProcess,
  withSignal,
} from './transport.ts'

interface Entry {
  key: string
  lifetime: AbortController
  process?: ReturnType<typeof startExternalProcess>
  ready: Promise<ExternalPeer>
  users: number
  timer?: ReturnType<typeof setTimeout>
  cancelTimer?: ReturnType<typeof setTimeout>
  decisions: ReturnType<typeof nativeDecisions>
  thinking: string
  tools: Map<string, NativeToolUpdate>
  run?: DriverTurnRequest
  cancel?: Promise<void>
}

export function createExternalAgentDriver(
  name: ExternalDriverId,
  engine: VelaRuntimeEngine,
  launcher: (channel: boolean) => { launch: Launcher; generation: number },
  createChild: CreateChildSession,
  log: VelaLogger,
  openBridge: (
    id: string,
    driver: ExternalDriverId,
    signal: AbortSignal,
    activeRun: () => DriverTurnRequest | undefined,
  ) => Promise<{ url: string; token: string } | undefined>,
): AgentDriver {
  const entries = new Map<string, Entry>()
  const draining = new Set<Promise<void>>()
  const branches = new Map<string, Promise<void>>()
  let disposed = false
  function context(id: string, run?: DriverTurnRequest) {
    if (disposed) throw Error('External driver has been disposed')
    const session = engine.sessions.get(id)
    if (session?.driver !== name || session.archived)
      throw Error(`External ${name} session ${id} is unavailable`)
    const cwd =
      externalDriverLocation(
        engine.db,
        name,
        session.projectId,
        session.location,
      )?.cwd ?? engine.agentDir
    const channel =
      Boolean(getBoundChannelForSession(engine.db, id, run?.runId)) ||
      run?.trigger === 'channel' ||
      Boolean(run?.inputs.some((item) => item.source === 'channel'))
    const { launch, generation } = launcher(channel)
    return {
      session,
      cwd,
      launch,
      key: JSON.stringify([cwd, channel, generation]),
    }
  }
  function close(id: string, entry = entries.get(id)) {
    if (!entry) return Promise.resolve()
    clearTimeout(entry.timer)
    clearTimeout(entry.cancelTimer)
    if (entries.get(id) === entry) entries.delete(id)
    entry.lifetime.abort(Error('External driver closed'))
    const done = entry.process?.close() ?? Promise.resolve()
    draining.add(done)
    void done.then(
      () => draining.delete(done),
      () => draining.delete(done),
    )
    return done
  }
  function idle(id: string, entry: Entry) {
    if (entry.users || entries.get(id) !== entry) return
    clearTimeout(entry.timer)
    entry.timer = setTimeout(() => {
      if (engine.sessions.get(id)?.state === 'waiting_human') idle(id, entry)
      else void close(id, entry).catch((error) => log.error(String(error)))
    }, 300_000)
    entry.timer.unref?.()
  }
  function open(
    id: string,
    ctx: ReturnType<typeof context>,
    openingRun?: DriverTurnRequest,
  ) {
    const { cwd, session, launch, key } = ctx
    const previous = session.externalSessionId
    const args =
      name === 'pi'
        ? [
            '--mode',
            'rpc',
            '--session-dir',
            join(engine.agentDir, 'pi-sessions'),
            ...(previous ? ['--session', previous] : []),
          ]
        : []
    const lifetime = new AbortController()
    const decisions = nativeDecisions(engine, lifetime.signal, () => entry.run)
    const ready = openBridge(id, name, lifetime.signal, () => entry.run).then(
      (control) => {
        lifetime.signal.throwIfAborted()
        if (context(id, entry.run ?? openingRun).key !== key)
          throw Error('External driver launch context changed before spawn')
        let config = launch
        if (name === 'pi' && control) {
          args.push(
            '--extension',
            fileURLToPath(
              new URL('../../../pi/runtime-control.mjs', import.meta.url),
            ),
          )
          config = {
            ...launch,
            env: {
              ...launch.env,
              VELA_RUNTIME_CONTROL_URL: control.url,
              VELA_RUNTIME_CONTROL_TOKEN: control.token,
            },
          }
        }
        const process = startExternalProcess(config, cwd, args)
        entry.process = process
        process.ended.addEventListener(
          'abort',
          () => {
            lifetime.abort(process.ended.reason)
            if (entries.get(id) === entry)
              void close(id, entry).catch((error) => log.error(String(error)))
          },
          { once: true },
        )
        return name === 'pi'
          ? openPi(process.child, previous, decisions.ask)
          : openAcp(process.child, cwd, previous, control, decisions.ask)
      },
    )
    const entry: Entry = {
      key,
      lifetime,
      ready,
      users: 0,
      decisions,
      thinking: '',
      tools: new Map(),
    }
    entries.set(id, entry)
    entry.ready = ready.then(async (peer) => {
      if (!peer.id || entries.get(id) !== entry)
        throw Error('External session closed during initialization')
      const saved = engine.db.run(
        'UPDATE sessions SET external_session_id=? WHERE id=? AND driver=? AND external_session_id IS ?',
        peer.id,
        id,
        name,
        previous,
      )
      if (!saved.changes)
        throw Error('Session identity changed during initialization')
      if (session.model) await peer.set('model', session.model)
      if (session.thinkingLevel)
        await peer.set('thought_level', session.thinkingLevel)
      return peer
    })
    return entry
  }
  async function use<T>(
    id: string,
    run: DriverTurnRequest | undefined,
    fn: (peer: ExternalPeer, entry: Entry, cwd: string) => Promise<T>,
  ): Promise<T> {
    for (;;) {
      const branching = branches.get(id)
      if (branching) {
        await branching
        continue
      }
      const previous = entries.get(id)
      const ctx = context(id, run ?? previous?.run)
      if (
        previous &&
        (previous.key !== ctx.key ||
          (run &&
            previous.decisions.runId &&
            previous.decisions.runId !== run.runId))
      ) {
        await close(id, previous)
        continue
      }
      const entry = previous ?? open(id, ctx, run)
      entry.users++
      clearTimeout(entry.timer)
      try {
        const signal = run
          ? AbortSignal.any([run.abortSignal, entry.lifetime.signal])
          : entry.lifetime.signal
        let peer: ExternalPeer
        try {
          peer = await withSignal(
            entry.ready,
            AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
          )
        } catch (error) {
          await close(id, entry)
          throw error
        }
        if (context(id, run ?? entry.run).key !== entry.key) {
          await close(id, entry)
          continue
        }
        signal.throwIfAborted()
        const operation = run
          ? entry.lifetime.signal
          : AbortSignal.any([
              entry.lifetime.signal,
              AbortSignal.timeout(30_000),
            ])
        try {
          return await withSignal(fn(peer, entry, ctx.cwd), operation)
        } catch (error) {
          if (operation.aborted) await close(id, entry)
          throw error
        }
      } finally {
        entry.users--
        idle(id, entry)
      }
    }
  }
  async function cancel(id: string) {
    const entry = entries.get(id)
    if (!entry?.run) {
      if (entry?.decisions.runId) await close(id, entry)
      return
    }
    entry.cancel ??= (async () => {
      const timer = setTimeout(() => {
        void close(id, entry).catch((error) => log.error(String(error)))
      }, 2000)
      entry.cancelTimer = timer
      try {
        await (await entry.ready).cancel()
      } catch {
        await close(id, entry)
      }
    })()
    await entry.cancel
  }
  async function branch(id: string, entryId?: string, childId?: string) {
    if (
      engine.isSessionBusy(id) ||
      entries.get(id)?.users ||
      entries.get(id)?.decisions.runId
    )
      throw Error('Pi must be idle before branching')
    const operation = use(id, undefined, async (peer) => {
      const parent = context(id).session
      if (childId && engine.sessions.get(childId))
        throw Error(`Session ${childId} already exists`)
      // Pi switches its process to the new branch. Retire that process before admitting another parent prompt.
      const result = await peer.branch!(entryId)
      if (result.cancelled) return { cancelled: true }
      const child = await createChild(
        {
          id: childId,
          projectId: parent.projectId,
          parentSessionId: id,
          kind: parent.projectId || parent.kind === 'work' ? 'work' : 'chat',
          location: parent.location,
          driver: name,
          externalSessionId: result.file,
          model: parent.model,
          thinkingLevel: parent.thinkingLevel,
        },
        (input, tree) => engine.sessions.create(input, tree),
      )
      return {
        cancelled: false,
        sessionId: child.id,
        selectedText: result.selectedText,
      }
    })
    const barrier = operation
      .then(
        () => close(id),
        () => close(id),
      )
      .finally(() => branches.delete(id))
    branches.set(id, barrier)
    try {
      return await operation
    } finally {
      await barrier
    }
  }
  return {
    name,
    capabilities: {
      executionEnv: 'self',
      recovery: 'turn',
      steer: true,
      approval: true,
    },
    async runTurn(run) {
      return use(run.sessionId, run, async (peer, entry, cwd) => {
        const input = await promptInput(engine, run, cwd)
        run.abortSignal.throwIfAborted()
        if (context(run.sessionId, run).key !== entry.key)
          throw Error('External driver launch context changed before prompt')
        entry.run = run
        const abort = () => {
          void cancel(run.sessionId).catch((error) => log.error(String(error)))
        }
        run.abortSignal.addEventListener('abort', abort, { once: true })
        try {
          projectInput(engine.db, run)
          const result = await entry.decisions.turn(run, (continuation) => {
            entry.thinking = ''
            entry.tools.clear()
            return peer.prompt(
              continuation ? { text: continuation, images: [] } : input,
              (type, delta, contentIndex) => {
                if (type === 'thinking_delta') entry.thinking += delta
                entry.run?.onDelta({
                  type,
                  delta,
                  contentIndex,
                  sessionId: run.sessionId,
                  runId: run.runId,
                })
              },
              (update) => {
                const previous = entry.tools.get(update.id)
                const tool = {
                  ...previous,
                  ...Object.fromEntries(
                    Object.entries(update).filter(([, v]) => v != null),
                  ),
                  id: update.id,
                  name: update.name || previous?.name || 'Tool',
                }
                entry.tools.set(update.id, tool)
                if (!previous)
                  entry.run?.onEvent({
                    type: 'tool_started',
                    runId: run.runId,
                    toolCallId: tool.id,
                    toolName: tool.name,
                    input: tool.input ?? {},
                  })
                if (update.status === 'completed' || update.status === 'failed')
                  entry.run?.onEvent({
                    type: 'tool_finished',
                    runId: run.runId,
                    toolCallId: tool.id,
                    toolName: tool.name,
                    isError: update.status === 'failed',
                    result: tool.output,
                    details: tool.content,
                  })
              },
            )
          })
          return run.abortSignal.aborted
            ? { status: 'stopped' as const }
            : projectResult(
                engine.db,
                run,
                result,
                name,
                peer.id,
                entry.thinking,
                [...entry.tools.values()],
              )
        } catch (error) {
          await close(run.sessionId, entry)
          throw error
        } finally {
          clearTimeout(entry.cancelTimer)
          run.abortSignal.removeEventListener('abort', abort)
          entry.run = undefined
          entry.cancel = undefined
        }
      })
    },
    async steer(id, text, images) {
      const entry = entries.get(id)
      if (!entry?.run || context(id, entry.run).key !== entry.key) return false
      return (await entry.ready).steer({
        text,
        images: images?.map((image) => ({ ...image, type: 'image' })) ?? [],
      })
    },
    abort: cancel,
    control: {
      async setModel(id, ref) {
        return use(id, undefined, async (peer) => {
          await peer.set('model', ref)
          updateSessionColumn(engine.db, id, 'model', ref)
          return { id: ref, ref, provider: name }
        })
      },
      async setThinkingLevel(id, level) {
        return use(id, undefined, async (peer) => {
          await peer.set('thought_level', level)
          updateSessionColumn(engine.db, id, 'thinking_level', level)
          return level
        })
      },
      ...(name !== 'pi' && {
        setMode: (id: string, mode: string) =>
          use(id, undefined, async (peer) => {
            await peer.set('mode', mode)
            return mode
          }),
      }),
      ...(name === 'pi' && {
        fork: (id, entry, opts) => {
          if (opts?.position === 'at')
            throw Error('Pi forks before the selected user message')
          return branch(id, entry, opts?.sessionId)
        },
        clone: (id, opts) => branch(id, undefined, opts?.sessionId),
      }),
      hasWorktreeWriter: (id) =>
        Boolean(
          entries.get(id)?.users ||
            entries.get(id)?.decisions.runId ||
            branches.has(id),
        ),
      stopWorktreeWriters: (id) => close(id),
      closeSession: (id) => close(id),
      invalidateSessionResources: (id) => {
        void close(id).catch((error) => log.error(String(error)))
      },
    },
    async dispose() {
      disposed = true
      await Promise.all([...entries.keys()].map((id) => close(id)))
      await Promise.all(draining)
    },
  }
}

async function promptInput(
  engine: VelaRuntimeEngine,
  run: DriverTurnRequest,
  cwd: string,
): Promise<ExternalPrompt> {
  const env = createLocalExecutionEnv({ cwd })
  const text: string[] = []
  const images: ExternalPrompt['images'] = []
  for (const item of run.inputs) {
    const { text: body } = await formatInboxItemText(item, {
      resolveEnv: async () => env,
      signal: run.abortSignal,
    })
    if (body) text.push(body)
    const attachments = item.payload.attachments as
      | Array<{
          blobId: string
          name: string
          mimeType?: string
          inlineOnly?: boolean
        }>
      | undefined
    for (const att of attachments ?? []) {
      if (att.mimeType?.startsWith('image/')) {
        const bytes = await engine.blobs.readOwnedBytes(
          att.blobId,
          run.sessionId,
          run.abortSignal,
        )
        images.push({
          type: 'image',
          mimeType: att.mimeType,
          data: Buffer.from(bytes).toString('base64'),
        })
      }
      if (!att.inlineOnly)
        text.push(
          `[file: ${att.name}, saved at ${await engine.blobs.materializeIntoEnv(att.blobId, env, run.sessionId, run.abortSignal)}]`,
        )
    }
  }
  return { text: text.join('\n\n'), images }
}
