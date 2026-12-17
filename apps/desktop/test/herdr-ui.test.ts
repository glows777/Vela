import { test } from 'bun:test'
import type { Page } from 'playwright'
import {
  initialSettings,
  setupRendererHarness,
} from './renderer-test-harness.ts'

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

test('Herdr Agents sidebar, unified Home inbox, NewAgentDialog, palette, and HerdrChatView routing work end to end (#989)', async () => {
  const { verifyHerdrUi } = await import('./herdr-ui-renderer.ts')
  await verifyHerdrUi(page, initialSettings, openRenderer)
}, 40_000)
