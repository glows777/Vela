import { homedir } from 'node:os'
import type { RuntimeSettingsState, VelaRuntime } from '@glows777/vela'
import {
  BrowserWindow,
  clipboard,
  ipcMain,
  shell,
  type WebContents,
} from 'electron'
import {
  EVENT,
  type Event,
  REQUEST,
  type Request,
  type SettingsState,
  type ThemePreference,
} from '../shared/bridge.ts'
import { getAppInfo, openExternalHttpUrl } from './app-identity.ts'
import { pickNativeDialogPaths, showNativeContextMenu } from './context-menu.ts'
import { loadExternalImage } from './external-images.ts'
import {
  createHydratedSenderTracker,
  createTargetStreamPublisher,
} from './hydrated-senders.ts'
import { readImage } from './image-thumbnails.ts'
import { desktopMessageSearch, workspaceActivity } from './message-search.ts'
import { createDesktopNotificationController } from './notifications.ts'
import {
  loadPreferences,
  pinWorkspacePreference,
  savePreferences,
} from './preferences.ts'
import { pickAttachments } from './runtime-attachments.ts'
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
  createReconnectableEventCatchUp,
  mapThreadUpdatedEvent,
  publishDesktopRuntimeEvent,
} from './runtime-events.ts'
import { localCommitMetadata } from './runtime-history.ts'
import {
  buildDesktopSession,
  fetchDesktopTraySnapshot,
  listDesktopProjects,
  listDesktopSessions,
  resolveSessionOwnershipFresh,
} from './runtime-listing.ts'
import {
  handleDesktopOwnerRequest,
  isOwnerRequestMethod,
  type OwnerRequest,
  resolveWorkspaceSessionDefaults,
} from './runtime-owner.ts'
import { createDesktopReveal } from './runtime-reveal.ts'
import { handleDesktopRoutineRequest } from './runtime-routines.ts'
import {
  evictSessionEventHistory,
  fetchActiveToolFinishes,
  observeSessionHistoryEvent,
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

const larkChatLink = (chatId: string) =>
  `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(chatId)}`

export interface DesktopHostController {
  readonly userDataDir: string
  readonly agentDir: string
  initialTheme(): ThemePreference
  notifyWindowVisibilityChanged(): void
  dispose(): Promise<void>
  beforeQuit(): Promise<boolean>
}

export async function startHost(options?: {
  onShowWindow?: () => BrowserWindow | undefined
}): Promise<DesktopHostController> {
  const clientIdTracker = new DesktopClientIdTracker()
  const eventCatchUp = createReconnectableEventCatchUp()
  const retryTimersBySession = new Map<string, ReturnType<typeof setTimeout>>()
  let activeDispatcher: SessionStreamDispatcher | undefined
  let activeDispatcherRt: VelaRuntime | undefined
  const hydratedSenders = createHydratedSenderTracker<WebContents>()
  let pendingLarkDiscovery: { chatId: string; name?: string } | undefined
  let trayHost: DesktopTrayHost | undefined
  let disposed = false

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

  const notificationsController = createDesktopNotificationController({
    onNavigateSession: (sessionId, channel) => {
      revealAndNavigate(sessionId, channel)
    },
  })

  const clearTimersAndCache = () => {
    if (activeDispatcherRt) evictSessionEventHistory(activeDispatcherRt)
    activeDispatcher?.dispose()
    activeDispatcher = undefined
    activeDispatcherRt = undefined
    hydratedSenders.reset()
    for (const timer of retryTimersBySession.values()) {
      clearTimeout(timer)
    }
    retryTimersBySession.clear()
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
  let pinnedWorkspaces = loadPreferences(userDataDir).pinnedWorkspaces ?? []

  const withPreferences = (state: RuntimeSettingsState): SettingsState => {
    const prefs = loadPreferences(userDataDir)
    return {
      ...state,
      stopDaemonOnQuit: prefs.stopDaemonOnQuit,
      theme: prefs.theme,
      chatTextSize: prefs.chatTextSize,
      sidebarCollapsed: prefs.sidebarCollapsed === true,
      pinnedWorkspaces: prefs.pinnedWorkspaces ?? [],
      workspacePreferences: prefs.workspacePreferences ?? {},
      homeDir: process.env.VELA_DESKTOP_HOME || homedir(),
      appInfo: getAppInfo(),
    }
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
    const running = all.filter((record) => record.state === 'running')
    await Promise.all(
      running.map(async (record) => {
        if (disposed || conn.runtime() !== rt) return
        const status = await rt.sessions
          .status(record.id)
          .catch(() => undefined)
        const runId = status?.activeRunId ?? ''
        await dispatcher.hydrateSession(
          record.id,
          runId,
          () => rt.events.bufferedDeltas(record.id),
          publishTo,
          record.driver === 'codex' && runId
            ? () => fetchActiveToolFinishes(rt, record, runId)
            : undefined,
        )
      }),
    )
  }

  try {
    const bindSubscriptions = (rt: VelaRuntime): (() => void) => {
      activeDispatcher?.dispose()
      const dispatcher = createSessionStreamDispatcher({
        isActive: () => !disposed && conn.runtime() === rt,
        resolveChannel: async (sessionId) => {
          const ownership = await resolveSessionOwnershipFresh(
            rt,
            sessionId,
            pinnedWorkspaces,
          )
          return ownership?.channel
        },
        isLarkAuthorized: async (sessionId) => {
          const [enabled, ownership] = await Promise.all([
            isLarkEnabled(rt).catch(() => false),
            resolveSessionOwnershipFresh(rt, sessionId).catch(() => undefined),
          ])
          return enabled && ownership?.channel === 'lark'
        },
        publish,
      })
      activeDispatcher = dispatcher
      activeDispatcherRt = rt

      const subs: (() => void)[] = []
      subs.push(
        eventCatchUp.bind(
          rt,
          (event) =>
            dispatcher.enqueueDurable(event.sessionId, event.seq, async () => {
              if (disposed || conn.runtime() !== rt) return
              if (event.type === 'session_reset') {
                evictSessionEventHistory(rt, event.sessionId)
                dispatcher.invalidateSession(event.sessionId)
              } else {
                observeSessionHistoryEvent(rt, event)
                if (
                  event.type === 'run_finished' &&
                  event.status !== 'waiting_human'
                ) {
                  clientIdTracker.onRunFinished(event.runId)
                }
              }
              const info = await buildDesktopSession(
                event.sessionId,
                undefined,
                rt,
                event.seq,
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
                        event.seq,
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
          },
        ),
      )

      subs.push(
        rt.channels.subscribe((event) => {
          if (event.type === 'channel_status') {
            publish({
              type: 'connection',
              channel: event.channel,
              value: {
                connected: event.connected,
                ...(event.error ? { error: event.error } : {}),
              },
            })
            publish({
              type: 'channel',
              channel: event.channel,
              value: {
                type: 'channel_status',
                connected: event.connected,
                ...(event.error ? { error: event.error } : {}),
                ...(event.reset ? { reset: true } : {}),
              },
            })
            if (event.channel === 'lark') {
              void refreshTray(rt).catch(() => {})
            }
            return
          }
          if (event.type === 'channel_history_changed') {
            const publishHistoryChanged = () =>
              publish({
                type: 'channel',
                channel: event.channel,
                value: {
                  type: 'channel_history_changed',
                  ...(event.chatId ? { chatId: event.chatId } : {}),
                  ...(event.sessionId ? { sessionId: event.sessionId } : {}),
                },
              })
            // A session-scoped refresh must not reach the renderer ahead of the commit frame it
            // will read history for; share the dispatcher's serialized tail. The read itself then
            // settles on that tail before fetching (see the `messages` request handler).
            if (event.sessionId) {
              void dispatcher.enqueueTask(event.sessionId, async () =>
                publishHistoryChanged(),
              )
            } else {
              publishHistoryChanged()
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

    const connectionState = async (rt: VelaRuntime, channel: string) => {
      if (channel === 'local') {
        return conn.disconnected
          ? {
              connected: false,
              error: 'Background service disconnected. Reconnecting…',
            }
          : { connected: true }
      }
      if (channel === 'lark') {
        const statuses = await rt.channels.list().catch(() => [])
        const larkStatus = statuses.find((s) => s.name === 'lark')
        const state = await rt.settings.get().catch(() => undefined)
        const enabled = state
          ? state.lark.enabled
          : larkStatus?.enabled !== false
        if (!enabled) return { connected: false }
        const error = state?.lark.startupError ?? larkStatus?.error
        return {
          connected: larkStatus?.connected ?? false,
          ...(error ? { error } : {}),
        }
      }
      throw new Error(`Unknown channel: ${channel}`)
    }

    trayHost = await startDesktopTrayHost({
      getRuntime: () => conn.runtime(),
      getPinnedWorkspaces: () => pinnedWorkspaces,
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
        case 'channels': {
          const state = await rt.settings.get().catch(() => undefined)
          const larkAvailable = state
            ? state.lark.enabled && !state.lark.startupError
            : await isLarkEnabled(rt)
          return [
            { name: 'local', description: 'Work on this computer' },
            ...(larkAvailable ? [{ name: 'lark', description: 'Lark' }] : []),
          ]
        }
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
          const saved = savePreferences(request.input, userDataDir)
          pinnedWorkspaces = saved.pinnedWorkspaces ?? []
          applyWindowTheme(BrowserWindow.getAllWindows(), saved.theme)
          return withPreferences(await rt.settings.get())
        }
        case 'pinWorkspace': {
          const { cwd, preferences } = pinWorkspacePreference(
            request.cwd,
            userDataDir,
          )
          pinnedWorkspaces = preferences.pinnedWorkspaces ?? []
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
          )
        case 'createSession': {
          const wsDefaults =
            !request.input.projectId && request.input.cwd
              ? resolveWorkspaceSessionDefaults(userDataDir, request.input.cwd)
              : {}
          return createDesktopSession(rt, request.input, wsDefaults)
        }
        case 'renameSession':
          return renameDesktopSession(rt, request.input)
        case 'setSessionArchived':
          return setDesktopSessionArchived(rt, request.input)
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
          return connectionState(rt, request.channel)
        case 'submit':
          return submitDesktopMessage(
            rt,
            await isLarkEnabled(rt),
            clientIdTracker,
            request,
          )
        case 'stop':
          return stopDesktopTarget(rt, request)
        case 'projects':
          return listDesktopProjects(rt)
        case 'openProject':
          return openLocalDesktopProject(rt, request.input)
        case 'removeProject': {
          const removed = await removeDesktopProject(rt, request.input)
          if (removed) {
            evictSessionEventHistory(rt)
            publish({
              type: 'channel',
              channel: 'local',
              value: { type: 'channel_status', connected: true, reset: true },
            })
          }
          return removed
        }
        case 'chooseFolder': {
          const paths = await pickNativeDialogPaths(['openDirectory'])
          return paths[0]
        }
        case 'chooseFiles':
          return pickAttachments(
            await pickNativeDialogPaths(['openFile', 'multiSelections']),
          )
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
        case 'openMessageLink':
          return openExternalHttpUrl(request.url)
        case 'copyMessageCode':
          if (typeof request.text !== 'string') {
            throw new Error('Code to copy must be text')
          }
          clipboard.writeText(request.text)
          return
        case 'openLarkChat': {
          if (!(await isLarkEnabled(rt))) {
            throw new Error('Lark is not available in this app')
          }
          const chats = await rt.channels.chats('lark').catch(() => [])
          if (!chats.some((chat) => chat.chatId === request.chatId)) {
            throw new Error('Open a Lark group that is enabled in this app')
          }
          await shell.openExternal(larkChatLink(request.chatId))
          return
        }
        case 'trayState':
          return fetchDesktopTraySnapshot(rt, pinnedWorkspaces)
        case 'listRoutines':
        case 'createRoutine':
        case 'editRoutine':
        case 'cancelRoutine':
          return handleDesktopRoutineRequest(rt, undefined, request)
        default:
          if (isOwnerRequestMethod(request.method)) {
            return handleDesktopOwnerRequest(
              rt,
              userDataDir,
              request as OwnerRequest,
              (resolvedPath) => shell.showItemInFolder(resolvedPath),
            )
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
      initialTheme: () => loadPreferences(userDataDir).theme,
      notifyWindowVisibilityChanged: () => trayHost?.refreshMenu(),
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
