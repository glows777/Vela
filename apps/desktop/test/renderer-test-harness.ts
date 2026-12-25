import { afterAll, beforeAll } from 'bun:test'
import { existsSync, mkdirSync } from 'node:fs'
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { $ } from 'bun'
import { _electron, type ElectronApplication, type Page } from 'playwright'
import type { SettingsState } from '../src/shared/bridge.ts'
import { installUpdates } from './renderer-updates.ts'

async function buildRendererAssets(desktop: string, outDir: string) {
  // Build via Vite in a fresh process so Tailwind v4 compiles identically to production
  // and Vite's signal handlers never collide with the Bun test runner.
  await $`bunx --no-install vite build --config vite.test-renderer.config.mjs --outDir ${outDir} --mode development --logLevel error`
    .cwd(desktop)
    .quiet()
  await $`bun build ./test/image-draft-main.ts --target=node --format=cjs --external electron --outdir ${outDir}`
    .cwd(desktop)
    .quiet()
}

/**
 * Populates `scratch` with the compiled renderer test bundle (`main.js`, `main.css`,
 * `assets/`, `image-draft-main.js`). When `VELA_TEST_RENDERER_DIR` is set by `scripts/test.ts`,
 * compiles once per test run under an atomic directory lock and copies into each shard's
 * isolated `scratch` directory so parallel Electron test files don't repeat identical Vite builds.
 */
export async function ensureTestRendererBundle(
  desktop: string,
  scratch: string,
): Promise<void> {
  const shared = process.env.VELA_TEST_RENDERER_DIR
  if (!shared) {
    await buildRendererAssets(desktop, scratch)
    return
  }
  mkdirSync(shared, { recursive: true })
  const readyMarker = join(shared, '.ready')
  const failMarker = join(shared, '.failed')
  const lockDir = join(shared, '.lock')
  const deadline = Date.now() + 90_000
  while (!existsSync(readyMarker)) {
    if (existsSync(failMarker)) {
      const reason = await Bun.file(failMarker)
        .text()
        .catch(() => 'unknown')
      throw new Error(`Shared test-renderer build failed: ${reason}`)
    }
    let acquired = false
    try {
      mkdirSync(lockDir)
      acquired = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    if (acquired) {
      try {
        if (!existsSync(readyMarker)) {
          await buildRendererAssets(desktop, shared)
          await Bun.write(readyMarker, 'ok')
        }
      } catch (error) {
        await Bun.write(failMarker, String(error)).catch(() => {})
        throw error
      } finally {
        await rm(lockDir, { recursive: true, force: true }).catch(() => {})
      }
      break
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out waiting for shared test-renderer build in ${shared}`,
      )
    }
    await Bun.sleep(100)
  }
  const entries = await readdir(shared)
  await Promise.all(
    entries
      .filter((entry) => !entry.startsWith('.'))
      .map((entry) =>
        cp(join(shared, entry), join(scratch, entry), { recursive: true }),
      ),
  )
}

export const initialSettings: SettingsState = {
  model: 'test-provider/original',
  providers: [
    {
      name: 'test-provider',
      models: [{ id: 'original' }, { id: 'replacement' }],
      credential: 'auth.json',
      custom: true,
    },
  ],
  setup: { required: false },
  locale: 'en',
  resolvedLocale: 'en',
  theme: 'system',
  chatTextSize: 'default',
  folder: '/fixture',
  files: { config: '/fixture/config.json', auth: '/fixture/auth.json' },
  stopDaemonOnQuit: false,
  pinnedWorkspaces: [],
  workspacePreferences: {},
  lark: {
    appId: '',
    appSecretSaved: false,
    chats: [],
    envExpression: false,
    enabled: false,
    loaded: false,
  },
}

/**
 * Registers shared Electron + Vite bootstrap hooks for a Desktop renderer test file.
 * Keeps each split `renderer-state*.test.ts` shard self-contained while compiling
 * the renderer bundle identically to production (Tailwind v4).
 */
export function setupRendererHarness(
  onReady: (page: Page, scratch: string) => void,
) {
  let scratch = ''
  let app: ElectronApplication | undefined
  let page: Page | undefined

  beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'vela-renderer-test-'))
    const desktop = resolve(import.meta.dir, '..')
    await ensureTestRendererBundle(desktop, scratch)
    await Bun.write(
      join(scratch, 'index.html'),
      '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="main.css"><div id="root"></div><script defer src="main.js"></script>',
    )
    await Bun.write(
      join(scratch, 'clear.html'),
      '<!doctype html><meta charset="utf-8"><script>for(const k of ["vela:sidebar-groups-collapsed","vela:sidebar-width","vela.herdr.drawerWidth","vela:last-view","vela:composer-drafts","vela:composer-stash","vela:composer-history","vela:appearance","vela:locale"])try{localStorage.removeItem(k)}catch{}</script>',
    )
    await Bun.write(
      join(scratch, 'preload.cjs'),
      `
const { contextBridge, ipcRenderer, webUtils } = require('electron')
contextBridge.exposeInMainWorld('imageFiles', {
  chooseFiles: () => ipcRenderer.invoke('choose-files'),
  getDroppedFilePath: file => webUtils.getPathForFile(file),
  request: (action, input) => ipcRenderer.invoke('image-test', action, input),
})`,
    )
    const entry = join(scratch, 'electron.cjs')
    await Bun.write(
      entry,
      `const { app, BrowserWindow } = require('electron')
const path = require('node:path')
require('./image-draft-main.js')
app.whenReady().then(() => {
  const window = new BrowserWindow({ show: process.platform === 'linux', width: 1280, height: 800, useContentSize: true, webPreferences: { backgroundThrottling: false, preload: path.join(__dirname, 'preload.cjs') } })
  return window.loadURL('about:blank')
})`,
    )
    app = await _electron.launch({
      executablePath: createRequire(import.meta.url)('electron'),
      env: {
        HOME: scratch,
        TMPDIR: scratch,
        VELA_DIR: join(scratch, 'data'),
        VELA_OFFLINE: '1',
        PATH: process.env.PATH,
      },
      args: [
        ...(process.platform === 'linux' ? ['--ozone-platform=headless'] : []),
        `--user-data-dir=${join(scratch, 'profile')}`,
        entry,
      ],
    })
    page = await app.firstWindow()
    await page.addInitScript(installUpdates)
    await page.setViewportSize({ width: 1280, height: 800 })
    page.setDefaultTimeout(process.env.CI ? 15_000 : 8_000)
    onReady(page, scratch)
  }, 60_000)

  // Electron and Playwright must both finish closing before the profile is removed.
  // On a loaded macOS runner this can exceed Bun's five-second hook deadline.
  afterAll(async () => {
    try {
      await app?.close()
    } finally {
      if (scratch) await rm(scratch, { recursive: true, force: true })
    }
  }, 15_000)

  async function openRenderer() {
    if (!page) throw new Error('Renderer test harness is not initialized')
    if (page.url().startsWith('file:')) {
      await page.evaluate(() => {
        // Flush any pending debounced draft timer before clearing so the
        // navigation's own pagehide cannot write it back to localStorage.
        window.dispatchEvent(new Event('pagehide'))
        for (const key of [
          'vela:sidebar-groups-collapsed',
          'vela:sidebar-width',
          'vela.herdr.drawerWidth',
          'vela:last-view',
          'vela:composer-drafts',
          'vela:composer-stash',
          'vela:composer-history',
          'vela:appearance',
          'vela:locale',
        ]) {
          localStorage.removeItem(key)
        }
      })
    } else {
      await page.goto(pathToFileURL(join(scratch, 'clear.html')).href)
    }
    await page.goto(pathToFileURL(join(scratch, 'index.html')).href)
    await page
      .getByRole('button', { name: 'Engine and model', exact: true })
      .waitFor({ timeout: 12_000 })
  }

  return { openRenderer }
}
