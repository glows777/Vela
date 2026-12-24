import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  _electron,
  type ElectronApplication,
  type FrameLocator,
  type Locator,
  type Page,
} from 'playwright'
import { DEFAULT_WINDOW_BOUNDS } from '../src/main/window-bounds.ts'
import { installFinalRendererBridge } from './fixtures/artifacts-final-bridge.ts'
import {
  buildFinalElectronHarness,
  SAMPLE_JSX_ARTIFACT,
} from './fixtures/artifacts-final-samples.ts'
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
const desktop = resolve(import.meta.dir, '..')

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'vela-1166-ui-'))
  localWorkspace = seedLocalArtifactWorkspace(scratch)
  await ensureTestRendererBundle(desktop, scratch)
}, 60_000)

function seedMarkdownFiles() {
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
}

async function launchDesktop(deviceScaleFactor = 2): Promise<Page> {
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
      `--force-device-scale-factor=${deviceScaleFactor}`,
      `--user-data-dir=${join(scratch, 'profile')}`,
      join(scratch, 'electron.cjs'),
    ],
  })
  const page = await app.firstWindow()
  await page.setViewportSize(DEFAULT_WINDOW_BOUNDS)
  page.setDefaultTimeout(process.env.CI ? 15_000 : 10_000)
  return page
}

afterEach(async () => {
  try {
    await app?.close()
  } finally {
    app = undefined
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

async function checkViewport(
  panel: Locator,
  frame: FrameLocator,
  preset: 'tablet' | 'mobile',
) {
  const target = preset === 'tablet' ? 768 : 390
  expect(
    await panel.locator('[data-artifact-viewport-caption]').innerText(),
  ).toContain(`${target} px`)
  const width = await waitUntil(
    () => frame.locator('html').evaluate(() => window.innerWidth),
    target,
  )
  const outer = panel.locator(`[data-artifact-viewport-frame="${preset}"]`)
  await waitUntil(
    () =>
      outer.evaluate((el, target) => {
        const stage = el.closest<HTMLElement>('[data-artifact-viewport-stage]')!
        const rect = stage.getBoundingClientRect()
        const style = getComputedStyle(stage)
        const available =
          rect.width -
          parseFloat(style.paddingLeft) -
          parseFloat(style.paddingRight)
        const box = el.getBoundingClientRect()
        const iframe = el.querySelector('iframe')!.getBoundingClientRect()
        const scale = Math.min(1, available / (target + 2))
        return (
          Math.abs(iframe.width - target * scale) < 1 &&
          Math.abs(iframe.height - (box.height - 2 * scale)) < 1 &&
          Math.abs(box.width - Math.min(available, target + 2)) < 1 &&
          Math.abs(box.left + box.right - rect.left - rect.right) < 1 &&
          Math.abs(
            box.bottom - (rect.bottom - parseFloat(style.paddingBottom)),
          ) < 1
        )
      }, target),
    true,
  )
  return width
}

async function visibleCommentTarget(frame: FrameLocator) {
  const iframe = await frame.owner().boundingBox()
  if (!iframe) throw new Error('Expected a visible artifact iframe')
  const rect = await frame.locator('#metric-checks .val').evaluate((el) => {
    const { x, y, width, height } = el.getBoundingClientRect()
    return { x, y, width, height, viewport: window.innerWidth }
  })
  const scale = iframe.width / rect.viewport
  return {
    left: iframe.x + rect.x * scale,
    top: iframe.y + rect.y * scale,
    width: rect.width * scale,
    height: rect.height * scale,
  }
}

async function noteAnchorError(frame: FrameLocator, note: Locator) {
  const target = await visibleCommentTarget(frame)
  const box = await note.boundingBox()
  if (!box) throw new Error('Expected a visible element comment')
  return Math.max(
    Math.abs(box.x - (target.left + Math.min(40, target.width))),
    Math.abs(box.y - (target.top + target.height + 10)),
  )
}

async function openElementComment(panel: Locator, frame: FrameLocator) {
  // Playwright's cross-process locator click misses scaled iframe targets.
  // Click their visible center in the host and compare the note with the visible edges.
  await frame.owner().hover({ trial: true })
  const target = frame.locator('#metric-checks .val')
  const { left, top, width, height } = await visibleCommentTarget(frame)
  const mouse = panel.page().mouse
  const x = left + width / 2
  const y = top + height / 2
  // Chromium can still be hit-testing the previous frame immediately after a resize.
  await waitUntil(async () => {
    await mouse.move(x, y)
    return target.evaluate((el) => el.matches(':hover'))
  }, true)
  await mouse.click(x, y)
  const note = panel.locator('[data-artifact-comment-note="true"]')
  await note.waitFor()
  expect(await note.innerText()).toContain('19 / 19 (live)')
  expect(await noteAnchorError(frame, note)).toBeLessThan(2)
  return note
}

async function checkCommentAnchor(panel: Locator, frame: FrameLocator) {
  const note = await openElementComment(panel, frame)
  await note.locator('textarea').press('Escape')
  await note.waitFor({ state: 'hidden' })
}

async function fillWidth(panel: Locator, frame: FrameLocator) {
  expect(
    await panel
      .locator('[data-artifact-viewport="fill"]')
      .getAttribute('aria-pressed'),
  ).toBe('true')
  const width = await frame.locator('html').evaluate(() => window.innerWidth)
  expect(width).toBeLessThan(768)
  return width
}

test.serial(
  '#1171 real Electron: JSX preserves live React state at exact viewport widths in the default drawer',
  async () => {
    const unusedEmbed = 'http://127.0.0.1/a/unused'
    await buildFinalElectronHarness(
      desktop,
      scratch,
      localWorkspace,
      unusedEmbed,
      unusedEmbed,
    )
    // A 1px border is fractional in CSS pixels at 150% display scaling.
    const page = await launchDesktop(1.5)
    await page.addInitScript(installFinalRendererBridge, {
      baseSettings: initialSettings,
      localCwd: localWorkspace,
      jsxSource: SAMPLE_JSX_ARTIFACT,
    })
    await page.goto(pathToFileURL(join(scratch, 'index.html')).href)
    const sidebar = page.getByRole('complementary', { name: 'Sidebar' })
    const panel = page.locator('[data-artifacts-panel="true"]')
    await sidebar.getByRole('button', { name: /Artifact Studio/ }).click()
    await page
      .locator('[data-artifact-card]')
      .filter({ hasText: 'Release Counter' })
      .first()
      .click()
    const expand = panel.getByRole('button', { name: 'Expand drawer' })
    await expand.waitFor()
    const jsxFrame = panel.frameLocator('iframe[title="Release Counter"]')
    const counter = jsxFrame.locator('#inc-btn')
    await counter.waitFor()
    const jsxFill = await fillWidth(panel, jsxFrame)
    // Wait for the parent drawer's slide-in before clicking inside the child frame.
    await expand.hover()
    await counter.click()
    await jsxFrame.getByRole('button', { name: 'Checks passed: 2' }).waitFor()
    const tablet = panel.locator('[data-artifact-viewport="tablet"]')
    await tablet.click()
    expect(await checkViewport(panel, jsxFrame, 'tablet')).toBeGreaterThan(
      jsxFill,
    )
    await panel.locator('[data-artifact-viewport="mobile"]').click()
    await checkViewport(panel, jsxFrame, 'mobile')
    expect(await counter.innerText()).toBe('Checks passed: 2')

    await expand.click()
    await panel.getByRole('button', { name: 'Restore split view' }).waitFor()
    await checkViewport(panel, jsxFrame, 'mobile')
    expect(await counter.innerText()).toBe('Checks passed: 2')
    await tablet.click()
    await checkViewport(panel, jsxFrame, 'tablet')
    await panel.locator('[data-artifact-viewport="fill"]').click()
    expect(await counter.innerText()).toBe('Checks passed: 2')
  },
  60_000,
)

test.serial(
  'Issues #1166 and #1171 real Electron E2E: HTML viewport sizing and comment anchors, universal Save As, Markdown TOC/selection comment/pop-out',
  async () => {
    seedMarkdownFiles()
    await buildSlice2ElectronHarness(desktop, scratch, localWorkspace)
    const page = await launchDesktop()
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
      if (msg.type() === 'error')
        pageErrors.push(`console.error: ${msg.text()}`)
    })

    await page.goto(pathToFileURL(join(scratch, 'index.html')).href)
    const sidebar = page.getByRole('complementary', { name: 'Sidebar' })
    await sidebar.waitFor({ timeout: 12_000 })
    const panel = page.locator('[data-artifacts-panel="true"]')

    // Reproduce #1171 in the default Projects inspector before expanding any drawer.
    await sidebar.getByRole('button', { name: /Vela Workbench/ }).click()
    await page
      .locator('[data-artifact-card]')
      .filter({ hasText: 'Launch Readiness Board' })
      .first()
      .click()
    const htmlFrame = panel.frameLocator(
      'iframe[title="Launch Readiness Board"]',
    )
    const metric = htmlFrame.locator('#metric-checks .val')
    await metric.waitFor()
    const projectFill = await fillWidth(panel, htmlFrame)
    const tablet = panel.locator('[data-artifact-viewport="tablet"]')
    const mobile = panel.locator('[data-artifact-viewport="mobile"]')
    await tablet.click()
    expect(await checkViewport(panel, htmlFrame, 'tablet')).toBeGreaterThan(
      projectFill,
    )
    await mobile.click()
    await checkViewport(panel, htmlFrame, 'mobile')

    await sidebar.getByRole('button', { name: /Release Dashboard/ }).click()
    await page
      .locator('[data-artifact-card]')
      .filter({ hasText: 'Launch Readiness Board' })
      .first()
      .click()
    const expand = panel.getByRole('button', { name: 'Expand drawer' })
    await expand.waitFor()
    await metric.waitFor()
    const htmlFill = await fillWidth(panel, htmlFrame)
    await metric.evaluate((el) => {
      el.textContent = '19 / 19 (live)'
    })
    await tablet.click()
    expect(await checkViewport(panel, htmlFrame, 'tablet')).toBeGreaterThan(
      htmlFill,
    )
    expect(await metric.innerText()).toBe('19 / 19 (live)')
    await panel.locator('[data-artifact-comment-toggle="true"]').click()
    await waitUntil(
      () => htmlFrame.locator('html').evaluate((el) => el.style.cursor),
      'crosshair',
    )
    await checkCommentAnchor(panel, htmlFrame)

    // An open note keeps its draft and follows the element when the drawer expands.
    const note = await openElementComment(panel, htmlFrame)
    const draft = 'Keep this draft while the drawer expands'
    await note.locator('textarea').fill(draft)
    const before = await note.boundingBox()
    if (!before) throw new Error('Expected a visible element comment')
    await expand.click()
    await panel.getByRole('button', { name: 'Restore split view' }).waitFor()
    await checkViewport(panel, htmlFrame, 'tablet')
    expect(await note.locator('textarea').inputValue()).toBe(draft)
    await waitUntil(
      async () => (await noteAnchorError(htmlFrame, note)) < 2,
      true,
    )
    const after = await note.boundingBox()
    if (!after) throw new Error('Expected a visible element comment')
    expect(Math.abs(after.x - before.x)).toBeGreaterThan(8)
    await note.locator('textarea').press('Escape')
    await note.waitFor({ state: 'hidden' })
    await panel.getByRole('button', { name: 'Restore split view' }).click()
    await expand.waitFor()
    await checkViewport(panel, htmlFrame, 'tablet')

    await mobile.click()
    await checkViewport(panel, htmlFrame, 'mobile')
    expect(await metric.innerText()).toBe('19 / 19 (live)')
    await checkCommentAnchor(panel, htmlFrame)

    await expand.click()
    await panel.getByRole('button', { name: 'Restore split view' }).waitFor()
    expect(await metric.innerText()).toBe('19 / 19 (live)')
    await checkViewport(panel, htmlFrame, 'mobile')
    await checkCommentAnchor(panel, htmlFrame)
    await tablet.click()
    await checkViewport(panel, htmlFrame, 'tablet')
    await checkCommentAnchor(panel, htmlFrame)
    await panel.getByRole('button', { name: 'Restore split view' }).click()
    await checkViewport(panel, htmlFrame, 'tablet')

    // Narrow the default split view enough to require scaling Mobile as well.
    await mobile.click()
    const resizer = page.locator('[data-drawer-tab="artifacts"] > hr')
    await resizer.press('ArrowRight')
    await resizer.press('ArrowRight')
    await checkViewport(panel, htmlFrame, 'mobile')
    expect(
      await htmlFrame
        .owner()
        .evaluate((el) => el.getBoundingClientRect().width),
    ).toBeLessThan(390)
    await checkCommentAnchor(panel, htmlFrame)
    await resizer.press('Home')
    await checkViewport(panel, htmlFrame, 'mobile')
    await panel.locator('[data-artifact-viewport="fill"]').click()
    expect(await fillWidth(panel, htmlFrame)).toBe(htmlFill)
    expect(await metric.innerText()).toBe('19 / 19 (live)')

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

    // A different interactive artifact must open in Fill even if the previous one was framed.
    await tablet.click()
    await selectArtifact('board.html')
    const workspaceFrame = panel.frameLocator('iframe[title="board.html"]')
    await workspaceFrame.locator('#metric-checks').waitFor()
    expect(await fillWidth(panel, workspaceFrame)).toBe(htmlFill)

    // Simulated cancel stays silent (no `✓ Saved` status badge)
    await selectArtifact('isolation.svg')
    await panel
      .locator('[data-artifact-media-preview="svg"]')
      .waitFor({ timeout: 10_000 })
    // Non-interactive previews hide the switcher.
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
        page.evaluate(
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
        page.evaluate(
          () =>
            ((window as unknown as { __s2Log?: { saveFileCalls: unknown[] } })
              .__s2Log?.saveFileCalls.length ?? 0) === 7,
        ),
      true,
    )

    // Verify transient workspace tokens registered for unframed Save As are revoked cleanly (0 leaks)
    await waitUntil(
      () =>
        page.evaluate(async () => {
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
          throw new Error(
            'Could not locate paragraph under Security Boundaries',
          )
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
        page.evaluate(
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
        page.evaluate(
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
        page.evaluate(async () => {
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
        page.evaluate(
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
  },
  60_000,
)
