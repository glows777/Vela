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
const { openRenderer } = setupRendererHarness((p, s) => {
  page = p
  scratch = s
})

test('solid floating sidebar card, fluid widescreen layout, 0-thread drawer default, and alert hierarchy hold (#920)', async () => {
  const { verifyWave1ShellLayout } = await import('./wave1-shell-renderer.ts')
  await verifyWave1ShellLayout(page, initialSettings, openRenderer)
}, 20_000)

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

for (const scenario of [
  'single-archive',
  'bulk-archive-and-guards',
  'bulk-delete-and-edges',
] as const) {
  test(`standalone session archive and bulk cleanup (#945): ${scenario}`, async () => {
    const { verifyStandaloneArchiveAndBulk } = await import(
      './issue-945-archive-bulk-renderer.ts'
    )
    await verifyStandaloneArchiveAndBulk(
      page,
      initialSettings,
      openRenderer,
      scenario,
    )
  }, 25_000)
}

test('Main session restart modal, failures, read-only history, Lark boundary, and reopen persistence (#906)', async () => {
  const { verifyMainSession } = await import('./main-session-renderer.ts')
  await verifyMainSession(page, initialSettings, openRenderer)
}, 30_000)

test('quiet PR badge stays readable and open find bar clears Show earlier messages at narrow widths (#952, #953)', async () => {
  const { verifyNarrowWidthPolish } = await import(
    './narrow-polish-renderer.ts'
  )
  await verifyNarrowWidthPolish(page, initialSettings, openRenderer)
}, 30_000)

test('streaming code blocks preserve Wrap/scrollLeft on commit and sent user messages animate once (#932, #972)', async () => {
  const { verifyM1Streaming } = await import('./m1-streaming-renderer.ts')
  await verifyM1Streaming(page, initialSettings, openRenderer)
}, 30_000)

test('collapsibles, find bar, jump pill, scroll fade, and NavPill invariants hold (M2/M3)', async () => {
  const { verifyM2M3Motion } = await import('./m2-m3-motion-renderer.ts')
  await verifyM2M3Motion(page, initialSettings, openRenderer)
}, 30_000)
