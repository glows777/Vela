import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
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
import {
  type DesktopPreferences,
  EVENT,
  type ThemeAppearance,
} from '../shared/bridge.ts'
import {
  createTranslator,
  resolveLocale,
  type SupportedLocale,
} from '../shared/i18n/index.ts'
import { createPoolMdxPreviewRenderer } from '../shared/intelligent-ui/mdx-preview.ts'
import {
  type AppIdentityController,
  configureAppIdentity,
  resolveAppIconPath,
} from './app-identity.ts'
import {
  type DesktopArtifactBundle,
  setupDesktopArtifactBundle,
} from './artifacts/desktop-bundle.ts'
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
import { getMainLocale, setMainLocale } from './i18n.ts'
import {
  createIntelligentUiPool,
  type IntelligentUiPool,
} from './intelligent-ui/pool.ts'
import { hydrateDesktopProcessPath } from './login-shell-path.ts'
import {
  createNotificationHudController,
  type NotificationHudController,
} from './notification-hud.ts'
import { filterMainWindows } from './notification-hud-model.ts'
import { loadPreferences, savePreferences } from './preferences.ts'
import {
  type SingleCoreDesktopSubsystems,
  setupSingleCoreDesktopSubsystems,
} from './projects/ipc.ts'
import { createShutdownController } from './shutdown.ts'
import { scheduleVelaDbBackupCompaction } from './storage-maintenance.ts'
import { setupUpdates } from './updates/controller.ts'
import {
  attachMainWindowEvents,
  attachWindowBoundsPersistence,
  configureIsolatedElectronProfile,
  createFullscreenHideController,
  createSubframeNavigationGuard,
  deliverOpenSettings,
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  resolveWindowBounds,
  showOrFocusMainWindow,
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

const environment = selectEnvironment(process.env)
configureIsolatedElectronProfile(app, environment, {
  join: path.join,
  isolatedPath,
  assertPrivateFile,
  mkdirPrivate: (dir) => mkdirSync(dir, { recursive: true, mode: 0o700 }),
})

registerArtifactScheme()

const mainDir = path.dirname(fileURLToPath(import.meta.url))
const safeUserDataDir = () => {
  try {
    return app.getPath('userData')
  } catch {
    return environment.agentDir
  }
}

let updates: ReturnType<typeof setupUpdates> | undefined
let switching = false
let singleCore: SingleCoreDesktopSubsystems | undefined
let artifactRegistry: ArtifactRegistry | undefined
let artifactProtocol: ArtifactProtocolController | undefined
let artifactBundle: DesktopArtifactBundle | undefined
let intelligentUiPool: IntelligentUiPool | undefined
let notificationHud: NotificationHudController | undefined
let appIdentity: AppIdentityController | undefined
let activeZoomLevel = 0

const readSystemLanguages = (): readonly string[] => {
  const preferred = app.getPreferredSystemLanguages()
  const fallback = app.getLocale()
  return fallback ? [...preferred, fallback] : preferred
}

const syncMainLocale = (userDataDir = safeUserDataDir()) => {
  const resolved = resolveLocale(
    loadPreferences(userDataDir).locale,
    readSystemLanguages(),
  )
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
    savePreferences({ zoomLevel: activeZoomLevel }, safeUserDataDir())
  } catch (error) {
    console.error('Failed to save window zoom level:', error)
  }
}

const syncHerdrVisibility = () => {
  singleCore?.herdrController.notifyWindowVisibility(
    getMainWindows().some((win) => win.isVisible()),
  )
}

/** The pre-listen trace is what the verification scripts read; keep the wording stable. */
const trace = (message: string) => {
  if (process.env.VELA_DESKTOP_TRACE === '1') console.log(message)
}

const closeLayerCoordinator = createCloseLayerCoordinator()
let detachIpcListeners: (() => void) | undefined
let cancelStorageMaintenance: (() => Promise<void>) | undefined

const disposeDesktopSubsystems = async () => {
  await cancelStorageMaintenance?.()
  cancelStorageMaintenance = undefined
  detachIpcListeners?.()
  detachIpcListeners = undefined
  closeLayerCoordinator.dispose()
  notificationHud?.dispose()
  await artifactBundle?.dispose()
  await intelligentUiPool?.dispose()
  artifactProtocol?.dispose()
  artifactRegistry?.dispose()
  await singleCore?.dispose()
  artifactBundle = undefined
  intelligentUiPool = undefined
  artifactProtocol = undefined
  artifactRegistry = undefined
  singleCore = undefined
}

const shutdown = createShutdownController({
  beforeQuit: async () => {
    await disposeDesktopSubsystems()
    return true
  },
  quit: () => app.quit(),
  schedule: (task) => setImmediate(task),
  log: trace,
})

const windowHider = createFullscreenHideController(
  process.platform === 'darwin',
)

const createWindow = (initial?: ThemeAppearance) => {
  const userDataDir = safeUserDataDir()
  const prefs = loadPreferences(userDataDir)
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

  if (environment.name !== 'Vela') {
    window.on('page-title-updated', (event) => event.preventDefault())
  }
  let shown = false
  const reveal = () => {
    if (shown || window.isDestroyed()) return
    shown = true
    window.show()
  }
  window.once('ready-to-show', reveal)
  window.webContents.once('did-finish-load', reveal)

  attachWindowBoundsPersistence(window, (nextBounds) =>
    savePreferences({ windowBounds: nextBounds }, userDataDir),
  )
  attachMainWindowEvents(window, {
    eventChannel: EVENT,
    isMac,
    windowHider,
    shouldHideOnClose: () =>
      (isMac || Boolean(updates?.active)) &&
      !switching &&
      shutdown.phase !== 'allowed',
    getZoomLevel: () => activeZoomLevel,
    onFocus: () => singleCore?.herdrController.notifyWindowFocused(),
    onShow: () => singleCore?.mobileBridgeController.notifyWindowShown(),
    onVisibilityChange: syncHerdrVisibility,
    onLastNonMacWindowClosed: () => notificationHud?.dispose(),
    hasRemainingMainWindows: () => getMainWindows().length > 0,
  })

  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  const guardSubframeNavigation = createSubframeNavigationGuard({
    getMainFrame: () => window.webContents.mainFrame,
    shouldAllow: (details) =>
      shouldAllowFrameNavigation(details, {
        allowOpenArtifactsFrame: (input) =>
          artifactBundle?.isAllowedEmbedFrameNavigation(input.url, input) ??
          false,
      }),
  })
  window.webContents.on('will-frame-navigate', guardSubframeNavigation)
  window.webContents.on('will-redirect', guardSubframeNavigation)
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
    void window.loadURL(new URL(entry, MAIN_WINDOW_VITE_DEV_SERVER_URL).href)
  } else {
    void window.loadFile(
      path.join(mainDir, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`),
    )
  }
  return window
}

const showOrCreateMainWindow = (): BrowserWindow =>
  showOrFocusMainWindow({
    getExisting: () => getMainWindows()[0],
    create: () => createWindow(loadPreferences(safeUserDataDir())),
    cancelHide: (win) => windowHider.cancel(win),
    onFocusApp:
      process.platform === 'darwin'
        ? () => app.focus({ steal: true })
        : undefined,
  })

const primary = app.requestSingleInstanceLock({ executable: process.execPath })
async function startDesktop() {
  await hydrateDesktopProcessPath()
  const resolvedAgentDir = environment.agentDir
  const resolvedUserDataDir = safeUserDataDir()
  const initialLocale = syncMainLocale(resolvedUserDataDir)
  intelligentUiPool = createIntelligentUiPool({ mainDir })
  const renderMdxPreview = createPoolMdxPreviewRenderer(() => intelligentUiPool)
  notificationHud = createNotificationHudController({
    mainDir,
    getThemeAppearance: () => loadPreferences(resolvedUserDataDir),
    getNotificationStyle: () =>
      loadPreferences(resolvedUserDataDir).notificationStyle ?? 'hud',
    getLocale: getMainLocale,
  })
  notificationHud.updateLocale(initialLocale)

  const handleLocaleChanged = (resolvedLocale: SupportedLocale) => {
    appIdentity?.setLocale(resolvedLocale)
    notificationHud?.updateLocale(resolvedLocale)
    updates?.refreshLocale()
  }
  const handlePreferencesChanged = (saved: DesktopPreferences) => {
    notificationHud?.updateTheme(saved)
    artifactBundle?.updateTheme(saved)
    if ((saved.notificationStyle ?? 'hud') !== 'hud') {
      notificationHud?.dismissAll()
    }
  }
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
    const prefs = loadPreferences(resolvedUserDataDir)
    const windows = getMainWindows()
    applyWindowTheme(windows, prefs.theme, {
      syncThemeSource: false,
      appearance: prefs,
    })
    for (const win of windows) {
      win.webContents.send(EVENT, { type: 'system_theme_changed' })
    }
    notificationHud?.updateTheme(prefs)
    artifactBundle?.updateTheme(prefs)
  })

  updates = setupUpdates({
    show: () => showOrCreateMainWindow(),
    hostReady: true,
    async quit() {
      await disposeDesktopSubsystems()
      switching = true
      setImmediate(() => app.quit())
    },
  })

  singleCore = await setupSingleCoreDesktopSubsystems({
    agentDir: resolvedAgentDir,
    userDataDir: resolvedUserDataDir,
    mainDir,
    onShowWindow: () => showOrCreateMainWindow(),
    getLocale: getMainLocale,
    presentAlert: notificationHud.presentAlert,
    renderMdxPreview,
    onPreferencesChanged: handlePreferencesChanged,
    onLocaleChanged: handleLocaleChanged,
  })

  artifactRegistry = createArtifactRegistry({
    onRevoke: (token) => artifactBundle?.popout.closeByToken(token),
  })
  const artifactWorkspaceProxy = createArtifactWorkspaceProxy(
    singleCore.getWorkspaceResolver,
  )
  artifactProtocol = installArtifactProtocol(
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
  artifactBundle = setupDesktopArtifactBundle({
    mainDir,
    agentDir: resolvedAgentDir,
    userDataDir: resolvedUserDataDir,
    registry: artifactRegistry,
    workspaceProxy: artifactWorkspaceProxy,
    getWorkspaceResolver: singleCore.getWorkspaceResolver,
    herdrController: singleCore.herdrController,
    intelligentUiPool,
  })

  createWindow(loadPreferences(resolvedUserDataDir))
  appIdentity = configureAppIdentity({
    onCheckUpdates: () => updates?.request(),
    mainDir,
    initialLocale,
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
    onOpenSettings: (section) =>
      deliverOpenSettings(showOrCreateMainWindow(), EVENT, section),
  })
  app.on('activate', () => showOrCreateMainWindow())
  cancelStorageMaintenance = scheduleVelaDbBackupCompaction({
    velaAgentDir: resolvedAgentDir,
    onError: (error) => {
      console.error('Background vela.db backup compaction failed:', error)
    },
  })
}

if (!primary) app.quit()
else void app.whenReady().then(startDesktop)

app.on('window-all-closed', () => {
  trace('Desktop shutdown: window-all-closed')
  if (process.platform !== 'darwin') app.quit()
})

app.on('second-instance', (_event, args, _cwd, data) => {
  const isAuthorizedSecondInstanceUpdate =
    Boolean(data && typeof data === 'object' && 'executable' in data) &&
    (data as { executable?: unknown }).executable === process.execPath
  if (args.includes('--vela-desktop-update')) {
    if (!isAuthorizedSecondInstanceUpdate) {
      const t = createTranslator(syncMainLocale())
      dialog.showErrorBox(
        t('main.dialog.anotherInstanceTitle'),
        t('main.dialog.anotherInstanceBody'),
      )
    } else if (updates) updates.request()
    else process.argv.push('--vela-desktop-update')
  } else if (updates) showOrCreateMainWindow()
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
