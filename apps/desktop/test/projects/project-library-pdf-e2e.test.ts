import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { _electron, type ElectronApplication, type Page } from 'playwright'
import { PROJECT_LABEL_KEY } from '../../src/shared/projects.ts'
import {
  ensureTestRendererBundle,
  initialSettings,
} from '../renderer-test-harness.ts'
import { installUpdates } from '../renderer-updates.ts'
import { installProjectsE2EBridge } from './projects-e2e-fixture.ts'

const PDF_VIEWER_EXTENSION_PREFIX =
  'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/'

function buildValidPdfBytes(text: string): Buffer {
  const objects: string[] = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
  ]
  const stream = `BT /F1 28 Tf 72 680 Td (${text}) Tj ET`
  objects.push(
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}\nendstream\nendobj\n`,
  )
  objects.push(
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  )

  let out = '%PDF-1.4\n'
  const offsets: number[] = [0]
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(out, 'utf8'))
    out += obj
  }
  const xrefPos = Buffer.byteLength(out, 'utf8')
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i < offsets.length; i++) {
    out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`
  return Buffer.from(out, 'utf8')
}

type PdfViewerMetrics = {
  found: boolean
  docTitle: string | null
  pageCount: number
  pageNo: number
  hasErrorDialog: boolean
  embedWidth: number
  embedHeight: number
}

async function readPdfViewerMetrics(
  targetPage: Page,
): Promise<PdfViewerMetrics> {
  const extFrame = targetPage
    .frames()
    .find((frame) => frame.url().startsWith(PDF_VIEWER_EXTENSION_PREFIX))
  if (!extFrame) {
    return {
      found: false,
      docTitle: null,
      pageCount: 0,
      pageNo: 0,
      hasErrorDialog: false,
      embedWidth: 0,
      embedHeight: 0,
    }
  }
  try {
    return await extFrame.evaluate(() => {
      const viewer = document.querySelector('pdf-viewer') as {
        shadowRoot?: ShadowRoot | null
      } | null
      const sr = viewer?.shadowRoot
      const toolbar = sr?.querySelector('viewer-toolbar') as {
        docTitle?: string
        shadowRoot?: ShadowRoot | null
      } | null
      const pageSelector = toolbar?.shadowRoot?.querySelector(
        'viewer-page-selector',
      ) as { docLength?: number; pageNo?: number } | null
      const errorDialog = sr?.querySelector('viewer-error-dialog')
      const embed = sr?.querySelector('embed, iframe') as HTMLElement | null
      const rect = embed?.getBoundingClientRect()
      return {
        found: Boolean(viewer),
        docTitle: toolbar?.docTitle ?? null,
        pageCount: Number(pageSelector?.docLength ?? 0),
        pageNo: Number(pageSelector?.pageNo ?? 0),
        hasErrorDialog: Boolean(errorDialog),
        embedWidth: Math.round(rect?.width ?? 0),
        embedHeight: Math.round(rect?.height ?? 0),
      }
    })
  } catch {
    return {
      found: false,
      docTitle: null,
      pageCount: 0,
      pageNo: 0,
      hasErrorDialog: false,
      embedWidth: 0,
      embedHeight: 0,
    }
  }
}

async function waitUntilPdfRendered(
  targetPage: Page,
  label: string,
  timeoutMs = 8_000,
): Promise<PdfViewerMetrics> {
  const deadline = Date.now() + timeoutMs
  let last = await readPdfViewerMetrics(targetPage)
  while (Date.now() < deadline) {
    last = await readPdfViewerMetrics(targetPage)
    if (
      last.found &&
      !last.hasErrorDialog &&
      last.pageCount >= 1 &&
      last.pageNo >= 1 &&
      last.embedWidth > 100 &&
      last.embedHeight > 100
    ) {
      return last
    }
    await Bun.sleep(60)
  }
  throw new Error(
    `PDF viewer did not render page content for ${label}: ${JSON.stringify(last)}`,
  )
}

async function measurePaintedPdfPixels(
  targetPage: Page,
  iframeSelector: string,
): Promise<{ whiteRatio: number; inkOnWhitePixels: number }> {
  const pngBuffer = await targetPage
    .locator(iframeSelector)
    .first()
    .screenshot()
  const dataUrl = `data:image/png;base64,${pngBuffer.toString('base64')}`
  return targetPage.evaluate(async (url) => {
    const img = new Image()
    await new Promise<void>((res, rej) => {
      img.onload = () => res()
      img.onerror = () => rej(new Error('Failed to decode PDF screenshot PNG'))
      img.src = url
    })
    const canvas = document.createElement('canvas')
    canvas.width = img.naturalWidth
    canvas.height = img.naturalHeight
    const ctx = canvas.getContext('2d')!
    ctx.drawImage(img, 0, 0)
    const startX = Math.floor(canvas.width * 0.25)
    const startY = Math.min(Math.floor(canvas.height * 0.18), 140)
    const sampleW = Math.max(1, canvas.width - startX - 10)
    const sampleH = Math.max(1, canvas.height - startY - 10)
    const { data } = ctx.getImageData(startX, startY, sampleW, sampleH)
    let total = 0
    let white = 0
    let minWhiteX = sampleW
    let maxWhiteX = 0
    let minWhiteY = sampleH
    let maxWhiteY = 0
    for (let y = 0; y < sampleH; y++) {
      for (let x = 0; x < sampleW; x++) {
        const idx = (y * sampleW + x) * 4
        const r = data[idx]!
        const g = data[idx + 1]!
        const b = data[idx + 2]!
        total++
        if (r > 235 && g > 235 && b > 235) {
          white++
          if (x < minWhiteX) minWhiteX = x
          if (x > maxWhiteX) maxWhiteX = x
          if (y < minWhiteY) minWhiteY = y
          if (y > maxWhiteY) maxWhiteY = y
        }
      }
    }
    let inkOnWhitePixels = 0
    if (white > 0 && maxWhiteX > minWhiteX + 10 && maxWhiteY > minWhiteY + 10) {
      for (let y = minWhiteY + 4; y < maxWhiteY - 4; y++) {
        for (let x = minWhiteX + 4; x < maxWhiteX - 4; x++) {
          const idx = (y * sampleW + x) * 4
          if (
            data[idx]! < 120 &&
            data[idx + 1]! < 120 &&
            data[idx + 2]! < 120
          ) {
            inkOnWhitePixels++
          }
        }
      }
    }
    return {
      whiteRatio: total > 0 ? white / total : 0,
      inkOnWhitePixels,
    }
  }, dataUrl)
}

async function waitUntil(
  check: () => Promise<boolean>,
  label: string,
  timeoutMs = 8_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await Bun.sleep(40)
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

let scratch = ''
let libraryRoot = ''
let app: ElectronApplication | undefined
let page: Page | undefined

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'vela-lib-pdf-e2e-'))
  libraryRoot = join(scratch, 'library')
  mkdirSync(join(libraryRoot, 'Artifacts'), { recursive: true })

  writeFileSync(
    join(libraryRoot, 'taste-valid.pdf'),
    buildValidPdfBytes('TASTE PDF VALID 1391'),
  )
  writeFileSync(
    join(libraryRoot, 'Artifacts/thread-brief.pdf'),
    buildValidPdfBytes('THREAD BRIEF PDF 1392'),
  )
  writeFileSync(
    join(libraryRoot, 'broken.pdf'),
    Buffer.from('not a valid pdf document at all', 'utf8'),
  )

  const desktop = resolve(import.meta.dir, '../..')
  await ensureTestRendererBundle(desktop, scratch)

  const mainSrc = join(scratch, 'pdf-main.ts')
  const preloadSrc = join(scratch, 'pdf-preload.ts')

  writeFileSync(
    mainSrc,
    `
import { app, BrowserWindow, ipcMain, session } from 'electron'
import path from 'node:path'
import { setupArtifactsIpc } from ${JSON.stringify(join(desktop, 'src/main/artifacts/ipc.ts'))}
import { createArtifactPopoutController } from ${JSON.stringify(join(desktop, 'src/main/artifacts/popout.ts'))}
import { installArtifactProtocol, registerArtifactScheme, shouldAllowFrameNavigation } from ${JSON.stringify(join(desktop, 'src/main/artifacts/protocol.ts'))}
import { createArtifactRegistry } from ${JSON.stringify(join(desktop, 'src/main/artifacts/registry.ts'))}
import { createArtifactWorkspaceProxy } from ${JSON.stringify(join(desktop, 'src/main/artifacts/workspace-proxy.ts'))}
import { readLibraryFileChunk } from ${JSON.stringify(join(desktop, 'src/main/projects/library-content.ts'))}
import { createSubframeNavigationGuard } from ${JSON.stringify(join(desktop, 'src/main/window-bounds.ts'))}

registerArtifactScheme()

app.whenReady().then(() => {
  const libraryRoot = ${JSON.stringify(libraryRoot)}
  const registry = createArtifactRegistry()
  const proxy = createArtifactWorkspaceProxy({})
  installArtifactProtocol(session.defaultSession, registry, proxy)
  const popout = createArtifactPopoutController({ registry, workspaceProxy: proxy })
  setupArtifactsIpc({
    registry,
    getWorkspaceResolver: () => ({}),
    openPopout: (h, t) => popout.open(h, t),
    closePopoutByToken: (tok) => popout.closeByToken(tok),
    closePopoutByScope: (s) => popout.closeByScope(s),
    openInBrowser: (tok) => popout.openInBrowser(tok),
    readText: (tok) => popout.readText(tok),
    saveFile: (i, ctx) => popout.saveFile(i, ctx),
    copyImage: (i) => popout.copyImage(i),
  })

  ipcMain.handle('test:read-library-file', async (_e, relPath: string, offset: number, maxBytes: number) => {
    const absPath = path.join(libraryRoot, relPath)
    return readLibraryFileChunk({
      fileAbsPath: absPath,
      displayPath: relPath,
      fileName: path.posix.basename(relPath),
      source: 'managed',
      offset,
      maxBytes,
    })
  })

  const win = new BrowserWindow({
    show: process.platform === 'linux',
    width: 1360,
    height: 860,
    useContentSize: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      backgroundThrottling: false,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (e) => {
    if (win.webContents.getURL() && win.webContents.getURL() !== 'about:blank') {
      e.preventDefault()
    }
  })
  const guardSubframeNavigation = createSubframeNavigationGuard({
    getMainFrame: () => win.webContents.mainFrame,
    shouldAllow: (details) => shouldAllowFrameNavigation(details),
  })
  win.webContents.on('will-frame-navigate', guardSubframeNavigation)
  win.webContents.on('will-redirect', guardSubframeNavigation)

  app.on('before-quit', () => {
    popout.dispose()
    registry.dispose()
  })
  return win.loadURL('about:blank')
})
`,
  )

  writeFileSync(
    preloadSrc,
    `
import { contextBridge, ipcRenderer } from 'electron'
import { ARTIFACTS_REQUEST, type ArtifactRequest } from ${JSON.stringify(join(desktop, 'src/shared/artifacts.ts'))}
const askArtifacts = (request: ArtifactRequest) => ipcRenderer.invoke(ARTIFACTS_REQUEST, request)
contextBridge.exposeInMainWorld('__realArtifactsBridge', {
  register: (input: unknown) => askArtifacts({ method: 'register', input } as ArtifactRequest),
  update: (input: unknown) => askArtifacts({ method: 'update', input } as ArtifactRequest),
  setNetwork: (token: string, allowNetwork: boolean) => askArtifacts({ method: 'setNetwork', token, allowNetwork }),
  revoke: (token: string) => askArtifacts({ method: 'revoke', token }),
  revokeScope: (scope: string) => askArtifacts({ method: 'revokeScope', scope }),
  list: (scope?: string) => askArtifacts({ method: 'list', scope }),
  openPopout: (token: string, title?: string) => askArtifacts({ method: 'openPopout', token, title }),
  openPopoutUrl: (input: unknown) => askArtifacts({ method: 'openPopoutUrl', input } as ArtifactRequest),
  openMcpAppPopout: (input: unknown) => askArtifacts({ method: 'openMcpAppPopout', input } as ArtifactRequest),
  openInBrowser: (token: string) => askArtifacts({ method: 'openInBrowser', token }),
  readText: (token: string) => askArtifacts({ method: 'readText', token }),
  saveFile: (input: unknown) => askArtifacts({ method: 'saveFile', input } as ArtifactRequest),
  copyImage: (input: unknown) => askArtifacts({ method: 'copyImage', input } as ArtifactRequest),
})
contextBridge.exposeInMainWorld('__testReadLibraryFile', (relPath: string, offset: number, maxBytes: number) =>
  ipcRenderer.invoke('test:read-library-file', relPath, offset, maxBytes),
)
`,
  )

  const mainBuild = await Bun.build({
    entrypoints: [mainSrc],
    outdir: scratch,
    naming: 'electron.cjs',
    target: 'node',
    format: 'cjs',
    external: ['electron'],
  })
  if (!mainBuild.success) {
    throw new Error(mainBuild.logs.map((l) => l.message).join('\n'))
  }
  const preloadBuild = await Bun.build({
    entrypoints: [preloadSrc],
    outdir: scratch,
    naming: 'preload.cjs',
    target: 'node',
    format: 'cjs',
    external: ['electron'],
  })
  if (!preloadBuild.success) {
    throw new Error(preloadBuild.logs.map((l) => l.message).join('\n'))
  }

  await Bun.write(
    join(scratch, 'index.html'),
    `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: vela-artifact:; font-src 'self'; connect-src 'self' ws://127.0.0.1:*; frame-src vela-artifact: http://127.0.0.1:*; object-src 'none'; base-uri 'none'; form-action 'none'" />
    <link rel="stylesheet" href="main.css" />
  </head>
  <body>
    <div id="root"></div>
    <script defer src="main.js"></script>
  </body>
</html>`,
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
      join(scratch, 'electron.cjs'),
    ],
  })
  page = await app.firstWindow()
  await page.addInitScript(installUpdates)
  await page.setViewportSize({ width: 1360, height: 860 })
  page.setDefaultTimeout(process.env.CI ? 15_000 : 10_000)
}, 60_000)

afterAll(async () => {
  try {
    await app?.close()
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true })
  }
}, 20_000)

describe('Project Library PDF rendering in Main, Thread Split, and Pop-out Artifact modals', () => {
  test('renders valid Library PDFs in Main & Thread Split modals and pop-out windows, and shows actionable Reveal fallback for corrupt PDFs', async () => {
    if (!app || !page) throw new Error('Electron harness not initialized')
    const now = Date.UTC(2026, 11, 31, 3, 0, 0)

    const initA = await page.addInitScript(installProjectsE2EBridge, {
      settingsArg: initialSettings,
      nowMs: now,
      projLabelKey: PROJECT_LABEL_KEY,
      baseProject: {
        schemaVersion: 1,
        id: 'proj-pdf-verify',
        slug: 'pdf-verify',
        name: 'PDF Verify',
        goal: 'Verify Project Library PDF rendering',
        repos: [
          {
            id: 'r-pdf',
            path: '/Users/dev/codes/Vela',
            machine: null,
            defaultBranch: 'main',
          },
        ],
        engineDefaults: {
          coordinator: { engine: 'claude', model: 'claude-sonnet-4-6' },
          defaultThread: { engine: 'codex', model: 'gpt-5.4' },
        },
        useAccountMemory: true,
        p2pEnabled: false,
        autoSleepIdleThreads: true,
        worktreeSetupScript: '',
        pinned: true,
        archived: false,
        mainTerminalAddress: 'main-pdf-verify',
        createdAt: now - 300_000,
        updatedAt: now - 60_000,
      },
      baseTerminal: {
        address: 'base',
        machine: null,
        engine: 'claude',
        name: 'base',
        title: 'base',
        labels: { 'herdr.space': 'sp-1', 'vela.gui': '1' },
        argv: ['claude'],
        cwd: '/Users/dev/codes/Vela',
        state: 'live',
        created_ms: now - 60_000,
        finished_ms: null,
        pid: 100,
        parent: null,
        cols: 120,
        rows: 36,
        keep: true,
        reason: null,
        exit_code: null,
        signal: null,
        turn: 1,
        reported: true,
        status: { state: 'idle', app: 'claude' },
        status_ms: now - 5_000,
        records: {},
        foreground: {
          pid: 101,
          name: 'claude',
          argv: ['claude'],
          cwd: '/Users/dev/codes/Vela',
        },
        first_message: null,
        template: null,
        identity: 'id-base',
      },
      dirtyInspection: {
        machine: null,
        isGitRepo: true,
        isWorktree: true,
        repoRoot: '/Users/dev/codes/Vela',
        worktreePath: '/fixture/wt/pdf-verify/th-1',
        branchName: 'feat/pdf-verify',
        detached: false,
        defaultBranch: 'main',
        headSha: 'abc1234',
        dirty: false,
        dirtyCount: 0,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        dirtyFiles: [],
        unpushedCount: 0,
        aheadOfDefaultCount: 0,
        landed: false,
        landedState: {
          landed: false,
          reason: 'unmerged',
          headSha: 'abc1234',
          baseRef: 'main',
          baseSha: 'def5678',
          cached: false,
        },
      },
      gitStatus: {
        branch: 'feat/pdf-verify',
        ahead: 0,
        behind: 0,
        files: [],
      },
    })

    const initB = await page.addInitScript(
      ({ libRoot, ts }: { libRoot: string; ts: number }) => {
        const w = window as unknown as Record<string, unknown>
        const velaRef = w.vela as Record<string, unknown>
        const realArtifacts = w.__realArtifactsBridge
        const readRealLibraryFile = w.__testReadLibraryFile as (
          relPath: string,
          offset: number,
          maxBytes: number,
        ) => Promise<unknown>
        const revealedPaths: string[] = []
        w.__revealedPaths = revealedPaths

        velaRef.artifacts = realArtifacts
        velaRef.revealPath = async (targetPath: string) => {
          revealedPaths.push(targetPath)
        }

        const projectsBridge = velaRef.projects as Record<string, unknown>
        const origLibrary = projectsBridge.library as (
          input: Record<string, unknown>,
        ) => Promise<unknown>
        projectsBridge.library = async (input: Record<string, unknown>) => {
          if (input.action === 'listTree') {
            return {
              rootPath: libRoot,
              totalFiles: 3,
              nodes: [
                {
                  kind: 'directory',
                  path: 'Artifacts',
                  name: 'Artifacts',
                  sizeBytes: 0,
                  updatedAt: ts,
                  source: 'managed',
                  children: [
                    {
                      kind: 'file',
                      path: 'Artifacts/thread-brief.pdf',
                      name: 'thread-brief.pdf',
                      sizeBytes: 595,
                      updatedAt: ts,
                      source: 'managed',
                      mimeType: 'application/pdf',
                      fileCategory: 'other',
                      sourceThreadId: 'th-1',
                      sourceThreadTitle: 'Thread One',
                    },
                  ],
                },
                {
                  kind: 'file',
                  path: 'taste-valid.pdf',
                  name: 'taste-valid.pdf',
                  sizeBytes: 595,
                  updatedAt: ts,
                  source: 'managed',
                  mimeType: 'application/pdf',
                  fileCategory: 'other',
                },
                {
                  kind: 'file',
                  path: 'broken.pdf',
                  name: 'broken.pdf',
                  sizeBytes: 31,
                  updatedAt: ts,
                  source: 'managed',
                  mimeType: 'application/pdf',
                  fileCategory: 'other',
                },
              ],
            }
          }
          if (input.action === 'readFile') {
            return readRealLibraryFile(
              String(input.targetPath),
              Number(input.offset ?? 0),
              Number(input.maxBytes ?? 256 * 1024),
            )
          }
          return origLibrary(input)
        }
      },
      { libRoot: libraryRoot, ts: now },
    )

    const pageErrors: string[] = []
    page.on('pageerror', (err) => pageErrors.push(err.stack ?? err.message))
    page.on('console', (msg) => {
      if (msg.type() === 'error')
        pageErrors.push(`console.error: ${msg.text()}`)
    })

    try {
      await page.goto(pathToFileURL(join(scratch, 'index.html')).href)
      await page.locator('[data-sidebar-project="pdf-verify"]').waitFor()
      await page.evaluate((nowMs) => {
        window.__projectsE2E?.pushThread('pdf-verify', {
          id: 'th-1',
          title: 'Thread One',
          terminalAddress: 'proj-pdf-verify-th-1',
          machine: null,
          engine: 'codex',
          status: 'working',
          pinned: false,
          branch: 'feat/pdf-verify',
          worktreePath: '/fixture/wt/pdf-verify/th-1',
          rootMessageId: 'msg_root_1',
          createdAt: nowMs - 40_000,
          updatedAt: nowMs - 5_000,
        })
      }, now)
      await page.locator('[data-sidebar-project="pdf-verify"]').click()
      await page.locator('[data-project-main-pane="pdf-verify"]').waitFor()

      await page.locator('[data-overview-tab="library"]').click()
      await page.locator('[data-library-activate="taste-valid.pdf"]').waitFor()

      // 1. Main Artifact Modal: valid Library PDF paints real page content (not blank)
      await page.locator('[data-library-activate="taste-valid.pdf"]').click()
      const mainModal = page.locator(
        '[data-project-artifact-modal="pdf-verify"]',
      )
      await mainModal.waitFor()
      await mainModal.locator('[data-artifact-iframe="true"]').waitFor()

      const mainPdfMetrics = await waitUntilPdfRendered(
        page,
        'Main Artifact Modal taste-valid.pdf',
      )
      expect(mainPdfMetrics.pageCount).toBe(1)
      expect(mainPdfMetrics.pageNo).toBe(1)
      expect(mainPdfMetrics.hasErrorDialog).toBe(false)

      const mainPixels = await measurePaintedPdfPixels(
        page,
        '[data-project-artifact-modal="pdf-verify"] [data-artifact-iframe="true"]',
      )
      expect(mainPixels.whiteRatio).toBeGreaterThan(0.2)
      expect(mainPixels.inkOnWhitePixels).toBeGreaterThan(20)

      // 2. Pop-out Window for the same valid PDF also renders real page content
      const popoutPromise = app.waitForEvent('window')
      await mainModal
        .getByRole('button', { name: 'More artifact actions' })
        .click()
      await mainModal.getByRole('menuitem', { name: 'Pop out window' }).click()
      const popoutPage = await popoutPromise
      const popoutMetrics = await waitUntilPdfRendered(
        popoutPage,
        'Pop-out taste-valid.pdf',
      )
      expect(popoutMetrics.pageCount).toBe(1)
      expect(popoutMetrics.pageNo).toBe(1)
      expect(popoutMetrics.hasErrorDialog).toBe(false)
      await popoutPage.close()

      await page.keyboard.press('Escape')
      await waitUntil(
        async () => (await mainModal.count()) === 0,
        'Main Artifact Modal closed',
      )

      // 3. Thread Split Modal: thread-attributed valid Library PDF paints real page content
      await page.locator('[data-library-activate="Artifacts"]').click()
      await page
        .locator('[data-library-activate="Artifacts/thread-brief.pdf"]')
        .click()
      const splitDialog = page.locator('[data-thread-fullscreen-dialog="th-1"]')
      await splitDialog.waitFor()
      await splitDialog.locator('[data-thread-artifact-split="true"]').waitFor()
      await splitDialog.locator('[data-artifact-iframe="true"]').waitFor()

      const threadPdfMetrics = await waitUntilPdfRendered(
        page,
        'Thread Split Modal thread-brief.pdf',
      )
      expect(threadPdfMetrics.pageCount).toBe(1)
      expect(threadPdfMetrics.pageNo).toBe(1)
      expect(threadPdfMetrics.hasErrorDialog).toBe(false)

      const threadPixels = await measurePaintedPdfPixels(
        page,
        '[data-thread-fullscreen-dialog="th-1"] [data-artifact-iframe="true"]',
      )
      expect(threadPixels.whiteRatio).toBeGreaterThan(0.2)
      expect(threadPixels.inkOnWhitePixels).toBeGreaterThan(20)

      await splitDialog.locator('[data-fullscreen-close-btn="true"]').click()
      await waitUntil(
        async () => (await splitDialog.count()) === 0,
        'Thread Split Modal closed',
      )

      // 4. Corrupt/invalid Library PDF shows clear actionable failure + Reveal (never blank/loading)
      await page.locator('[data-library-activate="broken.pdf"]').click()
      await mainModal.waitFor()
      const errorBox = mainModal.locator('[data-artifact-load-error="true"]')
      await errorBox.waitFor()
      expect(await mainModal.innerText()).not.toContain('Loading preview')
      await mainModal.locator('[data-artifact-error-reload="true"]').waitFor()
      const revealBtn = mainModal.locator('[data-artifact-error-reveal="true"]')
      await revealBtn.waitFor()
      await revealBtn.click()
      const revealed = await page.evaluate(
        () =>
          (window as unknown as { __revealedPaths: string[] }).__revealedPaths,
      )
      expect(revealed).toEqual([join(libraryRoot, 'broken.pdf')])

      await page.keyboard.press('Escape')
      await waitUntil(
        async () => (await mainModal.count()) === 0,
        'Corrupt PDF modal closed',
      )
      expect(pageErrors).toEqual([])
    } finally {
      await initB.dispose()
      await initA.dispose()
    }
  }, 45_000)
})
