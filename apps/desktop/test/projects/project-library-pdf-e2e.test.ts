import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Page } from 'playwright'
import {
  createProjectLibraryE2EBridgeArgs,
  launchProjectLibraryElectron,
  type ProjectLibraryElectronHarness,
  waitUntil,
} from './project-library-electron-fixture.ts'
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

let harness: ProjectLibraryElectronHarness | undefined

beforeAll(async () => {
  harness = await launchProjectLibraryElectron({
    prefix: 'vela-lib-pdf-e2e-',
    setupFiles: ({ libraryRoot }) => {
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
    },
  })
}, 60_000)

afterAll(async () => {
  await harness?.close()
}, 20_000)

describe('Project Library PDF rendering in Main, Thread Split, and Pop-out Artifact modals', () => {
  test('renders valid Library PDFs in Main & Thread Split modals and pop-out windows, and shows actionable Reveal fallback for corrupt PDFs', async () => {
    if (!harness) throw new Error('Electron harness not initialized')
    const { app, page, scratch, libraryRoot } = harness
    const now = Date.UTC(2026, 11, 31, 3, 0, 0)

    const initA = await page.addInitScript(
      installProjectsE2EBridge,
      createProjectLibraryE2EBridgeArgs({
        slug: 'pdf-verify',
        name: 'PDF Verify',
        goal: 'Verify Project Library PDF rendering',
        now,
        repoId: 'r-pdf',
        branch: 'feat/pdf-verify',
      }),
    )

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
