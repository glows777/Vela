import type { StreamDeltaEvent, VelaRuntime } from '@glows777/vela'
import {
  app,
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
  type ThemeAppearance,
} from '../shared/bridge.ts'
import {
  createTranslator,
  type LocalePreference,
  resolveLocale,
  type SupportedLocale,
} from '../shared/i18n/index.ts'
import type { MdxPreviewRenderer } from '../shared/intelligent-ui/mdx-preview.ts'
import { getAppInfo, openExternalHttpUrl } from './app-identity.ts'
import { readClipboardAttachments } from './clipboard-files.ts'
import {
  pickNativeDialogPaths,
  saveNativeCsvFile,
  showNativeContextMenu,
} from './context-menu.ts'
import * as maintenance from './desktop-maintenance.ts'
import { loadExternalImage } from './external-images.ts'
import * as hydrated from './hydrated-senders.ts'
import { setMainLocale } from './i18n.ts'
import { readImage } from './image-thumbnails.ts'
import * as mainSession from './main-session-request.ts'
import type { DesktopAlertPresenter } from './notification-hud.ts'
import { filterMainWindows } from './notification-hud-model.ts'
import { createDesktopNotificationController } from './notifications.ts'
import { loadPreferences } from './preferences.ts'
import * as attachments from './runtime-attachments.ts'
import * as runtimeConn from './runtime-connection.ts'
import * as reveal from './runtime-reveal.ts'
import { VelaSessionHost } from './session-host.ts'
import { handleTerminal } from './terminal-request.ts'
import * as tray from './tray-host.ts'
import { applyWindowTheme } from './window-material.ts'

export interface DesktopHostController {
  readonly userDataDir: string
  readonly agentDir: string
  isDaemonConnected(): boolean
  initialTheme(): ThemeAppearance
  currentLocale(): SupportedLocale
  notifyWindowVisibilityChanged(): void
  notifyWindowFocused(): void
  fetchSessionMessages: VelaSessionHost['fetchSessionMessages']
  fetchSessionTitle: VelaSessionHost['fetchSessionTitle']
  resolveSessionWorkspaceCwd: VelaSessionHost['resolveSessionWorkspaceCwd']
  listVelaCandidates: VelaSessionHost['listVelaCandidates']
  readonly submitSessionWake: VelaSessionHost['submitSessionWake']
  readonly herdrVela: VelaSessionHost['herdrVela']
  dispose(): Promise<void>
  beforeQuit(): Promise<boolean>
}

export async function startHost(options?: {
  onShowWindow?: () => BrowserWindow | undefined
  onVelaSessionChanged?: (sessionId: string) => void
  onVelaStreamDelta?: (delta: StreamDeltaEvent) => void
  presentAlert?: DesktopAlertPresenter
  renderMdxPreview?: MdxPreviewRenderer
  onPreferencesChanged?: (saved: DesktopPreferences) => void
  onLocaleChanged?: (resolvedLocale: SupportedLocale) => void
  getHerdrLocalRoots?: () => readonly string[]
}): Promise<DesktopHostController> {
  const readSystemLanguages = (): readonly string[] => {
    const preferred = app.getPreferredSystemLanguages()
    const fallback = app.getLocale()
    return fallback ? [...preferred, fallback] : preferred
  }
  const hydratedSenders = hydrated.createHydratedSenderTracker<WebContents>()
  let trayHost: tray.DesktopTrayHost | undefined
  let disposed = false
  let sessionHost!: VelaSessionHost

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
  let activeLocalePref: LocalePreference = 'system'
  let activeResolvedLocale: SupportedLocale = resolveLocale(
    activeLocalePref,
    readSystemLanguages(),
  )
  const notificationsController = createDesktopNotificationController({
    onNavigateSession: revealAndNavigate,
    present: options?.presentAlert,
    renderMdxPreview: options?.renderMdxPreview,
    getStyle: () => notificationStyle,
    getLocale: () => activeResolvedLocale,
    getRuntime: () => (conn.disconnected ? undefined : conn.runtime()),
    isWindowFocused: isAnyWindowFocused,
    isMuted: () => notificationsMuted,
  })

  let refreshTray = async (_rt?: VelaRuntime) => {}
  let markTrayDisconnected = () => {}
  const conn = await runtimeConn.createManagedDaemonClient(
    publish,
    () => {
      hydratedSenders.reset()
      sessionHost.clearCaches()
    },
    (nextRt) => {
      void sessionHost.hydrateRunningStreams(nextRt).catch(() => {})
      void refreshTray(nextRt).catch(() => {})
    },
    () => markTrayDisconnected(),
    () => activeResolvedLocale,
  )
  const userDataDir = runtimeConn.safeUserDataDir(conn.agentDir)
  const initialPrefs = loadPreferences(userDataDir)
  notificationsMuted = initialPrefs.notificationsMuted === true
  notificationStyle = initialPrefs.notificationStyle ?? 'hud'
  activeLocalePref = initialPrefs.locale ?? 'system'
  activeResolvedLocale = resolveLocale(activeLocalePref, readSystemLanguages())
  setMainLocale(activeResolvedLocale)

  const applySavedPreferences = (saved: DesktopPreferences) => {
    sessionHost.syncPinned(saved.pinnedWorkspaces)
    notificationsMuted = saved.notificationsMuted === true
    notificationStyle = saved.notificationStyle ?? 'hud'
    applyWindowTheme(getMainWindows(), saved.theme, { appearance: saved })
    const nextLocalePref: LocalePreference = saved.locale ?? 'system'
    const nextResolvedLocale = resolveLocale(
      nextLocalePref,
      readSystemLanguages(),
    )
    const localeChanged =
      nextLocalePref !== activeLocalePref ||
      nextResolvedLocale !== activeResolvedLocale
    activeLocalePref = nextLocalePref
    activeResolvedLocale = nextResolvedLocale
    if (localeChanged) {
      setMainLocale(nextResolvedLocale)
      trayHost?.onLocaleChanged()
      options?.onLocaleChanged?.(nextResolvedLocale)
      publish({
        type: 'locale_changed',
        locale: nextLocalePref,
        resolvedLocale: nextResolvedLocale,
      })
    }
    options?.onPreferencesChanged?.(saved)
  }

  sessionHost = new VelaSessionHost({
    userDataDir,
    initialPinnedWorkspaces: initialPrefs.pinnedWorkspaces ?? [],
    getRuntime: () => conn.runtime(),
    isDisconnected: () => conn.disconnected,
    isDisposed: () => disposed,
    isWindowFocused: isAnyWindowFocused,
    getAppInfo,
    getSystemLanguages: readSystemLanguages,
    publish,
    readImage,
    openExternalUrl: openExternalHttpUrl,
    revealFile: (resolvedPath) => shell.showItemInFolder(resolvedPath),
    getExtraOpenFolderRoots: options?.getHerdrLocalRoots,
    handleMainSessionRequest: (rt, request, invalidate) =>
      mainSession.isMainSessionRequest(request)
        ? mainSession.dispatch(rt, request, invalidate)
        : undefined,
    onPreferencesSaved: applySavedPreferences,
    onObserveEvent: (event) => notificationsController.observeEvent(event),
    onNotifyEvent: (params) =>
      notificationsController.notifyRuntimeEvent(params),
    onEvictNotificationSession: (sessionId) =>
      notificationsController.evictSession(sessionId),
    onClearNotifications: () => notificationsController.clearPreviews(),
    onRefreshTray: (rt) => refreshTray(rt),
    onVelaSessionChanged: options?.onVelaSessionChanged,
    onVelaStreamDelta: options?.onVelaStreamDelta,
  })

  try {
    conn.setSubscriptionBinder(sessionHost.bindSubscriptions)

    trayHost = await tray.startDesktopTrayHost({
      getRuntime: () => conn.runtime(),
      getPinnedWorkspaces: sessionHost.getPinnedWorkspaces,
      getLiveSeq: sessionHost.liveSeq,
      getLocale: () => activeResolvedLocale,
      onLarkSaved: sessionHost.clearOwnershipCache,
      isDisposed: () => disposed,
      isDisconnected: () => conn.disconnected,
      isWindowVisible: isAnyWindowVisible,
      withPreferences: sessionHost.withPreferences,
      publish,
      revealAndPublish,
      revealAndNavigate,
    })
    refreshTray = (targetRt) => trayHost!.refresh(targetRt)
    markTrayDisconnected = () => trayHost?.markDisconnected()

    const executeAndRefreshTray = async (
      rt: VelaRuntime,
      request: Request,
      sender?: WebContents,
    ) => {
      const result = await sessionHost.executeRequest(rt, request, {
        onSettingsRead: () => {
          const token = hydratedSenders.capture(sender)
          if (sender && hydratedSenders.claim(sender, token)) {
            const publishTo = hydrated.createTargetStreamPublisher<
              Event,
              WebContents
            >({
              channel: EVENT,
              targetSender: sender,
              targetToken: token,
              isDisposed: () => disposed,
              isCurrent: hydratedSenders.isCurrent,
              getAllWindows: () => getMainWindows(),
            })
            void sessionHost
              .hydrateRunningStreams(rt, publishTo)
              .catch(() => {})
          }
        },
      })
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
        getSystemLanguages: readSystemLanguages,
        lastRuntimeSettings: sessionHost.getLastRuntimeSettings(),
        cachedLocalProjectRoots: sessionHost.getCachedLocalProjectRoots(),
        extraOpenFolderRoots: options?.getHerdrLocalRoots?.(),
        copyText: (text) => clipboard.writeText(text),
        saveCsvFile: saveNativeCsvFile,
        openExternalUrl: openExternalHttpUrl,
        chooseFolder: () =>
          pickNativeDialogPaths(['openDirectory'], activeResolvedLocale).then(
            (p) => p[0],
          ),
        chooseFiles: () =>
          pickNativeDialogPaths(
            ['openFile', 'multiSelections'],
            activeResolvedLocale,
          ).then(attachments.pickAttachments),
        readClipboardFiles: () => readClipboardAttachments(clipboard),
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
            createTranslator(activeResolvedLocale)(
              'main.daemon.reconnectingRetry',
            ),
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
      sessionHost.clearCaches()
      attachments.clearApprovedAttachmentPaths()
      await sessionHost.drain().catch(() => {})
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
      currentLocale: () => activeResolvedLocale,
      notifyWindowVisibilityChanged: () => {
        if (!isAnyWindowVisible()) {
          notificationsController.setActiveSessions([])
        }
        trayHost?.refreshMenu()
      },
      notifyWindowFocused: () => {
        notificationsController.notifyWindowFocused()
      },
      fetchSessionMessages: sessionHost.fetchSessionMessages,
      fetchSessionTitle: sessionHost.fetchSessionTitle,
      resolveSessionWorkspaceCwd: sessionHost.resolveSessionWorkspaceCwd,
      listVelaCandidates: sessionHost.listVelaCandidates,
      submitSessionWake: sessionHost.submitSessionWake,
      herdrVela: sessionHost.herdrVela,
      dispose,
      beforeQuit,
    }
  } catch (error) {
    trayHost?.dispose()
    ipcMain.removeHandler(REQUEST)
    sessionHost.clearCaches()
    notificationsController.dispose()
    await conn.dispose()
    throw error
  }
}
