import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { RuntimeEvent } from '@glows777/vela'
import { createIntelligentUiPool } from '../src/main/intelligent-ui/pool.ts'
import {
  buildNotificationHudHtml,
  loadHudIcons,
} from '../src/main/notification-hud-html.ts'
import {
  computeHudBounds,
  extractLatestAssistantPreview,
  extractLatestAssistantPreviewAsync,
  filterMainWindows,
  formatEvaluatedNotificationPreview,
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
import { createNotificationLifecycleController } from '../src/main/notifications-model.ts'
import { loadPreferences, savePreferences } from '../src/main/preferences.ts'
import type { Message } from '../src/shared/bridge.ts'
import { createPoolMdxPreviewRenderer } from '../src/shared/intelligent-ui/mdx-preview.ts'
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

  test('#1202: formatNotificationPreview strips full-message MDX js/jsx/expressions while preserving plain Markdown and historical fenced vela-ui', () => {
    // 1. Finished full-message MDX (Codex #1202 sample with hooks, template expressions, arrow handlers, JSX).
    const codexMdx = [
      '### SQLite WAL vs Redis Interactive Estimator',
      '',
      `At **{qps} QPS** ({readPct}% reads), the monthly run-rate is **{\`$\${cost.toFixed(2)}\`}/month** (delta **{delta>=0?"+":"-"}\${Math.abs(delta)}** vs Redis).`,
      '',
      '<vela-js>',
      'const [qps, setQps] = useState(1000)',
      'const [readPct, setReadPct] = useState(90)',
      'const cost = qps * 0.02',
      'const delta = cost - 15',
      `const msg = \`Apply \${qps} QPS\``,
      '</vela-js>',
      '',
      '<Slider label="Peak QPS" value={qps} min={100} max={5000} onChange={(v) => setQps(v)} />',
      '<Button variant="primary" onClick={() => sendToAgent(msg)}>Apply sizing</Button>',
      '',
      'Use SQLite WAL for single-node durability.',
    ].join('\n')

    const mdxPreview = formatNotificationPreview(codexMdx)
    expect(mdxPreview).toContain('SQLite WAL vs Redis Interactive Estimator')
    expect(mdxPreview).toContain('Use SQLite WAL for single-node durability.')
    expect(mdxPreview).not.toContain('useState')
    expect(mdxPreview).not.toContain('const [qps')
    expect(mdxPreview).not.toContain('{qps}')
    expect(mdxPreview).not.toContain('{readPct}')
    expect(mdxPreview).not.toContain('cost.toFixed')
    expect(mdxPreview).not.toContain('<vela-js')
    expect(mdxPreview).not.toContain('Slider')
    expect(mdxPreview).not.toContain('sendToAgent')
    expect(mdxPreview).not.toContain('{')
    expect(mdxPreview).not.toContain('}')

    // 2. Both verified SKILL.md MDX examples produce clean natural prose previews.
    const skillRaw = readFileSync(
      resolve(
        import.meta.dir,
        '../../../examples/skills/intelligent-ui/SKILL.md',
      ),
      'utf8',
    )
    const skillExamples = [
      ...skillRaw.matchAll(/```mdx\r?\n([\s\S]*?)```/g),
    ].map((m) => m[1]!)
    expect(skillExamples).toHaveLength(2)
    for (const example of skillExamples) {
      const preview = formatNotificationPreview(example)
      expect(preview.length).toBeGreaterThan(20)
      expect(preview).not.toContain('useState')
      expect(preview).not.toContain('<vela-js')
      expect(preview).not.toContain('{rps}')
      expect(preview).not.toContain('{pick}')
      expect(preview).not.toContain('sendToAgent')
    }

    // 3. Unclosed / malformed <vela-js> blocks never leak hook code; pure UI-only MDX returns empty for fallback.
    expect(
      formatNotificationPreview(
        'Estimate ready.\n\n<vela-js>\nconst [qps, setQps] = useState(1000)',
      ),
    ).toBe('Estimate ready.')
    expect(
      formatNotificationPreview(
        'Estimate ready.\n\n<vela-js\nconst [qps, setQps] = useState(1000)',
      ),
    ).toBe('Estimate ready.')
    expect(formatNotificationPreview('Estimate ready.\n\n<vela-js')).toBe(
      'Estimate ready.',
    )
    expect(
      formatNotificationPreview(
        '<vela-js>\nconst [n, setN] = useState(1)\n</vela-js>\n<Slider value={n} onChange={setN} />',
      ),
    ).toBe('')

    // 4. Plain technical Markdown keeps TypeScript generics (`Array<T>`), route templates (`GET /users/{id}`), and JSON.
    const plain =
      'Call `GET /users/{id}` returning `Array<T>` with payload {"ok": true}.'
    expect(formatNotificationPreview(plain)).toBe(
      'Call GET /users/{id} returning Array<T> with payload {"ok": true}.',
    )

    // 5. Historical fenced ```vela-ui previews remain unchanged (not routed through MDX stripping).
    const fenced = [
      'Interactive counter:',
      '```vela-ui',
      'const [count, setCount] = useState(1)',
      'return <Slider label="Count" value={count} onChange={setCount} />',
      '```',
    ].join('\n')
    expect(formatNotificationPreview(fenced)).toBe(
      'Interactive counter: const [count, setCount] = useState(1) return',
    )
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
    expect(html).toContain('@media (prefers-reduced-motion: reduce)')
    expect(html).toContain('.hud-card.exiting')
    expect(html).toContain('160ms')
    expect(html).toContain('EXIT_FALLBACK_MS')
    expect(html).toContain('removeCardWithExit')
    expect(html).toContain('transitionend')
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

  test('formatEvaluatedNotificationPreview evaluates initial MDX state in QuickJS and disposes ephemeral instances (leaks=0)', async () => {
    const pool = createIntelligentUiPool({ evalTimeoutMs: 250 })
    const renderMdx = createPoolMdxPreviewRenderer(() => pool)
    try {
      const codexMdx = [
        'At **{qps} QPS** (**{readPct}% reads**), the monthly run-rate is **{`$${cost.toFixed(2)}`}/month** — dominated by **{topDriver}**.',
        '',
        '<vela-js>',
        'const [qps, setQps] = useState(1000)',
        'const [readPct, setReadPct] = useState(90)',
        'const cost = qps * 0.02',
        'const topDriver = "CPU ($16.00)"',
        '</vela-js>',
        '',
        '<Card title="Breakdown">',
        '  <Slider label="QPS" value={qps} min={100} max={5000} onChange={setQps} />',
        '</Card>',
      ].join('\n')

      // Allow cold QuickJS Worker + WASM startup under parallel CI load on the first call.
      const evaluated = await formatEvaluatedNotificationPreview(
        codexMdx,
        renderMdx,
        320,
        2_000,
      )
      expect(evaluated).toBe(
        'At 1000 QPS (90% reads), the monthly run-rate is $20.00/month — dominated by CPU ($16.00).',
      )

      // Pure JSX primitive MDX reply with zero Markdown blocks extracts Card + Metric display copy.
      const pureJsxMdx = [
        '<vela-js>',
        'const [monthly] = useState("$20.00/mo")',
        '</vela-js>',
        '<Card title="Deploy Estimate">',
        '  <Metric label="Run-rate" value={monthly} />',
        '  <Button label="Apply" onClick={() => {}} />',
        '</Card>',
      ].join('\n')
      expect(
        await formatEvaluatedNotificationPreview(pureJsxMdx, renderMdx),
      ).toBe('Deploy Estimate · Run-rate: $20.00/mo')

      // Runtime error in MDX falls back cleanly to synchronous scanVelaMdx (`…`).
      const brokenMdx = [
        'At **{missingVar} QPS** today.',
        '',
        '<vela-js>',
        'throw new Error("boom")',
        '</vela-js>',
      ].join('\n')
      expect(
        await formatEvaluatedNotificationPreview(brokenMdx, renderMdx),
      ).toBe('At … QPS today.')

      // Herdr async transcript extractor evaluates latest assistant MDX message.
      expect(
        await extractLatestAssistantPreviewAsync(
          [
            { role: 'user', text: 'Estimate 1000 QPS' },
            { role: 'assistant', text: codexMdx },
          ],
          renderMdx,
        ),
      ).toContain(
        'At 1000 QPS (90% reads), the monthly run-rate is $20.00/month',
      )

      // Projects lifecycle controller evaluates committed MDX on `run_finished` and clears stale MDX if a plain reply follows.
      const delivered: string[] = []
      const controller = createNotificationLifecycleController({
        onNavigateSession: () => {},
        present: (input) => {
          delivered.push(input.body)
          return undefined
        },
        renderMdxPreview: renderMdx,
        env: {},
      })
      const session = {
        sessionId: 's-mdx',
        channel: 'local' as const,
        projectId: 'p-1',
        task: 'Capacity check',
        status: 'idle' as const,
        updatedAt: '2026-12-24T12:00:00Z',
        archived: false,
      }
      controller.observeEvent({
        type: 'message_committed',
        sessionId: 's-mdx',
        runId: 'r-1',
        message: { role: 'assistant', content: codexMdx },
      } as never)
      controller.notifyRuntimeEvent({
        event: {
          type: 'run_finished',
          sessionId: 's-mdx',
          runId: 'r-1',
          status: 'completed',
        } as never,
        session: session as never,
        windowFocused: false,
      })
      for (let i = 0; i < 40 && delivered.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 50))
      }
      expect(delivered).toEqual([
        'At 1000 QPS (90% reads), the monthly run-rate is $20.00/month — dominated by CPU ($16.00).',
      ])

      // Subsequent plain-text assistant commit in the same run replaces rawMdxPreviews cleanly.
      controller.observeEvent({
        type: 'message_committed',
        sessionId: 's-mdx',
        runId: 'r-1',
        message: { role: 'assistant', content: 'Plain follow-up summary.' },
      } as never)
      controller.notifyRuntimeEvent({
        event: {
          type: 'run_finished',
          sessionId: 's-mdx',
          runId: 'r-1',
          status: 'completed',
        } as never,
        session: session as never,
        windowFocused: false,
      })
      await new Promise((r) => setTimeout(r, 30))
      expect(delivered[1]).toBe('Plain follow-up summary.')
      controller.dispose()

      // Earlier pre-tool prose is evicted when a pure-JSX MDX final message commits (even when MDX eval is disabled/off).
      const disabledDelivered: string[] = []
      const disabledController = createNotificationLifecycleController({
        onNavigateSession: () => {},
        present: (input) => {
          disabledDelivered.push(input.body)
          return undefined
        },
        env: {},
      })
      disabledController.observeEvent({
        type: 'message_committed',
        sessionId: 's-mdx',
        runId: 'r-2',
        message: {
          role: 'assistant',
          content: 'Let me check the cluster metrics.',
        },
      } as never)
      disabledController.observeEvent({
        type: 'message_committed',
        sessionId: 's-mdx',
        runId: 'r-2',
        message: { role: 'assistant', content: pureJsxMdx },
      } as never)
      disabledController.notifyRuntimeEvent({
        event: {
          type: 'run_finished',
          sessionId: 's-mdx',
          runId: 'r-2',
          status: 'completed',
        } as never,
        session: session as never,
        windowFocused: false,
      })
      expect(disabledDelivered).toEqual(['Finished and ready to review.'])
      disabledController.dispose()

      // Separate `hudPreviewPool` (`maxInstances: 2`) never LRU-evicts active user UI instances in the main 24-instance pool.
      const userPool = createIntelligentUiPool({
        maxInstances: 2,
        evalTimeoutMs: 250,
      })
      const hudPool = createIntelligentUiPool({
        maxInstances: 2,
        evalTimeoutMs: 250,
      })
      const isolatedRenderMdx = createPoolMdxPreviewRenderer(() => hudPool)
      const evictedIds: string[] = []
      userPool.subscribe((ev) => {
        if (ev.type === 'disposed') evictedIds.push(ev.instanceId)
      })
      try {
        await userPool.render({
          instanceId: 'user-1',
          scope: 'chat',
          source: '<Text>Card 1</Text>',
          streaming: false,
          mode: 'mdx',
        })
        await userPool.render({
          instanceId: 'user-2',
          scope: 'chat',
          source: '<Text>Card 2</Text>',
          streaming: false,
          mode: 'mdx',
        })
        expect(
          await formatEvaluatedNotificationPreview(
            codexMdx,
            isolatedRenderMdx,
            320,
            2_000,
          ),
        ).toContain('At 1000 QPS')
        expect(evictedIds).toEqual([])
      } finally {
        await userPool.dispose()
        await hudPool.dispose()
      }
    } finally {
      await pool.dispose()
    }
  })
})
