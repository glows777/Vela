import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { getBoundChannelForSession } from '../../runtime/channel-binding-lookup.ts'
import {
  type AgentDriver,
  type DriverTurnRequest,
  LostRunOwnershipError,
} from '../../runtime/driver.ts'
import { externalDriverLocation } from '../../runtime/external-driver-location.ts'
import type { VelaRuntimeEngine } from '../../runtime/runtime.ts'
import type { ForkWorkspaces } from '../../runtime/worktrees/fork.ts'
import type { ExternalDriverId } from '../../shared/external-drivers.ts'
import type { VelaLogger } from '../../shared/logger.ts'
import { updateSessionColumn } from '../session/db-store.ts'
import type { ForkOptions } from '../session/options.ts'
import { newSessionId } from '../session/session-id.ts'
import { mapPiEntry, resolveForkPoint } from './branch-metadata.ts'
import { claudeMode } from './claude/index.ts'
import { codexMode } from './codex/models.ts'
import { nativeDecisions } from './decisions.ts'
import {
  authenticationError,
  clearExternalMode,
  idleExternalSession,
  isBlankExternal,
  parseBlankMode,
  parseBlankModel,
  parseBlankThinkingLevel,
  promptInput,
  readExternalMode,
  writeExternalMode,
} from './driver-helpers.ts'
import {
  deliveryAttempted,
  externalTurn,
  UncertainDeliveryError,
} from './external-turn.ts'
import {
  bindOpenedPeer,
  nativeBinding,
  nativePoint,
  saveBinding,
} from './native-session.ts'
import { nativePeers, openPeer, processScope } from './peers.ts'
import { verifyPiFile } from './pi-file.ts'
import { projectInput } from './projection.ts'
import type { RuntimeControlConnection } from './role-guidance.ts'
import { externalInboxSteers, hostedSteering } from './steering.ts'
import {
  type ExternalPeer,
  type Launcher,
  type NativeOpen,
  withSignal,
} from './transport.ts'
import { WireErrorClassifier } from './wire-errors.ts'

interface Entry {
  key: string
  launch: Launcher
  generation: number
  lifetime: ReturnType<typeof processScope>
  ready: Promise<ExternalPeer>
  users: number
  timer?: ReturnType<typeof setTimeout>
  cancelTimer?: ReturnType<typeof setTimeout>
  decisions: ReturnType<typeof nativeDecisions>
  turn?: ReturnType<typeof externalTurn>
  parked?: {
    before?: string[]
    inputId: string
    ambiguous: boolean
  }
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
  const entries = new Map<string, Entry>()
  const draining = new Set<Promise<void>>()
  const branches = new Map<string, Promise<void>>()
  const branchProcesses = new Set<ReturnType<typeof processScope>>()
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
      channel,
      key: JSON.stringify([
        cwd,
        channel,
        generation,
        launch.identity,
        session.projectId,
        session.kind,
      ]),
    }
  }
  function close(id: string, entry = entries.get(id), error?: Error) {
    if (!entry) return Promise.resolve()
    clearTimeout(entry.timer)
    clearTimeout(entry.cancelTimer)
    if (entries.get(id) === entry) entries.delete(id)
    const done = entry.lifetime.close(error)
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
    mode?: string
  }
  const native = !!nativePeers[name]
  function peerOptions(
    id: string,
    ctx: ReturnType<typeof context>,
    scope: Entry['lifetime'],
    ask: NativeOpen['ask'],
    revoke: NativeOpen['revoke'],
    branching = false,
    candidate?: string,
  ): NativeOpen {
    const { session, launch, cwd, channel } = ctx
    const previous = session.externalSessionId
    const binding =
      native && previous ? nativeBinding(engine.db, id, previous) : undefined
    if (branching && native && binding?.history !== 'confirmed')
      throw Error('Cannot fork without confirmed native history')
    return {
      launch,
      cwd,
      channel,
      previous,
      signal: scope.signal,
      spawn: scope.spawn,
      sessionId: id,
      agentDir: engine.agentDir,
      history: binding?.history ?? 'new',
      sourceCwd: binding?.sourceCwd,
      historyRoot: binding?.historyRoot,
      ask,
      revoke,
      branching,
      model: session.model,
      thinkingLevel: session.thinkingLevel,
      mode:
        native && !branching
          ? (candidate ?? readExternalMode(engine.db, id) ?? null)
          : null,
    }
  }
  function open(
    id: string,
    ctx: ReturnType<typeof context>,
    openingRun?: DriverTurnRequest,
    openOpts?: OpenOptions,
  ) {
    const { session, launch, key } = ctx
    const revoke = (error: Error) => {
      if (entries.get(id) === entry)
        void close(id, entry, error).catch((error) => log.error(String(error)))
    }
    const lifetime = processScope(launch, ctx.cwd, revoke)
    const decisions = nativeDecisions(engine, lifetime.signal, () => entry.run)
    const options = peerOptions(
      id,
      ctx,
      lifetime,
      decisions.ask,
      revoke,
      false,
      openOpts?.mode,
    )
    const ready = openBridge(id, name, lifetime.signal, () => entry.run).then(
      (control) => {
        lifetime.signal.throwIfAborted()
        if (context(id, entry.run ?? openingRun).key !== key)
          throw Error('External driver launch context changed before spawn')
        return openPeer(name, { ...options, control })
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
    }
    entries.set(id, entry)
    entry.ready = ready.then(async (peer) => {
      if (!peer.id || entries.get(id) !== entry)
        throw Error('External session closed during initialization')
      engine.db.transaction(() => {
        bindOpenedPeer(engine.db, name, options, peer, native)
      })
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
          const actual = entry.turn?.refusal ?? error
          const auth = authenticationError(name, actual)
          const lost =
            native &&
            run &&
            operation.aborted &&
            !run.abortSignal.aborted &&
            entry.turn &&
            !entry.turn.refusal &&
            !auth
          if (run || openOpts?.mode || operation.aborted || auth)
            await close(id, entry)
          if (lost && !(actual instanceof UncertainDeliveryError))
            throw new UncertainDeliveryError(
              'Native connection closed before completion. Check session history before retrying.',
              { cause: actual },
            )
          throw auth ?? actual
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
    if (native && entryId !== undefined)
      nativePoint(engine.db, id, source, entryId, options.position)
    const operation = workspaces.run(
      id,
      options.sessionId ?? newSessionId(),
      options.expectedCheckout,
      async (target) => {
        const cwd = target.location?.cwd ?? ctx.cwd
        const staged = name === 'pi' && !!ctx.session.worktreeId
        const entry = entries.get(id)
        const useExisting = entry && entry.key === ctx.key && !staged && !native
        const piRoot = join(engine.agentDir, 'pi-sessions')
        if (staged) await mkdir(piRoot, { recursive: true })
        const stageDir = staged
          ? await mkdtemp(join(piRoot, 'fork-'))
          : undefined
        let spawned: ReturnType<typeof processScope> | undefined
        let childNative: string | undefined
        let published = false
        if (useExisting) {
          entry.users++
          clearTimeout(entry.timer)
        }
        try {
          if (!useExisting) {
            spawned = processScope(ctx.launch, staged ? cwd : ctx.cwd)
            branchProcesses.add(spawned)
          }
          const branchPeer = () => {
            const scope = spawned!
            const options = peerOptions(
              id,
              ctx,
              scope,
              async () => {
                throw Error('Cannot ask a question while branching')
              },
              (error) => {
                void scope
                  .close(error)
                  .catch((error) => log.error(String(error)))
              },
              true,
            )
            if (staged) options.cwd = cwd
            return openPeer(name, options, stageDir)
          }
          const peer = await withSignal(
            useExisting ? entry.ready : branchPeer(),
            AbortSignal.any([
              AbortSignal.timeout(30_000),
              useExisting ? entry.lifetime.signal : spawned!.signal,
            ]),
          )
          if (!peer.branch) throw Error('This driver does not support forks')
          await target.revalidate()
          const point = await resolveForkPoint(
            engine.db,
            id,
            source,
            peer,
            name,
            entryId,
            options.position,
          )
          const timeout = AbortSignal.any([
            AbortSignal.timeout(30_000),
            useExisting ? entry.lifetime.signal : spawned!.signal,
          ])
          const result: {
            cancelled: boolean
            file?: string
            selectedText?: string
            sourceCwd?: string
            historyRoot?: string
          } =
            staged && entryId === undefined
              ? { cancelled: false, file: peer.id }
              : await withSignal(peer.branch(point, cwd), timeout).catch(
                  (cause) => {
                    if (
                      timeout.aborted ||
                      spawned?.signal.aborted ||
                      entry?.lifetime.signal.aborted
                    )
                      throw Error(
                        `Lost the fork response for native session ${source}. The driver may have created a child; its identity is unknown.`,
                        { cause },
                      )
                    throw cause
                  },
                )
          if (result.cancelled) return { cancelled: true }
          childNative = result.file
          if (!childNative?.trim() || childNative === source)
            throw Error('The driver returned no distinct child identity')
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
            throw Error('The driver returned a child identity already in use')
          const parent = ctx.session
          const child = engine.db.transaction(() => {
            const child = target.publish({
              projectId: parent.projectId,
              kind:
                parent.projectId || parent.kind === 'work' ? 'work' : 'chat',
              driver: name,
              model: parent.model,
              thinkingLevel: parent.thinkingLevel,
              externalSessionId: childNative,
              location: target.location ?? { environment: 'local', cwd },
            })
            if (native)
              saveBinding(engine.db, child.id, {
                nativeId: childNative!,
                history: 'confirmed',
                sourceCwd: result.sourceCwd,
                historyRoot:
                  result.historyRoot ??
                  peer.historyRoot ??
                  nativeBinding(engine.db, id, source).historyRoot,
                fork: true,
              })
            return child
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
  const { steerInbox, steer } = hostedSteering(engine, entries, context, close)
  const driver: AgentDriver = {
    name,
    capabilities: {
      executionEnv: 'self',
      recovery: 'turn',
      steer: true,
      approval: true,
    },
    async runTurn(run) {
      if (deliveryAttempted(run, native))
        return {
          status: 'interrupted',
          error:
            'External delivery was not acknowledged. Check history before retrying.',
        }
      const outcome = await use(
        run.sessionId,
        run,
        async (peer, entry, cwd) => {
          const input = await promptInput(engine, run, cwd)
          run.abortSignal.throwIfAborted()
          if (context(run.sessionId, run).key !== entry.key)
            throw Error('External driver launch context changed before prompt')
          entry.run = run
          const abort = () => {
            void cancel(run.sessionId).catch((error) =>
              log.error(String(error)),
            )
          }
          run.abortSignal.addEventListener('abort', abort, { once: true })
          let parked = false
          try {
            if (entry.parked) projectInput(engine.db, run)
            const prior = entry.parked
            const before = prior
              ? prior.before
              : await peer.forkMessages?.().catch(() => undefined)
            const inputId = prior
              ? prior.inputId
              : `external-input-${run.inputs[0]!.id}`
            const park = {
              before,
              inputId,
              ambiguous: prior?.ambiguous ?? run.inputs.length !== 1,
            }
            entry.parked = park
            const result = await entry.decisions.turn(run, (continuation) => {
              if (continuation) park.ambiguous = true
              const turn = externalTurn(
                engine.db,
                name,
                peer,
                native,
                () =>
                  entry.turn === turn && !entry.lifetime.signal.aborted
                    ? entry.run
                    : undefined,
                engine.blobs,
              )
              entry.turn = turn
              return turn.prompt(
                continuation
                  ? { ...input, text: continuation, images: [] }
                  : input,
              )
            })
            if (result.status === 'failed' && result.error) {
              const auth = authenticationError(name, result.error)
              if (auth) throw auth
            }
            const outcome =
              result.status === 'waiting_human'
                ? result
                : entry.turn!.finish(result)
            if (outcome.status === 'waiting_human') {
              entry.turn?.pause()
              parked = true
            }
            if (!native && !park.ambiguous && outcome.status === 'completed') {
              await mapPiEntry(engine.db, run.sessionId, peer, before, inputId)
            }

            if (
              native &&
              outcome.status === 'completed' &&
              (result.before || result.after)
            ) {
              engine.eventBus.append({
                sessionId: run.sessionId,
                projectId: run.projectId,
                payload: { type: 'branch_changed', navigation: false },
              })
            }
            return outcome
          } finally {
            clearTimeout(entry.cancelTimer)
            run.abortSignal.removeEventListener('abort', abort)
            if (!parked) {
              entry.parked = undefined
              entry.turn = undefined
            }
            entry.run = undefined
            entry.cancel = undefined
          }
        },
      ).catch((error) => {
        if (error instanceof UncertainDeliveryError)
          return { status: 'interrupted' as const, error: error.message }
        if (run.abortSignal.aborted || error instanceof LostRunOwnershipError)
          throw error
        return WireErrorClassifier.toRunFailure(name, error)
      })
      if (outcome.status === 'failed' && !outcome.errorKind) {
        const classified = WireErrorClassifier.toTurnFailure(
          name,
          outcome.error,
        )
        outcome.errorKind = classified.errorKind
        outcome.errorHint = classified.errorHint
      }
      if (
        native &&
        outcome.status !== 'completed' &&
        outcome.status !== 'waiting_human'
      )
        await close(run.sessionId)
      return outcome
    },
    steer,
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
          async (peer, entry) => {
            if (peer.setModel) {
              const effort = await peer.setModel(ref)
              entry.lifetime.signal.throwIfAborted()
              engine.db.transaction(() => {
                updateSessionColumn(engine.db, id, 'model', ref)
                updateSessionColumn(
                  engine.db,
                  id,
                  'thinking_level',
                  effort ?? null,
                )
              })
            } else {
              await peer.set('model', ref)
              updateSessionColumn(engine.db, id, 'model', ref)
            }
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
          const warm = entries.get(id)
          if (warm?.users || ctx.session.state === 'waiting_human')
            throw Error('Session is busy')
          const validate = name === 'claude-code' ? claudeMode : codexMode
          const next = validate(parseBlankMode(mode))
          if (isBlankExternal(ctx.session, warm)) {
            writeExternalMode(engine.db, id, next)
            return next
          }
          return engine.admission.withBranch(id, async () => {
            // A Codex sandbox-only update cannot restore native approvals,
            // reviewer, profile and roots after an unrestricted turn.
            if (warm && name === 'codex') await close(id, warm)
            return use(
              id,
              undefined,
              async (peer, entry) => {
                if (entry === warm) await peer.set('mode', next)
                entry.lifetime.signal.throwIfAborted()
                writeExternalMode(engine.db, id, next)
                return next
              },
              { mode: next },
            )
          })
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
  externalInboxSteers.set(driver, steerInbox)
  return driver
}
