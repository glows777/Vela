import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveDaemonPaths } from '@glows777/vela/internal/daemon/paths'
import {
  assertPrivateFile,
  isolatedPath,
  selectEnvironment,
} from '@glows777/vela/internal/shared/environment'
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  nativeTheme,
  screen,
  session,
} from 'electron'
import { EVENT, type ThemeAppearance } from '../shared/bridge.ts'
import { createTranslator, resolveLocale } from '../shared/i18n/index.ts'
import { createPoolMdxPreviewRenderer } from '../shared/intelligent-ui/mdx-preview.ts'
import {
  type AppIdentityController,
  configureAppIdentity,
  resolveAppIconPath,
} from './app-identity.ts'
import {
  type ArtifactsIpcController,
  setupArtifactsIpc,
} from './artifacts/ipc.ts'
import {
  type McpAppsIpcController,
  setupMcpAppsIpc,
} from './artifacts/mcp-apps-ipc.ts'
import {
  type OpenArtifactsIpcController,
  setupOpenArtifactsIpc,
} from './artifacts/open-artifacts-ipc.ts'
import {
  type ArtifactPopoutController,
  createArtifactPopoutController,
} from './artifacts/popout.ts'
import {
  type ArtifactProtocolController,
  installArtifactProtocol,
  registerArtifactScheme,
  shouldAllowFrameNavigation,
} from './artifacts/protocol.ts'
import {
  type ArtifactRegistry,
  createArtifactRegistry,
} from './artifacts/registry.ts'
import { createArtifactWorkspaceProxy } from './artifacts/workspace-proxy.ts'
import {
  attachDesktopIpcListeners,
  createCloseLayerCoordinator,
} from './close-layer-coordinator.ts'
import { installDefaultContextMenu } from './context-menu.ts'
import { isAuthorizedMainFrameSender } from './contract-ipc.ts'
import { type HerdrIpcController, setupHerdrIpc } from './herdr/ipc.ts'
import { type DesktopHostController, startHost } from './host.ts'
import { getMainLocale, setMainLocale } from './i18n.ts'
import {
  type IntegrationsIpcController,
  setupIntegrationsIpc,
} from './integrations/ipc.ts'
import {
  type IntelligentUiIpcController,
  setupIntelligentUiIpc,
} from './intelligent-ui/ipc.ts'
import {
  createIntelligentUiPool,
  type IntelligentUiPool,
} from './intelligent-ui/pool.ts'
import { hydrateDesktopProcessPath } from './login-shell-path.ts'
import {
  type MobileBridgeIpcController,
  setupMobileBridgeIpc,
} from './mobile-bridge/ipc.ts'
import {
  createNotificationHudController,
  type NotificationHudController,
} from './notification-hud.ts'
import { filterMainWindows } from './notification-hud-model.ts'
import { loadPreferences, savePreferences } from './preferences.ts'
import { safeUserDataDir } from './runtime-connection.ts'
import { createShutdownController } from './shutdown.ts'
import { setupUpdates } from './updates/controller.ts'
import {
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  resolveWindowBounds,
} from './window-bounds.ts'
import {
  applyWindowTheme,
  resolveTheme,
  windowMaterialOptions,
} from './window-material.ts'
import {
  resolveSecondaryZoomShortcut,
  stepZoomLevel,
  type ZoomDirection,
  zoomLevelToFactor,
} from './window-zoom.ts'
import {
  setupWorkspaceInspectorIpc,
  type WorkspaceInspectorIpcController,
} from './workspace-inspector/ipc.ts'

const environment = selectEnvironment(process.env)
resolveDaemonPaths(environment.agentDir, undefined, process.env)
if (environment.name !== 'Vela') {
  const { root, agentDir, name } = environment
  const profile = isolatedPath(
    root,
    app.commandLine.getSwitchValue('user-data-dir') ||
      path.join(agentDir, 'electron'),
  )
  assertPrivateFile(path.join(profile, 'desktop-preferences.json'))
  mkdirSync(profile, { recursive: true, mode: 0o700 })
  app.setName(name)
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
  app.setPath('crashDumps', path.join(profile, 'Crashpad'))
  app.setAppLogsPath(path.join(profile, 'logs'))
}

registerArtifactScheme()

const mainDir = path.dirname(fileURLToPath(import.meta.url))

let updates: ReturnType<typeof setupUpdates> | undefined
let switching = false
let hostController: DesktopHostController | undefined
let herdrController: HerdrIpcController | undefined
let workspaceInspectorController: WorkspaceInspectorIpcController | undefined
let mobileBridgeController: MobileBridgeIpcController | undefined
let artifactRegistry: ArtifactRegistry | undefined
let artifactPopoutController: ArtifactPopoutController | undefined
let artifactProtocolController: ArtifactProtocolController | undefined
let artifactsIpcController: ArtifactsIpcController | undefined
let intelligentUiController: IntelligentUiIpcController | undefined
let hudPreviewPool: IntelligentUiPool | undefined
let openArtifactsController: OpenArtifactsIpcController | undefined
let mcpAppsIpcController: McpAppsIpcController | undefined
let integrationsController: IntegrationsIpcController | undefined
let notificationHud: NotificationHudController | undefined
let appIdentity: AppIdentityController | undefined
let activeZoomLevel = 0

const readSystemLanguages = (): readonly string[] => {
  const preferred = app.getPreferredSystemLanguages()
  const fallback = app.getLocale()
  return fallback ? [...preferred, fallback] : preferred
}

const syncMainLocaleFromPreferences = (userDataDir?: string) => {
  const dir =
    userDataDir ??
    hostController?.userDataDir ??
    safeUserDataDir(environment.agentDir)
  const pref = loadPreferences(dir).locale
  const resolved = resolveLocale(pref, readSystemLanguages())
  setMainLocale(resolved)
  return resolved
}

const getMainWindows = () => filterMainWindows(BrowserWindow.getAllWindows())

const applyWindowZoom = (direction: ZoomDirection) => {
  activeZoomLevel = stepZoomLevel(activeZoomLevel, direction)
  for (const win of getMainWindows()) {
    win.webContents.setZoomLevel(activeZoomLevel)
  }
  try {
    savePreferences({ zoomLevel: activeZoomLevel }, hostController?.userDataDir)
  } catch (error) {
    console.error('Failed to save window zoom level:', error)
  }
}
const syncHerdrVisibility = () => {
  herdrController?.notifyWindowVisibility(
    getMainWindows().some((win) => win.isVisible()),
  )
}
/** The pre-listen trace is what the verification scripts read; keep the wording stable. */
const trace = (message: string) => {
  if (process.env.VELA_DESKTOP_TRACE === '1') console.log(message)
}
const closeLayerCoordinator = createCloseLayerCoordinator()
let detachIpcListeners: (() => void) | undefined

const disposeDesktopSubsystems = async () => {
  detachIpcListeners?.()
  detachIpcListeners = undefined
  closeLayerCoordinator.dispose()
  notificationHud?.dispose()
  integrationsController?.dispose()
  await mcpAppsIpcController?.dispose()
  await openArtifactsController?.dispose()
  await intelligentUiController?.dispose()
  await hudPreviewPool?.dispose()
  artifactsIpcController?.dispose()
  artifactPopoutController?.dispose()
  artifactProtocolController?.dispose()
  artifactRegistry?.dispose()
  await mobileBridgeController?.dispose()
  workspaceInspectorController?.dispose()
  herdrController?.dispose()
}

const shutdown = createShutdownController({
  // Nothing was hosted yet (startup failed, or the app is still starting): nothing to stop.
  beforeQuit: async () => {
    const ok = hostController ? await hostController.beforeQuit() : true
    if (ok) {
      await disposeDesktopSubsystems()
    }
    return ok
  },
  quit: () => app.quit(),
  schedule: (task) => setImmediate(task),
  log: trace,
})

interface HideableWindow {
  isDestroyed(): boolean
  isFullScreen(): boolean
  setFullScreen(flag: boolean): void
  hide(): void
  once(event: 'leave-full-screen', listener: () => void): unknown
  off(event: 'leave-full-screen', listener: () => void): unknown
}

/** Exits macOS native fullscreen before hiding so Cmd+W never strands a black Space. */
export function createFullscreenHideController(isMac: boolean) {
  const pending = new WeakMap<HideableWindow, () => void>()

  const cancel = (window: HideableWindow) => {
    const onLeave = pending.get(window)
    if (!onLeave) return
    pending.delete(window)
    if (!window.isDestroyed()) {
      window.off('leave-full-screen', onLeave)
    }
  }

  const hide = (window: HideableWindow) => {
    if (window.isDestroyed() || pending.has(window)) return
    if (!isMac || !window.isFullScreen()) {
      window.hide()
      return
    }
    const onLeave = () => {
      if (pending.get(window) !== onLeave) return
      pending.delete(window)
      if (!window.isDestroyed()) window.hide()
    }
    pending.set(window, onLeave)
    window.once('leave-full-screen', onLeave)
    window.setFullScreen(false)
  }

  return { hide, cancel }
}

const windowHider = createFullscreenHideController(
  process.platform === 'darwin',
)

const createWindow = (hostError = false, initial?: ThemeAppearance) => {
  const prefs = loadPreferences(hostController?.userDataDir)
  activeZoomLevel = prefs.zoomLevel ?? 0
  const effective: ThemeAppearance = initial ?? prefs
  const preferredTheme = effective.theme ?? 'system'
  applyWindowTheme([], preferredTheme, { appearance: effective })
  const theme = resolveTheme(preferredTheme)
  const isMac = process.platform === 'darwin'
  const iconPath = isMac ? undefined : resolveAppIconPath(mainDir)
  const bounds = resolveWindowBounds(
    prefs.windowBounds,
    screen.getAllDisplays().map((display) => display.workArea),
  )
  const window = new BrowserWindow({
    title: environment.name,
    ...bounds,
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    show: false,
    ...windowMaterialOptions(theme, effective),
    ...(iconPath ? { icon: iconPath } : {}),
    ...(isMac
      ? {
          titleBarStyle: 'hiddenInset' as const,
          trafficLightPosition: { x: 20, y: 19 },
        }
      : {}),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(mainDir, 'preload.cjs'),
      zoomFactor: zoomLevelToFactor(activeZoomLevel),
    },
  })

  if (environment.name !== 'Vela')
    window.on('page-title-updated', (event) => event.preventDefault())
  let shown = false
  const reveal = () => {
    if (shown || window.isDestroyed()) return
    shown = true
    window.show()
  }
  window.once('ready-to-show', reveal)
  window.webContents.once('did-finish-load', reveal)

  let boundsSaveTimer: ReturnType<typeof setTimeout> | undefined
  const scheduleBoundsSave = () => {
    if (
      window.isDestroyed() ||
      window.isMinimized() ||
      window.isMaximized() ||
      window.isFullScreen()
    ) {
      return
    }
    if (boundsSaveTimer) clearTimeout(boundsSaveTimer)
    boundsSaveTimer = setTimeout(() => {
      boundsSaveTimer = undefined
      if (
        window.isDestroyed() ||
        window.isMinimized() ||
        window.isMaximized() ||
        window.isFullScreen()
      ) {
        return
      }
      try {
        savePreferences(
          { windowBounds: window.getBounds() },
          hostController?.userDataDir,
        )
      } catch (error) {
        console.error('Failed to save window bounds:', error)
      }
    }, 300)
  }
  window.on('resize', scheduleBoundsSave)
  window.on('move', scheduleBoundsSave)
  window.on('close', (event) => {
    if (
      (isMac || updates?.active) &&
      !switching &&
      shutdown.phase !== 'allowed'
    ) {
      event.preventDefault()
      windowHider.hide(window)
      return
    }
    windowHider.cancel(window)
  })
  const notifyWindowFocus = (focused: boolean) => {
    if (!window.isDestroyed()) {
      window.webContents.send(EVENT, {
        type: 'window_focus_changed',
        focused,
      })
    }
  }
  window.on('focus', () => {
    notifyWindowFocus(true)
    hostController?.notifyWindowFocused()
    herdrController?.notifyWindowFocused()
  })
  window.on('blur', () => notifyWindowFocus(false))
  window.on('show', () => {
    windowHider.cancel(window)
    hostController?.notifyWindowVisibilityChanged()
    syncHerdrVisibility()
    mobileBridgeController?.notifyWindowShown()
  })
  window.on('hide', () => {
    notifyWindowFocus(false)
    hostController?.notifyWindowVisibilityChanged()
    syncHerdrVisibility()
  })
  window.on('closed', () => {
    windowHider.cancel(window)
    if (boundsSaveTimer) {
      clearTimeout(boundsSaveTimer)
      boundsSaveTimer = undefined
    }
    syncHerdrVisibility()
    if (process.platform !== 'darwin' && getMainWindows().length === 0) {
      notificationHud?.dispose()
    }
  })

  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  const guardSubframeNavigation = (details: {
    url: string
    isMainFrame: boolean
    initiator?: Electron.WebFrameMain | null
    frame?: Electron.WebFrameMain | null
    preventDefault: () => void
  }) => {
    if (details.isMainFrame) return
    const parentFrame = details.frame?.parent
    const parentFrameUrl =
      parentFrame && parentFrame !== window.webContents.mainFrame
        ? parentFrame.url
        : null
    const navInput = {
      url: details.url,
      isMainFrame: details.isMainFrame,
      isInitiatedByMainFrame:
        details.initiator != null &&
        details.initiator === window.webContents.mainFrame,
      frameUrl: details.frame?.url,
      initiatorUrl: details.initiator?.url,
      parentFrameUrl,
    }
    const allowed = shouldAllowFrameNavigation(navInput, {
      allowOpenArtifactsFrame: (input) =>
        openArtifactsController?.client.isAllowedEmbedFrameNavigation(
          input.url,
          input,
        ) ?? false,
    })
    if (!allowed) details.preventDefault()
  }
  window.webContents.on('will-frame-navigate', guardSubframeNavigation)
  window.webContents.on('will-redirect', guardSubframeNavigation)
  window.webContents.on('dom-ready', () => {
    if (!window.isDestroyed()) {
      window.webContents.setZoomLevel(activeZoomLevel)
      notifyWindowFocus(window.isFocused())
    }
  })
  window.webContents.on('before-input-event', (event, input) => {
    const direction = resolveSecondaryZoomShortcut(input, process.platform)
    if (!direction) return
    event.preventDefault()
    applyWindowZoom(direction)
  })
  installDefaultContextMenu(window.webContents, getMainLocale)
  if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    const entry = process.argv.includes('--vela-specimen')
      ? 'specimen.html'
      : 'index.html'
    const url = new URL(entry, MAIN_WINDOW_VITE_DEV_SERVER_URL)
    if (hostError) {
      url.searchParams.set('hostError', '1')
    }
    void window.loadURL(url.href)
  } else {
    void window.loadFile(
      path.join(mainDir, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`),
      hostError
        ? {
            query: {
              hostError: '1',
            },
          }
        : undefined,
    )
  }
  return window
}

const showOrCreateMainWindow = (hostError: boolean): BrowserWindow => {
  const existing = getMainWindows()[0]
  if (existing) {
    windowHider.cancel(existing)
    if (existing.isMinimized()) existing.restore()
    if (process.platform === 'darwin') {
      app.focus({ steal: true })
    }
    existing.show()
    existing.focus()
    return existing
  }
  if (process.platform === 'darwin') {
    app.focus({ steal: true })
  }
  return createWindow(hostError, hostController?.initialTheme())
}

const primary = app.requestSingleInstanceLock({ executable: process.execPath })
async function startDesktop() {
  let hostError = false
  await hydrateDesktopProcessPath()
  syncMainLocaleFromPreferences()
  hudPreviewPool = createIntelligentUiPool({ mainDir, maxInstances: 2 })
  const renderMdxPreview = createPoolMdxPreviewRenderer(() => hudPreviewPool)
  notificationHud = createNotificationHudController({
    mainDir,
    getThemeAppearance: () => loadPreferences(hostController?.userDataDir),
    getNotificationStyle: () =>
      loadPreferences(hostController?.userDataDir).notificationStyle ?? 'hud',
    getLocale: getMainLocale,
  })
  try {
    hostController = await startHost({
      onShowWindow: () => showOrCreateMainWindow(hostError),
      onVelaSessionChanged: (sessionId) =>
        herdrController?.notifyVelaSessionChanged(sessionId),
      onVelaStreamDelta: (delta) =>
        herdrController?.notifyVelaStreamDelta(delta),
      presentAlert: notificationHud.presentAlert,
      renderMdxPreview,
      onLocaleChanged: (resolvedLocale) => {
        appIdentity?.setLocale(resolvedLocale)
        notificationHud?.updateLocale(resolvedLocale)
        updates?.refreshLocale()
      },
      onPreferencesChanged: (saved) => {
        notificationHud?.updateTheme(saved)
        openArtifactsController?.updateTheme(saved)
        if ((saved.notificationStyle ?? 'hud') !== 'hud') {
          notificationHud?.dismissAll()
        }
      },
      getHerdrLocalRoots: () => {
        const snapshot = herdrController?.client.getSnapshot()
        if (!snapshot) return []
        const roots: string[] = []
        for (const space of snapshot.docs['']?.spaces ?? []) {
          if (space.folder) roots.push(space.folder)
        }
        for (const terminal of snapshot.terminals) {
          if (terminal.machine !== null) continue
          if (terminal.foreground?.cwd) roots.push(terminal.foreground.cwd)
          if (terminal.cwd) roots.push(terminal.cwd)
        }
        return roots
      },
    })
  } catch (error) {
    hostError = true
    console.error('Vela startup failed:', error)
    if (
      environment.name === 'Vela Dev' &&
      error instanceof Error &&
      error.message.startsWith('Vela Dev build ')
    ) {
      const t = createTranslator(getMainLocale())
      void dialog.showMessageBox({
        type: 'warning',
        message: t('main.dialog.devStillWorking'),
        detail: error.message,
      })
    }
  }
  notificationHud?.updateLocale(
    hostController?.currentLocale() ?? getMainLocale(),
  )
  detachIpcListeners ??= attachDesktopIpcListeners({
    ipc: ipcMain,
    clipboard,
    closeLayerCoordinator,
    isAuthorized: isAuthorizedMainFrameSender,
  })
  session.defaultSession.setPermissionRequestHandler(
    (_contents, _permission, respond) => respond(false),
  )
  nativeTheme.on('updated', () => {
    const prefs = loadPreferences(hostController?.userDataDir)
    const windows = getMainWindows()
    applyWindowTheme(windows, prefs.theme, {
      syncThemeSource: false,
      appearance: prefs,
    })
    for (const window of windows) {
      window.webContents.send(EVENT, { type: 'system_theme_changed' })
    }
    notificationHud?.updateTheme(prefs)
    openArtifactsController?.updateTheme(prefs)
  })
  updates = setupUpdates({
    show: () => showOrCreateMainWindow(hostError),
    hostReady: !hostError,
    agentDir: hostController?.agentDir,
    async quit() {
      await disposeDesktopSubsystems()
      await hostController?.dispose()
      switching = true
      setImmediate(() => app.quit())
    },
  })
  herdrController = setupHerdrIpc(undefined, {
    fetchVelaMessages: hostController
      ? (input) => hostController!.fetchSessionMessages(input)
      : undefined,
    fetchVelaSessionTitle: hostController
      ? (sessionId) => hostController!.fetchSessionTitle(sessionId)
      : undefined,
    listVelaCandidates: hostController
      ? (cwd, limit) => hostController!.listVelaCandidates(cwd, limit)
      : undefined,
    listLocalVelaModels: hostController
      ? () => hostController!.herdrVela.listModels()
      : undefined,
    deleteLocalVelaSideSession: hostController
      ? (id, parentSessionId) =>
          hostController!.herdrVela.deleteSideSession(id, parentSessionId)
      : undefined,
    forkLocalVelaSession: hostController
      ? (input) => hostController!.herdrVela.forkSession(input)
      : undefined,
    velaAgentDir: hostController?.agentDir,
    userDataDir: hostController?.userDataDir,
    onShowWindow: () => showOrCreateMainWindow(hostError),
    isNotificationsMuted: () =>
      loadPreferences(hostController?.userDataDir).notificationsMuted === true,
    isNotificationsDisabled: () =>
      loadPreferences(hostController?.userDataDir).notificationStyle === 'off',
    getLocale: getMainLocale,
    presentAlert: notificationHud.presentAlert,
    renderMdxPreview,
  })
  const getWorkspaceResolver = () => ({
    getHerdrClient: () => herdrController?.client,
    resolveSessionCwd: hostController
      ? (sessionId: string) =>
          hostController!.resolveSessionWorkspaceCwd(sessionId)
      : undefined,
  })
  workspaceInspectorController = setupWorkspaceInspectorIpc(
    getWorkspaceResolver,
    { router: herdrController.router },
  )
  mobileBridgeController = setupMobileBridgeIpc({
    herdrController,
    workspaceResolver: getWorkspaceResolver,
    userDataDir: hostController?.userDataDir,
    isVelaDaemonConnected: () => hostController?.isDaemonConnected() ?? false,
  })
  artifactRegistry = createArtifactRegistry({
    onRevoke: (token) => {
      artifactPopoutController?.closeByToken(token)
    },
  })
  const artifactWorkspaceProxy =
    createArtifactWorkspaceProxy(getWorkspaceResolver)
  artifactPopoutController = createArtifactPopoutController({
    registry: artifactRegistry,
    workspaceProxy: artifactWorkspaceProxy,
    getThemeAppearance: () => loadPreferences(hostController?.userDataDir),
    allowOpenArtifactsSubframe: (url, context) =>
      openArtifactsController?.client.isAllowedEmbedFrameNavigation(
        url,
        context,
      ) ?? false,
  })
  artifactProtocolController = installArtifactProtocol(
    session.defaultSession,
    artifactRegistry,
    artifactWorkspaceProxy,
    {
      mainDir,
      getParentOrigin: () =>
        MAIN_WINDOW_VITE_DEV_SERVER_URL
          ? new URL(MAIN_WINDOW_VITE_DEV_SERVER_URL).origin
          : undefined,
    },
  )
  artifactsIpcController = setupArtifactsIpc({
    registry: artifactRegistry,
    getWorkspaceResolver,
    getOpenArtifactsOrigin: () =>
      openArtifactsController?.getActiveOrigin() ?? null,
    openPopout: (handle, title) =>
      artifactPopoutController?.open(handle, title) ?? false,
    openPopoutUrl: (input) => artifactPopoutController?.openUrl(input) ?? false,
    openMcpAppPopout: (input) =>
      artifactPopoutController?.openMcpApp(input) ?? false,
    closePopoutByToken: (token) =>
      artifactPopoutController?.closeByToken(token),
    closePopoutByScope: (scope) =>
      artifactPopoutController?.closeByScope(scope),
    openInBrowser: (token) =>
      artifactPopoutController
        ? artifactPopoutController.openInBrowser(token)
        : Promise.resolve(false),
    readText: (token) =>
      artifactPopoutController
        ? artifactPopoutController.readText(token)
        : Promise.reject(
            new Error('Artifact text reader handler is unavailable'),
          ),
    saveFile: (input, context) =>
      artifactPopoutController
        ? artifactPopoutController.saveFile(input, context)
        : Promise.resolve({ saved: false }),
    copyImage: (input) =>
      artifactPopoutController
        ? artifactPopoutController.copyImage(input)
        : Promise.resolve(false),
  })
  intelligentUiController = setupIntelligentUiIpc({ mainDir })
  openArtifactsController = setupOpenArtifactsIpc({
    initialAppearance: hostController?.initialTheme(),
    submitVelaSession: hostController
      ? (sessionId, text) => hostController!.submitSessionWake(sessionId, text)
      : undefined,
    getHerdrClient: () => herdrController?.client,
  })
  mcpAppsIpcController = setupMcpAppsIpc({
    registry: artifactRegistry,
    getAgentDir: () => hostController?.agentDir ?? environment.agentDir,
    resolveSessionCwd: hostController
      ? (sessionId) => hostController!.resolveSessionWorkspaceCwd(sessionId)
      : undefined,
  })
  integrationsController = setupIntegrationsIpc({
    velaAgentDir: hostController?.agentDir ?? environment.agentDir,
    userDataDir:
      hostController?.userDataDir ?? safeUserDataDir(environment.agentDir),
    openArtifactsAgents: openArtifactsController.agentManager,
    openArtifactsRuntimeVersion: openArtifactsController.runtimeVersion,
    router: herdrController.router,
  })
  createWindow(hostError, hostController?.initialTheme())
  appIdentity = configureAppIdentity({
    onCheckUpdates: () => updates?.request(),
    mainDir,
    initialLocale: hostController?.currentLocale() ?? getMainLocale(),
    onZoom: applyWindowZoom,
    onCloseLayerOrWindow: () => {
      const focused = BrowserWindow.getFocusedWindow()
      if (!focused || focused.isDestroyed()) return
      if (getMainWindows().includes(focused)) {
        closeLayerCoordinator.requestClose(focused)
      } else {
        focused.close()
      }
    },
    onOpenSettings: (section) => {
      const win = showOrCreateMainWindow(hostError)
      const send = () => {
        if (!win.isDestroyed()) {
          win.webContents.send(EVENT, { type: 'open_settings', section })
        }
      }
      if (win.webContents.isLoading()) {
        win.webContents.once('did-finish-load', send)
      } else {
        send()
      }
    },
  })
  app.on('activate', () => {
    showOrCreateMainWindow(hostError)
  })
}

if (!primary) app.quit()
else void app.whenReady().then(startDesktop)

app.on('window-all-closed', () => {
  trace('Desktop shutdown: window-all-closed')
  if (process.platform !== 'darwin') app.quit()
})

app.on('second-instance', (_event, args, _cwd, data) => {
  if (args.includes('--vela-desktop-update')) {
    if (
      !data ||
      typeof data !== 'object' ||
      !('executable' in data) ||
      data.executable !== process.execPath
    ) {
      const t = createTranslator(
        syncMainLocaleFromPreferences(hostController?.userDataDir),
      )
      dialog.showErrorBox(
        t('main.dialog.anotherInstanceTitle'),
        t('main.dialog.anotherInstanceBody'),
      )
    } else if (updates) updates.request()
    else process.argv.push('--vela-desktop-update')
  } else if (updates) showOrCreateMainWindow(!hostController)
})

app.on('before-quit', (event) => {
  if (!primary || switching) return
  if (updates?.active) {
    event.preventDefault()
    for (const window of getMainWindows()) windowHider.hide(window)
    return
  }
  for (const window of getMainWindows()) windowHider.cancel(window)
  shutdown.handleBeforeQuit(event)
})
