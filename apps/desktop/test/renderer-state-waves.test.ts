import { test } from 'bun:test'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Page } from 'playwright'
import {
  initialSettings,
  setupRendererHarness,
} from './renderer-test-harness.ts'

let page: Page
let scratch: string
const { openRenderer: baseOpenRenderer } = setupRendererHarness((p, s) => {
  page = p
  scratch = s
})
const openRenderer = async () => {
  if (page?.url().startsWith('file:')) {
    await page.evaluate(() => {
      try {
        localStorage.removeItem('vela:layout:v1')
      } catch {}
    })
  }
  await baseOpenRenderer()
}

test('solid floating sidebar card, fluid widescreen layout, 0-thread drawer default, and alert hierarchy hold (#920)', async () => {
  const { verifyWave1ShellLayout } = await import('./wave1-shell-renderer.ts')
  await verifyWave1ShellLayout(page, initialSettings, openRenderer)
}, 40_000)

for (const scenario of [
  'sidebar-and-home',
  'quick-and-messages',
  'shortcuts-and-persistence',
] as const) {
  test(`Wave 1-2 navigation and daily chat primitives (#921): ${scenario}`, async () => {
    const { verifyWave1Nav } = await import('./wave1-nav-renderer.ts')
    await verifyWave1Nav(page, initialSettings, openRenderer, scenario)
  }, 20_000)
}

test('first run offers installed agents and restores standalone chat without a Vela model', async () => {
  const { verifyInstalledAgentSetup } = await import('./first-run-renderer.ts')
  await verifyInstalledAgentSetup(
    page,
    pathToFileURL(join(scratch, 'index.html')).href,
    initialSettings,
  )
}, 20000)

for (const scenario of [
  'stop-draft-and-queued',
  'slash-esc-and-ime',
  'lark-thread-menu',
  'lark-group-todo-pulse',
  'error-card-copy-dismiss',
  'approval-age-cancel-refresh',
  'native-permission-and-pause',
  'quick-waiting-and-unpin-error',
  'escape-and-ime-guardrails',
] as const) {
  test(`UX dead-ends regression (#912): ${scenario}`, async () => {
    const { verifyUxDeadends } = await import('./ux-deadends-renderer.ts')
    await verifyUxDeadends(page, initialSettings, openRenderer, scenario)
  }, 20_000)
}

for (const scenario of [
  'markdown-and-code',
  'error-and-picker',
  'inspector-and-diff',
  'branch-tree',
] as const) {
  test(`Wave 1-3 reading regression (#922): ${scenario}`, async () => {
    const { verifyWave1Reading } = await import('./wave1-reading-renderer.ts')
    await verifyWave1Reading(page, initialSettings, openRenderer, scenario)
  }, 20_000)
}

for (const scenario of [
  'command-card-and-picker',
  'settings-and-logs',
  'open-in-app-and-routines-undo',
] as const) {
  test(`Wave 1-4 parity regression (#923): ${scenario}`, async () => {
    const { verifyWave1Parity } = await import('./wave1-parity-renderer.ts')
    await verifyWave1Parity(page, initialSettings, openRenderer, scenario)
  }, 20_000)
}

test('Threads drawer choices persist per project across sidebar re-entry and Settings (#934)', async () => {
  const { verifyThreadsDrawerChoice } = await import(
    './threads-drawer-choice-renderer.ts'
  )
  await verifyThreadsDrawerChoice(page, initialSettings, openRenderer)
}, 20_000)

test('Wave 2-3 renderer scaling: tail paging, scroll anchor, find hint, LRU, and selector isolation (#944)', async () => {
  const { verifyRendererScaling } = await import(
    './renderer-scaling-renderer.ts'
  )
  await verifyRendererScaling(page, initialSettings, scratch)
}, 40_000)

test('Herdr Agents sidebar, unified Home inbox, NewAgentDialog, palette, and HerdrChatView routing work end to end (#989)', async () => {
  const { verifyHerdrUi } = await import('./herdr-ui-renderer.ts')
  await verifyHerdrUi(page, initialSettings, openRenderer)
}, 90_000)

test('Pack A StatusMark 6-state taxonomy, right drawer wide drag/maximize/scroll/⌘J tabs, and sidebar resize work end to end', async () => {
  const { verifyMotionAndResize } = await import('./motion-resize-renderer.ts')
  await verifyMotionAndResize(page, initialSettings, openRenderer)
}, 40_000)

test('Herdr two-layer live streaming text, seamless prefix handoff, and reveal guardrails work end to end', async () => {
  const { verifyHerdrLiveStream } = await import(
    './herdr-live-stream-renderer.ts'
  )
  await verifyHerdrLiveStream(page, initialSettings, openRenderer)
}, 40_000)

test('Settings › Mobile preserves unsaved Bark/Lark URL & secret drafts across toggles and refreshes on visibilitychange (#1087)', async () => {
  const { verifyMobileBridgeSettingsUi } = await import(
    './mobile-bridge-settings-renderer.ts'
  )
  await verifyMobileBridgeSettingsUi(page, initialSettings, openRenderer)
}, 20_000)
