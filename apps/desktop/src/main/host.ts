import { homedir } from 'node:os'
import type { RuntimeSettingsState, VelaRuntime } from '@glows777/vela'
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  nativeTheme,
  shell,
  type WebContents,
} from 'electron'
import tokens from '../../design/tokens.json'
import {
  EVENT,
  type Event,
  REQUEST,
  type Request,
  type SettingsState,
  type ThemePreference,
  type TraySnapshot,
} from '../shared/bridge.ts'
import { showNativeContextMenu } from './context-menu.ts'
import { createDesktopNotificationController } from './notifications.ts'
import {
  loadPreferences,
  pinWorkspacePreference,
  savePreferences,
} from './preferences.ts'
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
import {
  buildDesktopSession,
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
import { handleDesktopRoutineRequest } from './runtime-routines.ts'
import {
  evictSessionEventHistory,
  observeSessionHistoryEvent,
} from './runtime-session-history.ts'
import {
  createSessionStreamDispatcher,
  isLarkChannelEnabled as isLarkEnabled,
  type SessionStreamDispatcher,
} from './runtime-stream.ts'
import { createDesktopTray, type DesktopTrayController } from './tray.ts'
import { buildTraySnapshot } from './tray-model.ts'

const larkChatLink = (chatId: string) =>
  `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(chatId)}`

const TRAY_REFRESH_METHODS = new Set<Request['method']>([
  'saveLark',
  'resolveApproval',
  'deleteSession',
  'removeProject',
  'setSessionArchived',
  'renameSession',
  'createSession',
])

const canvasColors = tokens.tokens['vela-white']

function resolveCanvasColor(theme: ThemePreference): string {
  const resolved =
    theme !== 'system'
      ? theme
      : nativeTheme.shouldUseHighContrastColors
        ? 'high-contrast'
        : nativeTheme.shouldUseDarkColors
          ? 'dark'
          : 'light'
  return canvasColors[resolved]
}

export interface DesktopHostController {
  readonly userDataDir: string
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
  let hydratedSenders = new WeakSet<WebContents>()
  let pendingLarkDiscovery: { chatId: string; name?: string } | undefined
  let trayController: DesktopTrayController | undefined
  let trayRefreshSeq = 0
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

  const revealAndNavigate = (sessionId?: string, channel?: string) => {
    if (disposed) return
    const targetWindow =
      options?.onShowWindow?.() ??
      (() => {
        const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed())
        if (!win) return undefined
        if (win.isMinimized()) win.restore()
        win.show()
        win.focus()
        return win
      })()
    trayController?.refreshMenu()
    if (!sessionId) return
    const event: Event = {
      type: 'navigate_session',
      sessionId,
      ...(channel ? { channel } : {}),
    }
    if (targetWindow?.webContents.isLoadingMainFrame()) {
      targetWindow.webContents.once('did-finish-load', () => {
        publish(event)
      })
      return
    }
    publish(event)
  }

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
    hydratedSenders = new WeakSet()
    for (const timer of retryTimersBySession.values()) {
      clearTimeout(timer)
    }
    retryTimersBySession.clear()
  }

  let hydrateRunningStreams = async (
    _rt: VelaRuntime,
    _targetSender?: WebContents,
  ) => {}
  let refreshTray = async (_rt?: VelaRuntime) => {}
  const conn = await createManagedDaemonClient(
    publish,
    clearTimersAndCache,
    (nextRt) => {
      void hydrateRunningStreams(nextRt).catch(() => {})
      void refreshTray(nextRt).catch(() => {})
    },
  )
  const userDataDir = safeUserDataDir(conn.agentDir)

  const withPreferences = (state: RuntimeSettingsState): SettingsState => {
    const prefs = loadPreferences(userDataDir)
    return {
      ...state,
      stopDaemonOnQuit: prefs.stopDaemonOnQuit,
      theme: prefs.theme,
      pinnedWorkspaces: prefs.pinnedWorkspaces ?? [],
      workspacePreferences: prefs.workspacePreferences ?? {},
      homeDir: process.env.VELA_DESKTOP_HOME || homedir(),
    }
  }

  hydrateRunningStreams = async (
    rt: VelaRuntime,
    targetSender?: WebContents,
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
      ? {
          target: (ev: Event) => {
            if (!disposed && !targetSender.isDestroyed()) {
              targetSender.send(EVENT, ev)
            }
          },
          others: (ev: Event) => {
            if (disposed) return
            for (const window of BrowserWindow.getAllWindows()) {
              if (
                !window.isDestroyed() &&
                window.webContents !== targetSender
              ) {
                window.webContents.send(EVENT, ev)
              }
            }
          },
        }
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
          const ownership = await resolveSessionOwnershipFresh(rt, sessionId)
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
                if (event.type === 'run_finished') {
                  clientIdTracker.onRunFinished(event.runId)
                }
              }
              const info = await buildDesktopSession(
                event.sessionId,
                undefined,
                rt,
                event.seq,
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
                      )
                if (disposed || conn.runtime() !== rt) return
                const mapped = mapThreadUpdatedEvent(
                  event,
                  info.chatId,
                  threadInfo?.session,
                )
                if (mapped) publish(mapped)
              }
              publishDesktopRuntimeEvent({
                event,
                info,
                clientIdTracker,
                retryTimersBySession,
                isDisposed: () => disposed,
                publish,
              })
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
            onIngress: (event) =>
              dispatcher.reserveDurable(event.sessionId, event.seq),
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
            publish({
              type: 'channel',
              channel: event.channel,
              value: {
                type: 'channel_history_changed',
                ...(event.chatId ? { chatId: event.chatId } : {}),
                ...(event.sessionId ? { sessionId: event.sessionId } : {}),
              },
            })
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

    const computeTraySnapshot = async (
      rt: VelaRuntime,
    ): Promise<TraySnapshot> => {
      const larkEnabled = await isLarkEnabled(rt).catch(() => false)
      const [localSessions, larkSessions, larkConn] = await Promise.all([
        listDesktopSessions(rt, 'local').catch(() => []),
        larkEnabled
          ? listDesktopSessions(rt, 'lark').catch(() => [])
          : Promise.resolve([]),
        larkEnabled
          ? connectionState(rt, 'lark').catch(() => ({ connected: false }))
          : Promise.resolve({ connected: false }),
      ])
      return buildTraySnapshot({
        sessions: [...localSessions, ...larkSessions],
        larkEnabled,
        larkConnected: Boolean(larkConn.connected),
      })
    }

    refreshTray = async (targetRt?: VelaRuntime) => {
      if (disposed || conn.disconnected) return
      const rt = targetRt ?? conn.runtime()
      const seq = ++trayRefreshSeq
      const snapshot = await computeTraySnapshot(rt).catch(() => undefined)
      if (!snapshot || disposed || seq !== trayRefreshSeq) return
      trayController?.update(snapshot)
    }

    if (app.isReady() && process.env.VELA_DESKTOP_DISABLE_TRAY !== '1') {
      const initialSnapshot = await computeTraySnapshot(conn.runtime()).catch(
        () =>
          buildTraySnapshot({
            sessions: [],
            larkEnabled: false,
            larkConnected: false,
          }),
      )
      trayController = createDesktopTray({
        initialSnapshot,
        isWindowVisible: isAnyWindowVisible,
        onShowOrHideWindow: () => {
          if (isAnyWindowVisible()) {
            for (const win of BrowserWindow.getAllWindows()) {
              if (!win.isDestroyed() && win.isVisible()) {
                win.hide()
              }
            }
            trayController?.refreshMenu()
            return
          }
          revealAndNavigate()
        },
        onNavigateSession: (sessionId, channel) => {
          revealAndNavigate(sessionId, channel)
        },
        onToggleLark: (nextEnabled) => {
          const rt = conn.runtime()
          void rt.settings
            .saveLark({ enabled: nextEnabled })
            .then(() => refreshTray(rt))
            .catch(() => {
              revealAndNavigate()
            })
        },
        onQuit: () => app.quit(),
      })
    }

    const executeRequest = async (
      rt: VelaRuntime,
      request: Request,
      sender?: WebContents,
    ) => {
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
          const state = withPreferences(await rt.settings.get())
          if (sender && !hydratedSenders.has(sender)) {
            hydratedSenders.add(sender)
            void hydrateRunningStreams(rt, sender).catch(() => {})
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
          const bg = resolveCanvasColor(saved.theme)
          for (const win of BrowserWindow.getAllWindows()) {
            if (!win.isDestroyed()) win.setBackgroundColor(bg)
          }
          return withPreferences(await rt.settings.get())
        }
        case 'pinWorkspace': {
          const { cwd } = pinWorkspacePreference(request.cwd, userDataDir)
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
          return listDesktopSessions(rt, request.channel, request.chatId)
        case 'createSession': {
          const wsDefaults =
            !request.input.projectId && request.input.cwd
              ? resolveWorkspaceSessionDefaults(userDataDir, request.input.cwd)
              : {}
          return createDesktopSession(rt, {
            ...request.input,
            ...(request.input.model
              ? {}
              : wsDefaults.model
                ? { model: wsDefaults.model }
                : {}),
          })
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
            activeDispatcher?.invalidateSession(request.input.sessionId)
            evictSessionEventHistory(rt, request.input.sessionId)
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
          const owner =
            BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
          const result = owner
            ? await dialog.showOpenDialog(owner, {
                properties: ['openDirectory'],
              })
            : await dialog.showOpenDialog({ properties: ['openDirectory'] })
          return result.canceled ? undefined : result.filePaths[0]
        }
        case 'messages':
          return fetchDesktopMessages(rt, request.input, clientIdTracker)
        case 'openMessageLink': {
          const url =
            typeof request.url === 'string' && URL.canParse(request.url)
              ? new URL(request.url)
              : undefined
          if (url?.protocol !== 'https:' && url?.protocol !== 'http:') {
            throw new Error('Only HTTP and HTTPS links can be opened')
          }
          await shell.openExternal(url.href)
          return
        }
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
          return computeTraySnapshot(rt)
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
      if (TRAY_REFRESH_METHODS.has(request.method)) {
        void refreshTray(rt).catch(() => {})
      }
      return result
    }

    const handle = async (request: Request, sender?: WebContents) => {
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
      trayController?.dispose()
      notificationsController.dispose()
      ipcMain.removeHandler(REQUEST)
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
      userDataDir,
      initialTheme: () => loadPreferences(userDataDir).theme,
      notifyWindowVisibilityChanged: () => trayController?.refreshMenu(),
      dispose,
      beforeQuit,
    }
  } catch (error) {
    ipcMain.removeHandler(REQUEST)
    clearTimersAndCache()
    notificationsController.dispose()
    await conn.dispose()
    throw error
  }
}
