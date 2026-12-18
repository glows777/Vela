import type { RuntimeSettingsState, VelaRuntime } from '@glows777/vela'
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
import {
  createHydratedSenderTracker,
  createTargetStreamPublisher,
} from './hydrated-senders.ts'
import { readImage } from './image-thumbnails.ts'
import * as mainSession from './main-session-request.ts'
import { desktopMessageSearch, workspaceActivity } from './message-search.ts'
import { createDesktopNotificationController } from './notifications.ts'
import { createSessionOwnershipCache } from './ownership-cache.ts'
import { loadPreferences, pinWorkspacePreference } from './preferences.ts'
import * as attachments from './runtime-attachments.ts'
import {
  createDesktopSession,
  DesktopClientIdTracker,
  deleteDesktopSession,
  ensureLocalProjectHub,
  fetchDesktopMessages,
  openLocalDesktopProject,
  removeDesktopProject,
  renameDesktopSession,
  setDesktopSessionArchived,
  stopDesktopTarget,
  submitDesktopMessage,
} from './runtime-bridge.ts'
import {
  createManagedDaemonClient,
  isDisconnectError,
  MUTATING_REQUEST_METHODS,
  safeUserDataDir,
} from './runtime-connection.ts'
import {
  logAndBuildDroppedEventError,
  mapChannelHistoryChangedEvent,
  mapChannelStatusEvents,
  mapThreadUpdatedEvent,
  publishDesktopRuntimeEvent,
} from './runtime-events.ts'
import { localCommitMetadata } from './runtime-history.ts'
import {
  buildDesktopSession,
  fetchDesktopSessionTitle,
  fetchDesktopTraySnapshot,
  listDesktopProjects,
  listDesktopSessions,
} from './runtime-listing.ts'
import {
  handleDesktopOwnerRequest,
  isOwnerRequestMethod,
  type OwnerRequest,
  resolveSessionEngineDefaults,
} from './runtime-owner.ts'
import { createDesktopReveal } from './runtime-reveal.ts'
import { handleDesktopRoutineRequest } from './runtime-routines.ts'
import {
  evictSessionEventHistory,
  fetchActiveToolFinishes,
  observeSessionHistoryEvent,
  resolveStreamHydrationTarget,
} from './runtime-session-history.ts'
import {
  isLarkChannelEnabled as isLarkEnabled,
  isStreamStepCommit,
} from './runtime-stream.ts'
import {
  createSessionStreamDispatcher,
  type SessionStreamDispatcher,
} from './runtime-stream-dispatcher.ts'
import { handleTerminal } from './terminal-request.ts'
import {
  type DesktopTrayHost,
  startDesktopTrayHost,
  TRAY_REFRESH_METHODS,
} from './tray-host.ts'
import { applyWindowTheme } from './window-material.ts'

export interface DesktopHostController {
  readonly userDataDir: string
  readonly agentDir: string
  initialTheme(): ThemeAppearance
  notifyWindowVisibilityChanged(): void
  fetchSessionMessages(
    input: Parameters<typeof fetchDesktopMessages>[1],
  ): ReturnType<typeof fetchDesktopMessages>
  fetchSessionTitle(sessionId: string): Promise<string | undefined>
  dispose(): Promise<void>
  beforeQuit(): Promise<boolean>
}

export async function startHost(options?: {
  onShowWindow?: () => BrowserWindow | undefined
}): Promise<DesktopHostController> {
  const clientIdTracker = new DesktopClientIdTracker()
  const eventCatchUp = createReconnectableEventCatchUp()
  const liveSeq = () => eventCatchUp.liveSeq()
  const ownershipCache = createSessionOwnershipCache()
  const retryTimersBySession = new Map<string, ReturnType<typeof setTimeout>>()
  let activeDispatcher: SessionStreamDispatcher | undefined
  let activeDispatcherRt: VelaRuntime | undefined
  const hydratedSenders = createHydratedSenderTracker<WebContents>()
  let pendingLarkDiscovery: { chatId: string; name?: string } | undefined
  let trayHost: DesktopTrayHost | undefined
  let disposed = false
  let cachedLocalProjectRoots: string[] = []

  const publish = (event: Event) => {
    if (disposed) return
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send(EVENT, event)
    }
  }

  const isAnyWindowVisible = () =>
    BrowserWindow.getAllWindows().some((w) => !w.isDestroyed() && w.isVisible())
  const isAnyWindowFocused = () =>
    BrowserWindow.getAllWindows().some((w) => !w.isDestroyed() && w.isFocused())

  const { revealAndPublish, revealAndNavigate } = createDesktopReveal({
    isDisposed: () => disposed,
    publish,
    refreshTray: () => trayHost?.refreshMenu(),
    ...(options ? { options } : {}),
  })

  let notificationsMuted = false
  const notificationsController = createDesktopNotificationController({
    onNavigateSession: (sessionId, channel) => {
      revealAndNavigate(sessionId, channel)
    },
    isMuted: () => notificationsMuted,
  })

  const clearTimersAndCache = () => {
    if (activeDispatcherRt) evictSessionEventHistory(activeDispatcherRt)
    ownershipCache.clear()
    activeDispatcher?.dispose()
    activeDispatcher = undefined
    activeDispatcherRt = undefined
    hydratedSenders.reset()
    for (const timer of retryTimersBySession.values()) {
      clearTimeout(timer)
    }
    retryTimersBySession.clear()
    cachedLocalProjectRoots = []
  }

  let hydrateRunningStreams = async (
    _rt: VelaRuntime,
    _targetSender?: WebContents,
    _targetToken?: number,
  ) => {}
  let refreshTray = async (_rt?: VelaRuntime) => {}
  let markTrayDisconnected = () => {}
  const conn = await createManagedDaemonClient(
    publish,
    clearTimersAndCache,
    (nextRt) => {
      void hydrateRunningStreams(nextRt).catch(() => {})
      void refreshTray(nextRt).catch(() => {})
    },
    () => markTrayDisconnected(),
  )
  const userDataDir = safeUserDataDir(conn.agentDir)
  const initialPrefs = loadPreferences(userDataDir)
  let pinnedWorkspaces = initialPrefs.pinnedWorkspaces ?? []
  let lastRuntimeSettings: RuntimeSettingsState | undefined
  notificationsMuted = initialPrefs.notificationsMuted === true
  const syncPinned = (next: readonly string[] | undefined) => {
    pinnedWorkspaces = ownershipCache.syncPinned(pinnedWorkspaces, next)
  }
  const applySavedPreferences = (saved: DesktopPreferences) => {
    syncPinned(saved.pinnedWorkspaces)
    notificationsMuted = saved.notificationsMuted === true
    applyWindowTheme(BrowserWindow.getAllWindows(), saved.theme, {
      appearance: saved,
    })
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
      ? createTargetStreamPublisher<Event, WebContents>({
          channel: EVENT,
          targetSender,
          targetToken,
          isDisposed: () => disposed,
          isCurrent: hydratedSenders.isCurrent,
          getAllWindows: () => BrowserWindow.getAllWindows(),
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
        const target = await resolveStreamHydrationTarget(rt, record)
        if (!target || disposed || conn.runtime() !== rt) return
        const { runId, suspended } = target
        ownershipCache.invalidate(record.id)
        await dispatcher.hydrateSession(
          record.id,
          runId,
          () => rt.events.bufferedDeltas(record.id),
          publishTo,
          record.driver === 'codex' && runId
            ? () => fetchActiveToolFinishes(rt, record, runId)
            : undefined,
          suspended ? { suspended: true } : undefined,
        )
      }),
    )
  }

  try {
    const bindSubscriptions = (rt: VelaRuntime): (() => void) => {
      activeDispatcher?.dispose()
      const dispatcher = createSessionStreamDispatcher({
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
              observeSessionHistoryEvent(rt, event)
              ownershipCache.onRuntimeEvent(event)
              if (event.type === 'session_reset') {
                evictSessionEventHistory(rt, event.sessionId)
                dispatcher.invalidateSession(event.sessionId)
              } else if (
                event.type === 'thread_updated' &&
                event.reason === 'deleted'
              ) {
                evictSessionEventHistory(rt, event.threadSessionId)
              } else if (
                event.type === 'run_finished' &&
                event.status !== 'waiting_human'
              ) {
                clientIdTracker.onRunFinished(event.runId)
              }
              const throughSeq = deliveryMeta.replayed ? undefined : event.seq
              const info = await buildDesktopSession(
                event.sessionId,
                undefined,
                rt,
                throughSeq,
                pinnedWorkspaces,
              )
              if (!info || disposed || conn.runtime() !== rt) return
              if (info.channel === 'lark' && !(await isLarkEnabled(rt))) {
                return
              }
              if (event.type === 'run_started' && info.channel === 'local') {
                clientIdTracker.onRunStarted(event.runId, event.inboxEventIds)
              }
              if (event.type === 'thread_updated' && info.channel === 'local') {
                const threadInfo =
                  event.reason === 'deleted'
                    ? undefined
                    : await buildDesktopSession(
                        event.threadSessionId,
                        undefined,
                        rt,
                        throughSeq,
                        pinnedWorkspaces,
                      )
                if (disposed || conn.runtime() !== rt) return
                const mapped = mapThreadUpdatedEvent(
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
                    publish({
                      type: 'error',
                      channel: 'local',
                      value: {
                        code: 'MESSAGE_PROVENANCE_FAILED',
                        message:
                          cause instanceof Error
                            ? cause.message
                            : String(cause),
                      },
                    })
                  }
                  throw cause
                }
              }
              if (disposed || conn.runtime() !== rt) return
              publishDesktopRuntimeEvent({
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
              if (isStreamStepCommit(event)) {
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
              if (
                event.type === 'run_started' ||
                event.type === 'run_finished' ||
                event.type === 'approval_requested' ||
                event.type === 'approval_resolved' ||
                event.type === 'session_reset' ||
                event.type === 'thread_updated'
              ) {
                void refreshTray(rt).catch(() => {})
              }
            }),
          () => !disposed && conn.runtime() === rt,
          {
            onIngress: (event) => {
              if (isStreamStepCommit(event)) {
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
              const notice = logAndBuildDroppedEventError(event, error)
              if (!disposed && conn.runtime() === rt) publish(notice)
            },
          },
        ),
      )

      subs.push(
        rt.channels.subscribe((event) => {
          if (event.type === 'channel_status') {
            ownershipCache.clear()
            for (const mapped of mapChannelStatusEvents(event)) publish(mapped)
            if (event.channel === 'lark') {
              void refreshTray(rt).catch(() => {})
            }
            return
          }
          if (event.type === 'channel_history_changed') {
            const emit = () => publish(mapChannelHistoryChangedEvent(event))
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
          dispatcher.enqueueDelta(delta)
        }),
      )

      return () => {
        if (activeDispatcher === dispatcher) {
          activeDispatcher = undefined
          activeDispatcherRt = undefined
        }
        dispatcher.dispose()
        for (const unsub of subs.splice(0)) {
          unsub()
        }
      }
    }

    conn.setSubscriptionBinder(bindSubscriptions)

    trayHost = await startDesktopTrayHost({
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
          return maintenance.listAvailableChannels(rt, () => isLarkEnabled(rt))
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
          return listDesktopSessions(
            rt,
            request.channel,
            request.chatId,
            pinnedWorkspaces,
            liveSeq(),
          )
        case 'createSession': {
          const wsDefaults = request.input.projectId
            ? {}
            : await resolveSessionEngineDefaults(
                rt,
                userDataDir,
                request.input.cwd,
                request.input.environment,
              )
          return createDesktopSession(rt, request.input, wsDefaults)
        }
        case 'renameSession':
          return renameDesktopSession(rt, request.input, liveSeq())
        case 'setSessionArchived':
          return setDesktopSessionArchived(rt, request.input, liveSeq())
        case 'ensureProjectHub':
          return ensureLocalProjectHub(rt, request.input)
        case 'deleteSession': {
          const deleted = await deleteDesktopSession(rt, request.input)
          if (deleted) {
            const { sessionId } = request.input
            activeDispatcher?.invalidateSession(sessionId, 'deleted')
            evictSessionEventHistory(rt, sessionId)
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
          return submitDesktopMessage(
            rt,
            await isLarkEnabled(rt),
            clientIdTracker,
            request,
            driver,
          )
        }
        case 'stop':
          return stopDesktopTarget(rt, request)
        case 'projects': {
          const projects = await listDesktopProjects(rt)
          cachedLocalProjectRoots = maintenance.localProjectRootsFrom(projects)
          return projects
        }
        case 'openProject':
          return openLocalDesktopProject(
            rt,
            request.input,
            !request.input.environment || request.input.environment === 'local'
              ? await resolveGlobalDefaultDriver(rt, userDataDir)
              : undefined,
          )
        case 'removeProject': {
          const removed = await removeDesktopProject(rt, request.input)
          if (removed) {
            cachedLocalProjectRoots = []
            evictSessionEventHistory(rt)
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
          return fetchDesktopMessages(rt, request.input, clientIdTracker)
        }
        case 'openLarkChat':
          return maintenance.openEnabledLarkChat(
            rt,
            request.chatId,
            () => isLarkEnabled(rt),
            (url) => shell.openExternal(url),
          )
        case 'trayState':
          return fetchDesktopTraySnapshot(rt, pinnedWorkspaces, liveSeq())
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
          if (isOwnerRequestMethod(request.method)) {
            const result = await handleDesktopOwnerRequest(
              rt,
              userDataDir,
              request as OwnerRequest,
              (resolvedPath) => shell.showItemInFolder(resolvedPath),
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
        TRAY_REFRESH_METHODS.has(request.method) ||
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
      })
      if (local.handled) return local.value
      const mutating = MUTATING_REQUEST_METHODS.has(request.method)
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
        if (!isDisconnectError(error) || disposed) throw error
        if (mutating) {
          void conn.reconnect({ force: true }).catch(() => {})
          throw error
        }
        const recovered = await conn.reconnect({ force: true })
        return executeAndRefreshTray(recovered, request, sender)
      }
    }

    ipcMain.handle(REQUEST, (event, request: Request) =>
      handle(request, event.sender),
    )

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
      if (quitOk) {
        await cleanupHostResources()
      }
      return quitOk
    }

    return {
      agentDir: conn.agentDir,
      userDataDir,
      initialTheme: () => loadPreferences(userDataDir),
      notifyWindowVisibilityChanged: () => trayHost?.refreshMenu(),
      fetchSessionMessages: (input) =>
        fetchDesktopMessages(conn.runtime(), input, clientIdTracker),
      fetchSessionTitle: (sessionId) =>
        fetchDesktopSessionTitle(conn.runtime(), sessionId),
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
