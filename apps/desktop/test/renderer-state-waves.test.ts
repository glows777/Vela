import { expect, test } from 'bun:test'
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

test('macOS uses transparent hover-reveal thin scrollbars while preserving high-contrast, terminal, and non-macOS rules (#1141)', async () => {
  const script = await page.addInitScript((settings) => {
    window.vela = {
      ...window.vela,
      settings: async () => settings,
      channels: async () => [{ name: 'local', description: 'Local' }],
      connection: async () => ({ connected: true }),
      legacyProjects: async () => [],
      sessions: async () => [],
      listDrivers: async () => [{ id: 'vela', available: true }],
      driverModels: async () => ({ models: [], thinkingLevels: [] }),
      listApprovals: async () => [],
      listEnvironments: async () => [],
      onEvent: () => () => {},
    }
  }, initialSettings)
  try {
    await openRenderer()
    await page.evaluate(() => {
      document.documentElement.dataset.platform = 'mac'
      document.documentElement.dataset.theme = 'light'
    })

    const sidebarScroll = page.locator(
      'aside[aria-label="Sidebar"] .overflow-y-auto',
    )
    const main = page.locator('main').first()
    await sidebarScroll.waitFor()

    // Move pointer away from scrollable regions for idle check.
    await page.mouse.move(1, 1)
    const idle = await page.evaluate(() => {
      const sb = document.querySelector<HTMLElement>(
        'aside[aria-label="Sidebar"] .overflow-y-auto',
      )!
      const cs = getComputedStyle(sb)
      return {
        width: cs.scrollbarWidth,
        color: cs.scrollbarColor,
      }
    })
    expect(idle.width).toBe('thin')
    expect(idle.color).toBe('rgba(0, 0, 0, 0) rgba(0, 0, 0, 0)')

    // Hovering the sidebar reveals a translucent thumb with transparent track without revealing unhovered main.
    const sbBox = await sidebarScroll.boundingBox()
    expect(sbBox).not.toBeNull()
    await page.mouse.move(sbBox!.x + sbBox!.width / 2, sbBox!.y + 20)
    const hovered = await page.evaluate(() => {
      const sb = document.querySelector<HTMLElement>(
        'aside[aria-label="Sidebar"] .overflow-y-auto',
      )!
      const m = document.querySelector<HTMLElement>('main')!
      return {
        sbColor: getComputedStyle(sb).scrollbarColor,
        mainColor: getComputedStyle(m).scrollbarColor,
      }
    })
    expect(hovered.sbColor).not.toBe('rgba(0, 0, 0, 0) rgba(0, 0, 0, 0)')
    expect(hovered.sbColor.endsWith('rgba(0, 0, 0, 0)')).toBe(true)
    expect(hovered.mainColor).toBe('rgba(0, 0, 0, 0) rgba(0, 0, 0, 0)')

    // High-contrast mode (explicit and media query) keeps scrollbars visible even when idle.
    await page.mouse.move(1, 1)
    const hcIdle = await page.evaluate(() => {
      document.documentElement.dataset.theme = 'high-contrast'
      const sb = document.querySelector<HTMLElement>(
        'aside[aria-label="Sidebar"] .overflow-y-auto',
      )!
      const color = getComputedStyle(sb).scrollbarColor
      document.documentElement.dataset.theme = 'light'
      return color
    })
    expect(hcIdle).not.toBe('rgba(0, 0, 0, 0) rgba(0, 0, 0, 0)')
    expect(hcIdle.endsWith('rgba(0, 0, 0, 0)')).toBe(true)

    await page.emulateMedia({ contrast: 'more' })
    const mediaHcIdle = await page.evaluate(() => {
      const sb = document.querySelector<HTMLElement>(
        'aside[aria-label="Sidebar"] .overflow-y-auto',
      )!
      return getComputedStyle(sb).scrollbarColor
    })
    await page.emulateMedia({ contrast: 'no-preference' })
    expect(mediaHcIdle).not.toBe('rgba(0, 0, 0, 0) rgba(0, 0, 0, 0)')
    expect(mediaHcIdle.endsWith('rgba(0, 0, 0, 0)')).toBe(true)

    // Component/utility overrides (.vela-terminal-scroll and [scrollbar-width:none]) remain intact.
    const overrides = await page.evaluate(() => {
      const term = document.createElement('div')
      term.className = 'vela-terminal-scroll'
      const hidden = document.createElement('div')
      hidden.className = '[scrollbar-width:none]'
      document.body.append(term, hidden)
      const result = {
        termColor: getComputedStyle(term).scrollbarColor,
        hiddenWidth: getComputedStyle(hidden).scrollbarWidth,
      }
      term.remove()
      hidden.remove()
      return result
    })
    expect(overrides.termColor).not.toBe('rgba(0, 0, 0, 0) rgba(0, 0, 0, 0)')
    expect(overrides.hiddenWidth).toBe('none')

    // Non-macOS leaves standard scrollbar properties at `auto` so `::-webkit-scrollbar` remains active.
    const otherPlatform = await page.evaluate(() => {
      document.documentElement.dataset.platform = 'other'
      const sb = document.querySelector<HTMLElement>(
        'aside[aria-label="Sidebar"] .overflow-y-auto',
      )!
      const cs = getComputedStyle(sb)
      return { width: cs.scrollbarWidth, color: cs.scrollbarColor }
    })
    expect(otherPlatform).toEqual({ width: 'auto', color: 'auto' })
    await main.waitFor()
  } finally {
    await page.emulateMedia({ contrast: 'no-preference' })
    await script.dispose()
  }
}, 20_000)
