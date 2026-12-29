import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdirSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { _electron, type ElectronApplication, type Page } from 'playwright'
import {
  type FinalTestLog,
  installFinalRendererBridge,
} from './fixtures/artifacts-final-bridge.ts'
import {
  buildFinalElectronHarness,
  FINAL_PLUMBING_DENYLIST,
  SAMPLE_JSX_ARTIFACT,
  SAMPLE_OPEN_ARTIFACT_HTML,
} from './fixtures/artifacts-final-samples.ts'
import {
  ensureTestRendererBundle,
  initialSettings,
} from './renderer-test-harness.ts'

declare global {
  interface Window {
    __finalLog?: FinalTestLog
    __finalApi?: {
      setTheme: (theme: 'light' | 'dark') => void
      emitOaShellEvent: (view: string, event: unknown) => void
      emitOaStatus: (status: Record<string, unknown>) => void
    }
  }
}

let scratch = ''
let localWorkspace = ''
let oaServer: ReturnType<typeof Bun.serve> | undefined
let app: ElectronApplication | undefined
let page: Page | undefined

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'vela-final-e2e-'))
  localWorkspace = join(scratch, 'workspace')
  mkdirSync(localWorkspace, { recursive: true })

  oaServer = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch() {
      return new Response(SAMPLE_OPEN_ARTIFACT_HTML, {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })
    },
  })
  const oaOrigin = `http://127.0.0.1:${oaServer.port}`
  const embedUrl = `${oaOrigin}/a/oa-roadmap-1?oa_view=ticket-1`
  const viewUrl = `${oaOrigin}/a/oa-roadmap-1`

  const desktop = resolve(import.meta.dir, '..')
  await ensureTestRendererBundle(desktop, scratch)
  await buildFinalElectronHarness(
    desktop,
    scratch,
    localWorkspace,
    embedUrl,
    viewUrl,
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
    oaServer?.stop(true)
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

/**
 * Waits until an iframe's viewport rect stops moving across consecutive samples.
 * Playwright checks button stability inside the OOPIF's local coordinates, which
 * can pass while the parent ResizableRightDrawer slide-in animation is still
 * translating horizontally, causing macOS Electron OOPIF hit-testing to drop clicks.
 */
async function waitForStableIframe(
  p: Page,
  selector: string,
  timeoutMs = 5000,
): Promise<void> {
  const loc = p.locator(selector).first()
  await loc.waitFor({ timeout: timeoutMs })
  const deadline = Date.now() + timeoutMs
  let prev = ''
  let stable = 0
  while (Date.now() < deadline) {
    const box = await loc.boundingBox()
    const key = box
      ? `${Math.round(box.x * 10)},${Math.round(box.y * 10)},${Math.round(box.width * 10)},${Math.round(box.height * 10)}`
      : ''
    if (key && key === prev) {
      stable += 1
      if (stable >= 3) return
    } else {
      prev = key
      stable = 0
    }
    await Bun.sleep(40)
  }
  throw new Error(
    `Iframe ${selector} did not stabilize within ${timeoutMs}ms (last=${prev || 'none'})`,
  )
}

test('Final Integration E2E: offline JSX live preview + comment/error, Open Artifacts embed + context + Settings, and MCP Apps approval + ui/message', async () => {
  if (!page) throw new Error('Electron page not ready')

  await page.addInitScript(installFinalRendererBridge, {
    baseSettings: initialSettings,
    localCwd: localWorkspace,
    jsxSource: SAMPLE_JSX_ARTIFACT,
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
  try {
    await sidebar.waitFor({ timeout: 12_000 })
  } catch (err) {
    throw new Error(
      `Sidebar failed to render. pageErrors=${JSON.stringify(pageErrors)}`,
      { cause: err },
    )
  }
  await sidebar.getByRole('button', { name: /Artifact Studio/ }).click()

  // (a) Offline JSX/TSX live preview rendered via Slice 3 _vendor/ + interactive click + Dark sync + Comment + Error Fix
  const jsxCard = page
    .locator('[data-artifact-card]')
    .filter({ hasText: 'Release Counter' })
    .first()
  await jsxCard.waitFor({ timeout: 10_000 })
  await jsxCard.click()

  const panel = page.locator('[data-artifacts-panel="true"]')
  await panel.waitFor()
  const jsxFrame = page.frameLocator('[data-artifact-iframe="true"]')
  await jsxFrame
    .getByRole('heading', { name: 'Release Readiness Counter' })
    .waitFor({ timeout: 10_000 })
  await waitForStableIframe(page, '[data-artifact-iframe="true"]')
  expect(await jsxFrame.locator('svg').count()).toBeGreaterThan(0)
  await jsxFrame.locator('#inc-btn').click()
  await jsxFrame.getByRole('button', { name: 'Checks passed: 2' }).waitFor()

  // JSX responsive viewport switcher preserves live React state across Tablet -> Fill
  const jsxViewport = panel.locator('[data-artifact-viewport-toggle="true"]')
  await jsxViewport.locator('[data-artifact-viewport="tablet"]').click()
  expect(
    await panel.locator('[data-artifact-viewport-frame="tablet"]').isVisible(),
  ).toBe(true)
  await jsxFrame.getByRole('button', { name: 'Checks passed: 2' }).waitFor()
  await jsxViewport.locator('[data-artifact-viewport="fill"]').click()

  // JSX overflow menu supports Pop out + External network + Copy source + Save as…, but hides Open in browser
  await panel.locator('[data-artifact-overflow-trigger="true"]').click()
  expect(
    await page.getByRole('menuitem', { name: 'Pop out window' }).count(),
  ).toBe(1)
  expect(await page.getByRole('menuitem', { name: 'Save as…' }).count()).toBe(1)
  expect(
    await page
      .getByRole('menuitemcheckbox', { name: /External network/ })
      .count(),
  ).toBe(1)
  expect(
    await page.getByRole('menuitem', { name: 'Open in browser' }).count(),
  ).toBe(0)
  await page.getByRole('menuitem', { name: 'Save as…' }).click()
  await panel.getByRole('status').filter({ hasText: '✓ Saved' }).waitFor()

  // Live Light/Dark sync on JSX iframe
  await page.evaluate(() => window.__finalApi?.setTheme('dark'))
  await waitUntil(
    () =>
      jsxFrame.locator('html').evaluate((el) => el.getAttribute('data-theme')),
    'dark',
  )
  await page.evaluate(() => window.__finalApi?.setTheme('light'))
  await waitUntil(
    () =>
      jsxFrame.locator('html').evaluate((el) => el.getAttribute('data-theme')),
    'light',
  )

  // Anchored Comment popover on live React component
  await panel.locator('[data-artifact-comment-toggle="true"]').click()
  await jsxFrame.locator('#inc-btn').click()
  const note = panel.locator('[data-artifact-comment-note="true"]')
  await note.waitFor()
  await note.locator('textarea').fill('Add a reset button next to the counter.')
  await note.locator('[data-artifact-comment-send="true"]').click()
  await waitUntil(
    () => page!.evaluate(() => window.__finalLog?.herdrSends.length ?? 0),
    1,
  )

  // Trigger React ErrorBoundary -> Fix in chat
  await jsxFrame.locator('#crash-btn').click()
  await panel.locator('[data-artifact-error-strip="true"]').waitFor()
  await panel.locator('[data-artifact-fix-btn="true"]').click()
  await waitUntil(
    () => page!.evaluate(() => window.__finalLog?.herdrSends.length ?? 0),
    2,
  )
  const fixText = await page.evaluate(
    () => window.__finalLog?.herdrSends[1]?.text ?? '',
  )
  expect(fixText).toContain('Release widget render failed on step 2')

  // (b) Open Artifacts live embed + shell host_hello + turn-time context injection + Settings › Artifacts
  const oaCard = page.locator('[data-artifact-card="oa:oa-roadmap-1"]').first()
  await oaCard.waitFor()
  await oaCard.click()
  const oaFrame = page.frameLocator('[data-open-artifact-iframe="true"]')
  await oaFrame
    .getByRole('heading', { name: 'Q4 Release Roadmap' })
    .waitFor({ timeout: 10_000 })

  // Inapplicable Code & Comment controls hidden for open-artifacts
  expect(
    await panel.getByRole('radiogroup', { name: 'Artifact view mode' }).count(),
  ).toBe(0)
  expect(
    await panel.locator('[data-artifact-comment-toggle="true"]').count(),
  ).toBe(0)

  // Verify host_hello was sent with toolbar & switcher caps
  await waitUntil(
    () =>
      page!.evaluate(() =>
        (window.__finalLog?.oaShellCommands ?? []).some(
          (entry) =>
            (entry.command as { openArtifacts?: string })?.openArtifacts ===
            'host_hello',
        ),
      ),
    true,
  )

  // Sending a user turn while Open Artifact is active prepends promptBlock to user message
  const composer = page.locator('textarea[data-draft="herdr:t-final"]')
  await composer.fill('Tighten slide 2 launch gates.')
  await composer.press('Enter')
  await waitUntil(
    () => page!.evaluate(() => window.__finalLog?.herdrSends.length ?? 0),
    3,
  )
  const turnText = await page.evaluate(
    () => window.__finalLog?.herdrSends[2]?.text ?? '',
  )
  expect(turnText).toContain(
    '[Active artifact selection: Slide 2 — Launch Gates]',
  )
  expect(turnText).toContain('Tighten slide 2 launch gates.')

  // Verify Open in browser and Pop out window work while External network stays hidden in overflow menu
  await panel.locator('[data-artifact-overflow-trigger="true"]').click()
  expect(
    await page.getByRole('menuitem', { name: 'Pop out window' }).count(),
  ).toBe(1)
  expect(
    await page
      .getByRole('menuitemcheckbox', { name: /External network/ })
      .count(),
  ).toBe(0)
  await page.getByRole('menuitem', { name: 'Pop out window' }).click()
  await waitUntil(
    () =>
      page!.evaluate(async () => {
        const probe = (
          window as unknown as {
            __finalPopoutProbe?: {
              info: () => Promise<{
                count: number
                hasPreloadExposed: boolean
                windows: Array<{ text: string }>
              }>
            }
          }
        ).__finalPopoutProbe
        const res = await probe?.info()
        return Boolean(
          res &&
            res.count === 1 &&
            !res.hasPreloadExposed &&
            res.windows.some((w) => w.text.includes('Q4 Release Roadmap')),
        )
      }),
    true,
  )
  // Re-opening Pop out focuses existing window (deduplicated by scope + artifactId)
  await panel.locator('[data-artifact-overflow-trigger="true"]').click()
  await page.getByRole('menuitem', { name: 'Pop out window' }).click()
  await Bun.sleep(120)
  expect(
    await page.evaluate(async () => {
      const probe = (
        window as unknown as {
          __finalPopoutProbe?: { info: () => Promise<{ count: number }> }
        }
      ).__finalPopoutProbe
      return (await probe?.info())?.count ?? -1
    }),
  ).toBe(1)
  await page.evaluate(() =>
    (
      window as unknown as {
        __finalPopoutProbe?: { closeAll: () => Promise<boolean> }
      }
    ).__finalPopoutProbe?.closeAll(),
  )
  await waitUntil(
    () =>
      page!.evaluate(async () => {
        const probe = (
          window as unknown as {
            __finalPopoutProbe?: { info: () => Promise<{ count: number }> }
          }
        ).__finalPopoutProbe
        return (await probe?.info())?.count ?? -1
      }),
    0,
  )

  await panel.locator('[data-artifact-overflow-trigger="true"]').click()
  await page.getByRole('menuitem', { name: 'Open in browser' }).click()
  await waitUntil(
    () => page!.evaluate(() => window.__finalLog?.openedLinks.length ?? 0),
    1,
  )

  // Settings › Integrations hosts both Shared Artifacts service and optional Agent plugins
  await sidebar.getByRole('button', { name: 'Settings' }).click()
  await page
    .getByRole('navigation', { name: 'Settings sections' })
    .getByRole('button', { name: 'Integrations' })
    .click()
  await page.locator('[data-settings-integrations="true"]').waitFor()
  await page.locator('[data-settings-artifacts="true"]').waitFor()
  const settingsText = await page
    .locator('[data-settings-artifacts="true"]')
    .innerText()
  expect(settingsText).toContain('Connected · v0.4.2')
  expect(settingsText).toContain('1 shared artifact available.')
  for (const forbidden of FINAL_PLUMBING_DENYLIST) {
    expect(settingsText).not.toContain(forbidden)
  }

  const integrationsText = await page
    .locator('[data-settings-integrations="true"]')
    .innerText()
  expect(integrationsText).toContain('Open Artifacts')
  expect(integrationsText).toContain('Nothing is installed automatically.')
  for (const forbidden of FINAL_PLUMBING_DENYLIST) {
    expect(integrationsText).not.toContain(forbidden)
  }

  // Open Artifacts adapter matrix: nothing auto-installed on open; expand drawer & toggle Switch cleanly.
  const agentsCard = page.locator('[data-settings-artifacts-agents="true"]')
  await agentsCard.locator('button[aria-expanded]').first().click()
  const velaRow = agentsCard.locator('[data-agent-integration-row="vela"]')
  await velaRow.waitFor()
  expect(
    await page.evaluate(
      () => window.__finalLog?.oaAgentManageCalls.length ?? 0,
    ),
  ).toBe(0)
  const velaSwitch = velaRow.locator('[data-oa-switch="vela"]')
  const velaChip = agentsCard.locator('[data-oa-chip="vela"]')
  expect(await velaChip.getAttribute('data-engine-chip-state')).toBe('off')
  await velaSwitch.click()
  await velaRow.locator('[data-agent-integration-state="installed"]').waitFor()
  expect(await velaChip.getAttribute('data-engine-chip-state')).toBe('active')
  // Parent chip click unlinks in-place while keeping the open drawer smoothly open.
  await velaChip.click()
  await velaRow
    .locator('[data-agent-integration-state="not_installed"]')
    .waitFor()
  expect(await velaChip.getAttribute('data-engine-chip-state')).toBe('off')
  expect(await velaRow.isVisible()).toBe(true)
  expect(
    await page.evaluate(() => window.__finalLog?.oaAgentManageCalls ?? []),
  ).toEqual([
    { id: 'vela', action: 'install' },
    { id: 'vela', action: 'uninstall' },
  ])

  // Verify Shared Artifacts service hydration and reconnect controls right inside Integrations
  await page.locator('[data-settings-artifacts="true"]').waitFor()

  // Hydration error while connected surfaces cleanly, and clicking Reconnect refreshes cards
  const listsBeforeReconnect = await page.evaluate(
    () => window.__finalLog?.oaListCalls ?? 0,
  )
  await page.evaluate(() => {
    window.__finalApi?.emitOaStatus({
      state: 'connected',
      version: '0.4.2',
      error: 'Initial artifact sync failed. Try reconnecting.',
      features: ['embed', 'wake'],
      embedOrigins: [],
    })
  })
  await page.getByText('Connected · v0.4.2 · Sync issue').waitFor()
  await page
    .getByText('Initial artifact sync failed. Try reconnecting.')
    .waitFor()
  await page
    .locator('[data-settings-artifacts="true"]')
    .getByRole('button', { name: 'Reconnect' })
    .click()
  await waitUntil(
    () =>
      page!.evaluate(
        (prev) => (window.__finalLog?.oaListCalls ?? 0) > prev,
        listsBeforeReconnect,
      ),
    true,
  )
  await page.getByText('Connected · v0.4.2', { exact: true }).waitFor()

  // Missing runtime (canStart: false) shows honest Not installed status and hides Start service
  await page.evaluate(() => {
    window.__finalApi?.emitOaStatus({
      state: 'offline',
      canStart: false,
      features: [],
      embedOrigins: [],
    })
  })
  await page
    .locator('[data-artifacts-service-status="offline"]')
    .filter({ hasText: 'Not installed' })
    .waitFor()
  expect(
    await page
      .locator('[data-settings-artifacts="true"]')
      .getByRole('button', { name: 'Start service' })
      .count(),
  ).toBe(0)

  // Start failure surfaces explicit Connection error text and keeps Start service available when canStart is true
  await page.evaluate(() => {
    window.__finalApi?.emitOaStatus({
      state: 'error',
      canStart: true,
      error: 'Could not start the local artifact service.',
      features: [],
      embedOrigins: [],
    })
  })
  await page.getByText('Connection error', { exact: true }).waitFor()
  await page
    .getByText('Could not start the local artifact service.', { exact: true })
    .waitFor()
  expect(
    await page
      .locator('[data-settings-artifacts="true"]')
      .getByRole('button', { name: 'Start service' })
      .count(),
  ).toBe(1)

  // Restore connected state before checking offline card clearing in chat
  await page
    .locator('[data-settings-artifacts="true"]')
    .getByRole('button', { name: 'Reconnect' })
    .click()
  await page.getByText('Connected · v0.4.2', { exact: true }).waitFor()

  // Going offline clears stale Open Artifact cards so dead cards never linger in chat
  await sidebar.getByRole('button', { name: /Artifact Studio/ }).click()
  await page.locator('[data-artifact-card="oa:oa-roadmap-1"]').first().waitFor()
  await page.evaluate(() => {
    window.__finalApi?.emitOaStatus({
      state: 'offline',
      features: [],
      embedOrigins: [],
    })
  })
  await waitUntil(
    () => page!.locator('[data-artifact-card="oa:oa-roadmap-1"]').count(),
    0,
  )

  // (c) MCP App live render in Projects SessionInspector -> Artifacts + approval prompt + ui/message
  await sidebar.getByRole('button', { name: /Vela Workbench/ }).click()
  const mcpCard = page
    .locator('[data-artifact-card]')
    .filter({ hasText: 'Inspect Metrics' })
    .last()
  await mcpCard.waitFor({ timeout: 10_000 })
  await mcpCard.click()

  const mcpStage = page.locator('[data-mcp-app-stage="true"]')
  await mcpStage.waitFor({ timeout: 10_000 })
  const mcpFrame = page.frameLocator('[data-mcp-app-iframe="true"]')
  await mcpFrame.getByText('Connected to host').waitFor({ timeout: 10_000 })
  await mcpFrame.getByText('p95 Latency: 42 ms').waitFor({ timeout: 10_000 })
  await waitForStableIframe(page, '[data-mcp-app-iframe="true"]')

  // Non-readOnly tools/call triggers fail-closed Paper & Ink confirmation prompt
  await mcpFrame.locator('#reset-btn').click()
  const approval = page.locator('[data-mcp-app-approval="true"]')
  await approval.waitFor()
  await approval.getByRole('button', { name: 'Allow' }).click()
  await mcpFrame.getByText('Metrics reset complete for prod').waitFor()

  // ui/message forwards cleanly to active Herdr chat
  const sendsBeforeShare = await page.evaluate(
    () => window.__finalLog?.herdrSends.length ?? 0,
  )
  await mcpFrame.locator('#share-btn').click()
  await waitUntil(
    () => page!.evaluate(() => window.__finalLog?.herdrSends.length ?? 0),
    sendsBeforeShare + 1,
  )
  const sharedText = await page.evaluate(
    () => window.__finalLog?.herdrSends.at(-1)?.text ?? '',
  )
  expect(sharedText).toContain('Telemetry check: p95 latency steady at 42 ms.')

  // Inapplicable controls hidden for mcp-app, while read-only Pop out window is enabled
  const projPanel = page.locator('[data-artifacts-panel="true"]')
  expect(
    await projPanel
      .getByRole('radiogroup', { name: 'Artifact view mode' })
      .count(),
  ).toBe(0)
  await projPanel.locator('[data-artifact-overflow-trigger="true"]').click()
  expect(
    await page.getByRole('menuitem', { name: 'Pop out window' }).count(),
  ).toBe(1)
  expect(
    await page.getByRole('menuitem', { name: 'Open in browser' }).count(),
  ).toBe(0)

  // Pop out MCP App into isolated read-only host window: completes ui/initialize + tool-result with zero window.vela
  await page.getByRole('menuitem', { name: 'Pop out window' }).click()
  await waitUntil(
    () =>
      page!.evaluate(async () => {
        const probe = (
          window as unknown as {
            __finalPopoutProbe?: {
              info: () => Promise<{
                count: number
                hasPreloadExposed: boolean
                windows: Array<{ childText: string }>
              }>
            }
          }
        ).__finalPopoutProbe
        const res = await probe?.info()
        return Boolean(
          res &&
            res.count === 1 &&
            !res.hasPreloadExposed &&
            res.windows.some(
              (w) =>
                w.childText.includes('Connected to host') &&
                w.childText.includes('p95 Latency: 42 ms'),
            ),
        )
      }),
    true,
  )
  // Privileged tools/call inside read-only pop-out is refused cleanly without reaching backend
  await page.evaluate(() =>
    (
      window as unknown as {
        __finalPopoutProbe?: { clickMcpReset: () => Promise<boolean> }
      }
    ).__finalPopoutProbe?.clickMcpReset(),
  )
  await waitUntil(
    () =>
      page!.evaluate(async () => {
        const probe = (
          window as unknown as {
            __finalPopoutProbe?: {
              info: () => Promise<{ windows: Array<{ childText: string }> }>
            }
          }
        ).__finalPopoutProbe
        const res = await probe?.info()
        return Boolean(
          res?.windows.some((w) => w.childText.includes('Read-only pop-out')),
        )
      }),
    true,
  )
  // Switching to an earlier revision of the same MCP App resource while the v2 pop-out
  // is still open preserves Pop out window and refreshes the pop-out to the v1 snapshot.
  await projPanel.locator('[data-artifact-switcher-trigger="true"]').click()
  await page
    .locator('[data-artifact-switcher-item]')
    .filter({ hasText: 'v1' })
    .first()
    .click()
  await mcpFrame.getByText('p95 Latency: 18 ms').waitFor({ timeout: 10_000 })
  await projPanel.locator('[data-artifact-overflow-trigger="true"]').click()
  expect(
    await page.getByRole('menuitem', { name: 'Pop out window' }).count(),
  ).toBe(1)
  await page.getByRole('menuitem', { name: 'Pop out window' }).click()
  await waitUntil(
    () =>
      page!.evaluate(async () => {
        const probe = (
          window as unknown as {
            __finalPopoutProbe?: {
              info: () => Promise<{
                count: number
                hasPreloadExposed: boolean
                windows: Array<{ childText: string }>
              }>
            }
          }
        ).__finalPopoutProbe
        const res = await probe?.info()
        return Boolean(
          res &&
            res.count === 1 &&
            !res.hasPreloadExposed &&
            res.windows.some((w) => w.childText.includes('p95 Latency: 18 ms')),
        )
      }),
    true,
  )
  await page.evaluate(() =>
    (
      window as unknown as {
        __finalPopoutProbe?: { closeAll: () => Promise<boolean> }
      }
    ).__finalPopoutProbe?.closeAll(),
  )
  await waitUntil(
    () =>
      page!.evaluate(async () => {
        const probe = (
          window as unknown as {
            __finalPopoutProbe?: { info: () => Promise<{ count: number }> }
          }
        ).__finalPopoutProbe
        return (await probe?.info())?.count ?? -1
      }),
    0,
  )

  // Zero internal plumbing strings in visible UI chrome
  const visibleBody = await page.locator('body').innerText()
  for (const forbidden of FINAL_PLUMBING_DENYLIST) {
    expect(visibleBody).not.toContain(forbidden)
  }

  const unexpectedErrors = pageErrors.filter(
    (msg) => !msg.includes('Release widget render failed on step 2'),
  )
  expect(unexpectedErrors).toEqual([])
}, 60_000)
