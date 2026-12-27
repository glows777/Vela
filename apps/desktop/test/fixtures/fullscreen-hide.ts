import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

mock.module('../../src/main/host.ts', () => ({
  startHost: async () => {
    throw new Error('Unexpected startHost')
  },
}))
mock.module('../../src/main/updates/controller.ts', () => ({
  setupUpdates: () => ({ request: () => {}, active: false }),
}))
mock.module('../../src/main/integrations/ipc.ts', () => ({
  setupIntegrationsIpc: () => ({ dispose: () => {} }),
}))
mock.module('../../src/main/projects/ipc.ts', () => ({
  setupSingleCoreDesktopSubsystems: async () => {
    throw new Error('Unexpected setupSingleCoreDesktopSubsystems')
  },
}))
mock.module('@glows777/vela/internal/daemon/paths', () => ({
  resolveDaemonPaths: () => ({}),
}))
mock.module('@glows777/vela/internal/shared/environment', () => ({
  selectEnvironment: () => ({
    name: 'Vela',
    agentDir: process.env.VELA_DIR ?? '/tmp',
    root: process.env.VELA_DIR ?? '/tmp',
  }),
  entryEnvironment: { name: 'Vela' },
  isolatedPath: (_r: string, p: string) => p,
  assertPrivateFile: () => {},
}))
mock.module('@glows777/vela/internal/shared/desktop-installation', () => ({
  currentDesktopInstallation: () => undefined,
  requireWritableDesktop: () => {},
}))
mock.module('@glows777/vela/internal/desktop-installation', () => ({
  currentDesktopInstallation: () => undefined,
  requireWritableDesktop: () => {},
}))
mock.module('@glows777/vela/internal/updates/coordinator', () => ({
  readUpdate: () => undefined,
}))

mock.module('electron', () => ({
  app: {
    requestSingleInstanceLock: () => false,
    quit: () => {},
    on: () => {},
    whenReady: () => new Promise(() => {}),
    commandLine: { getSwitchValue: () => '' },
    getPath: () => process.env.VELA_DIR ?? '/tmp',
    setName: () => {},
    setPath: () => {},
    setAppLogsPath: () => {},
    isPackaged: false,
    getVersion: () => '0.0.0',
  },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: {},
  nativeTheme: { on: () => {} },
  screen: { getAllDisplays: () => [] },
  session: {
    defaultSession: {
      setPermissionRequestHandler: () => {},
      protocol: { handle: () => {}, unhandle: () => {} },
    },
  },
  protocol: { registerSchemesAsPrivileged: () => {} },
  clipboard: {},
  ClipboardItem: class {},
  ipcMain: { handle: () => {}, removeHandler: () => {} },
  shell: {},
  net: { fetch: async () => new Response(null), isOnline: () => false },
  safeStorage: {},
  powerMonitor: { on: () => {}, off: () => {} },
  Notification: class {},
  Menu: { setApplicationMenu: () => {}, buildFromTemplate: () => ({}) },
  Tray: class {},
  nativeImage: { createFromPath: () => ({}) },
}))

const { createFullscreenHideController } = await import(
  '../../src/main/index.ts'
)

class FakeWindow extends EventEmitter {
  destroyed = false
  fullscreen = false
  hideCalls = 0
  setFullScreenCalls: boolean[] = []
  isDestroyed() {
    return this.destroyed
  }
  isFullScreen() {
    return this.fullscreen
  }
  setFullScreen(flag: boolean) {
    this.setFullScreenCalls.push(flag)
    this.fullscreen = flag
  }
  hide() {
    this.hideCalls += 1
  }
}

// macOS fullscreen: exit fullscreen first, hide on leave-full-screen; double Cmd+W is a no-op.
const mac = createFullscreenHideController(true)
const win1 = new FakeWindow()
win1.fullscreen = true
mac.hide(win1)
mac.hide(win1)
assert.deepEqual(win1.setFullScreenCalls, [false])
assert.equal(win1.hideCalls, 0)
assert.equal(win1.listenerCount('leave-full-screen'), 1)
win1.emit('leave-full-screen')
assert.equal(win1.hideCalls, 1)
assert.equal(win1.listenerCount('leave-full-screen'), 0)

// Reopening mid-transition cancels the pending hide so the window stays visible.
const win2 = new FakeWindow()
win2.fullscreen = true
mac.hide(win2)
assert.equal(win2.hideCalls, 0)
mac.cancel(win2)
assert.equal(win2.listenerCount('leave-full-screen'), 0)
win2.emit('leave-full-screen')
assert.equal(win2.hideCalls, 0)

// Window destroyed mid-transition never calls hide().
const win3 = new FakeWindow()
win3.fullscreen = true
mac.hide(win3)
win3.destroyed = true
win3.emit('leave-full-screen')
assert.equal(win3.hideCalls, 0)

// Non-fullscreen macOS and non-macOS fullscreen hide immediately.
const win4 = new FakeWindow()
mac.hide(win4)
assert.equal(win4.hideCalls, 1)
assert.deepEqual(win4.setFullScreenCalls, [])

const linux = createFullscreenHideController(false)
const win5 = new FakeWindow()
win5.fullscreen = true
linux.hide(win5)
assert.equal(win5.hideCalls, 1)
assert.deepEqual(win5.setFullScreenCalls, [])

// Cancelling every open window (as before-quit does) keeps fullscreen windows visible for the quit sheet.
const win6 = new FakeWindow()
const win7 = new FakeWindow()
win6.fullscreen = true
win7.fullscreen = true
mac.hide(win6)
mac.hide(win7)
for (const win of [win6, win7]) mac.cancel(win)
win6.emit('leave-full-screen')
win7.emit('leave-full-screen')
assert.equal(win6.hideCalls, 0)
assert.equal(win7.hideCalls, 0)

console.log(JSON.stringify({ ok: true }))
