/**
 * Real Electron E2E verification for Slice A5:
 * - Offline MIT KaTeX math rendering under strict `index.html` CSP (`font-src 'self'`, 0 network requests)
 * - Settled chat `StandardCodeBlock` lazy theme-invariant Shiki v4 upgrade (Swift & Dockerfile),
 *   prose auto-wrap, sticky header on tall blocks, and resting horizontal-overflow cue
 * - Unfocused-window CSS animation pause (`data-window-focused`), 4-cycle `blocked` ring cap,
 *   `JumpToBottom` backdrop-blur removal, and Notification HUD `prefers-reduced-motion` + `160ms` exit
 */

import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Page } from 'playwright'
import { buildNotificationHudHtml } from '../src/main/notification-hud-html.ts'
import type { DesktopBridge, Event, Message } from '../src/shared/bridge.ts'
import {
  initialSettings,
  setupRendererHarness,
} from './renderer-test-harness.ts'

declare global {
  interface Window {
    __a5EmitEvent?: (event: Event) => void
  }
}

let scratch: string
let page: Page
const { openRenderer } = setupRendererHarness((p, s) => {
  page = p
  scratch = s
})

const INDEX_HTML_CSP = (() => {
  const html = readFileSync(resolve(import.meta.dir, '../index.html'), 'utf8')
  const match = html.match(
    /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"\s*\/>/,
  )
  if (!match?.[1]) throw new Error('Missing CSP meta tag in index.html')
  return match[1]
})()

const TALL_WIDE_TS = [
  `const wideConfigLine = "${'segment_'.repeat(30)}end"`,
  ...Array.from(
    { length: 80 },
    (_, i) => `export const line${i + 1}: number = ${i + 1}`,
  ),
].join('\n')

const RICH_ASSISTANT_MARKDOWN = [
  'Inline math $E = mc^2$, subscripts $a_1 + a_2 = b_3$, percent $50%$, and $p = 5% \\times n$.',
  '',
  'Currency $5, $100 USD, and $5 to $10 stay plain; mixed from $5 to $x$ renders math.',
  '',
  '$$',
  '\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}',
  '$$',
  '',
  '$$a^2 + b^2 = c^2$$',
  '',
  'Malformed $\\frac{1}{$',
  '',
  '```swift',
  'struct ReleaseNote {',
  '  let title: String',
  '  func summarize() -> String { title }',
  '}',
  '```',
  '',
  '```dockerfile',
  'FROM node:22-alpine',
  'RUN bun install --frozen-lockfile',
  '```',
  '',
  '```markdown',
  'This is a long prose markdown code block line that should automatically wrap by default without requiring horizontal scrolling.',
  '```',
  '',
  '```ts',
  TALL_WIDE_TS,
  '```',
].join('\n')

test('Electron E2E: offline KaTeX under strict CSP, lazy Shiki Swift/Dockerfile, prose auto-wrap, sticky header, overflow cue, focus pause, and JumpToBottom', async () => {
  const cspViolations: string[] = []
  const pageErrors: string[] = []
  const externalRequests: string[] = []
  const onConsole = (msg: { type(): string; text(): string }) => {
    const text = msg.text()
    if (
      text.includes('Content Security Policy') ||
      text.includes('Refused to load')
    ) {
      cspViolations.push(text)
    }
  }
  const onPageError = (err: Error) => pageErrors.push(err.stack ?? err.message)
  const onRequest = (req: { url(): string }) => {
    const url = req.url()
    if (/^https?:\/\//i.test(url)) externalRequests.push(url)
  }

  page.on('console', onConsole)
  page.on('pageerror', onPageError)
  page.on('request', onRequest)

  try {
    const messages: Message[] = [
      {
        id: 'm-user',
        sessionId: 'sess-a5',
        role: 'user',
        text: 'Render math, Swift, Dockerfile, prose, and a tall wide TS snippet.',
        createdAt: '2026-12-25T10:00:00.000Z',
      },
      {
        id: 'm-asst',
        sessionId: 'sess-a5',
        role: 'assistant',
        text: RICH_ASSISTANT_MARKDOWN,
        createdAt: '2026-12-25T10:00:01.000Z',
      },
    ]
    const herdrSnapshot = {
      connection: 'connected' as const,
      socketPath: '/tmp/herdr.sock',
      version: '0.1.23',
      coreName: 'herdr-core',
      features: ['v1'],
      herdrAppAvailable: true,
      machines: [],
      templates: [],
      docs: {
        '': {
          machine: null,
          spaces: [
            {
              id: 'sp-a5',
              name: 'Slice A5 Lab',
              folder: '/fixture/a5',
              tabs: [{ id: 'tab-a5', name: '1', terminals: ['t-a5'] }],
            },
          ],
        },
      },
      terminals: [
        {
          address: 't-a5',
          machine: null,
          engine: 'claude' as const,
          name: null,
          title: 'Slice A5 Lab',
          labels: { 'herdr.space': 'sp-a5', 'vela.title': 'Slice A5 Lab' },
          argv: ['claude'],
          cwd: '/fixture/a5',
          state: 'live' as const,
          created_ms: 1_700_000_000_000,
          finished_ms: null,
          pid: 1001,
          parent: null,
          cols: 120,
          rows: 36,
          keep: false,
          reason: null,
          exit_code: null,
          signal: null,
          turn: 2,
          reported: true,
          status: { state: 'blocked', kind: 'permission' },
          status_ms: 1_700_000_010_000,
          records: {},
          foreground: {
            pid: 1002,
            name: 'claude',
            argv: ['claude'],
            cwd: '/fixture/a5',
          },
          first_message: null,
          template: null,
          identity: 't-a5',
        },
      ],
      sessionTitles: {},
    }

    const script = await page.addInitScript(
      ({ settings, herdrSnapshot, messages }) => {
        const listeners = new Set<(event: Event) => void>()
        const noopAsync = async () => {}
        const noopSub = () => () => {}
        window.__a5EmitEvent = (event: Event) => {
          for (const fn of listeners) fn(event)
        }
        const bridge: Partial<DesktopBridge> = {
          settings: async () => settings,
          savePreferences: async (patch) => ({ ...settings, ...patch }),
          onEvent: (listener) => {
            listeners.add(listener)
            return () => {
              listeners.delete(listener)
            }
          },
          herdr: {
            getSnapshot: async () => herdrSnapshot,
            onSnapshot: noopSub,
            reconnect: noopAsync,
            get: async () => herdrSnapshot.terminals[0]!,
            markSeen: noopAsync,
            setActiveTerminal: noopAsync,
            onNavigateTerminal: noopSub,
            getTranscript: async () => ({
              terminal: 't-a5',
              binding: {
                kind: 'file',
                engine: 'claude',
                sessionId: 'sess-a5',
                source: 'label',
              },
              messages,
              hasEarlier: false,
              totalLines: messages.length,
            }),
            unwatchTranscript: noopAsync,
            loadEarlierTranscript: async () => ({
              terminal: 't-a5',
              binding: {
                kind: 'file',
                engine: 'claude',
                sessionId: 'sess-a5',
                source: 'label',
              },
              messages,
              hasEarlier: false,
              totalLines: messages.length,
            }),
            listTranscriptCandidates: async () => [],
            onTranscriptUpdate: noopSub,
            onLivePreview: noopSub,
            getApproval: async () => null,
            getSettings: async () => ({
              notificationsEnabled: true,
              suppressWhenHerdrFrontmost: true,
              defaultBypassPermissions: false,
              mutedTerminals: [],
            }),
            saveSettings: async () => ({
              notificationsEnabled: true,
              suppressWhenHerdrFrontmost: true,
              defaultBypassPermissions: false,
              mutedTerminals: [],
            }),
            getModelControl: async () => null,
            listCommands: async () => [],
          } as DesktopBridge['herdr'],
        }
        window.vela = { ...window.vela, ...bridge } as DesktopBridge
      },
      { settings: initialSettings, herdrSnapshot, messages },
    )

    // Write a strict-CSP HTML entry using the exact production CSP from `apps/desktop/index.html`.
    await Bun.write(
      join(scratch, 'a5-csp.html'),
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${INDEX_HTML_CSP}"><link rel="stylesheet" href="main.css"></head><body><div id="root"></div><script defer src="main.js"></script></body></html>`,
    )
    await openRenderer()
    await page.goto(pathToFileURL(join(scratch, 'a5-csp.html')).href)
    await page
      .locator(
        'aside[aria-label="Sidebar"] button[title="Slice A5 Lab (t-a5)"]',
      )
      .waitFor({ timeout: 12_000 })
    await script.dispose()

    await page
      .locator(
        'aside[aria-label="Sidebar"] button[title="Slice A5 Lab (t-a5)"]',
      )
      .click()
    await page
      .locator('.katex-display')
      .first()
      .waitFor({ timeout: 4_000 })
      .catch(async (err) => {
        const diag = await page.evaluate(() => ({
          url: location.href,
          katexCount: document.querySelectorAll('.katex').length,
          displayCount: document.querySelectorAll('.katex-display').length,
          articleCount: document.querySelectorAll('article').length,
          text: document.body.innerText.slice(0, 600),
        }))
        throw new Error(
          `${err instanceof Error ? err.message : String(err)}\ndiag=${JSON.stringify(diag)}\npageErrors=${JSON.stringify(pageErrors)}\ncsp=${JSON.stringify(cspViolations)}`,
        )
      })

    // 1. Offline KaTeX math rendering + CSP + font loading + currency safety + ink theme inheritance.
    const katexAudit = await page.evaluate(async () => {
      await document.fonts.ready
      const loadedFamilies = Array.from(document.fonts)
        .filter((f) => f.status === 'loaded')
        .map((f) => f.family)
      const displays = Array.from(document.querySelectorAll('.katex-display'))
      const inlineOrAll = Array.from(document.querySelectorAll('.katex'))
      const katexHtmlTexts = Array.from(
        document.querySelectorAll('.katex-html'),
      ).map((el) => el.textContent ?? '')
      const firstKatexRect = inlineOrAll[0]?.getBoundingClientRect()
      const articleText =
        document.querySelector('[data-role="assistant"]')?.textContent ?? ''
      return {
        loadedKatexFont: loadedFamilies.some((f) => f.includes('KaTeX')),
        displayCount: displays.length,
        katexCount: inlineOrAll.length,
        firstKatexVisible:
          Boolean(firstKatexRect) &&
          firstKatexRect!.width > 0 &&
          firstKatexRect!.height > 0,
        has50Pct: katexHtmlTexts.some((t) => t.includes('50%')),
        currencyLeakedIntoMath: katexHtmlTexts.some(
          (t) => t.includes('100') || t.includes('USD') || t.includes('5to'),
        ),
        preservesCurrencyText: articleText.includes(
          '$5, $100 USD, and $5 to $10',
        ),
        hasErrorFallback: Boolean(document.querySelector('.katex-error')),
      }
    })
    expect(katexAudit.loadedKatexFont).toBe(true)
    expect(katexAudit.displayCount).toBe(2)
    expect(katexAudit.katexCount).toBeGreaterThanOrEqual(7)
    expect(katexAudit.firstKatexVisible).toBe(true)
    expect(katexAudit.has50Pct).toBe(true)
    expect(katexAudit.currencyLeakedIntoMath).toBe(false)
    expect(katexAudit.preservesCurrencyText).toBe(true)
    expect(katexAudit.hasErrorFallback).toBe(true)

    // Verify KaTeX inherits Vela Light / Dark / High-Contrast ink cleanly.
    for (const theme of ['light', 'dark', 'high-contrast'] as const) {
      const colors = await page.evaluate((mode) => {
        document.documentElement.dataset.theme = mode
        const ink = getComputedStyle(document.documentElement)
          .getPropertyValue('--vela-ink')
          .trim()
        const probe = document.createElement('span')
        probe.style.color = ink
        document.body.appendChild(probe)
        const expected = getComputedStyle(probe).color
        probe.remove()
        const actual = getComputedStyle(
          document.querySelector('.vela-prose .katex')!,
        ).color
        return { expected, actual }
      }, theme)
      expect(colors.actual, `KaTeX color in ${theme}`).toBe(colors.expected)
    }
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'light'
    })

    // 2. Settled chat StandardCodeBlock lazy Shiki v4 upgrade (Swift & Dockerfile) + prose auto-wrap + sticky + overflow cue.
    await page
      .locator('code[data-language="swift"][data-highlighter="shiki"]')
      .waitFor({ timeout: 10_000 })
    await page
      .locator('code[data-language="dockerfile"][data-highlighter="shiki"]')
      .waitFor({ timeout: 10_000 })

    const codeAudit = await page.evaluate(() => {
      const swiftCode = document.querySelector(
        'code[data-language="swift"][data-highlighter="shiki"]',
      )!
      const swiftTokens = Array.from(
        swiftCode.querySelectorAll('[data-token]'),
      ).map((el) => ({
        kind: el.getAttribute('data-token'),
        text: el.textContent,
      }))
      const mdBlock = document
        .querySelector('code[data-language="markdown"]')!
        .closest('.vela-code-block')!
      const mdWrapBtn = mdBlock.querySelector<HTMLButtonElement>(
        '.vela-code-wrap-btn',
      )!
      const mdPre = mdBlock.querySelector('pre')!
      const tsBlock = document
        .querySelector('code[data-language="ts"]')!
        .closest('.vela-code-block')!
      const tsWrapBtn = tsBlock.querySelector<HTMLButtonElement>(
        '.vela-code-wrap-btn',
      )!
      const tsBody = tsBlock.querySelector('.vela-code-body')!
      return {
        swiftHasKwStruct: swiftTokens.some(
          (t) => t.kind === 'kw' && t.text === 'struct',
        ),
        mdAutoWrapped: mdWrapBtn.getAttribute('aria-pressed') === 'true',
        mdWhiteSpace: getComputedStyle(mdPre).whiteSpace,
        tsOverflows: tsBlock.getAttribute('data-overflows') === 'true',
        tsOverflowRight: tsBody.getAttribute('data-overflow-right') === 'true',
        tsWrapCue: tsWrapBtn.getAttribute('data-overflow-cue') === 'true',
      }
    })
    expect(codeAudit.swiftHasKwStruct).toBe(true)
    expect(codeAudit.mdAutoWrapped).toBe(true)
    expect(codeAudit.mdWhiteSpace).toBe('pre-wrap')
    expect(codeAudit.tsOverflows).toBe(true)
    expect(codeAudit.tsOverflowRight).toBe(true)
    expect(codeAudit.tsWrapCue).toBe(true)

    // Toggle Wrap off/on on the overflowing TS code block and verify resting overflow cue clears and returns.
    const wrapToggleAudit = await page.evaluate(async () => {
      const tsBlock = document
        .querySelector('code[data-language="ts"]')!
        .closest<HTMLElement>('.vela-code-block')!
      const tsWrapBtn = tsBlock.querySelector<HTMLButtonElement>(
        '.vela-code-wrap-btn',
      )!
      tsWrapBtn.click()
      await new Promise((r) =>
        requestAnimationFrame(() => requestAnimationFrame(r)),
      )
      const wrappedState = {
        pressed: tsWrapBtn.getAttribute('aria-pressed'),
        overflows: tsBlock.getAttribute('data-overflows'),
        cue: tsWrapBtn.getAttribute('data-overflow-cue'),
      }
      tsWrapBtn.click()
      await new Promise((r) =>
        requestAnimationFrame(() => requestAnimationFrame(r)),
      )
      const unwrappedState = {
        pressed: tsWrapBtn.getAttribute('aria-pressed'),
        overflows: tsBlock.getAttribute('data-overflows'),
        cue: tsWrapBtn.getAttribute('data-overflow-cue'),
      }
      return { wrappedState, unwrappedState }
    })
    expect(wrapToggleAudit.wrappedState).toEqual({
      pressed: 'true',
      overflows: null,
      cue: null,
    })
    expect(wrapToggleAudit.unwrappedState).toEqual({
      pressed: 'false',
      overflows: 'true',
      cue: 'true',
    })

    // Scroll through two positions inside the tall TS code block and verify sticky header stays pinned + JumpToBottom has no backdrop-blur.
    const scrollAudit = await page.evaluate(async () => {
      const conv = document.querySelector<HTMLElement>('.vela-conversation')!
      const tsBlock = document
        .querySelector('code[data-language="ts"]')!
        .closest<HTMLElement>('.vela-code-block')!
      const tsHead = tsBlock.querySelector<HTMLElement>('.vela-code-head')!
      const convRect = conv.getBoundingClientRect()
      const blockTopInScroll =
        tsBlock.getBoundingClientRect().top - convRect.top + conv.scrollTop

      conv.scrollTop = blockTopInScroll + 260
      conv.dispatchEvent(new Event('scroll'))
      await new Promise((r) =>
        requestAnimationFrame(() => requestAnimationFrame(r)),
      )
      const firstBlockTop = tsBlock.getBoundingClientRect().top
      const firstHeadTop = tsHead.getBoundingClientRect().top

      conv.scrollTop = blockTopInScroll + 520
      conv.dispatchEvent(new Event('scroll'))
      await new Promise((r) =>
        requestAnimationFrame(() => requestAnimationFrame(r)),
      )
      const secondBlockTop = tsBlock.getBoundingClientRect().top
      const secondHeadTop = tsHead.getBoundingClientRect().top

      const jumpBtn = document.querySelector<HTMLButtonElement>(
        'button[aria-label="Jump to bottom"]',
      )
      return {
        headPosition: getComputedStyle(tsHead).position,
        convTop: convRect.top,
        firstBlockTop,
        firstHeadTop,
        secondBlockTop,
        secondHeadTop,
        headDriftPx: Math.abs(secondHeadTop - firstHeadTop),
        blockTravelPx: firstBlockTop - secondBlockTop,
        jumpVisible: Boolean(jumpBtn),
        jumpBackdrop: jumpBtn ? getComputedStyle(jumpBtn).backdropFilter : null,
      }
    })
    expect(scrollAudit.headPosition).toBe('sticky')
    expect(scrollAudit.firstBlockTop).toBeLessThan(scrollAudit.convTop - 100)
    expect(scrollAudit.blockTravelPx).toBeGreaterThan(200)
    expect(scrollAudit.firstHeadTop).toBeGreaterThanOrEqual(scrollAudit.convTop)
    expect(scrollAudit.firstHeadTop).toBeLessThanOrEqual(
      scrollAudit.convTop + 24,
    )
    expect(scrollAudit.headDriftPx).toBeLessThanOrEqual(1)
    expect(scrollAudit.jumpVisible).toBe(true)
    expect(scrollAudit.jumpBackdrop).toBe('none')

    // 3. Unfocused-window CSS pause + 4-cycle blocked ring cap.
    const focusAudit = await page.evaluate(() => {
      const host = document.createElement('div')
      host.id = 'a5-ambient-probe'
      host.innerHTML = [
        '<span class="vela-shimmer" data-active="true">Thinking…</span>',
        '<span class="vela-shimmer-text">Step…</span>',
        '<span class="vela-thinking-mark" data-thinking-mark="active"><i></i></span>',
        '<span class="vela-live-pulse animate-[vela-live-pulse_var(--vela-duration-pulse)_var(--vela-ease-in-out)_infinite]"></span>',
        '<span class="vela-status-mark-working"><svg width="14" height="14" viewBox="0 0 16 16"></svg></span>',
        '<svg width="14" height="14" viewBox="0 0 16 16"><circle class="vela-status-mark-blocked-ring" cx="8" cy="8" r="5.5" /></svg>',
      ].join('')
      document.body.appendChild(host)

      const blockedRing = host.querySelector('.vela-status-mark-blocked-ring')!
      const workingSvg = host.querySelector('.vela-status-mark-working > svg')!
      const queryStates = () => ({
        attr: document.documentElement.dataset.windowFocused,
        shimmer: getComputedStyle(host.querySelector('.vela-shimmer')!)
          .animationPlayState,
        shimmerText: getComputedStyle(host.querySelector('.vela-shimmer-text')!)
          .animationPlayState,
        thinkingDot: getComputedStyle(
          host.querySelector('.vela-thinking-mark > i')!,
        ).animationPlayState,
        livePulse: getComputedStyle(host.querySelector('.vela-live-pulse')!)
          .animationPlayState,
        workingSpin: getComputedStyle(workingSvg).animationPlayState,
        blockedRingState: getComputedStyle(blockedRing).animationPlayState,
        blockedRingIterations:
          getComputedStyle(blockedRing).animationIterationCount,
      })

      window.__a5EmitEvent?.({ type: 'window_focus_changed', focused: true })
      const focused = queryStates()
      window.__a5EmitEvent?.({ type: 'window_focus_changed', focused: false })
      const unfocused = queryStates()
      window.__a5EmitEvent?.({ type: 'window_focus_changed', focused: true })
      const refocused = queryStates()
      host.remove()
      return { focused, unfocused, refocused }
    })

    expect(focusAudit.focused.attr).toBe('true')
    expect(focusAudit.focused.shimmer).toBe('running')
    expect(focusAudit.focused.shimmerText).toBe('running')
    expect(focusAudit.focused.thinkingDot).toBe('running')
    expect(focusAudit.focused.livePulse).toBe('running')
    expect(focusAudit.focused.workingSpin).toBe('running')
    expect(focusAudit.focused.blockedRingIterations).toBe('4')

    expect(focusAudit.unfocused.attr).toBe('false')
    expect(focusAudit.unfocused.shimmer).toBe('paused')
    expect(focusAudit.unfocused.shimmerText).toBe('paused')
    expect(focusAudit.unfocused.thinkingDot).toBe('paused')
    expect(focusAudit.unfocused.livePulse).toBe('paused')
    expect(focusAudit.unfocused.workingSpin).toBe('paused')
    expect(focusAudit.unfocused.blockedRingState).toBe('paused')

    expect(focusAudit.refocused.attr).toBe('true')
    expect(focusAudit.refocused.shimmer).toBe('running')
    expect(focusAudit.refocused.thinkingDot).toBe('running')
    expect(focusAudit.refocused.workingSpin).toBe('running')

    expect(cspViolations).toEqual([])
    expect(pageErrors).toEqual([])
    expect(externalRequests).toEqual([])
  } finally {
    page.off('console', onConsole)
    page.off('pageerror', onPageError)
    page.off('request', onRequest)
  }
}, 30_000)

test('Electron E2E: Notification HUD plays 160ms exit animation with fallback cleanup and honors prefers-reduced-motion', async () => {
  const hudHtml = buildNotificationHudHtml('hudTestNonce123==', 'en')
  const hudPath = join(scratch, 'notification-hud-test.html')
  await Bun.write(hudPath, hudHtml)

  const init = await page.addInitScript(() => {
    const heights: number[] = []
    let stateListener: ((state: unknown) => void) | undefined
    ;(window as unknown as Record<string, unknown>).__hudHeights = heights
    ;(window as unknown as Record<string, unknown>).__hudPushState = (
      state: unknown,
    ) => stateListener?.(state)
    ;(window as unknown as Record<string, unknown>).velaHud = {
      onState: (listener: (state: unknown) => void) => {
        stateListener = listener
        return () => {
          stateListener = undefined
        }
      },
      clickCard: () => {},
      dismissCard: () => {},
      setHovered: () => {},
      reportHeight: (h: number) => heights.push(h),
      notifyReady: () => {},
    }
  })

  try {
    // 1. Normal motion: verify 160ms exit transition and zero leaked cards after removal.
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await page.goto(pathToFileURL(hudPath).href)

    const card = {
      id: 'card-1',
      engine: 'claude',
      title: 'Slice A5 Alert',
      body: 'Completed cleanly.',
      subtitle: 'vela · Claude Code',
      state: 'done',
      stateLabel: 'Finished',
      durationMs: 8000,
      remainingMs: 8000,
      paused: false,
      createdAtMs: Date.now(),
    }

    const normalExit = await page.evaluate(async (sampleCard) => {
      const push = (
        window as unknown as { __hudPushState: (s: unknown) => void }
      ).__hudPushState
      const heights = (window as unknown as { __hudHeights: number[] })
        .__hudHeights
      push({
        themeMode: 'light',
        themeVars: {},
        icons: {},
        cards: [sampleCard],
      })
      await new Promise((r) => requestAnimationFrame(r))
      const mountedCount = document.querySelectorAll('.hud-card').length

      // Remove card: should enter `.exiting` immediately (not vanish at 0ms).
      push({ themeMode: 'light', themeVars: {}, icons: {}, cards: [] })
      const exitingImmediate =
        document.querySelectorAll('.hud-card.exiting').length
      const exitingTransition = getComputedStyle(
        document.querySelector('.hud-card.exiting')!,
      ).transitionDuration

      // Wait for 160ms transition (+ fallback margin) -> card must be completely removed.
      await new Promise((r) => setTimeout(r, 300))
      return {
        mountedCount,
        exitingImmediate,
        exitingTransition,
        remainingAfterExit: document.querySelectorAll('.hud-card').length,
        lastHeight: heights.at(-1),
      }
    }, card)

    expect(normalExit.mountedCount).toBe(1)
    expect(normalExit.exitingImmediate).toBe(1)
    expect(normalExit.exitingTransition).toContain('0.16s')
    expect(normalExit.remainingAfterExit).toBe(0)
    expect(normalExit.lastHeight).toBe(0)

    // 2. prefers-reduced-motion: reduce disables entering slide/transitions and removes immediately at 0ms.
    await page.emulateMedia({ reducedMotion: 'reduce' })
    const reducedAudit = await page.evaluate((sampleCard) => {
      const push = (
        window as unknown as { __hudPushState: (s: unknown) => void }
      ).__hudPushState
      const heights = (window as unknown as { __hudHeights: number[] })
        .__hudHeights
      push({
        themeMode: 'light',
        themeVars: {},
        icons: {},
        cards: [sampleCard],
      })
      const enteringEl = document.querySelector('.hud-card.entering')!
      const enteringStyle = getComputedStyle(enteringEl)
      const animationName = enteringStyle.animationName
      const transitionDuration = enteringStyle.transitionDuration

      push({ themeMode: 'light', themeVars: {}, icons: {}, cards: [] })
      return {
        animationName,
        transitionDuration,
        remainingImmediate: document.querySelectorAll('.hud-card').length,
        lastHeight: heights.at(-1),
      }
    }, card)

    expect(reducedAudit.animationName).toBe('none')
    expect(reducedAudit.transitionDuration).toBe('0s')
    expect(reducedAudit.remainingImmediate).toBe(0)
    expect(reducedAudit.lastHeight).toBe(0)
  } finally {
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await init.dispose()
  }
}, 20_000)
