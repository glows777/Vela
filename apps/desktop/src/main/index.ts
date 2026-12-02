import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow, nativeTheme, session } from 'electron'
import tokens from '../../design/tokens.json'
import type { ThemePreference } from '../shared/bridge.ts'
import { type DesktopHostController, startHost } from './host.ts'
import { createShutdownController } from './shutdown.ts'

const mainDir = path.dirname(fileURLToPath(import.meta.url))
const canvas = tokens.tokens['vela-white']

const createWindow = (
  hostError = false,
  preferredTheme: ThemePreference = 'system',
) => {
  const colorScheme = nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
  const theme =
    preferredTheme !== 'system'
      ? preferredTheme
      : nativeTheme.shouldUseHighContrastColors
        ? 'high-contrast'
        : colorScheme
  const isMac = process.platform === 'darwin'
  const window = new BrowserWindow({
    title: 'Vela',
    width: 1180,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    backgroundColor: canvas[theme],
    ...(isMac
      ? {
          titleBarStyle: 'hiddenInset' as const,
          trafficLightPosition: { x: 16, y: 15 },
        }
      : {}),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(mainDir, 'preload.cjs'),
    },
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => event.preventDefault())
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
  // Only reachable after the confirmation and cleanup settled and quit() still left the
  // process running, so the app cannot stay resident with no window (#651).
  exit: (code) => app.exit(code),
  schedule: (task) => setImmediate(task),
  delay: (task, ms) => setTimeout(task, ms),
  cancelDelay: (handle) =>
    clearTimeout(handle as ReturnType<typeof setTimeout>),
  log: trace,
})
void app.whenReady().then(async () => {
  let hostError = false
  try {
    hostController = await startHost()
  } catch (error) {
    hostError = true
    console.error('Vela startup failed:', error)
  }
  session.defaultSession.setPermissionRequestHandler(
    (_contents, _permission, respond) => respond(false),
  )
  createWindow(hostError, hostController?.initialTheme())
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0)
      createWindow(hostError, hostController?.initialTheme())
  })
})

app.on('window-all-closed', () => {
  trace('Desktop shutdown: window-all-closed')
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', (event) => shutdown.handleBeforeQuit(event))
app.on('will-quit', () => shutdown.handleWillQuit())
