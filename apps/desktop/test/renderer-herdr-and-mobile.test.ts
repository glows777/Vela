import { test } from 'bun:test'
import type { Page } from 'playwright'
import {
  initialSettings,
  setupRendererHarness,
} from './renderer-test-harness.ts'

let page: Page
const { openRenderer: baseOpenRenderer } = setupRendererHarness((p) => {
  page = p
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

test('Herdr Agents sidebar, unified Home inbox, NewAgentDialog, palette, and HerdrChatView routing work end to end (#989)', async () => {
  const { verifyHerdrUi } = await import('./herdr-ui-renderer.ts')
  await verifyHerdrUi(page, initialSettings, openRenderer)
}, 90_000)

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
