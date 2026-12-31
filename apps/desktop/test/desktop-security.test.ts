import { afterEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { checkDesktopSecurity } from '../scripts/check.ts'

const DESKTOP_ROOT = resolve(import.meta.dir, '..')
const dirs: string[] = []

afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true })
})

async function makeDesktopFixture(
  files: Record<string, string>,
): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'vela-desktop-sec-'))
  dirs.push(root)
  const base: Record<string, string> = {
    'src/main/index.ts': `
      registerArtifactScheme()
      app.whenReady().then(() => {
        installArtifactProtocol(session.defaultSession, registry, proxy)
      })
      new BrowserWindow({
        webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true }
      })
      window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      window.webContents.on('will-navigate', (e) => e.preventDefault())
      window.webContents.on('will-frame-navigate', (e) => e.preventDefault())
      session.defaultSession.setPermissionRequestHandler((_c, _p, r) => r(false))
    `,
    'src/main/artifacts/protocol.ts': `
      protocol.registerSchemesAsPrivileged([{ scheme: 'vela-artifact', privileges: { standard: true, secure: true } }])
      targetSession.protocol.handle('vela-artifact', handler)
    `,
    'index.html':
      '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\'; frame-src vela-artifact: http://127.0.0.1:*" />',
    'specimen.html':
      '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\'" />',
    'src/preload/index.ts':
      "contextBridge.exposeInMainWorld('vela', { ping: () => true })",
  }
  for (const [rel, content] of Object.entries({ ...base, ...files })) {
    const abs = join(root, rel)
    await mkdir(join(abs, '..'), { recursive: true })
    await writeFile(abs, content, 'utf8')
  }
  return root
}

test('checkDesktopSecurity passes on apps/desktop', async () => {
  expect(await checkDesktopSecurity(DESKTOP_ROOT)).toEqual([])
})

test('checkDesktopSecurity rejects weakened Electron flags, CSP, direct createRuntime, and raw ipcRenderer', async () => {
  const bad = await makeDesktopFixture({
    'src/main/index.ts':
      'new BrowserWindow({ webPreferences: { nodeIntegration: true } })',
    'index.html':
      '<meta http-equiv="Content-Security-Policy" content="default-src *; script-src \'self\' \'unsafe-inline\'" />',
    'src/main/bad.ts':
      "import { createRuntime } from '@glows777/vela'\nvoid createRuntime\n",
    'src/main/desktop-maintenance.ts':
      'const withPreferences = (s: object) => ({ ...s, ...prefs })\nvoid withPreferences\n',
    'src/main/preferences.ts':
      'const flag = parsed?.confirmSessionDelete !== false\nvoid flag\n',
    'src/preload/index.ts':
      "contextBridge.exposeInMainWorld('ipc', ipcRenderer)",
  })
  const errors = (await checkDesktopSecurity(bad)).join('\n')
  expect(errors).toContain('nodeIntegration: false')
  expect(errors).toContain('contextIsolation: true')
  expect(errors).toContain('sandbox: true')
  expect(errors).toContain('setWindowOpenHandler')
  expect(errors).toContain("default-src 'self'")
  expect(errors).toContain('unsafe-inline')
  expect(errors).toContain('src/main/bad.ts: imports createRuntime')
  expect(errors).toContain(
    'src/main/desktop-maintenance.ts: map DesktopPreferences fields',
  )
  expect(errors).toContain(
    'src/main/preferences.ts: use strict typeof boolean checks',
  )
  expect(errors).toContain('must not expose raw ipcRenderer')

  const missingMaintenance = await makeDesktopFixture({})
  const missingErrors = (await checkDesktopSecurity(missingMaintenance)).join(
    '\n',
  )
  expect(missingErrors).toContain(
    'src/main/desktop-maintenance.ts: missing expected preferences handler file',
  )
})

test('checkDesktopSecurity rejects deprecated sync safeStorage APIs in src/main while allowing Electron 45 async APIs and src/main/testing', async () => {
  const badSync = await makeDesktopFixture({
    'src/main/desktop-maintenance.ts': 'export const ok = true\n',
    'src/main/direct.ts': `
      import { safeStorage } from 'electron'
      export function check() {
        return safeStorage.isEncryptionAvailable() && safeStorage.encryptString('a') && safeStorage.decryptString(Buffer.from('a'))
      }
    `,
    'src/main/aliased.ts': `
      import { safeStorage as ss } from 'electron'
      import * as electron from 'electron'
      const { encryptString } = ss
      const { safeStorage: { decryptString } } = electron
      export const x = [encryptString, decryptString, electron.safeStorage.isEncryptionAvailable()]
    `,
    'src/main/dynamic.ts': `
      export async function load() {
        const { safeStorage: dyn } = await import('electron')
        const { safeStorage: { decryptString } } = await import('electron')
        return [dyn.encryptString('a'), decryptString]
      }
    `,
    'src/main/testing/harness.ts': `
      import { safeStorage } from 'electron'
      export const ignored = safeStorage.isEncryptionAvailable()
    `,
  })
  const errors = (await checkDesktopSecurity(badSync)).join('\n')
  expect(errors).toContain(
    'src/main/direct.ts:4: uses deprecated sync safeStorage.isEncryptionAvailable',
  )
  expect(errors).toContain(
    'src/main/direct.ts:4: uses deprecated sync safeStorage.encryptString',
  )
  expect(errors).toContain(
    'src/main/direct.ts:4: uses deprecated sync safeStorage.decryptString',
  )
  expect(errors).toContain(
    'src/main/aliased.ts:4: uses deprecated sync safeStorage.encryptString',
  )
  expect(errors).toContain(
    'src/main/aliased.ts:5: uses deprecated sync safeStorage.decryptString',
  )
  expect(errors).toContain(
    'src/main/aliased.ts:6: uses deprecated sync safeStorage.isEncryptionAvailable',
  )
  expect(errors).toContain(
    'src/main/dynamic.ts:4: uses deprecated sync safeStorage.decryptString',
  )
  expect(errors).toContain(
    'src/main/dynamic.ts:5: uses deprecated sync safeStorage.encryptString',
  )
  expect(errors).toContain('isAsyncEncryptionAvailable')
  expect(errors).toContain('encryptStringAsync')
  expect(errors).toContain('decryptStringAsync')
  expect(errors).not.toContain('src/main/testing/harness.ts')

  const asyncOnly = await makeDesktopFixture({
    'src/main/desktop-maintenance.ts': 'export const ok = true\n',
    'src/main/async-ok.ts': `
      import { safeStorage } from 'electron'
      export async function checkAsync(buf: Buffer) {
        if (!(await safeStorage.isAsyncEncryptionAvailable())) return null
        const enc = await safeStorage.encryptStringAsync('secret')
        return await safeStorage.decryptStringAsync(buf ?? enc)
      }
    `,
  })
  expect(await checkDesktopSecurity(asyncOnly)).toEqual([])
})

test('checkDesktopSecurity rejects hc CLI subprocess spawns in src/main and src/bridge while allowing non-hc spawns and allowlisted external hook templates', async () => {
  const badHc = await makeDesktopFixture({
    'src/main/desktop-maintenance.ts': 'export const ok = true\n',
    'src/main/direct-hc.ts': `
      import { execFile, execFileSync, spawn, exec } from 'node:child_process'
      import { promisify } from 'node:util'
      const execFileAsync = promisify(execFile)
      const HC_BIN = '/usr/local/bin/hc'
      export async function run() {
        execFile('hc', ['ls'])
        execFileSync('hc.exe', ['label', 't1', 'a=b'])
        spawn(HC_BIN, ['exec', '--on', 'box', '--', 'true'])
        await execFileAsync('hc', ['get', 't1'])
        exec('hc label t1 a=b')
      }
    `,
    'src/main/wrapper-hc.ts': `
      import * as cp from 'node:child_process'
      function execFileRaw(bin: string, args: string[]) { return cp.spawnSync(bin, args) }
      export function run() {
        return [execFileRaw('hc', ['exec']), cp.spawnSync('hc', ['ls'])]
      }
    `,
    'src/bridge/embedded-hc.ts': `
      export const SCRIPT = "execFile('hc', ['label', tid, 'a=b'])"
    `,
    'src/main/herdr/adapters/pi/telemetry-extension.ts': `
      import { execFile } from 'node:child_process'
      export const EMBEDDED = "execFile('hc', ['label', tid])"
      export function forbiddenMainCall() {
        execFile('hc', ['ls'])
      }
    `,
    'src/main/testing/harness.ts': `
      import { execFileSync } from 'node:child_process'
      export const ignored = execFileSync('hc', ['--version'])
    `,
  })
  const errors = (await checkDesktopSecurity(badHc)).join('\n')
  expect(errors).toContain(
    "src/main/direct-hc.ts:7: spawns 'hc' CLI subprocess",
  )
  expect(errors).toContain(
    "src/main/direct-hc.ts:8: spawns 'hc' CLI subprocess",
  )
  expect(errors).toContain(
    "src/main/direct-hc.ts:9: spawns 'hc' CLI subprocess",
  )
  expect(errors).toContain(
    "src/main/direct-hc.ts:10: spawns 'hc' CLI subprocess",
  )
  expect(errors).toContain(
    "src/main/direct-hc.ts:11: spawns 'hc' CLI subprocess",
  )
  expect(errors).toContain(
    "src/main/wrapper-hc.ts:5: spawns 'hc' CLI subprocess",
  )
  expect(errors).toContain(
    "src/bridge/embedded-hc.ts:2: embeds 'hc' CLI subprocess spawn",
  )
  // Even allowlisted template files must never call execFile('hc') in main process!
  expect(errors).toContain(
    "src/main/herdr/adapters/pi/telemetry-extension.ts:5: spawns 'hc' CLI subprocess",
  )
  expect(errors).not.toContain('src/main/testing/harness.ts')

  const clean = await makeDesktopFixture({
    'src/main/desktop-maintenance.ts': 'export const ok = true\n',
    'src/main/allowed.ts': `
      import { execFile } from 'node:child_process'
      const RE = /hc/
      export function ok() {
        const m = RE.exec('hc')
        execFile('git', ['status'])
        return m
      }
    `,
    'src/main/herdr/adapters/agy/host-context-hook-scripts.ts': `
      export const FALLBACK = "execFileSync('hc', ['label', tid, ...pairs])"
    `,
    'src/main/herdr/adapters/pi/telemetry-extension.ts': `
      export const FALLBACK = "execFile('hc', ['label', tid, ...pairs])"
    `,
  })
  expect(await checkDesktopSecurity(clean)).toEqual([])
})

test('checkDesktopSecurity enforces !isArtifactPopoutWindow(win) via contract-ipc.ts for artifact/bridge IPC modules', async () => {
  const unguarded = await makeDesktopFixture({
    'src/main/desktop-maintenance.ts': 'export const ok = true\n',
    'src/main/contract-ipc.ts': `
      export function isAuthorizedMainFrameSender() { return true }
      export function registerContractIpcHandler() {}
    `,
    'src/main/artifacts/ipc.ts': `
      import { registerContractIpcHandler } from '../contract-ipc.ts'
      export const setup = () => registerContractIpcHandler()
    `,
  })
  const errors = (await checkDesktopSecurity(unguarded)).join('\n')
  expect(errors).toContain(
    'src/main/contract-ipc.ts: missing !isArtifactPopoutWindow(win) guard',
  )
  expect(errors).toContain(
    'src/main/artifacts/ipc.ts: missing !isArtifactPopoutWindow(win) guard or registerContractIpcHandler',
  )

  const guarded = await makeDesktopFixture({
    'src/main/desktop-maintenance.ts': 'export const ok = true\n',
    'src/main/contract-ipc.ts': `
      export function isAuthorizedMainFrameSender(win: unknown) {
        return !isArtifactPopoutWindow(win)
      }
      export function registerContractIpcHandler() {
        return isAuthorizedMainFrameSender(null)
      }
    `,
    'src/main/artifacts/ipc.ts': `
      import { registerContractIpcHandler } from '../contract-ipc.ts'
      export const setup = () => registerContractIpcHandler()
    `,
  })
  expect(await checkDesktopSecurity(guarded)).toEqual([])
})
