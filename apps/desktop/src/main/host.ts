import type {
  RuntimeSettingsState,
  StreamDeltaEvent,
  VelaRuntime,
} from '@glows777/vela'
import {
  BrowserWindow,
  clipboard,
  ipcMain,
  shell,
  type WebContents,
} from 'electron'
import {
  type DesktopPreferences,
  EVENT,
  type Event,
  type NotificationStyle,
  REQUEST,
  type Request,
  type SettingsState,
  type ThemeAppearance,
} from '../shared/bridge.ts'
import { getAppInfo, openExternalHttpUrl } from './app-identity.ts'
import { pickNativeDialogPaths, showNativeContextMenu } from './context-menu.ts'
import * as maintenance from './desktop-maintenance.ts'
import { resolveGlobalDefaultDriver } from './engine-selection.ts'
import { createReconnectableEventCatchUp } from './event-catchup.ts'
import { loadExternalImage } from './external-images.ts'
import * as hydrated from './hydrated-senders.ts'
import { readImage } from './image-thumbnails.ts'
import * as mainSession from './main-session-request.ts'
import { desktopMessageSearch, workspaceActivity } from './message-search.ts'
import type { DesktopAlertPresenter } from './notification-hud.ts'
import { filterMainWindows } from './notification-hud-model.ts'
import { createDesktopNotificationController } from './notifications.ts'
import { createSessionOwnershipCache } from './ownership-cache.ts'
import { loadPreferences, pinWorkspacePreference } from './preferences.ts'
import * as attachments from './runtime-attachments.ts'
import * as bridge from './runtime-bridge.ts'
import * as runtimeConn from './runtime-connection.ts'
import * as runtimeEvents from './runtime-events.ts'
import { localCommitMetadata } from './runtime-history.ts'
import * as listing from './runtime-listing.ts'
import * as owner from './runtime-owner.ts'
import * as reveal from './runtime-reveal.ts'
import { handleDesktopRoutineRequest } from './runtime-routines.ts'
import * as sessionHistory from './runtime-session-history.ts'
import * as stream from './runtime-stream.ts'
import * as streamDispatch from './runtime-stream-dispatcher.ts'
import { handleTerminal } from './terminal-request.ts'
import * as tray from './tray-host.ts'
import { applyWindowTheme } from './window-material.ts'

export interface DesktopHostController {
  readonly userDataDir: string
  readonly agentDir: string
  isDaemonConnected(): boolean
  initialTheme(): ThemeAppearance
  notifyWindowVisibilityChanged(): void
  fetchSessionMessages(
    input: Parameters<typeof listing.fetchLocalVelaSessionMessages>[1],
  ): ReturnType<typeof listing.fetchLocalVelaSessionMessages>
  fetchSessionTitle(sessionId: string): Promise<string | undefined>
  resolveSessionWorkspaceCwd(sessionId: string): Promise<string>
  listVelaCandidates(
    cwd: string,
    limit: number,
  ): ReturnType<typeof listing.listLocalVelaCandidates>
  submitSessionWake: listing.SubmitSessionWakeFn
  readonly herdrVela: ReturnType<typeof listing.createDesktopHerdrVelaHelpers>
  dispose(): Promise<void>
  beforeQuit(): Promise<boolean>
}

export async function startHost(options?: {
  onShowWindow?: () => BrowserWindow | undefined
  onVelaSessionChanged?: (sessionId: string) => void
  onVelaStreamDelta?: (delta: StreamDeltaEvent) => void
  presentAlert?: DesktopAlertPresenter
  onPreferencesChanged?: (saved: DesktopPreferences) => void
  getHerdrLocalRoots?: () => readonly string[]
}): Promise<DesktopHostController> {
  const clientIdTracker = new bridge.DesktopClientIdTracker()
  const eventCatchUp = createReconnectableEventCatchUp()
  const liveSeq = () => eventCatchUp.liveSeq()
  const ownershipCache = createSessionOwnershipCache()
  const retryTimersBySession = new Map<string, ReturnType<typeof setTimeout>>()
  let activeDispatcher: streamDispatch.SessionStreamDispatcher | undefined
  let activeDispatcherRt: VelaRuntime | undefined
  const hydratedSenders = hydrated.createHydratedSenderTracker<WebContents>()
  let pendingLarkDiscovery: { chatId: string; name?: string } | undefined
  let trayHost: tray.DesktopTrayHost | undefined
  let disposed = false
  let cachedLocalProjectRoots: string[] = []

  const getMainWindows = () => filterMainWindows(BrowserWindow.getAllWindows())
  const publish = (event: Event) => {
    if (disposed) return
    for (const window of getMainWindows()) window.webContents.send(EVENT, event)
  }

  const isAnyWindowVisible = () => getMainWindows().some((w) => w.isVisible())
  const isAnyWindowFocused = () => getMainWindows().some((w) => w.isFocused())

  const { revealAndPublish, revealAndNavigate } = reveal.createDesktopReveal({
    isDisposed: () => disposed,
    publish,
    refreshTray: () => trayHost?.refreshMenu(),
    ...(options ? { options } : {}),
  })

  let notificationsMuted = false
  let notificationStyle: NotificationStyle = 'hud'
  const notificationsController = createDesktopNotificationController({
    onNavigateSession: revealAndNavigate,
    present: options?.presentAlert,
    getStyle: () => notificationStyle,
    getRuntime: () => (conn.disconnected ? undefined : conn.runtime()),
    isWindowFocused: isAnyWindowFocused,
    isMuted: () => notificationsMuted,
  })

  const clearTimersAndCache = () => {
    if (activeDispatcherRt)
      sessionHistory.evictSessionEventHistory(activeDispatcherRt)
    ownershipCache.clear()
    activeDispatcher?.dispose()
    activeDispatcher = undefined
    activeDispatcherRt = undefined
    hydratedSenders.reset()
    for (const timer of retryTimersBySession.values()) clearTimeout(timer)
    retryTimersBySession.clear()
    notificationsController.clearPreviews()
    cachedLocalProjectRoots = []
  }

  let hydrateRunningStreams = async (
    _rt: VelaRuntime,
    _targetSender?: WebContents,
    _targetToken?: number,
  ) => {}
  let refreshTray = async (_rt?: VelaRuntime) => {}
  let markTrayDisconnected = () => {}
  const conn = await runtimeConn.createManagedDaemonClient(
    publish,
    clearTimersAndCache,
    (nextRt) => {
      void hydrateRunningStreams(nextRt).catch(() => {})
      void refreshTray(nextRt).catch(() => {})
    },
    () => markTrayDisconnected(),
  )
  const userDataDir = runtimeConn.safeUserDataDir(conn.agentDir)
  const initialPrefs = loadPreferences(userDataDir)
  let pinnedWorkspaces = initialPrefs.pinnedWorkspaces ?? []
  let lastRuntimeSettings: RuntimeSettingsState | undefined
  notificationsMuted = initialPrefs.notificationsMuted === true
  notificationStyle = initialPrefs.notificationStyle ?? 'hud'
  const syncPinned = (next: readonly string[] | undefined) => {
    pinnedWorkspaces = ownershipCache.syncPinned(pinnedWorkspaces, next)
  }
  const applySavedPreferences = (saved: DesktopPreferences) => {
    syncPinned(saved.pinnedWorkspaces)
    notificationsMuted = saved.notificationsMuted === true
    notificationStyle = saved.notificationStyle ?? 'hud'
    applyWindowTheme(getMainWindows(), saved.theme, { appearance: saved })
    options?.onPreferencesChanged?.(saved)
  }
  const withPreferences = (state: RuntimeSettingsState): SettingsState => {
    lastRuntimeSettings = state
    return maintenance.applyDesktopPreferences(state, userDataDir, getAppInfo())
  }

  hydrateRunningStreams = async (
    rt: VelaRuntime,
    targetSender?: WebContents,
    targetToken?: number,
  ) => {
    if (
      disposed ||
      conn.runtime() !== rt ||
      activeDispatcherRt !== rt ||
      !activeDispatcher
    ) {
      return
    }
    const dispatcher = activeDispatcher
    const publishTo = targetSender
      ? hydrated.createTargetStreamPublisher<Event, WebContents>({
          channel: EVENT,
          targetSender,
          targetToken,
          isDisposed: () => disposed,
          isCurrent: hydratedSenders.isCurrent,
          getAllWindows: () => getMainWindows(),
        })
      : undefined
    const all = await rt.sessions
      .list({ includeArchived: false })
      .catch(() => [])
    const resumable = all.filter(
      (record) =>
        record.state === 'running' || record.state === 'waiting_human',
    )
    await Promise.all(
      resumable.map(async (record) => {
        if (disposed || conn.runtime() !== rt) return
        const target = await sessionHistory.resolveStreamHydrationTarget(
          rt,
          record,
        )
        if (!target || disposed || conn.runtime() !== rt) return
        const { runId, suspended } = target
        ownershipCache.invalidate(record.id)
        await dispatcher.hydrateSession(
          record.id,
          runId,
          () => rt.events.bufferedDeltas(record.id),
          publishTo,
          record.driver === 'codex' && runId
            ? () => sessionHistory.fetchActiveToolFinishes(rt, record, runId)
            : undefined,
          suspended ? { suspended: true } : undefined,
        )
      }),
    )
  }

  try {
    const bindSubscriptions = (rt: VelaRuntime): (() => void) => {
      activeDispatcher?.dispose()
      const dispatcher = streamDispatch.createSessionStreamDispatcher({
        isActive: () => !disposed && conn.runtime() === rt,
        ...ownershipCache.forRuntime(rt, () => pinnedWorkspaces),
        publish,
      })
      activeDispatcher = dispatcher
      activeDispatcherRt = rt

      const subs: (() => void)[] = []
      subs.push(
        eventCatchUp.bind(
          rt,
          (event, deliveryMeta) =>
            dispatcher.enqueueDurable(event.sessionId, event.seq, async () => {
              if (disposed || conn.runtime() !== rt) return
              sessionHistory.observeSessionHistoryEvent(rt, event)
              notificationsController.observeEvent(event)
              ownershipCache.onRuntimeEvent(event)
              if (runtimeEvents.isStandaloneVelaChangeEvent(event)) {
                options?.onVelaSessionChanged?.(event.sessionId)
              }
              if (event.type === 'session_reset') {
                sessionHistory.evictSessionEventHistory(rt, event.sessionId)
                dispatcher.invalidateSession(event.sessionId)
              } else if (
                event.type === 'thread_updated' &&
                event.reason === 'deleted'
              ) {
                sessionHistory.evictSessionEventHistory(
                  rt,
                  event.threadSessionId,
                )
              } else if (
                event.type === 'run_finished' &&
                event.status !== 'waiting_human'
              ) {
                clientIdTracker.onRunFinished(event.runId)
              }
              const throughSeq = deliveryMeta.replayed ? undefined : event.seq
              const info = await listing.buildDesktopSession(
                event.sessionId,
                undefined,
                rt,
                throughSeq,
                pinnedWorkspaces,
              )
              if (!info || disposed || conn.runtime() !== rt) return
              if (
                info.channel === 'lark' &&
                !(await stream.isLarkChannelEnabled(rt))
              ) {
                return
              }
              if (event.type === 'run_started' && info.channel === 'local') {
                clientIdTracker.onRunStarted(event.runId, event.inboxEventIds)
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
                        pinnedWorkspaces,
                      )
                if (disposed || conn.runtime() !== rt) return
                const mapped = runtimeEvents.mapThreadUpdatedEvent(
                  event,
                  info.chatId,
                  threadInfo?.session,
                )
                if (mapped) publish(mapped)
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
                  if (!disposed && conn.runtime() === rt) {
                    publish(runtimeEvents.buildMessageProvenanceError(cause))
                  }
                  throw cause
                }
              }
              if (disposed || conn.runtime() !== rt) return
              runtimeEvents.publishDesktopRuntimeEvent({
                event,
                info,
                clientIdTracker,
                retryTimersBySession,
                persistedMeta,
                isDisposed: () => disposed,
                // Use the ingress cursor so later steps keep their own deltas.
                commitDeltaSeq: dispatcher.commitBoundary(
                  event.sessionId,
                  event.seq,
                ),
                replayed: deliveryMeta.replayed,
                publish,
              })
              if (stream.isStreamStepCommit(event)) {
                // Only now is the commit on the page: hydration may discard snapshots it covers.
                dispatcher.noteCommitDelivered(
                  event.sessionId,
                  event.runId,
                  event.seq,
                )
              }
              notificationsController.notifyRuntimeEvent({
                event,
                session: info.session,
                windowFocused: isAnyWindowFocused(),
                replayed: deliveryMeta.replayed,
              })
              if (runtimeEvents.shouldRefreshTrayForEvent(event)) {
                void refreshTray(rt).catch(() => {})
              }
            }),
          () => !disposed && conn.runtime() === rt,
          {
            onIngress: (event) => {
              if (stream.isStreamStepCommit(event)) {
                dispatcher.noteCommitIngress(
                  event.sessionId,
                  event.runId,
                  event.seq,
                  event.message.role === 'assistant'
                    ? event.messageId
                    : undefined,
                )
              }
              dispatcher.reserveDurable(event.sessionId, event.seq)
            },
            onSkipped: (event) =>
              dispatcher.releaseDurable(event.sessionId, event.seq),
            onResetBarriers: () => dispatcher.clearBarriers(),
            onDropped: (event, error) => {
              const notice = runtimeEvents.logAndBuildDroppedEventError(
                event,
                error,
              )
              if (!disposed && conn.runtime() === rt) publish(notice)
            },
          },
        ),
      )

      subs.push(
        rt.channels.subscribe((event) => {
          if (event.type === 'channel_status') {
            ownershipCache.clear()
            for (const mapped of runtimeEvents.mapChannelStatusEvents(event))
              publish(mapped)
            if (event.channel === 'lark') {
              void refreshTray(rt).catch(() => {})
            }
            return
          }
          if (event.type === 'channel_history_changed') {
            const emit = () =>
              publish(runtimeEvents.mapChannelHistoryChangedEvent(event))
            // Keep session-scoped refreshes behind queued commit frames on the dispatcher tail.
            if (event.sessionId) {
              void dispatcher.enqueueTask(event.sessionId, async () => emit())
            } else {
              emit()
            }
          }
        }),
      )

      subs.push(
        rt.events.subscribeDeltas((delta) => {
          if (disposed || conn.runtime() !== rt) return
          options?.onVelaStreamDelta?.(delta)
          dispatcher.enqueueDelta(delta)
        }),
      )

      return () => {
        if (activeDispatcher === dispatcher) {
          activeDispatcher = undefined
          activeDispatcherRt = undefined
        }
        dispatcher.dispose()
        for (const unsub of subs.splice(0)) unsub()
      }
    }

    conn.setSubscriptionBinder(bindSubscriptions)

    trayHost = await tray.startDesktopTrayHost({
      getRuntime: () => conn.runtime(),
      getPinnedWorkspaces: () => pinnedWorkspaces,
      getLiveSeq: liveSeq,
      onLarkSaved: () => ownershipCache.clear(),
      isDisposed: () => disposed,
      isDisconnected: () => conn.disconnected,
      isWindowVisible: isAnyWindowVisible,
      withPreferences,
      publish,
      revealAndPublish,
      revealAndNavigate,
    })
    refreshTray = (targetRt) => trayHost!.refresh(targetRt)
    markTrayDisconnected = () => trayHost?.markDisconnected()

    const executeRequest = async (
      rt: VelaRuntime,
      request: Request,
      sender?: WebContents,
    ) => {
      const current = () => !disposed && conn.runtime() === rt
      switch (request.method) {
        case 'channels':
          return maintenance.listAvailableChannels(rt, () =>
            stream.isLarkChannelEnabled(rt),
          )
        case 'settings': {
          const token = hydratedSenders.capture(sender)
          const state = withPreferences(await rt.settings.get())
          if (sender && hydratedSenders.claim(sender, token)) {
            void hydrateRunningStreams(rt, sender, token).catch(() => {})
          }
          return state
        }
        case 'saveModel':
          return withPreferences(await rt.settings.saveModel(request.input))
        case 'saveLark': {
          if (
            ('enabled' in request.input && request.input.enabled === false) ||
            (!('enabled' in request.input) && !('removeChat' in request.input))
          ) {
            pendingLarkDiscovery = undefined
          }
          return withPreferences(await rt.settings.saveLark(request.input))
        }
        case 'savePreferences': {
          applySavedPreferences(
            await maintenance.saveValidatedPreferences(
              rt,
              userDataDir,
              request.input,
            ),
          )
          return withPreferences(await rt.settings.get())
        }
        case 'pinWorkspace': {
          const { cwd, preferences } = pinWorkspacePreference(
            request.cwd,
            userDataDir,
          )
          syncPinned(preferences.pinnedWorkspaces)
          return { cwd, settings: withPreferences(await rt.settings.get()) }
        }
        case 'discoverLarkGroup': {
          const found = await rt.settings.discoverLarkGroup()
          pendingLarkDiscovery = found
          return found
        }
        case 'confirmLarkGroup': {
          if (!pendingLarkDiscovery?.chatId) {
            throw new Error('No pending group approval.')
          }
          const chatId = pendingLarkDiscovery.chatId
          pendingLarkDiscovery = undefined
          await rt.settings.confirmLarkGroup(chatId)
          return
        }
        case 'cancelLarkSetup':
          pendingLarkDiscovery = undefined
          return rt.settings.cancelLarkSetup()
        case 'sessions':
          return listing.listDesktopSessions(
            rt,
            request.channel,
            request.chatId,
            pinnedWorkspaces,
            liveSeq(),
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
          return bridge.renameDesktopSession(rt, request.input, liveSeq())
        case 'setSessionArchived':
          return bridge.setDesktopSessionArchived(rt, request.input, liveSeq())
        case 'ensureProjectHub':
          return bridge.ensureLocalProjectHub(rt, request.input)
        case 'deleteSession': {
          const deleted = await bridge.deleteDesktopSession(rt, request.input)
          if (deleted) {
            const { sessionId } = request.input
            activeDispatcher?.invalidateSession(sessionId, 'deleted')
            notificationsController.evictSession(sessionId)
            sessionHistory.evictSessionEventHistory(rt, sessionId)
            publish({
              type: 'channel',
              channel: 'local',
              value: { type: 'channel_status', connected: true, reset: true },
            })
          }
          return deleted
        }
        case 'connection':
          return maintenance.readConnectionState(
            rt,
            request.channel,
            conn.disconnected,
          )
        case 'submit': {
          const driver = await maintenance.resolveSubmitDefaultDriver(
            rt,
            userDataDir,
            request,
          )
          return bridge.submitDesktopMessage(
            rt,
            await stream.isLarkChannelEnabled(rt),
            clientIdTracker,
            request,
            driver,
          )
        }
        case 'stop':
          return bridge.stopDesktopTarget(rt, request)
        case 'projects': {
          const projects = await listing.listDesktopProjects(rt)
          cachedLocalProjectRoots = maintenance.localProjectRootsFrom(projects)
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
            cachedLocalProjectRoots = []
            sessionHistory.evictSessionEventHistory(rt)
            publish({
              type: 'channel',
              channel: 'local',
              value: { type: 'channel_status', connected: true, reset: true },
            })
          }
          return removed
        }
        case 'readImage':
          return readImage(rt, request.input, pinnedWorkspaces, current)
        case 'workspaceActivity':
          return workspaceActivity(rt, request.input, pinnedWorkspaces)
        case 'searchMessages':
        case 'openMessage':
          return desktopMessageSearch(rt, request, pinnedWorkspaces)
        case 'messages': {
          // Let commits and history notifications already queued for this session publish first,
          // so a read cannot return the row before the commit frame that ordered it.
          if (activeDispatcher && activeDispatcherRt === rt) {
            await activeDispatcher.settle(request.input.sessionId)
          }
          return bridge.fetchDesktopMessages(rt, request.input, clientIdTracker)
        }
        case 'openLarkChat':
          return maintenance.openEnabledLarkChat(
            rt,
            request.chatId,
            () => stream.isLarkChannelEnabled(rt),
            (url) => shell.openExternal(url),
          )
        case 'trayState':
          return listing.fetchDesktopTraySnapshot(
            rt,
            pinnedWorkspaces,
            liveSeq(),
          )
        case 'listRoutines':
        case 'createRoutine':
        case 'editRoutine':
        case 'cancelRoutine':
          return handleDesktopRoutineRequest(rt, undefined, request)
        default:
          if (mainSession.isMainSessionRequest(request))
            return mainSession.dispatch(rt, request, (sid) => {
              activeDispatcher?.invalidateSession(sid)
              ownershipCache.invalidate(sid)
            })
          if (owner.isOwnerRequestMethod(request.method)) {
            const result = await owner.handleDesktopOwnerRequest(
              rt,
              userDataDir,
              request as owner.OwnerRequest,
              (p) => shell.showItemInFolder(p),
              undefined,
              options?.getHerdrLocalRoots?.(),
            )
            if (maintenance.invalidatesLocalProjectCache(request))
              cachedLocalProjectRoots = []
            return result
          }
          throw new Error('Unknown desktop request')
      }
    }

    const executeAndRefreshTray = async (
      rt: VelaRuntime,
      request: Request,
      sender?: WebContents,
    ) => {
      const result = await executeRequest(rt, request, sender)
      ownershipCache.afterRequest(request, result)
      if (
        tray.TRAY_REFRESH_METHODS.has(request.method) ||
        (request.method === 'savePreferences' &&
          request.input.pinnedWorkspaces !== undefined)
      ) {
        void refreshTray(rt).catch(() => {})
      }
      return result
    }

    const handle = async (request: Request, sender?: WebContents) => {
      if (request.method === 'terminal') return handleTerminal(request.action)
      if (request.method === 'loadExternalImage')
        return loadExternalImage(request.url)
      if (request.method === 'showContextMenu') {
        return showNativeContextMenu(sender, request.items)
      }
      if (request.method === 'restartDaemon')
        return conn.restart().then(() => {})
      const local = await maintenance.tryHandleLocalRequest(request, {
        disconnected: conn.disconnected,
        agentDir: conn.agentDir,
        userDataDir,
        appInfo: getAppInfo(),
        lastRuntimeSettings,
        cachedLocalProjectRoots,
        extraOpenFolderRoots: options?.getHerdrLocalRoots?.(),
        copyText: (text) => clipboard.writeText(text),
        openExternalUrl: openExternalHttpUrl,
        chooseFolder: () =>
          pickNativeDialogPaths(['openDirectory']).then((p) => p[0]),
        chooseFiles: () =>
          pickNativeDialogPaths(['openFile', 'multiSelections']).then(
            attachments.pickAttachments,
          ),
        revealFile: (resolvedPath) => shell.showItemInFolder(resolvedPath),
        onPreferencesSaved: applySavedPreferences,
        onActiveSessionsChanged: (sessionIds) =>
          notificationsController.setActiveSessions(sessionIds),
      })
      if (local.handled) return local.value
      const mutating = runtimeConn.MUTATING_REQUEST_METHODS.has(request.method)
      if (conn.disconnected) {
        if (mutating) {
          void conn.reconnect().catch(() => {})
          throw new Error(
            'Background service disconnected and is reconnecting. Please try again.',
          )
        }
        await conn.reconnect()
      }

      try {
        return await executeAndRefreshTray(conn.runtime(), request, sender)
      } catch (error) {
        if (!runtimeConn.isDisconnectError(error) || disposed) throw error
        if (mutating) {
          void conn.reconnect({ force: true }).catch(() => {})
          throw error
        }
        const recovered = await conn.reconnect({ force: true })
        return executeAndRefreshTray(recovered, request, sender)
      }
    }

    ipcMain.handle(REQUEST, (event, request: Request) => {
      if (!reveal.isAuthorizedMainWindowEvent(event)) {
        throw new Error('Rejected desktop IPC request from unauthorized frame')
      }
      return handle(request, event.sender)
    })

    const cleanupHostResources = async () => {
      disposed = true
      trayHost?.dispose()
      notificationsController.dispose()
      ipcMain.removeHandler(REQUEST)
      hydratedSenders.dispose()
      clearTimersAndCache()
      attachments.clearApprovedAttachmentPaths()
      await eventCatchUp.drain().catch(() => {})
    }

    const dispose = async () => {
      if (disposed) return
      await cleanupHostResources()
      await conn.dispose()
    }

    const beforeQuit = async (): Promise<boolean> => {
      const prefs = loadPreferences(userDataDir)
      const quitOk = await conn.confirmAndStopBeforeQuit(prefs.stopDaemonOnQuit)
      if (quitOk) await cleanupHostResources()
      return quitOk
    }

    return {
      agentDir: conn.agentDir,
      userDataDir,
      isDaemonConnected: () => !disposed && !conn.disconnected,
      initialTheme: () => loadPreferences(userDataDir),
      notifyWindowVisibilityChanged: () => {
        if (!isAnyWindowVisible()) {
          notificationsController.setActiveSessions([])
        }
        trayHost?.refreshMenu()
      },
      fetchSessionMessages: (input) =>
        listing.fetchLocalVelaSessionMessages(
          conn.runtime(),
          input,
          clientIdTracker,
        ),
      fetchSessionTitle: (sessionId) =>
        listing.fetchDesktopSessionTitle(conn.runtime(), sessionId),
      resolveSessionWorkspaceCwd: (sessionId) =>
        listing.resolveLocalSessionWorkspaceCwd(conn.runtime(), sessionId),
      listVelaCandidates: (cwd, limit) =>
        listing.listLocalVelaCandidates(conn.runtime(), cwd, limit),
      submitSessionWake: listing.createLocalSessionWakeSubmitter(
        () => (conn.disconnected ? undefined : conn.runtime()),
        clientIdTracker,
      ),
      herdrVela: listing.createDesktopHerdrVelaHelpers(() => conn.runtime()),
      dispose,
      beforeQuit,
    }
  } catch (error) {
    trayHost?.dispose()
    ipcMain.removeHandler(REQUEST)
    clearTimersAndCache()
    notificationsController.dispose()
    await conn.dispose()
    throw error
  }
}
