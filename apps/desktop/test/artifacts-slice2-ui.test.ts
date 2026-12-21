import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { _electron, type ElectronApplication, type Page } from 'playwright'
import { installSlice2RendererBridge } from './fixtures/artifacts-slice2-bridge.ts'
import {
  buildSlice2ElectronHarness,
  INTERACTIVE_HTML,
  PLUMBING_DENYLIST,
  SAMPLE_MD_WITH_MERMAID,
  SAMPLE_SVG,
  seedLocalArtifactWorkspace,
} from './fixtures/artifacts-slice2-samples.ts'
import {
  ensureTestRendererBundle,
  initialSettings,
} from './renderer-test-harness.ts'

declare global {
  interface Window {
    __s2Log?: {
      herdrSends: Array<{ address: string; text: string }>
      sessionSubmits: Array<{ sessionId: string; text: string }>
      copiedTexts: string[]
      openPopoutCalls: Array<{ token: string; title?: string }>
      setNetworkCalls: Array<{ token: string; allowNetwork: boolean }>
      openInBrowserCalls: string[]
    }
    __s2Api?: {
      setTheme: (theme: 'light' | 'dark') => void
      getPopoutCount: () => Promise<number>
      getPopoutSecurityCheck: () => Promise<{
        count: number
        hasPreloadExposed: boolean
      }>
    }
  }
}

let scratch = ''
let localWorkspace = ''
let app: ElectronApplication | undefined
let page: Page | undefined

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'vela-s2-ui-'))
  localWorkspace = seedLocalArtifactWorkspace(scratch)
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

async function settleFrames(p: Page) {
  await p.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  )
}

test('Slice 2 E2E in real Electron: inline Mermaid, Style A cards, single-header ArtifactsPanel, comment/fix-in-chat, Pop-out, FilesPanel local+remote preview, Projects tab', async () => {
  if (!page) throw new Error('Electron page not ready')

  await page.addInitScript(installSlice2RendererBridge, {
    baseSettings: initialSettings,
    localCwd: localWorkspace,
    htmlContent: INTERACTIVE_HTML,
    mdContent: SAMPLE_MD_WITH_MERMAID,
    svgContent: SAMPLE_SVG,
  })

  const pageErrors: string[] = []
  page.on('pageerror', (err) => pageErrors.push(err.stack ?? err.message))
  page.on('console', (msg) => {
    if (msg.type() === 'error') pageErrors.push(`console.error: ${msg.text()}`)
  })
  page.on('response', (res) => {
    if (res.status() >= 400)
      pageErrors.push(`http ${res.status()}: ${res.url()}`)
  })

  await page.goto(pathToFileURL(join(scratch, 'index.html')).href)
  const sidebar = page.getByRole('complementary', { name: 'Sidebar' })
  await sidebar.waitFor({ timeout: 12_000 })
  await sidebar
    .getByRole('button', { name: /Plain Chat/ })
    .waitFor({ timeout: 10_000 })

  // 1. HerdrTopbar 1A: 0 artifacts => [Artifacts] trigger strictly hidden!
  await sidebar.getByRole('button', { name: /Plain Chat/ }).click()
  await page.getByText('Hello! How can I help?').waitFor()
  expect(
    await page.locator('[data-inspector-trigger="artifacts"]').count(),
  ).toBe(0)

  // 2. Release Dashboard: inline Mermaid + Claude standalone cards + [Artifacts N]
  await sidebar.getByRole('button', { name: /Release Dashboard/ }).click()
  await page
    .locator('[data-mermaid-figure="true"] svg[data-mermaid-version]')
    .waitFor({ timeout: 10_000 })

  const triggers = await page
    .locator('[data-inspector-trigger]')
    .evaluateAll((els) =>
      els.map((el) => el.getAttribute('data-inspector-trigger')),
    )
  expect(triggers.slice(0, 2)).toEqual(['artifacts', 'files'])
  expect(
    Number(
      await page
        .locator('[data-artifact-count]')
        .getAttribute('data-artifact-count'),
    ),
  ).toBe(6)

  // Inline Mermaid figure toggles Diagram <-> Code cleanly without a heavy code header bar
  const mermaidFig = page.locator('[data-mermaid-figure="true"]').first()
  expect(await mermaidFig.locator('svg[data-mermaid-version]').count()).toBe(1)
  await mermaidFig.hover()
  await mermaidFig.getByRole('button', { name: 'Code', exact: true }).click()
  expect(await mermaidFig.getAttribute('data-mermaid-mode')).toBe('code')
  await mermaidFig.getByRole('button', { name: 'Diagram', exact: true }).click()
  await mermaidFig.locator('svg[data-mermaid-version]').waitFor()

  // Style A standalone cards: bounded <= 408px, no chevrons, v2 pill only when >1 version
  const inlineCard = page.locator('[data-artifact-card]').first()
  const inlineCardBox = await inlineCard.boundingBox()
  expect(inlineCardBox).not.toBeNull()
  expect(inlineCardBox!.width).toBeLessThanOrEqual(409)
  expect(await inlineCard.textContent()).toContain('Launch Readiness Board')
  expect(await inlineCard.textContent()).not.toContain('›')
  expect(
    await page.locator('[data-artifact-version="v2"]').count(),
  ).toBeGreaterThanOrEqual(1)
  const svgCard = page
    .locator('[data-artifact-card][data-artifact-kind="svg"]')
    .first()
  expect(await svgCard.locator('[data-artifact-version]').count()).toBe(0)

  // 3. Click card => shared <ArtifactsPanel /> with ONE single 52px header aligned with HerdrTopbar
  await inlineCard.click()
  const artifactsPanel = page.locator('[data-artifacts-panel="true"]')
  await artifactsPanel.waitFor()
  const drawer = page.locator('[data-drawer-tab="artifacts"]')
  expect(await drawer.locator('header').count()).toBe(1)
  const headerBox = await drawer
    .locator('[data-artifacts-header="true"]')
    .boundingBox()
  const topbarBox = await page.locator('header').first().boundingBox()
  expect(Math.round(headerBox!.height)).toBe(Math.round(topbarBox!.height))
  expect(Math.round(headerBox!.height)).toBe(52)

  // Real `vela-artifact://` iframe + live Light/Dark theme sync (and no allow-downloads)
  const iframeEl = artifactsPanel.locator('[data-artifact-iframe="true"]')
  await iframeEl.waitFor()
  expect(
    (await iframeEl.getAttribute('src'))?.startsWith('vela-artifact://'),
  ).toBe(true)
  expect(await iframeEl.getAttribute('sandbox')).not.toContain(
    'allow-downloads',
  )
  const frame = page.frameLocator('[data-artifact-iframe="true"]')
  await frame.getByRole('heading', { name: 'Launch Readiness Board' }).waitFor()

  await page.evaluate(() => window.__s2Api?.setTheme('dark'))
  await settleFrames(page)
  await waitUntil(
    () => frame.locator('html').evaluate((el) => el.getAttribute('data-theme')),
    'dark',
  )
  await page.evaluate(() => window.__s2Api?.setTheme('light'))
  await settleFrames(page)
  await waitUntil(
    () => frame.locator('html').evaluate((el) => el.getAttribute('data-theme')),
    'light',
  )

  // Zero internal plumbing strings in visible UI chrome
  const visibleBodyText = await page.locator('body').innerText()
  for (const forbidden of PLUMBING_DENYLIST) {
    expect(visibleBodyText).not.toContain(forbidden)
  }

  // 4. Runtime error capture -> bottom error strip -> Fix in chat
  await frame.locator('#crash-btn').click()
  const errorStrip = artifactsPanel.locator(
    '[data-artifact-error-strip="true"]',
  )
  await errorStrip.waitFor()
  expect(await errorStrip.textContent()).toContain(
    'Preview calculation failed on row 3',
  )
  await artifactsPanel.locator('[data-artifact-fix-btn="true"]').click()
  await waitUntil(
    () => page!.evaluate(() => window.__s2Log?.herdrSends.length ?? 0),
    1,
  )
  const fixMsg = await page.evaluate(
    () => window.__s2Log?.herdrSends[0]?.text ?? '',
  )
  expect(fixMsg).toContain('Preview calculation failed on row 3')

  // 5. Anchored warm-paper Comment note -> Send to agent
  await artifactsPanel.locator('[data-artifact-comment-toggle="true"]').click()
  await settleFrames(page)
  await frame.locator('#metric-latency').click()
  const commentNote = artifactsPanel.locator(
    '[data-artifact-comment-note="true"]',
  )
  await commentNote.waitFor()
  await commentNote
    .locator('textarea')
    .fill('Highlight 42 ms in evergreen ink.')
  await commentNote.locator('[data-artifact-comment-send="true"]').click()
  await waitUntil(
    () => page!.evaluate(() => window.__s2Log?.herdrSends.length ?? 0),
    2,
  )
  const commentMsg = await page.evaluate(
    () => window.__s2Log?.herdrSends[1]?.text ?? '',
  )
  expect(commentMsg).toContain('Highlight 42 ms in evergreen ink.')

  // 5b. Failed herdr.send preserves comment in composer draft and never claims "Sent to agent"
  await page.evaluate(() => {
    const v = (
      window as unknown as {
        vela: { herdr: { send: (...args: unknown[]) => Promise<void> } }
        __origHerdrSend?: (...args: unknown[]) => Promise<void>
      }
    ).vela
    ;(window as unknown as Record<string, unknown>).__origHerdrSend =
      v.herdr.send
    v.herdr.send = async () => {
      throw new Error('Herdr send offline')
    }
  })
  await artifactsPanel.locator('[data-artifact-comment-toggle="true"]').click()
  await settleFrames(page)
  await frame.locator('#metric-latency').click()
  await commentNote.waitFor()
  await commentNote
    .locator('textarea')
    .fill('Keep this feedback in composer draft.')
  await commentNote.locator('[data-artifact-comment-send="true"]').click()
  await artifactsPanel
    .getByRole('status')
    .filter({ hasText: 'Saved to composer draft' })
    .waitFor()
  const composerArea = page.locator('textarea[data-draft="herdr:t-artifacts"]')
  await waitUntil(
    async () =>
      (await composerArea.inputValue()).includes(
        'Keep this feedback in composer draft.',
      ),
    true,
  )
  await composerArea.fill('')
  await page.evaluate(() => {
    const w = window as unknown as {
      vela: { herdr: { send: (...args: unknown[]) => Promise<void> } }
      __origHerdrSend?: (...args: unknown[]) => Promise<void>
    }
    if (w.__origHerdrSend) w.vela.herdr.send = w.__origHerdrSend
  })

  // 6. `[⋯]` overflow: External network toggle, Copy source, Pop out window + security check
  await artifactsPanel
    .locator('[data-artifact-overflow-trigger="true"]')
    .click()
  await page.getByRole('menuitemcheckbox', { name: /External network/ }).click()
  await waitUntil(
    () => page!.evaluate(() => window.__s2Log?.setNetworkCalls.length ?? 0),
    1,
  )
  expect(
    await page.evaluate(() => window.__s2Log?.setNetworkCalls[0]?.allowNetwork),
  ).toBe(true)

  await artifactsPanel
    .locator('[data-artifact-overflow-trigger="true"]')
    .click()
  await page.getByRole('menuitem', { name: 'Copy source' }).click()
  await waitUntil(
    () => page!.evaluate(() => window.__s2Log?.copiedTexts.length ?? 0),
    1,
  )

  await artifactsPanel
    .locator('[data-artifact-overflow-trigger="true"]')
    .click()
  await page.getByRole('menuitem', { name: 'Pop out window' }).click()
  await waitUntil(
    () => page!.evaluate(() => window.__s2Api?.getPopoutCount() ?? 0),
    1,
  )
  expect(
    await page.evaluate(() => window.__s2Api?.getPopoutSecurityCheck()),
  ).toEqual({ count: 1, hasPreloadExposed: false })

  // 7. Title switcher popover + `[Preview | Code]` toggle + Reload invalidating workspace text
  await artifactsPanel
    .locator('[data-artifact-switcher-trigger="true"]')
    .click()
  await page.locator('[data-artifact-switcher-item]').nth(1).click()
  await settleFrames(page)
  expect(await page.evaluate(() => window.__s2Api?.getPopoutCount() ?? 0)).toBe(
    1,
  )
  await artifactsPanel.locator('label', { hasText: /^Code$/ }).click()
  expect(await artifactsPanel.locator('table').count()).toBe(1)
  // Switch back to workspace HTML artifact (`board.html`) and verify Reload fetches updated workspace text
  await artifactsPanel
    .locator('[data-artifact-switcher-trigger="true"]')
    .click()
  await page
    .locator('[data-artifact-switcher-item]')
    .filter({ hasText: 'board.html' })
    .first()
    .click()
  await artifactsPanel.locator('label', { hasText: /^Code$/ }).click()
  await waitUntil(
    async () =>
      (await artifactsPanel.locator('table').innerText()).includes(
        'Launch Readiness Board',
      ),
    true,
  )
  await page.evaluate(() => {
    const w = window as unknown as {
      vela: {
        workspaceInspector: {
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
      __origReadFile?: unknown
    }
    const orig = w.vela.workspaceInspector.readFile
    w.__origReadFile = orig
    w.vela.workspaceInspector.readFile = async (target, relPath) => {
      if (relPath === 'demo/board.html') {
        const updated =
          '<!doctype html><html><body><h1>RELOADED_WORKSPACE_REVISION_V3</h1></body></html>'
        return {
          path: relPath,
          content: updated,
          size: updated.length,
          binary: false,
          truncated: false,
          lineCount: 1,
        }
      }
      return orig(target, relPath)
    }
  })
  await artifactsPanel
    .locator('[data-artifact-overflow-trigger="true"]')
    .click()
  await page.getByRole('menuitem', { name: 'Reload' }).click()
  await waitUntil(
    async () =>
      (await artifactsPanel.locator('table').innerText()).includes(
        'RELOADED_WORKSPACE_REVISION_V3',
      ),
    true,
  )
  await page.evaluate(() => {
    const w = window as unknown as {
      vela: { workspaceInspector: { readFile: unknown } }
      __origReadFile?: unknown
    }
    if (w.__origReadFile) w.vela.workspaceInspector.readFile = w.__origReadFile
  })
  await artifactsPanel.locator('label', { hasText: /^Preview$/ }).click()

  // 8. Local FilesPanel `[Preview | Code]` (pop-out survives switching drawer to Files!)
  await page.locator('[data-inspector-trigger="files"]').click()
  await settleFrames(page)
  expect(await page.evaluate(() => window.__s2Api?.getPopoutCount() ?? 0)).toBe(
    1,
  )
  await page.getByRole('button', { name: 'docs', exact: true }).click()
  await page
    .getByRole('button', { name: 'architecture.md', exact: true })
    .click()
  await page
    .locator(
      '[data-files-rich-preview="markdown"] [data-mermaid-figure="true"] svg[data-mermaid-version]',
    )
    .waitFor()
  const filesDrawer = page.locator('[data-drawer-tab="files"]')
  await filesDrawer.locator('label', { hasText: /^Code$/ }).click()
  expect(await page.locator('[data-files-rich-preview]').count()).toBe(0)
  await filesDrawer.locator('label', { hasText: /^Preview$/ }).click()
  await page.locator('[data-files-rich-preview="markdown"]').waitFor()

  await page.getByRole('button', { name: 'summary.pdf', exact: true }).click()
  await page.locator('[data-files-rich-preview="pdf"] iframe').waitFor()
  expect(await filesDrawer.innerText()).not.toContain('preview unavailable')

  await page.getByRole('button', { name: 'assets', exact: true }).click()
  await page.getByRole('button', { name: 'preview.png', exact: true }).click()
  const localImg = page.locator('[data-files-rich-preview="image"] img')
  await localImg.waitFor()
  await waitUntil(
    () =>
      localImg.evaluate(
        (el) =>
          (el as HTMLImageElement).complete &&
          (el as HTMLImageElement).naturalWidth > 0,
      ),
    true,
  )

  await page.getByRole('button', { name: 'src', exact: true }).click()
  await page.getByRole('button', { name: 'index.ts', exact: true }).click()
  expect(
    await page.getByRole('radiogroup', { name: 'File preview mode' }).count(),
  ).toBe(0)

  // 9. Remote Herdr FilesPanel `[Preview | Code]` + Pop-out zero-leak cleanup on scope switch
  await sidebar.getByRole('button', { name: /Remote Build/ }).click()
  await waitUntil(
    () => page!.evaluate(() => window.__s2Api?.getPopoutCount() ?? 0),
    0,
  )

  await page.locator('[data-inspector-trigger="files"]').click()
  await page.getByRole('button', { name: 'assets', exact: true }).click()
  await page
    .getByRole('button', { name: 'remote-shot.png', exact: true })
    .click()
  const remoteImg = page.locator('[data-files-rich-preview="image"] img')
  await remoteImg.waitFor()
  await waitUntil(
    () =>
      remoteImg.evaluate(
        (el) =>
          (el as HTMLImageElement).complete &&
          (el as HTMLImageElement).naturalWidth > 0,
      ),
    true,
  )

  await page.getByRole('button', { name: 'docs', exact: true }).click()
  await page
    .getByRole('button', { name: 'remote-report.pdf', exact: true })
    .click()
  await page.locator('[data-files-rich-preview="pdf"] iframe').waitFor()
  expect(await filesDrawer.innerText()).not.toContain('preview unavailable')

  // 10. Projects `SessionInspector` `Artifacts` tab reusing `<ArtifactsPanel />`
  await sidebar.getByRole('button', { name: /Vela Workbench/ }).click()
  const projCard = page.locator('[data-artifact-card]').first()
  await projCard.waitFor()
  await projCard.click()
  const projInspectorTab = page.getByRole('tab', { name: /Artifacts/ })
  await projInspectorTab.waitFor()
  expect(await projInspectorTab.getAttribute('aria-selected')).toBe('true')
  const projPanel = page.locator('[data-artifacts-panel="true"]')
  await projPanel.locator('[data-artifact-iframe="true"]').waitFor()
  // Pop-out from Projects inspector must survive closing the inspector while the session stays open,
  // and clean up cleanly once navigating away from the session.
  await projPanel.locator('[data-artifact-overflow-trigger="true"]').click()
  await page.getByRole('menuitem', { name: 'Pop out window' }).click()
  await waitUntil(
    () => page!.evaluate(() => window.__s2Api?.getPopoutCount() ?? 0),
    1,
  )
  await page.getByRole('button', { name: 'Close inspector' }).click()
  await settleFrames(page)
  expect(await page.evaluate(() => window.__s2Api?.getPopoutCount() ?? 0)).toBe(
    1,
  )
  await sidebar.getByRole('button', { name: /Plain Chat/ }).click()
  await waitUntil(
    () => page!.evaluate(() => window.__s2Api?.getPopoutCount() ?? 0),
    0,
  )

  const unexpectedErrors = pageErrors.filter(
    (msg) => !msg.includes('Preview calculation failed on row 3'),
  )
  expect(unexpectedErrors).toEqual([])
}, 60_000)
