import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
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
  SAMPLE_SVG,
  seedLocalArtifactWorkspace,
} from './fixtures/artifacts-slice2-samples.ts'
import {
  ensureTestRendererBundle,
  initialSettings,
} from './renderer-test-harness.ts'

const RICH_MARKDOWN_DOC = [
  '# Release Readiness Guide',
  '',
  'Overview of the Vela Desktop artifact pipeline and verification milestones.',
  '',
  '## Architecture Overview',
  '',
  'The isolated preview protocol keeps every rendered deliverable sandboxed from host internals.',
  '',
  '```mermaid',
  'flowchart LR',
  '  A[Markdown] --> B[Sanitized Pop-out]',
  '  B --> C[Zero Script Window]',
  '```',
  '',
  ...Array.from(
    { length: 12 },
    (_, i) =>
      `Paragraph ${i + 1}: Paper & Ink typography preserves clear hierarchy across long engineering specifications.`,
  ),
  '',
  '### Security Boundaries',
  '',
  'Selection comments attach heading context directly into the agent composer loop.',
  '',
  ...Array.from(
    { length: 12 },
    (_, i) =>
      `Security note ${i + 1}: Every popped-out window disables Node integration and omits preload bridges.`,
  ),
  '',
  '## Rollout Checklist',
  '',
  'Verify offline unit tests, real Electron E2E journeys, and localized zh-Hans catalogs before release.',
].join('\n')

const SINGLE_HEADING_MD = [
  '# Short Memo',
  '',
  'Only one heading here so the Outline toggle stays hidden.',
].join('\n')

let scratch = ''
let localWorkspace = ''
let app: ElectronApplication | undefined
let page: Page | undefined

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'vela-1166-ui-'))
  localWorkspace = seedLocalArtifactWorkspace(scratch)
  mkdirSync(join(localWorkspace, 'brain/conv-1'), { recursive: true })
  writeFileSync(
    join(localWorkspace, 'docs/architecture.md'),
    RICH_MARKDOWN_DOC,
    'utf8',
  )
  writeFileSync(
    join(localWorkspace, 'brain/conv-1/architecture.md'),
    RICH_MARKDOWN_DOC,
    'utf8',
  )
  writeFileSync(
    join(localWorkspace, 'docs/short.md'),
    SINGLE_HEADING_MD,
    'utf8',
  )
  writeFileSync(
    join(localWorkspace, 'brain/conv-1/short.md'),
    SINGLE_HEADING_MD,
    'utf8',
  )
  writeFileSync(
    join(localWorkspace, 'docs/workspace-flow.mmd'),
    'flowchart LR\n  W[Workspace File] --> S[Full Untruncated Save]\n',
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
  timeoutMs = 8000,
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

test('Issue #1166 real Electron E2E: universal Save As, Markdown TOC/selection comment/pop-out, and HTML viewport switcher + anchored comment offset', async () => {
  if (!page) throw new Error('Electron page not ready')

  await page.addInitScript(installSlice2RendererBridge, {
    baseSettings: initialSettings,
    localCwd: localWorkspace,
    htmlContent: INTERACTIVE_HTML,
    mdContent: RICH_MARKDOWN_DOC,
    svgContent: SAMPLE_SVG,
  })

  // Extend the Release Dashboard session with Markdown artifacts (multi-heading + single-heading),
  // an Image artifact, and configurable Save As cancel simulation.
  await page.addInitScript(
    ({ localCwd, richMd, shortMd }) => {
      const w = window as unknown as {
        __cancelNextSave?: boolean
        vela: {
          herdr: {
            getTranscript: (address: string) => Promise<{
              messages: Array<{
                id: string
                tools?: Array<{
                  id: string
                  name: string
                  input: Record<string, unknown>
                  status: string
                }>
              }>
            }>
          }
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
          artifacts: {
            saveFile: (
              input: unknown,
            ) => Promise<{ saved: boolean; path?: string }>
          }
        }
      }

      const origTranscript = w.vela.herdr.getTranscript
      w.vela.herdr.getTranscript = async (address: string) => {
        const res = await origTranscript(address)
        if (address === 't-artifacts') {
          res.messages = res.messages.map((msg) =>
            msg.id === 'a1'
              ? {
                  ...msg,
                  tools: [
                    ...(msg.tools ?? []),
                    {
                      id: 'tool-md-rich',
                      name: 'Write',
                      input: {
                        file_path: `${localCwd}/brain/conv-1/architecture.md`,
                        content: richMd,
                      },
                      status: 'done',
                    },
                    {
                      id: 'tool-md-short',
                      name: 'Write',
                      input: {
                        file_path: `${localCwd}/brain/conv-1/short.md`,
                        content: shortMd,
                      },
                      status: 'done',
                    },
                    {
                      id: 'tool-mmd-ws',
                      name: 'Write',
                      input: {
                        file_path: `${localCwd}/docs/workspace-flow.mmd`,
                      },
                      status: 'done',
                    },
                    {
                      id: 'tool-img',
                      name: 'Write',
                      input: { file_path: `${localCwd}/assets/preview.png` },
                      status: 'done',
                    },
                  ],
                }
              : msg,
          )
        }
        return res
      }

      const origReadFile = w.vela.workspaceInspector.readFile
      w.vela.workspaceInspector.readFile = async (target, relPath) => {
        if (
          relPath === 'docs/architecture.md' ||
          relPath === 'brain/conv-1/architecture.md'
        ) {
          return {
            path: relPath,
            content: richMd,
            size: richMd.length,
            binary: false,
            truncated: false,
            lineCount: richMd.split('\n').length,
          }
        }
        if (
          relPath === 'docs/short.md' ||
          relPath === 'brain/conv-1/short.md'
        ) {
          return {
            path: relPath,
            content: shortMd,
            size: shortMd.length,
            binary: false,
            truncated: false,
            lineCount: shortMd.split('\n').length,
          }
        }
        if (relPath === 'docs/workspace-flow.mmd') {
          const mmd =
            'flowchart LR\n  W[Workspace File] --> S[Full Untruncated Save]\n'
          return {
            path: relPath,
            content: mmd,
            size: mmd.length,
            binary: false,
            truncated: false,
            lineCount: 2,
          }
        }
        return origReadFile(target, relPath)
      }

      const origSaveFile = w.vela.artifacts.saveFile
      w.vela.artifacts.saveFile = async (input) => {
        if (w.__cancelNextSave) {
          w.__cancelNextSave = false
          await origSaveFile(input)
          return { saved: false }
        }
        return origSaveFile(input)
      }
    },
    {
      localCwd: localWorkspace,
      richMd: RICH_MARKDOWN_DOC,
      shortMd: SINGLE_HEADING_MD,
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

  // Open Artifacts panel on the HTML artifact
  const htmlCard = page
    .locator('[data-artifact-card]')
    .filter({ hasText: 'Launch Readiness Board' })
    .first()
  await htmlCard.waitFor({ timeout: 10_000 })
  await htmlCard.click()

  const panel = page.locator('[data-artifacts-panel="true"]')
  await panel.waitFor()
  const htmlFrame = page.frameLocator('[data-artifact-iframe="true"]')
  await htmlFrame
    .getByRole('heading', { name: 'Launch Readiness Board' })
    .waitFor({ timeout: 10_000 })

  // 1. HTML Responsive Viewport Switcher (Fill / Tablet 768px / Mobile 390px) + state preservation + anchored Comment offset
  await panel.getByRole('button', { name: 'Expand drawer' }).click()
  const viewportToggle = panel.locator('[data-artifact-viewport-toggle="true"]')
  await viewportToggle.waitFor()
  expect(
    await viewportToggle
      .locator('[data-artifact-viewport="fill"]')
      .getAttribute('aria-pressed'),
  ).toBe('true')

  // Mutate live DOM inside iframe to confirm viewport switches never reload the iframe
  await htmlFrame.locator('#metric-checks .val').evaluate((el) => {
    el.textContent = '19 / 19 (live)'
  })

  await viewportToggle.locator('[data-artifact-viewport="tablet"]').click()
  expect(
    await panel.locator('[data-artifact-viewport-frame="tablet"]').isVisible(),
  ).toBe(true)
  expect(
    await panel.locator('[data-artifact-viewport-caption="true"]').innerText(),
  ).toContain('768 px')
  expect(await htmlFrame.locator('#metric-checks .val').innerText()).toBe(
    '19 / 19 (live)',
  )

  await viewportToggle.locator('[data-artifact-viewport="mobile"]').click()
  const mobileFrame = panel.locator('[data-artifact-viewport-frame="mobile"]')
  await mobileFrame.waitFor()
  const mobileBox = await mobileFrame.boundingBox()
  const canvasBox = await panel
    .locator('[data-artifacts-canvas="true"]')
    .boundingBox()
  expect(mobileBox).not.toBeNull()
  expect(canvasBox).not.toBeNull()
  expect(mobileBox!.width).toBeLessThanOrEqual(392)
  expect(mobileBox!.x - canvasBox!.x).toBeGreaterThan(100)

  // Pick element inside centered Mobile 390px iframe -> warm Comment note anchors inside centered iframe bounds
  await panel.locator('[data-artifact-comment-toggle="true"]').click()
  await htmlFrame.locator('#metric-checks').click()
  const commentNote = panel.locator('[data-artifact-comment-note="true"]')
  await commentNote.waitFor()
  const noteBox = await commentNote.boundingBox()
  expect(noteBox).not.toBeNull()
  expect(noteBox!.x).toBeGreaterThanOrEqual(mobileBox!.x - 20)
  await page.keyboard.press('Escape')
  await commentNote.waitFor({ state: 'hidden' })

  // Restore split view before continuing
  await panel.getByRole('button', { name: 'Restore split view' }).click()

  // 2. Universal `Save as…` in Overflow menu across HTML, Markdown, Mermaid, SVG, Image, PDF (+ silent on cancel)
  const triggerSaveAs = async () => {
    await panel.locator('[data-artifact-overflow-trigger="true"]').click()
    await page.locator('[data-artifact-save-as="true"]').click()
  }
  const selectArtifact = async (label: string) => {
    await panel.locator('[data-artifact-switcher-trigger="true"]').click()
    await page
      .locator('[data-artifact-switcher-item]')
      .filter({ hasText: label })
      .first()
      .click()
  }

  // HTML Save as… shows `✓ Saved`
  await triggerSaveAs()
  await panel.getByRole('status').filter({ hasText: '✓ Saved' }).waitFor()

  // Simulated cancel stays silent (no `✓ Saved` status badge)
  await selectArtifact('isolation.svg')
  await panel
    .locator('[data-artifact-media-preview="svg"]')
    .waitFor({ timeout: 10_000 })
  // Viewport resets to fill when switching artifacts
  expect(
    await panel.locator('[data-artifact-viewport-toggle="true"]').count(),
  ).toBe(0)
  await page.evaluate(() => {
    ;(window as unknown as { __cancelNextSave?: boolean }).__cancelNextSave =
      true
  })
  await triggerSaveAs()
  await waitUntil(
    () =>
      page!.evaluate(
        () =>
          ((window as unknown as { __s2Log?: { saveFileCalls: unknown[] } })
            .__s2Log?.saveFileCalls.length ?? 0) === 2,
      ),
    true,
  )
  await Bun.sleep(100)
  expect(
    await panel.getByRole('status').filter({ hasText: '✓ Saved' }).count(),
  ).toBe(0)

  // Image, PDF, Mermaid, Markdown Save as…
  await selectArtifact('preview.png')
  await panel
    .locator('[data-artifact-media-preview="image"]')
    .waitFor({ timeout: 10_000 })
  await triggerSaveAs()

  await selectArtifact('summary.pdf')
  await panel.locator('[data-artifact-iframe="true"]').waitFor()
  await triggerSaveAs()

  await selectArtifact('Artifact Render Flow')
  await panel.locator('[data-mermaid-stage="true"]').waitFor()
  await triggerSaveAs()

  await selectArtifact('workspace-flow.mmd')
  await panel.locator('[data-mermaid-stage="true"]').waitFor()
  await triggerSaveAs()

  await selectArtifact('architecture.md')
  await panel.locator('[data-artifact-markdown-preview="true"]').waitFor()
  await triggerSaveAs()

  await waitUntil(
    () =>
      page!.evaluate(
        () =>
          ((window as unknown as { __s2Log?: { saveFileCalls: unknown[] } })
            .__s2Log?.saveFileCalls.length ?? 0) === 7,
      ),
    true,
  )

  // Verify transient workspace tokens registered for unframed Save As are revoked cleanly (0 leaks)
  await waitUntil(
    () =>
      page!.evaluate(async () => {
        const list = await (
          window as unknown as {
            vela: { artifacts: { list: () => Promise<unknown[]> } }
          }
        ).vela.artifacts.list()
        return list.length
      }),
    0,
  )

  const saveSummary = await page.evaluate(() => {
    const calls = (
      window as unknown as {
        __s2Log: {
          saveFileCalls: Array<{
            token?: string
            suggestedName?: string
            text?: string
            mime?: string
          }>
        }
      }
    ).__s2Log.saveFileCalls
    return calls.map((c) => ({
      hasToken: Boolean(c.token),
      suggestedName: c.suggestedName,
      mime: c.mime,
      hasText: Boolean(c.text && c.text.length > 0),
    }))
  })
  expect(saveSummary).toEqual([
    {
      hasToken: true,
      suggestedName: 'launch-readiness-board.html',
      mime: undefined,
      hasText: false,
    },
    {
      hasToken: true,
      suggestedName: 'isolation.svg',
      mime: undefined,
      hasText: false,
    },
    {
      hasToken: true,
      suggestedName: 'preview.png',
      mime: undefined,
      hasText: false,
    },
    {
      hasToken: true,
      suggestedName: 'summary.pdf',
      mime: undefined,
      hasText: false,
    },
    {
      hasToken: false,
      suggestedName: 'artifact-render-flow.mmd',
      mime: 'text/plain; charset=utf-8',
      hasText: true,
    },
    {
      hasToken: true,
      suggestedName: 'workspace-flow.mmd',
      mime: undefined,
      hasText: false,
    },
    {
      hasToken: true,
      suggestedName: 'architecture.md',
      mime: undefined,
      hasText: false,
    },
  ])

  // 3. MarkdownArtifactStage: Collapsible TOC (`Outline`), active scroll jump, selection Comment -> chat, and Markdown Pop-out
  const mdStage = panel.locator('[data-artifact-markdown-preview="true"]')
  // Wait for inline Mermaid inside Markdown to render before popping out
  await mdStage
    .locator('svg[data-mermaid-version]')
    .waitFor({ timeout: 10_000 })

  const tocTrigger = mdStage.locator('[data-markdown-toc-trigger="true"]')
  await tocTrigger.waitFor()
  await tocTrigger.click()
  const tocPopover = mdStage.locator('[data-markdown-toc-popover="true"]')
  await tocPopover.waitFor()
  expect(await tocPopover.locator('[data-markdown-toc-item]').count()).toBe(4)

  // Click "Rollout Checklist" heading -> scrolls container down
  await tocPopover
    .locator('[data-markdown-toc-item]')
    .filter({ hasText: 'Rollout Checklist' })
    .click()
  await waitUntil(
    () =>
      mdStage
        .locator('[data-markdown-scroll="true"]')
        .evaluate((el) => el.scrollTop > 100),
    true,
  )

  // Text selection inside Markdown preview surfaces floating Comment pill -> Escape dismisses -> reselect & submit sends feedback
  const selectSecurityText = async () => {
    await mdStage.evaluate((root) => {
      const headings = Array.from(root.querySelectorAll('h3'))
      const secHeading = headings.find((h) =>
        h.textContent?.includes('Security Boundaries'),
      )
      const para = secHeading?.nextElementSibling
      if (!para?.firstChild) {
        throw new Error('Could not locate paragraph under Security Boundaries')
      }
      para.scrollIntoView({ block: 'center' })
      const range = document.createRange()
      range.selectNodeContents(para.firstChild)
      const sel = window.getSelection()
      sel?.removeAllRanges()
      sel?.addRange(range)
      document.dispatchEvent(new Event('selectionchange'))
    })
  }

  await selectSecurityText()
  const selectionPill = mdStage.locator(
    '[data-markdown-selection-comment="true"]',
  )
  await selectionPill.waitFor()
  await page.keyboard.press('Escape')
  await selectionPill.waitFor({ state: 'hidden' })

  await selectSecurityText()
  await selectionPill.waitFor()
  await selectionPill.click()
  const mdCommentNote = mdStage.locator('[data-artifact-comment-note="true"]')
  await mdCommentNote.waitFor()
  await mdCommentNote
    .locator('textarea')
    .fill('Clarify how pop-out windows isolate preload bridges.')
  await mdCommentNote.locator('[data-artifact-comment-send="true"]').click()
  await waitUntil(
    () =>
      page!.evaluate(
        () =>
          ((
            window as unknown as {
              __s2Log?: { herdrSends: Array<{ text: string }> }
            }
          ).__s2Log?.herdrSends.length ?? 0) === 1,
      ),
    true,
  )
  const sentMarkdownFeedback = await page.evaluate(
    () =>
      (
        window as unknown as {
          __s2Log?: { herdrSends: Array<{ text: string }> }
        }
      ).__s2Log?.herdrSends[0]?.text ?? '',
  )
  expect(sentMarkdownFeedback).toContain('h3: Security Boundaries')
  expect(sentMarkdownFeedback).toContain(
    'Selection comments attach heading context',
  )
  expect(sentMarkdownFeedback).toContain(
    'Clarify how pop-out windows isolate preload bridges.',
  )

  // Simulate a button-wrapped loaded image (matching ImagePreview/ImageViewer DOM) inside Markdown
  // prose to confirm Markdown Pop-out unwraps and preserves the <img> while stripping button chrome.
  await mdStage.evaluate((root) => {
    const prose = root.querySelector('.vela-prose')
    if (!prose) throw new Error('Markdown prose container not found')
    const wrapper = document.createElement('p')
    const viewerBtn = document.createElement('button')
    viewerBtn.type = 'button'
    const img = document.createElement('img')
    img.src =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
    img.alt = 'Loaded preview thumbnail'
    viewerBtn.appendChild(img)
    const copyBtn = document.createElement('button')
    copyBtn.type = 'button'
    copyBtn.textContent = 'Copy code'
    wrapper.append(viewerBtn, copyBtn)
    prose.appendChild(wrapper)
  })

  // Markdown Pop-out opens isolated window with rendered content + inline Mermaid SVG + unwrapped image and zero window.vela/buttons
  await panel.locator('[data-artifact-overflow-trigger="true"]').click()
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
  await waitUntil(
    () =>
      page!.evaluate(async () => {
        const details = await (
          window as unknown as {
            __s2PopoutDetails?: () => Promise<
              Array<{
                hasUserScript: boolean
                hasSvg: boolean
                hasImg: boolean
                hasButton: boolean
                text: string
              }>
            >
          }
        ).__s2PopoutDetails?.()
        return Boolean(
          details?.[0] &&
            !details[0].hasUserScript &&
            details[0].hasSvg &&
            details[0].hasImg &&
            !details[0].hasButton &&
            details[0].text.includes('Release Readiness Guide') &&
            details[0].text.includes('Rollout Checklist'),
        )
      }),
    true,
  )

  // Single-heading Markdown (< 2 headings) cleanly hides the Outline trigger
  await selectArtifact('short.md')
  await mdStage.getByRole('heading', { name: 'Short Memo' }).waitFor()
  expect(
    await mdStage.locator('[data-markdown-toc-trigger="true"]').count(),
  ).toBe(0)

  // 4. Shared MarkdownArtifactStage in FilesPanel shows TOC (`Outline`) without selection Comment pill
  await page.locator('[data-inspector-trigger="files"]').click()
  await page.getByRole('button', { name: 'docs', exact: true }).click()
  await page
    .getByRole('button', { name: 'architecture.md', exact: true })
    .click()
  const filesMd = page.locator('[data-files-rich-preview="markdown"]')
  await filesMd.waitFor()
  await filesMd.locator('[data-markdown-toc-trigger="true"]').click()
  expect(
    await filesMd
      .locator('[data-markdown-toc-popover="true"] [data-markdown-toc-item]')
      .count(),
  ).toBe(4)

  // Switching chats cleans up the Markdown pop-out window cleanly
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
