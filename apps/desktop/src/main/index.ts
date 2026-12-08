import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow, nativeTheme, screen, session } from 'electron'
import tokens from '../../design/tokens.json'
import { EVENT, type ThemePreference } from '../shared/bridge.ts'
import { configureAppIdentity, resolveAppIconPath } from './app-identity.ts'
import { installDefaultContextMenu } from './context-menu.ts'
import { type DesktopHostController, startHost } from './host.ts'
import { loadPreferences, savePreferences } from './preferences.ts'
import { createShutdownController } from './shutdown.ts'
import {
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  resolveWindowBounds,
} from './window-bounds.ts'

const mainDir = path.dirname(fileURLToPath(import.meta.url))
const canvas = tokens.tokens['vela-white']

type ResolvedTheme = keyof typeof canvas

function resolveTheme(
  preferredTheme: ThemePreference = 'system',
): ResolvedTheme {
  if (preferredTheme !== 'system') return preferredTheme
  if (nativeTheme.shouldUseHighContrastColors) return 'high-contrast'
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
}

let hostController: DesktopHostController | undefined
/** The pre-listen trace is what the verification scripts read; keep the wording stable. */
const trace = (message: string) => {
  if (process.env.VELA_DESKTOP_TRACE === '1') console.log(message)
}
const shutdown = createShutdownController({
  // Nothing was hosted yet (startup failed, or the app is still starting): nothing to stop.
  beforeQuit: async () => (hostController ? hostController.beforeQuit() : true),
  quit: () => app.quit(),
  schedule: (task) => setImmediate(task),
  log: trace,
})

const createWindow = (
  hostError = false,
  preferredTheme: ThemePreference = 'system',
) => {
  const theme = resolveTheme(preferredTheme)
  const isMac = process.platform === 'darwin'
  const iconPath = isMac ? undefined : resolveAppIconPath(mainDir)
  const prefs = loadPreferences(hostController?.userDataDir)
  const bounds = resolveWindowBounds(
    prefs.windowBounds,
    screen.getAllDisplays().map((display) => display.workArea),
  )
  const window = new BrowserWindow({
    title: 'Vela',
    ...bounds,
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    show: false,
    backgroundColor: canvas[theme],
    ...(iconPath ? { icon: iconPath } : {}),
    ...(isMac
      ? {
          titleBarStyle: 'hiddenInset' as const,
          trafficLightPosition: { x: 16, y: 17 },
        }
      : {}),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(mainDir, 'preload.cjs'),
    },
  })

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
      savePreferences(
        { windowBounds: window.getBounds() },
        hostController?.userDataDir,
      )
    }, 300)
  }
  window.on('resize', scheduleBoundsSave)
  window.on('move', scheduleBoundsSave)
  window.on('close', (event) => {
    if (isMac && shutdown.phase !== 'allowed') {
      event.preventDefault()
      window.hide()
    }
  })
  window.on('show', () => hostController?.notifyWindowVisibilityChanged())
  window.on('hide', () => hostController?.notifyWindowVisibilityChanged())
  window.on('closed', () => {
    if (boundsSaveTimer) {
      clearTimeout(boundsSaveTimer)
      boundsSaveTimer = undefined
    }
  })

  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  installDefaultContextMenu(window.webContents)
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
  const existing = BrowserWindow.getAllWindows().find(
    (window) => !window.isDestroyed(),
  )
  if (existing) {
    if (existing.isMinimized()) existing.restore()
    existing.show()
    existing.focus()
    return existing
  }
  return createWindow(hostError, hostController?.initialTheme())
}

void app.whenReady().then(async () => {
  let hostError = false
  try {
    hostController = await startHost({
      onShowWindow: () => showOrCreateMainWindow(hostError),
    })
  } catch (error) {
    hostError = true
    console.error('Vela startup failed:', error)
  }
  session.defaultSession.setPermissionRequestHandler(
    (_contents, _permission, respond) => respond(false),
  )
  nativeTheme.on('updated', () => {
    const preferred = loadPreferences(hostController?.userDataDir).theme
    const bg = canvas[resolveTheme(preferred)]
    for (const window of BrowserWindow.getAllWindows()) {
      if (window.isDestroyed()) continue
      window.setBackgroundColor(bg)
      window.webContents.send(EVENT, { type: 'system_theme_changed' })
    }
  })
  createWindow(hostError, hostController?.initialTheme())
  configureAppIdentity({
    mainDir,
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
})

app.on('window-all-closed', () => {
  trace('Desktop shutdown: window-all-closed')
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', (event) => shutdown.handleBeforeQuit(event))
