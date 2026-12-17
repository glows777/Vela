import { test } from 'bun:test'
import type { Page } from 'playwright'
import {
  checkPickerLayout,
  pickerLayoutFixture,
} from './engine-picker-layout.ts'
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

for (const origin of ['home', 'quick']) {
  for (const scenario of [
    'ready',
    'reading',
    'sent',
    'empty',
    'accepted',
    'unknown',
    'early',
    'failure',
    'away',
  ]) {
    test(`image drafts creation ${origin} ${scenario}`, async () => {
      const { verifyCreation } = await import('./image-draft-creation.ts')
      await verifyCreation(
        page,
        initialSettings,
        openRenderer,
        origin,
        scenario,
      )
    }, 35_000)
  }
}

for (const scenario of [
  'remount',
  'uncertain',
  'accepted',
  'empty quick',
  'edit ready',
  'edit reading',
  'edit receipt',
  'edit remount',
  'edit reject',
  'edit cancel',
  'scroll',
  'scroll edit',
  'scroll project',
  'reject first',
  'reject last',
  'pending reject',
  'pending retry',
  'pending retry images',
  'pending remove',
  'pending fail first',
  'pending accepted',
  'pending uncertain',
  'reselect',
]) {
  test(`image drafts regression ${scenario}`, async () => {
    const { verifyImageRace } = await import('./image-draft-races.ts')
    await verifyImageRace(
      page,
      initialSettings,
      openRenderer,
      scratch,
      scenario,
    )
  }, 20000)
}

test('workspace drafts survive navigation, root edits stay reachable, and deleting drafts requires confirmation', async () => {
  const { verifyWorkspaceDrafts } = await import(
    './workspace-history-renderer.ts'
  )
  await verifyWorkspaceDrafts(page, initialSettings, openRenderer)
}, 30000)

test('Quick chats history searches its own scope before any result cap (#938)', async () => {
  const { verifyQuickChatSearch } = await import(
    './quick-chat-search-renderer.ts'
  )
  await verifyQuickChatSearch(page, initialSettings, openRenderer)
}, 30000)

test('the picker refreshes local agents and preserves the draft through failed probes and removal', async () => {
  const { verifyEnginePickerRefresh } = await import(
    './engine-picker-renderer.ts'
  )
  await verifyEnginePickerRefresh(page, initialSettings, openRenderer)
}, 30_000)

test('the engine picker keeps Apply visible above a scrolling model list at minimum size', async () => {
  const script = await page.addInitScript(pickerLayoutFixture, initialSettings)
  try {
    await page.setViewportSize({ width: 800, height: 600 })
    await openRenderer()
    await checkPickerLayout(page)
  } finally {
    await script.dispose()
    await page.setViewportSize({ width: 1280, height: 800 })
  }
}, 20_000)

for (const chatTextSize of ['small', 'default', 'large', 'xl'] as const) {
  test(`expanded tools, delayed sizing and native handoff preserve the reading position (${chatTextSize})`, async () => {
    const { verifyReading } = await import('./reading-renderer.ts')
    await verifyReading(
      page,
      { ...initialSettings, chatTextSize },
      openRenderer,
    )
  }, 20000)
}

test('one native reply preserves each source jump and fork target', async () => {
  const { verifyNativeReplyTargets } = await import(
    './native-replies-renderer.ts'
  )
  await verifyNativeReplyTargets(page, initialSettings, openRenderer)
}, 20000)

test('idle animations, scroll anchoring, branch indexing, streaming tables, and merged search anchors stay healthy', async () => {
  const { verifyPerfRegressions } = await import(
    './perf-regressions-renderer.ts'
  )
  await verifyPerfRegressions(page, initialSettings, openRenderer)
}, 20000)
