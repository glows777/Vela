import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Page } from 'playwright'
import {
  makeMinimalXlsx,
  makeMinimalZip,
} from '../fixtures/office-zip-fixtures.ts'
import {
  createProjectLibraryE2EBridgeArgs,
  launchProjectLibraryElectron,
  type ProjectLibraryElectronHarness,
  waitUntil,
} from './project-library-electron-fixture.ts'
import { installProjectsE2EBridge } from './projects-e2e-fixture.ts'

async function waitForArtifactIframeText(
  targetPage: Page,
  expectedText: string,
  timeoutMs = 8_000,
): Promise<{ text: string; theme: string | null }> {
  const deadline = Date.now() + timeoutMs
  let lastText = ''
  let lastTheme: string | null = null
  while (Date.now() < deadline) {
    const frame = targetPage
      .frames()
      .find((f) => f.url().startsWith('vela-artifact://'))
    if (frame) {
      try {
        const result = await frame.evaluate(() => ({
          text: document.body?.innerText ?? '',
          theme: document.documentElement?.dataset?.theme ?? null,
        }))
        lastText = result.text
        lastTheme = result.theme
        if (result.text.includes(expectedText)) {
          return result
        }
      } catch {
        // Frame may still be navigating.
      }
    }
    await Bun.sleep(50)
  }
  throw new Error(
    `Artifact iframe did not render "${expectedText}" (lastText=${JSON.stringify(lastText.slice(0, 160))}, theme=${String(lastTheme)})`,
  )
}

let harness: ProjectLibraryElectronHarness | undefined

beforeAll(async () => {
  harness = await launchProjectLibraryElectron({
    prefix: 'vela-lib-office-e2e-',
    linkedFolderId: 'lf_ctx',
    linkedFolderName: 'claude context',
    setupFiles: ({ libraryRoot, linkedRoot }) => {
      mkdirSync(join(linkedRoot, 'direction'), { recursive: true })
      writeFileSync(
        join(linkedRoot, 'direction', 'README.md'),
        '# Direction Index\n\nAuto-discovered from linked folder.',
        'utf8',
      )
      writeFileSync(
        join(linkedRoot, 'direction', 'budget.xlsx'),
        makeMinimalXlsx('KPIs', 'Quarter', 'OfficeParityLive'),
      )
      writeFileSync(
        join(libraryRoot, 'Artifacts', 'bundle.zip'),
        makeMinimalZip('notes/release.txt', 'ZIP archive preview live ok'),
      )
      writeFileSync(
        join(libraryRoot, 'disguised.xlsx'),
        Buffer.from('<html><script>alert(1)</script></html>', 'utf8'),
      )
    },
  })
}, 60_000)

afterAll(async () => {
  await harness?.close()
}, 20_000)

describe('Project linkedFolder file promotion & offline Office/ZIP preview Electron E2E', () => {
  test('promotes linkedFolder md/xlsx file outputs to ArtifactCards with Reveal in Finder, previews xlsx/zip from Messages and Overview Library across Light & Dark themes, and rejects disguised non-ZIP payloads', async () => {
    if (!harness) throw new Error('Electron harness not initialized')
    const { page, scratch, libraryRoot, linkedRoot } = harness
    const now = Date.UTC(2026, 11, 31, 16, 0, 0)

    const initA = await page.addInitScript(
      installProjectsE2EBridge,
      createProjectLibraryE2EBridgeArgs({
        slug: 'office-verify',
        name: 'Office Verify',
        goal: 'Verify linkedFolder auto-discovery & Office/ZIP previews',
        now,
        repoId: 'r-office',
        branch: 'feat/office-verify',
      }),
    )

    const initB = await page.addInitScript(
      ({
        libRoot,
        lnkRoot,
        ts,
      }: {
        libRoot: string
        lnkRoot: string
        ts: number
      }) => {
        const w = window as unknown as Record<string, unknown>
        const velaRef = w.vela as Record<string, unknown>
        const readRealLibraryFile = w.__testReadLibraryFile as (
          relPath: string,
          offset: number,
          maxBytes: number,
        ) => Promise<unknown>
        const revealedPaths: string[] = []
        w.__revealedPaths = revealedPaths

        velaRef.artifacts = w.__realArtifactsBridge
        velaRef.revealPath = async (targetPath: string) => {
          revealedPaths.push(targetPath)
        }

        const libraryTree = {
          rootPath: libRoot,
          totalFiles: 4,
          totalFolders: 2,
          linkedFolderCount: 1,
          brokenLinkedFolders: 0,
          nodes: [
            {
              kind: 'directory',
              path: 'Artifacts',
              name: 'Artifacts',
              sizeBytes: 0,
              updatedAt: ts,
              children: [
                {
                  kind: 'file',
                  path: 'Artifacts/bundle.zip',
                  name: 'bundle.zip',
                  sizeBytes: 180,
                  updatedAt: ts,
                  mimeType: 'application/zip',
                  fileCategory: 'other',
                },
              ],
            },
            {
              kind: 'file',
              path: 'disguised.xlsx',
              name: 'disguised.xlsx',
              sizeBytes: 38,
              updatedAt: ts,
              mimeType:
                'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
              fileCategory: 'other',
            },
            {
              kind: 'linked_folder',
              path: '@linked/lf_ctx',
              name: 'claude context',
              sizeBytes: 512,
              updatedAt: ts,
              linkedFolderId: 'lf_ctx',
              linkedHostPath: lnkRoot,
              readOnly: true,
              broken: false,
              children: [
                {
                  kind: 'directory',
                  path: '@linked/lf_ctx/direction',
                  name: 'direction',
                  sizeBytes: 512,
                  updatedAt: ts,
                  linkedFolderId: 'lf_ctx',
                  readOnly: true,
                  children: [
                    {
                      kind: 'file',
                      path: '@linked/lf_ctx/direction/README.md',
                      name: 'README.md',
                      sizeBytes: 56,
                      updatedAt: ts,
                      mimeType: 'text/markdown',
                      fileCategory: 'markdown',
                      linkedFolderId: 'lf_ctx',
                      readOnly: true,
                    },
                    {
                      kind: 'file',
                      path: '@linked/lf_ctx/direction/budget.xlsx',
                      name: 'budget.xlsx',
                      sizeBytes: 420,
                      updatedAt: ts,
                      mimeType:
                        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                      fileCategory: 'other',
                      linkedFolderId: 'lf_ctx',
                      readOnly: true,
                    },
                  ],
                },
              ],
            },
          ],
        }

        const projectsBridge = velaRef.projects as Record<string, unknown>
        const origInfo = projectsBridge.info as (
          input: Record<string, unknown>,
        ) => Promise<Record<string, unknown>>
        projectsBridge.info = async (input: Record<string, unknown>) => ({
          ...(await origInfo(input)),
          libraryTree,
        })
        const origLibrary = projectsBridge.library as (
          input: Record<string, unknown>,
        ) => Promise<unknown>
        projectsBridge.library = async (input: Record<string, unknown>) => {
          if (input.action === 'listTree') return libraryTree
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
      { libRoot: libraryRoot, lnkRoot: linkedRoot, ts: now },
    )

    const pageErrors: string[] = []
    page.on('pageerror', (err) => pageErrors.push(err.stack ?? err.message))
    page.on('console', (msg) => {
      if (msg.type() === 'error')
        pageErrors.push(`console.error: ${msg.text()}`)
    })

    const linkedMdPath = join(linkedRoot, 'direction', 'README.md')
    const linkedXlsxPath = join(linkedRoot, 'direction', 'budget.xlsx')

    try {
      await page.goto(pathToFileURL(join(scratch, 'index.html')).href)
      await page.locator('[data-sidebar-project="office-verify"]').waitFor()
      await page.locator('[data-sidebar-project="office-verify"]').click()
      await page.locator('[data-project-main-pane="office-verify"]').waitFor()

      await page.evaluate(
        ({
          nowMs,
          mdPath,
          xlsxPath,
        }: {
          nowMs: number
          mdPath: string
          xlsxPath: string
        }) => {
          window.__projectsE2E!.pushMessage('office-verify', 'channel', {
            id: 'msg_files_1',
            projectSlug: 'office-verify',
            target: 'channel',
            author: { kind: 'coordinator' },
            content: 'Updated direction index and Q1 budget workbook.',
            timestamp: nowMs - 10_000,
            attachedOutputs: [
              {
                kind: 'file',
                label: 'direction/README.md',
                pathOrUrl: mdPath,
              },
              {
                kind: 'file',
                label: 'direction/budget.xlsx',
                pathOrUrl: xlsxPath,
              },
              {
                kind: 'file',
                label: 'Outside Secret',
                pathOrUrl: '/etc/passwd.md',
              },
            ],
          })
        },
        { nowMs: now, mdPath: linkedMdPath, xlsxPath: linkedXlsxPath },
      )

      const mainPane = page.locator(
        '[data-project-main-pane="office-verify"][data-project-main-mode="messages"]',
      )
      // 1. Linked-folder .md and .xlsx auto-promote to clickable ArtifactCards & deduplicate; /etc/passwd.md stays a plain File chip
      const mdCard = mainPane.locator(
        '[data-artifact-card="project-library:msg_files_1:@linked/lf_ctx/direction/README.md"]',
      )
      const xlsxCard = mainPane.locator(
        '[data-artifact-card="project-library:msg_files_1:@linked/lf_ctx/direction/budget.xlsx"]',
      )
      await mdCard.waitFor()
      await xlsxCard.waitFor()
      expect(
        await mainPane
          .locator(`[data-attached-output-target="${linkedMdPath}"]`)
          .count(),
      ).toBe(0)
      expect(
        await mainPane
          .locator(`[data-attached-output-target="${linkedXlsxPath}"]`)
          .count(),
      ).toBe(0)
      expect(
        await mainPane
          .locator('[data-attached-output-target="/etc/passwd.md"]')
          .count(),
      ).toBe(1)
      await mainPane
        .locator('[data-project-artifacts-btn="true"][data-artifact-count="2"]')
        .waitFor()

      // 2. Clicking promoted linkedFolder .md ArtifactCard opens Markdown preview + exposes Reveal in Finder in header overflow menu
      await mdCard.click()
      const mainModal = page.locator(
        '[data-project-artifact-modal="office-verify"]',
      )
      await mainModal.waitFor()
      await mainModal
        .locator('[data-artifact-markdown-preview="true"]')
        .waitFor()
      await waitUntil(
        async () =>
          (await mainModal.innerText()).includes(
            'Auto-discovered from linked folder.',
          ),
        'Promoted linkedFolder Markdown rendered inside ArtifactsPanel',
      )

      await mainModal.locator('[data-artifact-overflow-trigger="true"]').click()
      const revealMenuItem = mainModal.locator(
        '[data-artifact-reveal-in-finder="true"]',
      )
      await revealMenuItem.waitFor()
      await revealMenuItem.click()
      const revealedAfterMd = await page.evaluate(
        () =>
          (window as unknown as { __revealedPaths: string[] }).__revealedPaths,
      )
      expect(revealedAfterMd).toEqual([linkedMdPath])

      await page.keyboard.press('Escape')
      await waitUntil(
        async () => (await mainModal.count()) === 0,
        'Main modal closed after MD preview',
      )

      // 3. Clicking promoted linkedFolder .xlsx ArtifactCard renders real offline spreadsheet HTML in sandboxed iframe (Light + Dark theme sync)
      await xlsxCard.click()
      await mainModal.waitFor()
      const xlsxIframe = mainModal.locator('[data-artifact-iframe="true"]')
      await xlsxIframe.waitFor()
      const lightXlsx = await waitForArtifactIframeText(
        page,
        'OfficeParityLive',
      )
      expect(lightXlsx.text).toContain('Quarter')
      const iframeBox = await xlsxIframe.boundingBox()
      expect(iframeBox?.width ?? 0).toBeGreaterThan(400)
      expect(iframeBox?.height ?? 0).toBeGreaterThan(300)

      await page.keyboard.press('Escape')
      await waitUntil(
        async () => (await mainModal.count()) === 0,
        'Main modal closed after Light XLSX preview',
      )

      // Switch host theme to Dark via the real Appearance popover and verify Dark styling inside the sandboxed Office iframe
      await page.getByRole('button', { name: 'Appearance' }).click()
      await page.getByRole('radio', { name: 'Dark' }).click()
      await page.keyboard.press('Escape')
      await xlsxCard.click()
      await mainModal.waitFor()
      await mainModal.locator('[data-artifact-iframe="true"]').waitFor()
      await waitUntil(async () => {
        const frame = page
          .frames()
          .find((f) => f.url().startsWith('vela-artifact://'))
        if (!frame) return false
        const state = await frame.evaluate(() => ({
          theme: document.documentElement?.dataset?.theme ?? '',
          bg: getComputedStyle(document.body).backgroundColor,
        }))
        return state.theme === 'dark' && state.bg !== 'rgb(255, 255, 255)'
      }, 'Office preview iframe rendered in Dark theme')

      await page.keyboard.press('Escape')
      await waitUntil(
        async () => (await mainModal.count()) === 0,
        'Main modal closed after Dark XLSX preview',
      )
      await page.getByRole('button', { name: 'Appearance' }).click()
      await page.getByRole('radio', { name: 'Light' }).click()
      await page.keyboard.press('Escape')

      // 4. Overview › Library opens .zip archive cleanly in <ArtifactsPanel /> and rejects disguised non-ZIP .xlsx loudly
      await page.locator('[data-project-overview-toggle="true"]').click()
      await page.locator('[data-overview-tab="library"]').click()
      await page.locator('[data-library-activate="Artifacts"]').click()
      await page
        .locator('[data-library-activate="Artifacts/bundle.zip"]')
        .click()
      await mainModal.waitFor()
      await mainModal.locator('[data-artifact-iframe="true"]').waitFor()
      const zipResult = await waitForArtifactIframeText(
        page,
        'ZIP archive preview live ok',
      )
      expect(zipResult.text).toContain('notes/release.txt')

      await page.keyboard.press('Escape')
      await waitUntil(
        async () => (await mainModal.count()) === 0,
        'Main modal closed after ZIP preview',
      )

      await page.locator('[data-library-activate="disguised.xlsx"]').click()
      await mainModal.waitFor()
      const errBox = mainModal.locator('[data-artifact-load-error="true"]')
      await errBox.waitFor()
      expect(await errBox.innerText()).toMatch(/valid ZIP/i)
      await page.keyboard.press('Escape')
      await waitUntil(
        async () => (await mainModal.count()) === 0,
        'Disguised XLSX modal closed',
      )

      expect(pageErrors).toEqual([])
    } finally {
      await initB.dispose()
      await initA.dispose()
    }
  }, 45_000)
})
