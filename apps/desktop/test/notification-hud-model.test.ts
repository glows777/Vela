import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RuntimeEvent } from '@glows777/vela'
import {
  buildNotificationHudHtml,
  loadHudIcons,
} from '../src/main/notification-hud-html.ts'
import {
  computeHudBounds,
  extractLatestAssistantPreview,
  filterMainWindows,
  formatNotificationPreview,
  HUD_DURATION_ATTENTION_MS,
  HUD_DURATION_DONE_MS,
  HUD_WINDOW_PAD_BOTTOM,
  HUD_WINDOW_PAD_TOP,
  HUD_WINDOW_WIDTH,
  hudEngineDisplayName,
  isNotificationHudWindow,
  MAX_HUD_CARDS,
  NotificationHudStore,
  observeRuntimeAssistantPreview,
  registerNotificationHudWindow,
  resolveHudEngine,
  resolveHudThemeVars,
  resolveWithTimeout,
  stripHudTitlePrefix,
} from '../src/main/notification-hud-model.ts'
import { loadPreferences, savePreferences } from '../src/main/preferences.ts'
import type { Message } from '../src/shared/bridge.ts'
import { THEME_PRESETS } from '../src/shared/theme-palettes.ts'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('notification-hud-model', () => {
  test('NotificationHudStore caps stack at 3 newest-on-top, applies state durations, and pauses countdown on hover', () => {
    let now = 1_000
    const store = new NotificationHudStore(() => now)

    const first = store.push({
      engine: 'claude',
      title: 'Card 1',
      body: 'First reply',
      subtitle: 'vela · Claude Code',
      state: 'done',
    })
    expect(first.evicted).toEqual([])
    expect(first.card.durationMs).toBe(HUD_DURATION_DONE_MS)
    expect(first.card.stateLabel).toBe('Finished')

    now += 2_000
    const second = store.push({
      engine: 'agy',
      title: 'Card 2',
      body: 'Approve merge?',
      subtitle: 'vela-leader · Antigravity',
      state: 'blocked',
    })
    expect(second.card.durationMs).toBe(HUD_DURATION_ATTENTION_MS)
    expect(second.card.stateLabel).toBe('Needs input')

    now += 1_000
    const third = store.push({
      engine: 'codex',
      title: 'Card 3',
      body: 'Test failed',
      subtitle: 'dev-box / app · Codex',
      state: 'error',
    })
    expect(third.card.durationMs).toBe(HUD_DURATION_ATTENTION_MS)
    expect(third.card.stateLabel).toBe('Error')
    expect(store.size).toBe(MAX_HUD_CARDS)

    // Pushing a 4th card evicts the oldest (Card 1) and keeps newest on top.
    const fourth = store.push({
      engine: 'vela',
      title: 'Card 4',
      body: 'Lark finished',
      subtitle: 'Vela Project · Lark',
      state: 'done',
    })
    expect(fourth.evicted.map((c) => c.id)).toEqual([first.card.id])
    expect(store.snapshot().map((c) => c.title)).toEqual([
      'Card 4',
      'Card 3',
      'Card 2',
    ])

    // Hovering Card 4 freezes its countdown while other cards continue ticking.
    expect(store.setHovered(fourth.card.id, true, now)).toBe(true)
    now += 5_000
    const afterHover = store.snapshot(now)
    expect(afterHover.find((c) => c.id === fourth.card.id)?.remainingMs).toBe(
      HUD_DURATION_DONE_MS,
    )
    expect(afterHover.find((c) => c.id === third.card.id)?.remainingMs).toBe(
      HUD_DURATION_ATTENTION_MS - 5_000,
    )

    // Unhovering resumes countdown from the preserved remaining time.
    expect(store.setHovered(fourth.card.id, false, now)).toBe(true)
    expect(store.nextExpiryDelayMs(now)).toBe(HUD_DURATION_DONE_MS)

    // Hovering ALL cards pauses expiry scheduling completely (`null`).
    for (const card of store.snapshot(now)) {
      store.setHovered(card.id, true, now)
    }
    expect(store.nextExpiryDelayMs(now)).toBeNull()

    // Unhover Card 4 and advance past its remaining 8000ms -> only Card 4 expires.
    store.setHovered(fourth.card.id, false, now)
    now += HUD_DURATION_DONE_MS
    const expired = store.tick(now)
    expect(expired.map((c) => c.id)).toEqual([fourth.card.id])
    expect(store.size).toBe(2)

    // Manual dismiss removes only the requested card.
    const dismissed = store.dismiss(third.card.id)
    expect(dismissed?.id).toBe(third.card.id)
    expect(store.snapshot(now).map((c) => c.id)).toEqual([second.card.id])
  })

  test('formatNotificationPreview strips markdown and HTML cleanly without mangling snake_case identifiers', () => {
    const raw = [
      '## Summary',
      '',
      '> Fixed **auth_token_cache** in `notification_hud_model.ts` via [PR #1039](https://example.com/1039).',
      '',
      '- Handled _edge cases_ and ~~legacy~~ fallback',
      '```ts',
      'const ok = true',
      '```',
      '<details><summary>Logs</summary>All green</details>',
    ].join('\n')

    const cleaned = formatNotificationPreview(raw)
    expect(cleaned).toBe(
      'Summary Fixed auth_token_cache in notification_hud_model.ts via PR #1039. Handled edge cases and legacy fallback const ok = true Logs All green',
    )

    const long = '🚀'.repeat(40)
    const truncated = formatNotificationPreview(long, 10)
    expect(Array.from(truncated)).toHaveLength(10)
    expect(truncated.endsWith('…')).toBe(true)

    // Huge replies are bounded before regex stripping to prevent worst-case CPU spikes.
    const huge = `${'**word** '.repeat(20_000)}tail`
    const bounded = formatNotificationPreview(huge, 40)
    expect(Array.from(bounded)).toHaveLength(40)
    expect(bounded.endsWith('…')).toBe(true)
  })

  test('extractLatestAssistantPreview reads text/blocks and stops at the most recent user message', () => {
    const messages: Pick<Message, 'role' | 'text' | 'blocks'>[] = [
      { role: 'user', text: 'Run tests' },
      { role: 'assistant', text: 'Old turn reply' },
      { role: 'user', text: 'Now deploy' },
      {
        role: 'assistant',
        text: '',
        blocks: [
          { type: 'thinking', text: 'Internal chain of thought' },
          { type: 'tool', id: 'tc-1' },
          { type: 'text', text: '**Deployed** to staging cleanly.' },
        ],
      },
    ]
    expect(extractLatestAssistantPreview(messages)).toBe(
      'Deployed to staging cleanly.',
    )

    // When the latest turn has only tool/thinking output and no assistant text, do not recycle older turns.
    const toolOnlyTurn: Pick<Message, 'role' | 'text' | 'blocks'>[] = [
      { role: 'user', text: 'First question' },
      { role: 'assistant', text: 'Stale reply from earlier turn' },
      { role: 'user', text: 'Second question' },
      {
        role: 'assistant',
        text: '',
        blocks: [{ type: 'tool', id: 'tc-2' }],
      },
    ]
    expect(extractLatestAssistantPreview(toolOnlyTurn)).toBeUndefined()
  })

  test('observeRuntimeAssistantPreview caches assistant commits and clears on run_started or session_reset', () => {
    const cache = new Map<string, string>()
    observeRuntimeAssistantPreview(cache, {
      version: 1,
      seq: 1,
      sessionId: 'sess-1',
      runId: 'run-1',
      timestamp: '2026-12-20T00:00:00.000Z',
      type: 'message_committed',
      messageId: 'm-1',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: '**Build green** on all targets.' }],
      },
    } as RuntimeEvent)
    expect(cache.get('sess-1')).toBe('Build green on all targets.')

    observeRuntimeAssistantPreview(cache, {
      version: 1,
      seq: 2,
      sessionId: 'sess-1',
      runId: 'run-2',
      timestamp: '2026-12-20T00:01:00.000Z',
      type: 'run_started',
    } as RuntimeEvent)
    expect(cache.has('sess-1')).toBe(false)
  })

  test('resolveHudEngine, hudEngineDisplayName, and stripHudTitlePrefix normalize engines and titles', () => {
    expect(resolveHudEngine('claude-code')).toBe('claude')
    expect(resolveHudEngine('antigravity')).toBe('agy')
    expect(resolveHudEngine('codex')).toBe('codex')
    expect(resolveHudEngine('pi')).toBe('pi')
    expect(resolveHudEngine('vela')).toBe('vela')
    expect(resolveHudEngine('zsh')).toBe('shell')

    expect(hudEngineDisplayName('agy')).toBe('Antigravity')
    expect(hudEngineDisplayName('claude')).toBe('Claude Code')
    expect(hudEngineDisplayName('shell', 'zsh')).toBe('Terminal')
    expect(stripHudTitlePrefix('✳ Antigravity CLI · Fix HUD layout')).toBe(
      'Fix HUD layout',
    )
    expect(stripHudTitlePrefix('vela-leader')).toBe('vela-leader')
  })

  test('resolveHudThemeVars produces valid variables for every preset, mode, high-contrast, and custom accent', () => {
    for (const preset of THEME_PRESETS) {
      for (const mode of ['light', 'dark'] as const) {
        const vars = resolveHudThemeVars(mode, { themePreset: preset })
        expect(vars['--hud-bg']).toBeTruthy()
        expect(vars['--vela-ink']).toBeTruthy()
        expect(vars['--vela-live-dot']).toBeTruthy()
        expect(vars['--vela-accent']).toBeTruthy()
      }
    }
    const defaultDark = resolveHudThemeVars('dark')
    expect(defaultDark['--hud-bar']).toBe('rgba(245, 245, 247, 0.36)')
    expect(defaultDark['--vela-ink']).toBe('#f5f5f7')

    const explicitVelaDark = resolveHudThemeVars('dark', {
      themePreset: 'vela',
    })
    expect(explicitVelaDark['--hud-bar']).toBe('rgba(127, 220, 164, 0.52)')

    const hc = resolveHudThemeVars('high-contrast')
    expect(hc['--hud-bg']).toBe('#ffffff')
    expect(hc['--hud-bar']).toBe(hc['--vela-ink'])

    const custom = resolveHudThemeVars('dark', {
      themeAccent: '#0071e3',
      themeSurfaceTint: true,
    })
    expect(custom['--hud-bg']).toMatch(/^rgba\(/)
    expect(custom['--vela-ink']).toMatch(/^#[0-9a-f]{6}$/i)
    expect(custom['--hud-bar']).toBe('rgba(127, 220, 164, 0.52)')
  })

  test('computeHudBounds pins top-right on cursor display workArea and clamps to display edges', () => {
    const primary = { x: 0, y: 25, width: 1440, height: 875 }
    const cards = [
      { body: 'Short reply', subtitle: 'vela · Claude Code' },
      {
        body: 'A longer assistant reply that spans multiple lines across the floating alert HUD card.',
        subtitle: 'vela-leader · Antigravity',
      },
    ]
    const bounds = computeHudBounds(primary, cards)
    expect(bounds.width).toBe(HUD_WINDOW_WIDTH)
    expect(bounds.x).toBe(primary.width - HUD_WINDOW_WIDTH)
    expect(bounds.y).toBe(25)
    expect(bounds.height).toBeGreaterThan(180)
    expect(bounds.height).toBeLessThanOrEqual(primary.height)

    // External monitor offset + measured DOM stack height.
    const external = { x: 1920, y: 0, width: 2560, height: 1415 }
    const measured = computeHudBounds(external, [cards[0]!], 112)
    expect(measured).toEqual({
      x: 1920 + 2560 - HUD_WINDOW_WIDTH,
      y: 0,
      width: HUD_WINDOW_WIDTH,
      height: 112 + HUD_WINDOW_PAD_TOP + HUD_WINDOW_PAD_BOTTOM,
    })

    // Narrow display clamps cleanly inside workArea.
    const tiny = { x: 100, y: 40, width: 320, height: 100 }
    const clamped = computeHudBounds(tiny, cards, 500)
    expect(clamped).toEqual({ x: 100, y: 40, width: 320, height: 100 })
  })

  test('buildNotificationHudHtml enforces strict nonce CSP with zero innerHTML and loads all 5 offline brand icons', () => {
    const html = buildNotificationHudHtml('testNonce123==')
    expect(html).toContain(
      "default-src 'none'; img-src data:; style-src 'nonce-testNonce123=='; script-src 'nonce-testNonce123==';",
    )
    expect(html).not.toContain('unsafe-inline')
    expect(html).not.toContain('unsafe-eval')
    expect(html).not.toContain('innerHTML')
    expect(html).toContain('.hud-card:hover .hud-state')
    expect(html).toContain('lastReportedHeight = 0')
    expect(html).toContain('lastReportedHeight = -1')
    expect(html).toContain('clearAllHover')

    const icons = loadHudIcons()
    expect(icons.agy).toStartWith('data:image/svg+xml;base64,')
    expect(icons.claude).toStartWith('data:image/svg+xml;base64,')
    expect(icons.codex).toStartWith('data:image/svg+xml;base64,')
    expect(icons.pi).toStartWith('data:image/svg+xml;base64,')
    expect(icons.vela).toStartWith('data:image/png;base64,')
  })

  test('resolveWithTimeout returns timely results and degrades cleanly to undefined on timeout', async () => {
    expect(await resolveWithTimeout(async () => 'fast', 100)).toBe('fast')
    const started = performance.now()
    const slow = await resolveWithTimeout(
      () =>
        new Promise<string>((resolve) =>
          setTimeout(() => resolve('late'), 500),
        ),
      30,
    )
    expect(slow).toBeUndefined()
    expect(performance.now() - started).toBeLessThan(250)
  })

  test('preferences persist notificationStyle (native | off), omit default hud, and sanitize invalid values', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vela-hud-prefs-'))
    tempDirs.push(dir)

    expect(loadPreferences(dir).notificationStyle).toBeUndefined()

    savePreferences({ notificationStyle: 'native' }, dir)
    expect(loadPreferences(dir).notificationStyle).toBe('native')

    savePreferences({ notificationStyle: 'off' }, dir)
    expect(loadPreferences(dir).notificationStyle).toBe('off')

    savePreferences({ notificationStyle: 'hud' }, dir)
    expect('notificationStyle' in loadPreferences(dir)).toBe(false)

    writeFileSync(
      join(dir, 'desktop-preferences.json'),
      JSON.stringify({ notificationStyle: 'banner' }),
    )
    expect('notificationStyle' in loadPreferences(dir)).toBe(false)
  })

  test('registerNotificationHudWindow isolates HUD overlay windows from main-window lists', () => {
    const mainLive = { id: 'main', isDestroyed: () => false }
    const mainDestroyed = { id: 'dead', isDestroyed: () => true }
    const hudOverlay = { id: 'hud', isDestroyed: () => false }
    registerNotificationHudWindow(hudOverlay)

    expect(isNotificationHudWindow(hudOverlay)).toBe(true)
    expect(isNotificationHudWindow(mainLive)).toBe(false)
    expect(filterMainWindows([mainLive, mainDestroyed, hudOverlay])).toEqual([
      mainLive,
    ])
  })
})
