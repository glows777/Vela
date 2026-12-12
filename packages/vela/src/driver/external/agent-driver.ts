import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { getBoundChannelForSession } from '../../runtime/channel-binding-lookup.ts'
import type { AgentDriver, DriverTurnRequest } from '../../runtime/driver.ts'
import { externalDriverLocation } from '../../runtime/external-driver-location.ts'
import type { VelaRuntimeEngine } from '../../runtime/runtime.ts'
import type { ForkWorkspaces } from '../../runtime/worktrees/fork.ts'
import type { ExternalDriverId } from '../../shared/external-drivers.ts'
import type { VelaLogger } from '../../shared/logger.ts'
import { updateSessionColumn } from '../session/db-store.ts'
import type { ForkOptions } from '../session/options.ts'
import { newSessionId } from '../session/session-id.ts'
import { openAcp } from './acp.ts'
import { agentAsset } from './assets.ts'
import { branchMetadata } from './branch-metadata.ts'
import { nativeDecisions } from './decisions.ts'
import {
  authenticationError,
  clearExternalMode,
  idleExternalSession,
  isAcpInvalidParams,
  isBlankExternal,
  parseBlankMode,
  parseBlankModel,
  parseBlankThinkingLevel,
  promptInput,
  readExternalMode,
  writeExternalMode,
} from './driver-helpers.ts'
import { openPi } from './pi.ts'
import { verifyPiFile } from './pi-file.ts'
import { projectInput, projectResult } from './projection.ts'
import type { RuntimeControlConnection } from './role-guidance.ts'
import {
  type ExternalPeer,
  type Launcher,
  type NativeToolUpdate,
  startExternalProcess,
  withSignal,
} from './transport.ts'

interface Entry {
  key: string
  launch: Launcher
  generation: number
  lifetime: AbortController
  process?: ReturnType<typeof startExternalProcess>
  ready: Promise<ExternalPeer>
  users: number
  timer?: ReturnType<typeof setTimeout>
  cancelTimer?: ReturnType<typeof setTimeout>
  decisions: ReturnType<typeof nativeDecisions>
  mapping?: {
    user: Set<string | null>
    assistant: Set<string | null>
    ambiguous: boolean
  }
  thinking: string
  parked?: {
    before?: string[]
    inputId: string
    mapping: {
      user: Set<string | null>
      assistant: Set<string | null>
      ambiguous: boolean
    }
  }
  tools: Map<string, NativeToolUpdate>
  run?: DriverTurnRequest
  cancel?: Promise<void>
}

export function createExternalAgentDriver(
  name: ExternalDriverId,
  engine: VelaRuntimeEngine,
  launcher: (channel: boolean) => { launch: Launcher; generation: number },
  workspaces: ForkWorkspaces,
  log: VelaLogger,
  openBridge: (
    id: string,
    driver: ExternalDriverId,
    signal: AbortSignal,
    activeRun: () => DriverTurnRequest | undefined,
  ) => Promise<RuntimeControlConnection | undefined>,
): AgentDriver {
  function metadata(id: string) {
    return branchMetadata(engine.db, id, () => {
      engine.eventBus.append({
        sessionId: id,
        projectId: engine.sessions.get(id)?.projectId ?? null,
        payload: { type: 'branch_changed', navigation: false },
      })
    })
  }
  const entries = new Map<string, Entry>()
  const draining = new Set<Promise<void>>()
  const branches = new Map<string, Promise<void>>()
  const branchProcesses = new Set<ReturnType<typeof startExternalProcess>>()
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
    // A live prompt (including a parked approval) owns its process until it settles.
    const active = entries.get(id)
    const pinned =
      run &&
      active &&
      (active.run?.runId === run.runId || active.decisions.runId === run.runId)
    const { launch, generation } = pinned ? active : launcher(channel)
    return {
      session,
      cwd,
      launch,
      generation,
      key: JSON.stringify([cwd, channel, generation, launch.identity]),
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
  interface OpenOptions {
    skipModel?: boolean
    skipThinking?: boolean
    skipMode?: boolean
  }
  function open(
    id: string,
    ctx: ReturnType<typeof context>,
    openingRun?: DriverTurnRequest,
    openOpts?: OpenOptions,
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
          args.push('--extension', agentAsset('runtime-control.mjs'))
          config = {
            ...launch,
            env: {
              ...launch.env,
              VELA_RUNTIME_CONTROL_URL: control.url,
              VELA_RUNTIME_CONTROL_TOKEN: control.token,
              VELA_RUNTIME_ROLE_GUIDANCE: control.guidance,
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
          : openAcp(process.child, cwd, previous, control, decisions.ask, {
              cursor: metadata(id).cursor,
              chunk: (role, native) =>
                entry.mapping?.[role].add(native ?? null),
            })
      },
    )
    const entry: Entry = {
      key,
      launch,
      generation: ctx.generation,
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
      if (name !== 'pi') metadata(id).capability(peer.id, !!peer.branch)
      if (!openOpts?.skipMode && name !== 'pi') {
        const savedMode = readExternalMode(engine.db, id)
        if (savedMode) await peer.set('mode', savedMode)
      }
      if (!openOpts?.skipModel && session.model)
        await peer.set('model', session.model)
      if (!openOpts?.skipThinking && session.thinkingLevel)
        await peer.set('thought_level', session.thinkingLevel)
      return peer
    })
    return entry
  }
  async function use<T>(
    id: string,
    run: DriverTurnRequest | undefined,
    fn: (peer: ExternalPeer, entry: Entry, cwd: string) => Promise<T>,
    openOpts?: OpenOptions,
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
      const entry = previous ?? open(id, ctx, run, openOpts)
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
          throw authenticationError(name, error) ?? error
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
          const auth = authenticationError(name, error)
          if (operation.aborted || auth) await close(id, entry)
          throw auth ?? error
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
  async function branch(
    id: string,
    entryId?: string,
    options: ForkOptions = {},
  ) {
    const ctx = context(id)
    const source = ctx.session.externalSessionId
    if (!source) throw Error('The source has no saved native session identity')
    if (
      entries.get(id)?.users ||
      entries.get(id)?.decisions.runId ||
      branches.has(id)
    )
      throw Error('The source driver must be idle before branching')
    const operation = workspaces.run(
      id,
      options.sessionId ?? newSessionId(),
      options.expectedCheckout,
      async (target) => {
        const cwd = target.location?.cwd ?? ctx.cwd
        const staged = name === 'pi' && !!ctx.session.worktreeId
        const entry = entries.get(id)
        const useExisting = entry && entry.key === ctx.key && !staged
        const piRoot = join(engine.agentDir, 'pi-sessions')
        if (staged) await mkdir(piRoot, { recursive: true })
        const stageDir = staged
          ? await mkdtemp(join(piRoot, 'fork-'))
          : undefined
        const args =
          name === 'pi'
            ? [
                '--mode',
                'rpc',
                '--session-dir',
                stageDir ?? piRoot,
                staged ? '--fork' : '--session',
                source,
              ]
            : []
        let spawned: ReturnType<typeof startExternalProcess> | undefined
        let childNative: string | undefined
        let published = false
        if (useExisting) {
          entry.users++
          clearTimeout(entry.timer)
        }
        try {
          if (!useExisting) {
            spawned = startExternalProcess(
              ctx.launch,
              staged ? cwd : ctx.cwd,
              args,
            )
            branchProcesses.add(spawned)
          }
          const peer = await withSignal(
            useExisting
              ? entry.ready
              : name === 'pi'
                ? openPi(spawned!.child, staged ? null : source)
                : openAcp(
                    spawned!.child,
                    ctx.cwd,
                    source,
                    undefined,
                    undefined,
                    {
                      cursor: metadata(id).cursor,
                      chunk: () => {},
                    },
                    true,
                  ),
            AbortSignal.timeout(30_000),
          )
          if (name !== 'pi') metadata(id).capability(source, !!peer.branch)
          if (!peer.branch)
            throw Error('This adapter does not advertise session/fork')
          await target.revalidate()
          let point: string | undefined
          if (entryId !== undefined) {
            const row = metadata(id).point(entryId)
            if (name === 'pi') {
              if (options.position === 'at')
                throw Error('Pi forks before a user entry')
              point = row ? (row.piId ?? undefined) : entryId
              if (!point || !(await peer.forkMessages!()).includes(point))
                throw Error('No verified Pi user entry for that fork point')
            } else {
              if (
                !row?.cursor ||
                (row.position === 'after' ? 'at' : 'before') !==
                  (options.position ?? 'before')
              )
                throw Error('No recorded forkable ACP cursor at that boundary')
              point = row.cursor
            }
          }
          const timeout = AbortSignal.timeout(30_000)
          const result: {
            cancelled: boolean
            file?: string
            selectedText?: string
          } =
            staged && entryId === undefined
              ? { cancelled: false, file: peer.id }
              : await withSignal(peer.branch(point, cwd), timeout).catch(
                  (cause) => {
                    if (name !== 'pi' && point && isAcpInvalidParams(cause))
                      metadata(id).invalidateCursor(source, point)
                    if (
                      timeout.aborted ||
                      spawned?.ended.aborted ||
                      entry?.lifetime.signal.aborted
                    )
                      throw Error(
                        `Lost the fork response for native session ${source}. The adapter may have created a child; its identity is unknown.`,
                        { cause },
                      )
                    throw cause
                  },
                )
          if (result.cancelled) return { cancelled: true }
          childNative = result.file
          if (!childNative || childNative === source)
            throw Error('The adapter returned no distinct child identity')
          if (staged && entryId !== undefined && peer.id !== childNative)
            await rm(peer.id, { force: true }).catch(() => {})
          if (name === 'pi')
            await verifyPiFile(source, childNative, cwd, {
              allowUnflushed: entryId !== undefined,
              expectedDir: stageDir ?? piRoot,
            })
          await target.revalidate()
          if (
            engine.db.get(
              'SELECT 1 FROM sessions WHERE driver=? AND external_session_id=?',
              name,
              childNative,
            )
          )
            throw Error('The adapter returned a child identity already in use')
          const parent = ctx.session
          const child = target.publish({
            projectId: parent.projectId,
            kind: parent.projectId || parent.kind === 'work' ? 'work' : 'chat',
            driver: name,
            model: parent.model,
            thinkingLevel: parent.thinkingLevel,
            externalSessionId: childNative,
            location: target.location ?? { environment: 'local', cwd },
          })
          published = true
          return {
            cancelled: false,
            sessionId: child.id,
            selectedText: result.selectedText,
          }
        } catch (cause) {
          if (childNative)
            throw Error(`Unpublished native child ${childNative}: ${cause}`, {
              cause,
            })
          throw cause
        } finally {
          if (useExisting) {
            entry.users--
            if (name === 'pi') await close(id, entry)
            else idle(id, entry)
          }
          if (spawned) {
            await spawned.close()
            branchProcesses.delete(spawned)
          }
          if (stageDir && !published)
            await rm(stageDir, { recursive: true, force: true })
        }
      },
    )
    const barrier = operation
      .then(
        () => {},
        () => {},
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
        let parked = false
        try {
          projectInput(engine.db, run)
          const prior = entry.parked
          const before = prior
            ? prior.before
            : await peer.forkMessages?.().catch(() => undefined)
          const mapping = prior
            ? prior.mapping
            : {
                user: new Set<string | null>(),
                assistant: new Set<string | null>(),
                ambiguous: run.inputs.length !== 1,
              }
          const inputId = prior
            ? prior.inputId
            : `external-input-${run.inputs[0]!.id}`
          entry.mapping = mapping
          entry.parked = { before, mapping, inputId }
          const result = await entry.decisions.turn(run, (continuation) => {
            if (continuation) mapping.ambiguous = true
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
          if (result.status === 'failed' && result.error) {
            const auth = authenticationError(name, result.error)
            if (auth) throw auth
          }
          const outcome = run.abortSignal.aborted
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
          if (outcome.status === 'waiting_human') {
            parked = true
          } else {
            entry.parked = undefined
          }
          if (!mapping.ambiguous && outcome.status === 'completed') {
            const meta = metadata(run.sessionId)
            if (before && peer.forkMessages) {
              const prior = new Set(before)
              const next = (await peer.forkMessages().catch(() => [])).filter(
                (native) => !prior.has(native),
              )
              if (next.length === 1)
                meta.map(peer.id, inputId, { piEntryId: next[0] })
            }
            for (const role of ['user', 'assistant'] as const) {
              if (role === 'assistant' && outcome.silent) continue
              const [native] = mapping[role]
              if (native && mapping[role].size === 1)
                meta.map(
                  peer.id,
                  role === 'user' ? inputId : `external-reply-${run.runId}`,
                  { acpMessageId: native },
                )
            }
          }
          return outcome
        } catch (error) {
          entry.parked = undefined
          await close(run.sessionId, entry)
          throw error
        } finally {
          clearTimeout(entry.cancelTimer)
          run.abortSignal.removeEventListener('abort', abort)
          if (!parked) entry.mapping = undefined
          entry.run = undefined
          entry.cancel = undefined
        }
      })
    },
    async steer(id, text, images) {
      const entry = entries.get(id)
      if (!entry?.run || context(id, entry.run).key !== entry.key) return false
      if (entry.mapping) entry.mapping.ambiguous = true
      return (await entry.ready).steer({
        text,
        images: images?.map((image) => ({ ...image, type: 'image' })) ?? [],
      })
    },
    abort: cancel,
    control: {
      async setModel(id, ref) {
        const ctx = idleExternalSession(engine, entries, branches, id, context)
        if (isBlankExternal(ctx.session, entries.get(id))) {
          const next = parseBlankModel(name, ref)
          updateSessionColumn(engine.db, id, 'model', next)
          return { id: next, ref: next, provider: name }
        }
        return use(
          id,
          undefined,
          async (peer) => {
            await peer.set('model', ref)
            updateSessionColumn(engine.db, id, 'model', ref)
            return { id: ref, ref, provider: name }
          },
          { skipModel: true },
        )
      },
      async setThinkingLevel(id, level) {
        const ctx = idleExternalSession(engine, entries, branches, id, context)
        if (isBlankExternal(ctx.session, entries.get(id))) {
          const next = parseBlankThinkingLevel(level)
          updateSessionColumn(engine.db, id, 'thinking_level', next)
          return next
        }
        return use(
          id,
          undefined,
          async (peer) => {
            await peer.set('thought_level', level)
            updateSessionColumn(engine.db, id, 'thinking_level', level)
            return level
          },
          { skipThinking: true },
        )
      },
      ...(name !== 'pi' && {
        setMode: async (id: string, mode: string) => {
          const ctx = idleExternalSession(
            engine,
            entries,
            branches,
            id,
            context,
          )
          if (isBlankExternal(ctx.session, entries.get(id))) {
            const next = parseBlankMode(mode)
            writeExternalMode(engine.db, id, next)
            return next
          }
          return use(
            id,
            undefined,
            async (peer) => {
              await peer.set('mode', mode)
              writeExternalMode(engine.db, id, mode)
              return mode
            },
            { skipMode: true },
          )
        },
      }),
      fork: (id, entry, opts) => {
        return branch(id, entry, opts)
      },
      clone: (id, opts) => branch(id, undefined, opts),
      hasWorktreeWriter: (id) =>
        Boolean(
          entries.get(id)?.users ||
            entries.get(id)?.decisions.runId ||
            branches.has(id),
        ),
      stopWorktreeWriters: (id) => close(id),
      closeSession: async (id) => {
        if (engine.sessions.get(id)?.externalSessionId === null)
          clearExternalMode(engine.db, id)
        await close(id)
      },
      invalidateSessionResources: (id) => {
        void close(id).catch((error) => log.error(String(error)))
      },
    },
    async dispose() {
      disposed = true
      await Promise.all([
        ...[...entries.keys()].map((id) => close(id)),
        ...[...branchProcesses].map((proc) => proc.close()),
        ...branches.values(),
      ])
      await Promise.all(draining)
    },
  }
}
