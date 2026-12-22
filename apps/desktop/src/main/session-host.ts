import {
  type ConnectRuntimeOptions,
  connectRuntime,
  type RuntimeEvent,
  type RuntimeSettingsState,
  type StreamDeltaEvent,
  type VelaRuntime,
} from '@glows777/vela'
import type {
  AppInfo,
  DesktopPreferences,
  Event,
  Project,
  Request,
  SettingsState,
} from '../shared/bridge.ts'
import type { HerdrModelChoice } from '../shared/herdr-model.ts'
import * as maintenance from './desktop-maintenance.ts'
import { resolveGlobalDefaultDriver } from './engine-selection.ts'
import { createReconnectableEventCatchUp } from './event-catchup.ts'
import { desktopMessageSearch, workspaceActivity } from './message-search.ts'
import { createSessionOwnershipCache } from './ownership-cache.ts'
import { pinWorkspacePreference } from './preferences.ts'
import * as bridge from './runtime-bridge.ts'
import * as runtimeEvents from './runtime-events.ts'
import { localCommitMetadata } from './runtime-history.ts'
import * as listing from './runtime-listing.ts'
import * as owner from './runtime-owner.ts'
import { handleDesktopRoutineRequest } from './runtime-routines.ts'
import * as sessionHistory from './runtime-session-history.ts'
import * as stream from './runtime-stream.ts'
import * as streamDispatch from './runtime-stream-dispatcher.ts'

const DEFAULT_PROBE_TIMEOUT_MS = 1_500
const DEFAULT_RETRY_INTERVAL_MS = 15_000
const EMPTY_CLIENT_IDS = {
  getForMessage: () => undefined,
}

export type VelaSessionHostDeps = {
  userDataDir: string
  initialPinnedWorkspaces: readonly string[]
  getRuntime: () => VelaRuntime
  isDisconnected: () => boolean
  isDisposed: () => boolean
  isWindowFocused: () => boolean
  getAppInfo: () => AppInfo
  getSystemLanguages?: () => readonly string[]
  publish: (event: Event) => void
  readImage: (
    rt: VelaRuntime,
    input: Extract<Request, { method: 'readImage' }>['input'],
    pinnedWorkspaces: readonly string[],
    isCurrent: () => boolean,
  ) => Promise<unknown>
  openExternalUrl: (url: string) => Promise<void>
  revealFile: (resolvedPath: string) => void
  getExtraOpenFolderRoots?: () => readonly string[]
  handleMainSessionRequest?: (
    rt: VelaRuntime,
    request: Request,
    invalidate: (sessionId: string) => void,
  ) => Promise<unknown> | undefined
  onPreferencesSaved: (saved: DesktopPreferences) => void
  onObserveEvent?: (event: RuntimeEvent) => void
  onNotifyEvent?: (params: {
    event: RuntimeEvent
    session: Parameters<
      typeof runtimeEvents.publishDesktopRuntimeEvent
    >[0]['info']['session']
    windowFocused: boolean
    replayed: boolean
  }) => void
  onEvictNotificationSession?: (sessionId: string) => void
  onClearNotifications?: () => void
  onRefreshTray?: (rt: VelaRuntime) => Promise<void>
  onVelaSessionChanged?: (sessionId: string) => void
  onVelaStreamDelta?: (delta: StreamDeltaEvent) => void
}

export type PassiveVelaSessionHostOptions = {
  agentDir?: string
  socketPath?: string
  hostEnv?: Record<string, string | undefined>
  probeTimeoutMs?: number
  retryIntervalMs?: number
  onSessionChanged?: (sessionId: string) => void
  onStreamDelta?: (delta: StreamDeltaEvent) => void
  connectFn?: (options: ConnectRuntimeOptions) => Promise<VelaRuntime>
}

export type PassiveVelaSessionHost = {
  start(): Promise<void>
  isConnected(): boolean
  readonly agentDir: string | undefined
  fetchVelaMessages: (
    input: Parameters<typeof listing.fetchLocalVelaSessionMessages>[1],
  ) => ReturnType<typeof listing.fetchLocalVelaSessionMessages>
  fetchVelaSessionTitle: (sessionId: string) => Promise<string | undefined>
  listVelaCandidates: (
    cwd: string,
    limit: number,
  ) => ReturnType<typeof listing.listLocalVelaCandidates>
  listLocalVelaModels: () => Promise<HerdrModelChoice[]>
  deleteLocalVelaSideSession: (
    id: string,
    parentSessionId: string,
  ) => Promise<boolean>
  dispose(): Promise<void>
}

/**
 * Electron-free session host encapsulating daemon event catch-up, live-turn
 * stream dispatch/hydration, ownership caching, preferences synchronization,
 * and non-Electron RPC request execution.
 */
export class VelaSessionHost {
  private readonly clientIdTracker = new bridge.DesktopClientIdTracker()
  private readonly eventCatchUp = createReconnectableEventCatchUp()
  private readonly ownershipCache = createSessionOwnershipCache()
  private readonly retryTimersBySession = new Map<
    string,
    ReturnType<typeof setTimeout>
  >()
  private activeDispatcher: streamDispatch.SessionStreamDispatcher | undefined
  private activeDispatcherRt: VelaRuntime | undefined
  private pendingLarkDiscovery: { chatId: string; name?: string } | undefined
  private cachedLocalProjectRoots: string[] = []
  private pinnedWorkspaces: string[]
  private lastRuntimeSettings: RuntimeSettingsState | undefined

  constructor(private readonly deps: VelaSessionHostDeps) {
    this.pinnedWorkspaces = [...deps.initialPinnedWorkspaces]
  }

  static connectPassive(
    options: PassiveVelaSessionHostOptions = {},
  ): PassiveVelaSessionHost {
    return createPassiveVelaSessionHost(options)
  }

  liveSeq = (): number | undefined => this.eventCatchUp.liveSeq()

  getPinnedWorkspaces = (): readonly string[] => this.pinnedWorkspaces

  getLastRuntimeSettings = (): RuntimeSettingsState | undefined =>
    this.lastRuntimeSettings

  getCachedLocalProjectRoots = (): readonly string[] =>
    this.cachedLocalProjectRoots

  clearOwnershipCache = (): void => {
    this.ownershipCache.clear()
  }

  syncPinned = (next: readonly string[] | undefined): void => {
    this.pinnedWorkspaces = this.ownershipCache.syncPinned(
      this.pinnedWorkspaces,
      next,
    )
  }

  withPreferences = (state: RuntimeSettingsState): SettingsState => {
    this.lastRuntimeSettings = state
    return maintenance.applyDesktopPreferences(
      state,
      this.deps.userDataDir,
      this.deps.getAppInfo(),
      this.deps.getSystemLanguages?.() ?? [],
    )
  }

  clearCaches = (): void => {
    if (this.activeDispatcherRt) {
      sessionHistory.evictSessionEventHistory(this.activeDispatcherRt)
    }
    this.ownershipCache.clear()
    this.activeDispatcher?.dispose()
    this.activeDispatcher = undefined
    this.activeDispatcherRt = undefined
    for (const timer of this.retryTimersBySession.values()) clearTimeout(timer)
    this.retryTimersBySession.clear()
    this.deps.onClearNotifications?.()
    this.cachedLocalProjectRoots = []
  }

  hydrateRunningStreams = async (
    rt: VelaRuntime,
    publishTo?: {
      target: (event: Event) => void
      others: (event: Event) => void
    },
  ): Promise<void> => {
    const isCurrent = () =>
      !this.deps.isDisposed() && this.deps.getRuntime() === rt
    if (
      !isCurrent() ||
      this.activeDispatcherRt !== rt ||
      !this.activeDispatcher
    )
      return
    const dispatcher = this.activeDispatcher
    const all = await rt.sessions
      .list({ includeArchived: false })
      .catch(() => [])
    const resumable = all.filter(
      (record) =>
        record.state === 'running' || record.state === 'waiting_human',
    )
    await Promise.all(
      resumable.map(async (record) => {
        if (!isCurrent()) return
        this.ownershipCache.invalidate(record.id)
        const liveState = await rt.sessions
          .getLiveState(record.id)
          .catch(() => undefined)
        if (!liveState || !isCurrent()) return
        await dispatcher.hydrateFromLiveState(record.id, liveState, publishTo)
      }),
    )
  }

  bindSubscriptions = (rt: VelaRuntime): (() => void) => {
    this.activeDispatcher?.dispose()
    const dispatcher = streamDispatch.createSessionStreamDispatcher({
      isActive: () => !this.deps.isDisposed() && this.deps.getRuntime() === rt,
      ...this.ownershipCache.forRuntime(rt, () => this.pinnedWorkspaces),
      publish: this.deps.publish,
    })
    this.activeDispatcher = dispatcher
    this.activeDispatcherRt = rt

    const isCurrentRuntime = () =>
      !this.deps.isDisposed() && this.deps.getRuntime() === rt
    const subs: (() => void)[] = []

    subs.push(
      this.eventCatchUp.bind(
        rt,
        (event, deliveryMeta) =>
          dispatcher.enqueueDurable(event.sessionId, event.seq, async () => {
            if (!isCurrentRuntime()) return
            sessionHistory.observeSessionHistoryEvent(rt, event)
            this.deps.onObserveEvent?.(event)
            this.ownershipCache.onRuntimeEvent(event)
            if (runtimeEvents.isStandaloneVelaChangeEvent(event)) {
              this.deps.onVelaSessionChanged?.(event.sessionId)
            }
            if (event.type === 'session_reset') {
              sessionHistory.evictSessionEventHistory(rt, event.sessionId)
              dispatcher.invalidateSession(event.sessionId)
            } else if (
              event.type === 'thread_updated' &&
              event.reason === 'deleted'
            ) {
              sessionHistory.evictSessionEventHistory(rt, event.threadSessionId)
            } else if (
              event.type === 'run_finished' &&
              event.status !== 'waiting_human'
            ) {
              this.clientIdTracker.onRunFinished(event.runId)
            }
            const throughSeq = deliveryMeta.replayed ? undefined : event.seq
            const info = await listing.buildDesktopSession(
              event.sessionId,
              undefined,
              rt,
              throughSeq,
              this.pinnedWorkspaces,
            )
            if (!info || !isCurrentRuntime()) return
            if (
              info.channel === 'lark' &&
              !(await stream.isLarkChannelEnabled(rt))
            )
              return
            if (event.type === 'run_started' && info.channel === 'local') {
              this.clientIdTracker.onRunStarted(
                event.runId,
                event.inboxEventIds,
              )
            }
            if (event.type === 'thread_updated' && info.channel === 'local') {
              const threadInfo =
                event.reason === 'deleted'
                  ? undefined
                  : await listing.buildDesktopSession(
                      event.threadSessionId,
                      undefined,
                      rt,
                      throughSeq,
                      this.pinnedWorkspaces,
                    )
              if (!isCurrentRuntime()) return
              const mapped = runtimeEvents.mapThreadUpdatedEvent(
                event,
                info.chatId,
                threadInfo?.session,
              )
              if (mapped) this.deps.publish(mapped)
            }
            let persistedMeta: Exclude<
              Awaited<ReturnType<typeof localCommitMetadata>>,
              null
            >
            if (
              info.channel === 'local' &&
              event.type === 'message_committed'
            ) {
              try {
                const meta = await localCommitMetadata(rt, event)
                if (meta === null) return
                persistedMeta = meta
              } catch (cause) {
                if (isCurrentRuntime()) {
                  this.deps.publish(
                    runtimeEvents.buildMessageProvenanceError(cause),
                  )
                }
                throw cause
              }
            }
            if (!isCurrentRuntime()) return
            runtimeEvents.publishDesktopRuntimeEvent({
              event,
              info,
              clientIdTracker: this.clientIdTracker,
              retryTimersBySession: this.retryTimersBySession,
              persistedMeta,
              isDisposed: this.deps.isDisposed,
              replayed: deliveryMeta.replayed,
              publish: (desktopEvent) => {
                if (desktopEvent.type !== 'stream') {
                  this.deps.publish(desktopEvent)
                }
              },
            })
            this.deps.onNotifyEvent?.({
              event,
              session: info.session,
              windowFocused: this.deps.isWindowFocused(),
              replayed: deliveryMeta.replayed,
            })
            if (runtimeEvents.shouldRefreshTrayForEvent(event)) {
              void this.deps.onRefreshTray?.(rt).catch(() => {})
            }
          }),
        isCurrentRuntime,
        {
          onDropped: (event, error) => {
            const notice = runtimeEvents.logAndBuildDroppedEventError(
              event,
              error,
            )
            if (isCurrentRuntime()) this.deps.publish(notice)
          },
        },
      ),
    )

    subs.push(
      rt.sessions.subscribeLiveState((patchEvent) => {
        if (!isCurrentRuntime()) return
        dispatcher.applyLiveStatePatch(patchEvent, () =>
          rt.sessions.getLiveState(patchEvent.sessionId),
        )
      }),
    )

    subs.push(
      rt.channels.subscribe((event) => {
        if (event.type === 'channel_status') {
          this.ownershipCache.clear()
          for (const mapped of runtimeEvents.mapChannelStatusEvents(event)) {
            this.deps.publish(mapped)
          }
          if (event.channel === 'lark')
            void this.deps.onRefreshTray?.(rt).catch(() => {})
          return
        }
        if (event.type === 'channel_history_changed') {
          const emit = () =>
            this.deps.publish(
              runtimeEvents.mapChannelHistoryChangedEvent(event),
            )
          if (event.sessionId)
            void dispatcher.enqueueTask(event.sessionId, async () => emit())
          else emit()
        }
      }),
    )

    if (this.deps.onVelaStreamDelta) {
      const forwardDelta = this.deps.onVelaStreamDelta
      subs.push(
        rt.events.subscribeDeltas((delta) => {
          if (!isCurrentRuntime()) return
          forwardDelta(delta)
        }),
      )
    }

    return () => {
      if (this.activeDispatcher === dispatcher) {
        this.activeDispatcher = undefined
        this.activeDispatcherRt = undefined
      }
      dispatcher.dispose()
      for (const unsub of subs.splice(0)) unsub()
    }
  }

  executeRequest = async (
    rt: VelaRuntime,
    request: Request,
    options?: { onSettingsRead?: () => void },
  ): Promise<unknown> => {
    const result = await this.dispatchRequest(rt, request, options)
    this.ownershipCache.afterRequest(request, result)
    return result
  }

  private publishLocalReset(): void {
    this.deps.publish({
      type: 'channel',
      channel: 'local',
      value: { type: 'channel_status', connected: true, reset: true },
    })
  }

  private dispatchRequest = async (
    rt: VelaRuntime,
    request: Request,
    options?: { onSettingsRead?: () => void },
  ): Promise<unknown> => {
    const { deps, clientIdTracker, ownershipCache, pinnedWorkspaces } = this
    const { userDataDir } = deps
    const isCurrent = () => !deps.isDisposed() && deps.getRuntime() === rt
    const larkEnabled = () => stream.isLarkChannelEnabled(rt)
    const seq = this.liveSeq()

    switch (request.method) {
      case 'channels':
        return maintenance.listAvailableChannels(rt, larkEnabled)
      case 'settings':
        options?.onSettingsRead?.()
        return this.withPreferences(await rt.settings.get())
      case 'saveModel':
        return this.withPreferences(await rt.settings.saveModel(request.input))
      case 'saveLark': {
        if (
          ('enabled' in request.input && request.input.enabled === false) ||
          (!('enabled' in request.input) && !('removeChat' in request.input))
        ) {
          this.pendingLarkDiscovery = undefined
        }
        return this.withPreferences(await rt.settings.saveLark(request.input))
      }
      case 'savePreferences': {
        const saved = await maintenance.saveValidatedPreferences(
          rt,
          userDataDir,
          request.input,
        )
        this.syncPinned(saved.pinnedWorkspaces)
        deps.onPreferencesSaved(saved)
        return this.withPreferences(await rt.settings.get())
      }
      case 'pinWorkspace': {
        const { cwd, preferences } = pinWorkspacePreference(
          request.cwd,
          userDataDir,
        )
        this.syncPinned(preferences.pinnedWorkspaces)
        return { cwd, settings: this.withPreferences(await rt.settings.get()) }
      }
      case 'discoverLarkGroup': {
        const found = await rt.settings.discoverLarkGroup()
        this.pendingLarkDiscovery = found
        return found
      }
      case 'confirmLarkGroup': {
        const chatId = this.pendingLarkDiscovery?.chatId
        if (!chatId) throw new Error('No pending group approval.')
        this.pendingLarkDiscovery = undefined
        await rt.settings.confirmLarkGroup(chatId)
        return
      }
      case 'cancelLarkSetup':
        this.pendingLarkDiscovery = undefined
        return rt.settings.cancelLarkSetup()
      case 'sessions':
        return listing.listDesktopSessions(
          rt,
          request.channel,
          request.chatId,
          pinnedWorkspaces,
          seq,
        )
      case 'createSession': {
        const wsDefaults = request.input.projectId
          ? {}
          : await owner.resolveSessionEngineDefaults(
              rt,
              userDataDir,
              request.input.cwd,
              request.input.environment,
            )
        return bridge.createDesktopSession(rt, request.input, wsDefaults)
      }
      case 'renameSession':
        return bridge.renameDesktopSession(rt, request.input, seq)
      case 'setSessionArchived':
        return bridge.setDesktopSessionArchived(rt, request.input, seq)
      case 'ensureProjectHub':
        return bridge.ensureLocalProjectHub(rt, request.input)
      case 'deleteSession': {
        const deleted = await bridge.deleteDesktopSession(rt, request.input)
        if (deleted) {
          this.activeDispatcher?.invalidateSession(
            request.input.sessionId,
            'deleted',
          )
          deps.onEvictNotificationSession?.(request.input.sessionId)
          sessionHistory.evictSessionEventHistory(rt, request.input.sessionId)
          this.publishLocalReset()
        }
        return deleted
      }
      case 'connection':
        return maintenance.readConnectionState(
          rt,
          request.channel,
          deps.isDisconnected(),
        )
      case 'submit': {
        const driver = await maintenance.resolveSubmitDefaultDriver(
          rt,
          userDataDir,
          request,
        )
        return bridge.submitDesktopMessage(
          rt,
          await larkEnabled(),
          clientIdTracker,
          request,
          driver,
        )
      }
      case 'stop':
        return bridge.stopDesktopTarget(rt, request)
      case 'projects': {
        const projects: Project[] = await listing.listDesktopProjects(rt)
        this.cachedLocalProjectRoots =
          maintenance.localProjectRootsFrom(projects)
        return projects
      }
      case 'openProject':
        return bridge.openLocalDesktopProject(
          rt,
          request.input,
          !request.input.environment || request.input.environment === 'local'
            ? await resolveGlobalDefaultDriver(rt, userDataDir)
            : undefined,
        )
      case 'removeProject': {
        const removed = await bridge.removeDesktopProject(rt, request.input)
        if (removed) {
          this.cachedLocalProjectRoots = []
          sessionHistory.evictSessionEventHistory(rt)
          this.publishLocalReset()
        }
        return removed
      }
      case 'readImage':
        return deps.readImage(rt, request.input, pinnedWorkspaces, isCurrent)
      case 'workspaceActivity':
        return workspaceActivity(rt, request.input, pinnedWorkspaces)
      case 'searchMessages':
      case 'openMessage':
        return desktopMessageSearch(rt, request, pinnedWorkspaces)
      case 'messages': {
        if (this.activeDispatcher && this.activeDispatcherRt === rt) {
          await this.activeDispatcher.settle(request.input.sessionId)
        }
        return bridge.fetchDesktopMessages(rt, request.input, clientIdTracker)
      }
      case 'openLarkChat':
        return maintenance.openEnabledLarkChat(
          rt,
          request.chatId,
          larkEnabled,
          deps.openExternalUrl,
        )
      case 'trayState':
        return listing.fetchDesktopTraySnapshot(rt, pinnedWorkspaces, seq)
      case 'listRoutines':
      case 'createRoutine':
      case 'editRoutine':
      case 'cancelRoutine':
        return handleDesktopRoutineRequest(rt, undefined, request)
      default:
        {
          const mainResult = deps.handleMainSessionRequest?.(
            rt,
            request,
            (sid) => {
              this.activeDispatcher?.invalidateSession(sid)
              ownershipCache.invalidate(sid)
            },
          )
          if (mainResult !== undefined) return mainResult
        }
        if (owner.isOwnerRequestMethod(request.method)) {
          const result = await owner.handleDesktopOwnerRequest(
            rt,
            userDataDir,
            request as owner.OwnerRequest,
            deps.revealFile,
            undefined,
            deps.getExtraOpenFolderRoots?.(),
          )
          if (maintenance.invalidatesLocalProjectCache(request)) {
            this.cachedLocalProjectRoots = []
          }
          return result
        }
        throw new Error('Unknown desktop request')
    }
  }

  fetchSessionMessages = (
    input: Parameters<typeof listing.fetchLocalVelaSessionMessages>[1],
  ) =>
    listing.fetchLocalVelaSessionMessages(
      this.deps.getRuntime(),
      input,
      this.clientIdTracker,
    )

  fetchSessionTitle = (sessionId: string) =>
    listing.fetchDesktopSessionTitle(this.deps.getRuntime(), sessionId)

  resolveSessionWorkspaceCwd = (sessionId: string) =>
    listing.resolveLocalSessionWorkspaceCwd(this.deps.getRuntime(), sessionId)

  listVelaCandidates = (cwd: string, limit: number) =>
    listing.listLocalVelaCandidates(this.deps.getRuntime(), cwd, limit)

  readonly submitSessionWake: listing.SubmitSessionWakeFn =
    listing.createLocalSessionWakeSubmitter(
      () => (this.deps.isDisconnected() ? undefined : this.deps.getRuntime()),
      this.clientIdTracker,
    )

  readonly herdrVela = listing.createDesktopHerdrVelaHelpers(() =>
    this.deps.getRuntime(),
  )

  drain = (): Promise<void> => this.eventCatchUp.drain()
}

function createPassiveVelaSessionHost(
  options: PassiveVelaSessionHostOptions,
): PassiveVelaSessionHost {
  const connect = options.connectFn ?? connectRuntime
  const probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
  const retryIntervalMs = options.retryIntervalMs ?? DEFAULT_RETRY_INTERVAL_MS

  let current: VelaRuntime | null = null
  let unsubs: Array<() => void> = []
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let connecting: Promise<void> | undefined
  let disposed = false

  const clearRetry = () => {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer)
      retryTimer = undefined
    }
  }
  const detachCurrent = () => {
    for (const unsub of unsubs.splice(0)) {
      try {
        unsub()
      } catch {}
    }
    current = null
  }
  const scheduleRetry = () => {
    if (
      disposed ||
      current !== null ||
      retryTimer !== undefined ||
      retryIntervalMs <= 0
    )
      return
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      if (!disposed && current === null) void tryConnect()
    }, retryIntervalMs)
    retryTimer.unref?.()
  }
  const tryConnect = (): Promise<void> => {
    if (disposed || current !== null) return Promise.resolve()
    connecting ??= (async () => {
      clearRetry()
      let candidate: VelaRuntime | undefined
      try {
        candidate = await connect({
          autoStart: false,
          agentDir: options.agentDir,
          socketPath: options.socketPath,
          hostEnv: options.hostEnv ?? process.env,
          timeoutMs: probeTimeoutMs,
          onDisconnect: () => {
            if (current !== candidate) return
            detachCurrent()
            scheduleRetry()
          },
        })
        await candidate.ready()
        if (disposed) {
          await candidate.dispose().catch(() => {})
          return
        }
        current = candidate
        const rt = candidate
        const isLive = () => !disposed && current === rt
        unsubs = [
          rt.events.subscribe((event) => {
            if (isLive() && runtimeEvents.isStandaloneVelaChangeEvent(event)) {
              options.onSessionChanged?.(event.sessionId)
            }
          }),
          rt.events.subscribeDeltas((delta) => {
            if (isLive()) options.onStreamDelta?.(delta)
          }),
        ]
      } catch {
        if (candidate) await candidate.dispose().catch(() => {})
        scheduleRetry()
      }
    })().finally(() => {
      connecting = undefined
    })
    return connecting
  }

  return {
    start: () => tryConnect(),
    isConnected: () => !disposed && current !== null,
    get agentDir(): string | undefined {
      return current?.agentDir ?? options.agentDir
    },
    async fetchVelaMessages(input) {
      if (!current) throw new Error('Local Vela daemon is not running')
      return listing.fetchLocalVelaSessionMessages(
        current,
        input,
        EMPTY_CLIENT_IDS,
      )
    },
    fetchVelaSessionTitle: (sessionId) =>
      current
        ? listing
            .fetchDesktopSessionTitle(current, sessionId)
            .catch(() => undefined)
        : Promise.resolve(undefined),
    listVelaCandidates: (cwd, limit) =>
      current
        ? listing.listLocalVelaCandidates(current, cwd, limit).catch(() => [])
        : Promise.resolve([]),
    listLocalVelaModels: () =>
      current
        ? listing.listLocalVelaModels(current).catch(() => [])
        : Promise.resolve([]),
    deleteLocalVelaSideSession: (id, parentSessionId) =>
      current
        ? listing
            .deleteLocalVelaSideSession(current, id, parentSessionId)
            .catch(() => false)
        : Promise.resolve(false),
    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      clearRetry()
      const rt = current
      detachCurrent()
      if (rt) await rt.dispose().catch(() => {})
    },
  }
}
