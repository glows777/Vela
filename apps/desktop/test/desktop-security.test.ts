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
