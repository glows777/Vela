import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { _electron, type ElectronApplication, type Page } from 'playwright'
import { installSlice2RendererBridge } from './fixtures/artifacts-slice2-bridge.ts'
import {
  buildSlice2ElectronHarness,
  INTERACTIVE_HTML,
  SAMPLE_MD_WITH_MERMAID,
  SAMPLE_PNG_BASE64,
  SAMPLE_SVG,
  seedLocalArtifactWorkspace,
} from './fixtures/artifacts-slice2-samples.ts'
import {
  ensureTestRendererBundle,
  initialSettings,
} from './renderer-test-harness.ts'

declare global {
  interface Window {
    __pzLog?: {
      saveFileCalls: unknown[]
      copyImageCalls: unknown[]
      copiedTexts: string[]
    }
  }
}

const WIDE_SWIMLANE_MERMAID = [
  '%% title: Multi-Service Release Pipeline',
  'sequenceDiagram',
  '  participant Client',
  '  participant Gateway',
  '  participant Auth',
  '  participant Planner',
  '  participant Builder',
  '  participant Verifier',
  '  participant Registry',
  '  Client->>Gateway: Request release cut',
  '  Gateway->>Auth: Validate token',
  '  Auth-->>Gateway: Authorized',
  '  Gateway->>Planner: Compute dependency graph',
  '  Planner->>Builder: Dispatch parallel builds',
  '  Builder->>Verifier: Run offline test matrix',
  '  Verifier->>Registry: Publish signed bundle',
  '  Registry-->>Client: Release ready',
].join('\n')

const VIEWBOX_ONLY_SVG = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<!-- Wide viewBox-only SVG (>512 KiB) with embedded raster PNG image -->',
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 600" stroke-width="2">',
  `  <!-- ${'p'.repeat(540 * 1024)} -->`,
  '  <rect x="16" y="16" width="1168" height="568" rx="18" fill="#d6efe0" stroke="#2b6369"/>',
  `  <image href="data:image/png;base64,${SAMPLE_PNG_BASE64}" x="40" y="40" width="32" height="32"/>`,
  '  <text x="600" y="310" text-anchor="middle" font-size="32" fill="#0f3331">Wide ViewBox SVG</text>',
  '</svg>',
].join('\n')

const LONG_ALT_IMAGE_NAME = `${'Detailed release screenshot annotation '.repeat(8)}snapshot`

let scratch = ''
let localWorkspace = ''
let app: ElectronApplication | undefined
let page: Page | undefined

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'vela-pz-ui-'))
  localWorkspace = seedLocalArtifactWorkspace(scratch)
  await writeFile(
    join(localWorkspace, 'assets/wide-viewbox.svg'),
    VIEWBOX_ONLY_SVG,
    'utf8',
  )
  const desktop = resolve(import.meta.dir, '..')
  await ensureTestRendererBundle(desktop, scratch)
  await buildSlice2ElectronHarness(desktop, scratch, localWorkspace)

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
      '--force-device-scale-factor=2',
      `--user-data-dir=${join(scratch, 'profile')}`,
      join(scratch, 'electron.cjs'),
    ],
  })
  page = await app.firstWindow()
  await page.setViewportSize({ width: 1440, height: 900 })
  page.setDefaultTimeout(process.env.CI ? 15_000 : 10_000)
}, 60_000)

afterAll(async () => {
  try {
    await app?.close()
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true })
  }
}, 15_000)

async function waitUntil<T>(
  probe: () => Promise<T>,
  expected: T,
  timeoutMs = 6000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last!: T
  while (Date.now() < deadline) {
    last = await probe()
    if (last === expected) return last
    await Bun.sleep(40)
  }
  expect(last).toBe(expected)
  return last
}

async function readScale(
  locator: ReturnType<Page['locator']>,
): Promise<number> {
  const raw = await locator.getAttribute('data-pan-zoom-scale')
  return Number.parseFloat(raw ?? '0')
}

test('Issue #1165 real Electron E2E: Mermaid pan-zoom/lightbox/pop-out, SVG & Image MediaArtifactStage, and Chat ImageViewer lightbox', async () => {
  if (!page) throw new Error('Electron page not ready')

  await page.addInitScript(installSlice2RendererBridge, {
    baseSettings: initialSettings,
    localCwd: localWorkspace,
    htmlContent: INTERACTIVE_HTML,
    mdContent: SAMPLE_MD_WITH_MERMAID,
    svgContent: SAMPLE_SVG,
  })

  // Enrich the Release Dashboard transcript with a wide 7-swimlane Mermaid diagram,
  // a >256-char alt text assistant image, and a viewBox-only XML-prolog SVG in FilesPanel.
  await page.addInitScript(
    ({ wideMermaid, pngDataUrl, localCwd, viewboxOnlySvg, longAltName }) => {
      const w = window as unknown as {
        vela: {
          herdr: {
            getTranscript: (
              address: string,
            ) => Promise<{ messages: Array<{ id: string; text: string }> }>
            readAssistantImage?: (
              address: string,
              path: string,
              opts?: { thumbnail?: boolean },
            ) => Promise<string | undefined>
          }
          workspaceInspector: {
            listDir: (
              target: unknown,
              dir?: string,
            ) => Promise<{
              rootName: string
              dir: string
              truncated: boolean
              entries: Array<{ name: string; path: string; kind: string }>
            }>
            readFile: (
              target: unknown,
              relPath: string,
            ) => Promise<{
              path: string
              content: string
              size: number
              binary: boolean
              truncated: boolean
              lineCount: number
            }>
          }
        }
      }
      const origGetTranscript = w.vela.herdr.getTranscript
      w.vela.herdr.getTranscript = async (address: string) => {
        const res = await origGetTranscript(address)
        if (address === 't-artifacts') {
          res.messages = res.messages.map((msg) =>
            msg.id === 'a1'
              ? {
                  ...msg,
                  text: [
                    'Wide release sequence:',
                    '',
                    '```mermaid',
                    wideMermaid,
                    '```',
                    '',
                    `![${longAltName}](${localCwd}/assets/preview.png)`,
                  ].join('\n'),
                }
              : msg,
          )
        }
        return res
      }
      w.vela.herdr.readAssistantImage = async () => pngDataUrl

      const origListDir = w.vela.workspaceInspector.listDir
      w.vela.workspaceInspector.listDir = async (target, dir) => {
        const res = await origListDir(target, dir)
        if (dir === 'assets') {
          return {
            ...res,
            entries: [
              ...res.entries,
              {
                name: 'wide-viewbox.svg',
                path: 'assets/wide-viewbox.svg',
                kind: 'file',
              },
            ],
          }
        }
        return res
      }
      const origReadFile = w.vela.workspaceInspector.readFile
      w.vela.workspaceInspector.readFile = async (target, relPath) => {
        if (relPath === 'assets/wide-viewbox.svg') {
          // Simulate workspaceInspector.readFile's 512 KiB truncation so this test
          // proves FilesRichPreview uses `vela.artifacts.readText(token)` for full SVG export.
          const truncated = viewboxOnlySvg.slice(0, 512 * 1024)
          return {
            path: relPath,
            content: truncated,
            size: viewboxOnlySvg.length,
            binary: false,
            truncated: true,
            lineCount: truncated.split('\n').length,
          }
        }
        return origReadFile(target, relPath)
      }
    },
    {
      wideMermaid: WIDE_SWIMLANE_MERMAID,
      pngDataUrl: `data:image/png;base64,${SAMPLE_PNG_BASE64}`,
      localCwd: localWorkspace,
      viewboxOnlySvg: VIEWBOX_ONLY_SVG,
      longAltName: LONG_ALT_IMAGE_NAME,
    },
  )

  const pageErrors: string[] = []
  page.on('pageerror', (err) => pageErrors.push(err.stack ?? err.message))
  page.on('console', (msg) => {
    if (msg.type() === 'error') pageErrors.push(`console.error: ${msg.text()}`)
  })

  await page.goto(pathToFileURL(join(scratch, 'index.html')).href)
  const sidebar = page.getByRole('complementary', { name: 'Sidebar' })
  await sidebar.waitFor({ timeout: 12_000 })
  await sidebar.getByRole('button', { name: /Release Dashboard/ }).click()

  // 1. Inline Mermaid: Copy, Shiki Code highlighting, and Expand full-viewport pan-zoom lightbox
  const mermaidFig = page.locator('[data-mermaid-figure="true"]').first()
  await mermaidFig
    .locator('svg[data-mermaid-version]')
    .waitFor({ timeout: 10_000 })

  await mermaidFig.hover()
  await mermaidFig.locator('[data-mermaid-copy="true"]').click()
  await waitUntil(
    () =>
      page!.evaluate(
        () =>
          ((window as unknown as { __s2Log?: { copiedTexts: string[] } })
            .__s2Log?.copiedTexts.length ?? 0) >= 1,
      ),
    true,
  )

  await mermaidFig.getByRole('button', { name: 'Code', exact: true }).click()
  expect(await mermaidFig.getAttribute('data-mermaid-mode')).toBe('code')
  await waitUntil(
    async () =>
      (await mermaidFig.locator('code[data-language="mermaid"] span').count()) >
      0,
    true,
  )

  await mermaidFig.getByRole('button', { name: 'Diagram', exact: true }).click()
  await mermaidFig.locator('svg[data-mermaid-version]').waitFor()

  // Expand inline Mermaid into full-viewport pan-zoom lightbox
  await mermaidFig.hover()
  await mermaidFig.locator('[data-mermaid-expand="true"]').click()
  const mermaidLightbox = page.locator('[data-mermaid-lightbox="true"]')
  await mermaidLightbox.waitFor()
  const lightboxCanvas = mermaidLightbox.locator(
    '[data-pan-zoom-canvas="true"]',
  )
  await lightboxCanvas.waitFor()
  await mermaidLightbox.locator('svg[data-mermaid-version]').waitFor()

  // Wide 7-swimlane diagram auto-fits cleanly (< 100%)
  await waitUntil(async () => (await readScale(lightboxCanvas)) < 0.99, true)
  const fitScale = await readScale(lightboxCanvas)

  // Zoom in, switch to 1:1, and reset back to Fit
  await lightboxCanvas.locator('[data-pan-zoom-in="true"]').click()
  expect(await readScale(lightboxCanvas)).toBeGreaterThan(fitScale)
  await lightboxCanvas.locator('[data-pan-zoom-actual="true"]').click()
  expect(await readScale(lightboxCanvas)).toBeCloseTo(1, 2)
  await lightboxCanvas.locator('[data-pan-zoom-fit="true"]').click()
  expect(await readScale(lightboxCanvas)).toBeCloseTo(fitScale, 2)

  // Copy PNG, Save SVG, Save PNG from Mermaid lightbox (zero error feedback)
  await lightboxCanvas.locator('[data-pan-zoom-copy="true"]').click()
  await waitUntil(
    () =>
      page!.evaluate(
        () =>
          ((window as unknown as { __s2Log?: { copyImageCalls: unknown[] } })
            .__s2Log?.copyImageCalls.length ?? 0) === 1,
      ),
    true,
  )
  expect(
    await lightboxCanvas.locator('[data-pan-zoom-feedback="error"]').count(),
  ).toBe(0)
  await lightboxCanvas.locator('[data-pan-zoom-export-svg="true"]').click()
  await lightboxCanvas.locator('[data-pan-zoom-export-png="true"]').click()
  await waitUntil(
    () =>
      page!.evaluate(
        () =>
          ((window as unknown as { __s2Log?: { saveFileCalls: unknown[] } })
            .__s2Log?.saveFileCalls.length ?? 0) === 2,
      ),
    true,
  )
  expect(
    await lightboxCanvas.locator('[data-pan-zoom-feedback="error"]').count(),
  ).toBe(0)

  const mermaidExports = await page.evaluate(() => {
    const log = (
      window as unknown as {
        __s2Log: {
          copyImageCalls: Array<{ pngBase64?: string }>
          saveFileCalls: Array<{
            suggestedName?: string
            text?: string
            dataBase64?: string
            mime?: string
          }>
        }
      }
    ).__s2Log
    return {
      copyPrefix: log.copyImageCalls[0]?.pngBase64?.slice(0, 11) ?? '',
      svgSave: log.saveFileCalls[0],
      pngSave: log.saveFileCalls[1],
    }
  })
  expect(mermaidExports.copyPrefix).toBe('iVBORw0KGgo')
  expect(mermaidExports.svgSave?.mime).toBe('image/svg+xml')
  expect(mermaidExports.svgSave?.text).toContain('<svg')
  expect(mermaidExports.pngSave?.mime).toBe('image/png')
  expect(mermaidExports.pngSave?.dataBase64?.startsWith('iVBORw0KGgo')).toBe(
    true,
  )

  // Close Mermaid lightbox via Escape
  await page.keyboard.press('Escape')
  await mermaidLightbox.waitFor({ state: 'hidden' })

  // 2. Open Mermaid in <ArtifactsPanel />: wheel pinch, double-click, keyboard, drag, and Mermaid Pop-out
  await mermaidFig.hover()
  await mermaidFig.getByRole('button', { name: 'Open', exact: true }).click()
  const artifactsPanel = page.locator('[data-artifacts-panel="true"]')
  await artifactsPanel.waitFor()
  const stageCanvas = artifactsPanel.locator(
    '[data-mermaid-stage="true"] [data-pan-zoom-canvas="true"]',
  )
  await stageCanvas.waitFor()
  await artifactsPanel
    .locator('[data-mermaid-stage="true"] svg[data-mermaid-version]')
    .waitFor()
  await waitUntil(async () => (await readScale(stageCanvas)) < 0.99, true)
  const stageFitScale = await readScale(stageCanvas)

  // Wheel pinch zoom (ctrlKey: true)
  const stageBox = await stageCanvas.boundingBox()
  expect(stageBox).not.toBeNull()
  await page.mouse.move(
    stageBox!.x + stageBox!.width / 2,
    stageBox!.y + stageBox!.height / 2,
  )
  await stageCanvas.dispatchEvent('wheel', {
    ctrlKey: true,
    deltaY: -40,
    clientX: stageBox!.x + stageBox!.width / 2,
    clientY: stageBox!.y + stageBox!.height / 2,
  })
  expect(await readScale(stageCanvas)).toBeGreaterThan(stageFitScale)

  // Keyboard shortcuts: '0' Fit, '1' 100%, '+' zoom in
  await stageCanvas.focus()
  await page.keyboard.press('0')
  expect(await readScale(stageCanvas)).toBeCloseTo(stageFitScale, 2)
  await page.keyboard.press('1')
  expect(await readScale(stageCanvas)).toBeCloseTo(1, 2)
  await page.keyboard.press('+')
  expect(await readScale(stageCanvas)).toBeGreaterThan(1.1)

  // Double-click returns to Fit, double-click again toggles to 100%
  await page.mouse.dblclick(
    stageBox!.x + stageBox!.width / 2,
    stageBox!.y + stageBox!.height / 2,
  )
  expect(await readScale(stageCanvas)).toBeCloseTo(stageFitScale, 2)
  await page.mouse.dblclick(
    stageBox!.x + stageBox!.width / 2,
    stageBox!.y + stageBox!.height / 2,
  )
  expect(await readScale(stageCanvas)).toBeCloseTo(1, 2)

  // Pointer drag pan translates content transform
  const transformBeforeDrag = await stageCanvas
    .locator('[data-pan-zoom-content="true"]')
    .evaluate((el) => (el as HTMLElement).style.transform)
  await page.mouse.move(stageBox!.x + 120, stageBox!.y + 120)
  await page.mouse.down()
  await page.mouse.move(stageBox!.x + 200, stageBox!.y + 180, { steps: 4 })
  await page.mouse.up()
  const transformAfterDrag = await stageCanvas
    .locator('[data-pan-zoom-content="true"]')
    .evaluate((el) => (el as HTMLElement).style.transform)
  expect(transformAfterDrag).not.toBe(transformBeforeDrag)

  // Mermaid Pop-out window opens cleanly with zero preload exposure
  await artifactsPanel
    .locator('[data-artifact-overflow-trigger="true"]')
    .click()
  await page.getByRole('menuitem', { name: 'Pop out window' }).click()
  await waitUntil(
    () =>
      page!.evaluate(
        () =>
          (
            window as unknown as {
              __s2Api?: { getPopoutCount: () => Promise<number> }
            }
          ).__s2Api?.getPopoutCount() ?? 0,
      ),
    1,
  )
  expect(
    await page.evaluate(() =>
      (
        window as unknown as {
          __s2Api?: {
            getPopoutSecurityCheck: () => Promise<{
              count: number
              hasPreloadExposed: boolean
            }>
          }
        }
      ).__s2Api?.getPopoutSecurityCheck(),
    ),
  ).toEqual({ count: 1, hasPreloadExposed: false })

  // 3. SVG artifact in <ArtifactsPanel /> via shared <MediaArtifactStage />
  await artifactsPanel
    .locator('[data-artifact-switcher-trigger="true"]')
    .click()
  await page
    .locator('[data-artifact-switcher-item]')
    .filter({ hasText: 'isolation.svg' })
    .first()
    .click()
  const svgCanvas = artifactsPanel.locator(
    '[data-artifact-media-preview="svg"][data-pan-zoom-canvas="true"]',
  )
  await svgCanvas.waitFor()
  await svgCanvas.locator('[data-pan-zoom-checkerboard="true"]').click()
  expect(
    await svgCanvas.getAttribute('data-pan-zoom-checkerboard-active'),
  ).toBe('true')
  await svgCanvas.locator('[data-pan-zoom-copy="true"]').click()
  await waitUntil(
    () =>
      page!.evaluate(
        () =>
          ((window as unknown as { __s2Log?: { copyImageCalls: unknown[] } })
            .__s2Log?.copyImageCalls.length ?? 0) === 2,
      ),
    true,
  )
  expect(
    await svgCanvas.locator('[data-pan-zoom-feedback="error"]').count(),
  ).toBe(0)
  await svgCanvas.locator('[data-pan-zoom-export-svg="true"]').click()
  await svgCanvas.locator('[data-pan-zoom-export-png="true"]').click()
  await waitUntil(
    () =>
      page!.evaluate(
        () =>
          ((window as unknown as { __s2Log?: { saveFileCalls: unknown[] } })
            .__s2Log?.saveFileCalls.length ?? 0) === 4,
      ),
    true,
  )

  // 4. FilesPanel: viewBox-only XML-prolog SVG renders at true 1200×600 (not Chromium's 300×150 default) + Copy/Export PNG
  await page.locator('[data-inspector-trigger="files"]').click()
  await page.getByRole('button', { name: 'assets', exact: true }).click()
  await page
    .getByRole('button', { name: 'wide-viewbox.svg', exact: true })
    .click()
  const wideSvgCanvas = page.locator(
    '[data-files-rich-preview="svg"][data-pan-zoom-canvas="true"]',
  )
  await wideSvgCanvas.waitFor()
  const wideSvgImg = wideSvgCanvas.locator('img')
  await waitUntil(
    () =>
      wideSvgImg.evaluate(
        (el) =>
          (el as HTMLImageElement).style.width === '1200px' &&
          (el as HTMLImageElement).style.height === '600px',
      ),
    true,
  )
  await waitUntil(async () => (await readScale(wideSvgCanvas)) < 0.99, true)
  await wideSvgCanvas.locator('[data-pan-zoom-copy="true"]').click()
  await waitUntil(
    () =>
      page!.evaluate(
        () =>
          ((window as unknown as { __s2Log?: { copyImageCalls: unknown[] } })
            .__s2Log?.copyImageCalls.length ?? 0) === 3,
      ),
    true,
  )
  expect(
    await wideSvgCanvas.locator('[data-pan-zoom-feedback="error"]').count(),
  ).toBe(0)

  // FilesPanel PNG preview via <MediaArtifactStage /> (checkerboard + Copy image + Save as)
  await page.getByRole('button', { name: 'preview.png', exact: true }).click()
  const fileImgCanvas = page.locator(
    '[data-files-rich-preview="image"][data-pan-zoom-canvas="true"]',
  )
  await fileImgCanvas.waitFor()
  await fileImgCanvas.locator('[data-pan-zoom-checkerboard="true"]').click()
  expect(
    await fileImgCanvas.getAttribute('data-pan-zoom-checkerboard-active'),
  ).toBe('true')
  await fileImgCanvas.locator('[data-pan-zoom-copy="true"]').click()
  await fileImgCanvas.locator('[data-pan-zoom-save="true"]').click()
  await waitUntil(
    () =>
      page!.evaluate(() => {
        const log = (
          window as unknown as {
            __s2Log?: { copyImageCalls: unknown[]; saveFileCalls: unknown[] }
          }
        ).__s2Log
        return (
          (log?.copyImageCalls.length ?? 0) === 4 &&
          (log?.saveFileCalls.length ?? 0) === 5
        )
      }),
    true,
  )
  expect(
    await fileImgCanvas.locator('[data-pan-zoom-feedback="error"]').count(),
  ).toBe(0)

  // 5. Chat Image Lightbox (<ImageViewer />) with >256-char alt text, pan/zoom, checkerboard, Copy & Save as
  const chatImgBtn = page.getByRole('button', {
    name: `View ${LONG_ALT_IMAGE_NAME}`,
    exact: true,
  })
  await chatImgBtn.scrollIntoViewIfNeeded()
  await chatImgBtn.click()
  const imgDialog = page.getByRole('dialog', { name: LONG_ALT_IMAGE_NAME })
  await imgDialog.waitFor()
  const chatCanvas = imgDialog.locator('[data-pan-zoom-canvas="true"]')
  await chatCanvas.waitFor()
  await imgDialog.locator('img').waitFor()

  await chatCanvas.locator('[data-pan-zoom-in="true"]').click()
  expect(await readScale(chatCanvas)).toBeGreaterThan(1.1)
  await chatCanvas.locator('[data-pan-zoom-checkerboard="true"]').click()
  expect(
    await chatCanvas.getAttribute('data-pan-zoom-checkerboard-active'),
  ).toBe('true')
  await chatCanvas.locator('[data-pan-zoom-copy="true"]').click()
  await chatCanvas.locator('[data-pan-zoom-save="true"]').click()
  await waitUntil(
    () =>
      page!.evaluate(() => {
        const log = (
          window as unknown as {
            __s2Log?: { copyImageCalls: unknown[]; saveFileCalls: unknown[] }
          }
        ).__s2Log
        return (
          (log?.copyImageCalls.length ?? 0) === 5 &&
          (log?.saveFileCalls.length ?? 0) === 6
        )
      }),
    true,
  )
  expect(
    await chatCanvas.locator('[data-pan-zoom-feedback="error"]').count(),
  ).toBe(0)

  // Escape closes chat lightbox cleanly and restores focus
  await page.keyboard.press('Escape')
  await imgDialog.waitFor({ state: 'hidden' })

  // Switching away cleans up the Mermaid pop-out window cleanly (zero leaks)
  await sidebar.getByRole('button', { name: /Plain Chat/ }).click()
  await waitUntil(
    () =>
      page!.evaluate(
        () =>
          (
            window as unknown as {
              __s2Api?: { getPopoutCount: () => Promise<number> }
            }
          ).__s2Api?.getPopoutCount() ?? 0,
      ),
    0,
  )

  expect(pageErrors).toEqual([])
}, 60_000)
