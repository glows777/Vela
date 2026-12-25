import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NativeStreamMicroPacer } from '../src/renderer/components/live-micro-pacer.ts'
import { ReplyText } from '../src/renderer/components/streaming-markdown.tsx'
import {
  computeMarkdownPrefixHandoff,
  HerdrRevealStore,
  HerdrStreamingRevealState,
  reconcileLivePreview,
  StreamingRevealPacer,
  safeRevealBoundary,
  useHerdrStreamingReveal,
} from '../src/renderer/herdr/use-herdr-streaming-reveal.ts'
import {
  LIVE_PREVIEW_STREAM_MAX_BYTES,
  previewMatchesCommittedMessage,
  truncatePreviewUtf8,
} from '../src/shared/herdr-live-match.ts'

describe('safeRevealBoundary & Markdown safety', () => {
  test('never splits UTF-16 surrogate pairs, ZWJ emojis, or combining marks', () => {
    const emoji = 'Hi 🌿 ok'
    // 🌿 sits at UTF-16 indices 3 and 4; cutting at 4 must snap to 5.
    expect(safeRevealBoundary(emoji, 4)).toBe(5)
    expect(emoji.slice(0, safeRevealBoundary(emoji, 4))).toBe('Hi 🌿')

    const family = 'A👨‍👩‍👧‍👦B'
    const cut = safeRevealBoundary(family, 2)
    expect(family.slice(0, cut)).toBe('A👨‍👩‍👧‍👦')

    const accented = 'cafe\u0301!'
    expect(accented.slice(0, safeRevealBoundary(accented, 4))).toBe(
      'cafe\u0301',
    )

    // Skin-tone modifier and regional indicator flag pairs stay intact
    const waved = 'Hi 👋🏽!'
    expect(waved.slice(0, safeRevealBoundary(waved, 5))).toBe('Hi 👋🏽')
    const flag = 'Go 🇺🇸!'
    expect(flag.slice(0, safeRevealBoundary(flag, 5))).toBe('Go 🇺🇸')
  })

  test('skips past complete inline markdown link URLs without hanging on unclosed links', () => {
    const complete = 'See [the guide](https://example.com/docs) today.'
    const midUrl = complete.indexOf('example')
    expect(complete.slice(0, safeRevealBoundary(complete, midUrl))).toBe(
      'See [the guide](https://example.com/docs)',
    )

    const unclosed = 'See [the guide](https://example.com/in-progress'
    expect(safeRevealBoundary(unclosed, unclosed.length)).toBe(unclosed.length)
  })

  test('ReplyText renders partial/unclosed markdown fences, links, and tables safely', () => {
    const partials = [
      'Here is code:\n```ts\nconst x = 1',
      'Check [the docs](https://example.com/par',
      '| Col A | Col B |\n| --- | --- |\n| val1',
      'Some **unclosed bold and `inline code',
    ]
    for (const text of partials) {
      const html = renderToStaticMarkup(
        createElement(ReplyText, { text, live: true }),
      )
      expect(html.length).toBeGreaterThan(0)
    }
  })
})

describe('computeMarkdownPrefixHandoff & reconcileLivePreview', () => {
  test('maps plain TUI prefix onto equivalent raw Markdown offset with zero reset', () => {
    const revealedPlain = 'Here is bold text, code, and our docs'
    const committedMd =
      'Here is **bold** text, `code`, and [our docs](https://example.com/guide), plus final details.'
    const offset = computeMarkdownPrefixHandoff(revealedPlain, committedMd)
    expect(committedMd.slice(0, offset)).toBe(
      'Here is **bold** text, `code`, and [our docs](https://example.com/guide)',
    )
    expect(committedMd.slice(offset)).toBe(', plus final details.')

    // Fenced code blocks with >=4-char language info strings (typescript, bash, python, json)
    for (const lang of ['typescript', 'bash', 'python', 'json']) {
      const plainCode = 'Here is code:\nconst value = 42\nNext step'
      const mdCode = `Here is code:\n\`\`\`${lang}\nconst value = 42\n\`\`\`\nNext step is verification.`
      const codeOffset = computeMarkdownPrefixHandoff(plainCode, mdCode)
      expect(codeOffset).toBeGreaterThan(plainCode.length)
      expect(mdCode.slice(codeOffset)).toBe(' is verification.')
      expect(reconcileLivePreview(plainCode, mdCode)).toBeNull()
    }

    // Inline Markdown links followed by URL-initial letters ('h' in here, 's' in shows)
    const linkPlain = 'See the docs here for deployment'
    const linkMd =
      'See [the docs](https://docs.example.com/guide/deploy) here for deployment and logs.'
    const linkOffset = computeMarkdownPrefixHandoff(linkPlain, linkMd)
    expect(linkMd.slice(0, linkOffset)).toBe(
      'See [the docs](https://docs.example.com/guide/deploy) here for deployment',
    )
    expect(linkMd.slice(linkOffset)).toBe(' and logs.')
    expect(reconcileLivePreview(linkPlain, linkMd)).toBeNull()

    const relPlain = 'Check file shows the fix'
    const relMd = 'Check [file](src/foo.ts) shows the fix cleanly.'
    const relOffset = computeMarkdownPrefixHandoff(relPlain, relMd)
    expect(relMd.slice(0, relOffset)).toBe(
      'Check [file](src/foo.ts) shows the fix',
    )

    // Ending right on link label snaps past closing `](url)` cleanly
    const labelEndOffset = computeMarkdownPrefixHandoff(
      'See the docs',
      'See [the docs](https://docs.example.com/guide/deploy) here.',
    )
    expect(
      'See [the docs](https://docs.example.com/guide/deploy) here.'.slice(
        0,
        labelEndOffset,
      ),
    ).toBe('See [the docs](https://docs.example.com/guide/deploy)')
  })

  test('returns 0 when committed message does not share the revealed prefix', () => {
    expect(
      computeMarkdownPrefixHandoff(
        'Amberlake opens beside a valley',
        'Completely unrelated response text.',
      ),
    ).toBe(0)
    expect(computeMarkdownPrefixHandoff('Hi', 'Hello')).toBe(0)
  })

  test('reconcileLivePreview suppresses duplicate preview once committed text catches up', () => {
    expect(
      reconcileLivePreview(
        'Hello bold world',
        'Hello **bold** world and more!',
      ),
    ).toBeNull()
    expect(reconcileLivePreview('Hello bold world', 'Hello')).toBe(
      'Hello bold world',
    )
  })
})

describe('StreamingRevealPacer adaptive velocity', () => {
  test('starts snapped on initial text and finishes short & long bursts within UX timing budgets', () => {
    const pacer = new StreamingRevealPacer('Existing history text')
    expect(pacer.isAnimating).toBe(false)
    expect(pacer.currentText).toBe('Existing history text')

    // Short 45-char burst (typical 220ms PTY chunk) finishes smoothly in ~250-380ms.
    pacer.reset('')
    const shortBurst = 'The westbound train pauses at Amberlake dock.'
    pacer.setTarget(shortBurst)
    let elapsedMs = 0
    while (pacer.isAnimating && elapsedMs < 2000) {
      pacer.step(16.67)
      elapsedMs += 16.67
    }
    expect(pacer.currentText).toBe(shortBurst)
    expect(elapsedMs).toBeGreaterThanOrEqual(200)
    expect(elapsedMs).toBeLessThanOrEqual(450)

    // Large 4000-char single-chunk JSONL dump (agy/pi) completes cleanly within ~1.2s.
    pacer.reset('')
    const longBurst = '测试段落 Hello world 🌿 '.repeat(220)
    pacer.setTarget(longBurst)
    let longMs = 0
    while (pacer.isAnimating && longMs < 3000) {
      const { text } = pacer.step(16.67)
      // Verify no broken lone high surrogate on any frame!
      const lastCode = text.charCodeAt(text.length - 1)
      expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false)
      longMs += 16.67
    }
    expect(pacer.currentText).toBe(longBurst)
    expect(longMs).toBeLessThanOrEqual(1250)
  })

  test('EMA velocity tracking avoids 160cps drain stalls on steady 40cps chunked streams and drains cleanly on settling', () => {
    const pacer = new StreamingRevealPacer('')
    const chunks = [
      'Streaming ',
      'prose at a',
      ' steady 40',
      ' chars per',
      ' second sh',
      'ould never',
      ' stall mid',
      ' poll tick',
      ' in Herdr.',
    ]
    let full = ''
    let totalFrames = 0
    let activeFrames = 0

    for (let c = 0; c < chunks.length; c++) {
      full += chunks[c]!
      pacer.setTarget(full, { streaming: true })
      // Simulate 250ms between poll ticks (~15 frames at 60fps).
      for (let f = 0; f < 15; f++) {
        const wasAnimating = pacer.isAnimating
        pacer.step(16.67)
        if (c > 0) {
          totalFrames++
          if (wasAnimating) activeFrames++
        }
      }
    }

    // With EMA velocity + ~170ms cushion, duty cycle stays high (old 160cps floor starved to ~30%).
    expect(activeFrames / totalFrames).toBeGreaterThanOrEqual(0.85)
    expect(pacer.estimatedCps).not.toBeNull()
    expect(pacer.estimatedCps!).toBeGreaterThanOrEqual(25)
    expect(pacer.estimatedCps!).toBeLessThanOrEqual(70)

    // Transition to settling -> drains cleanly to 0 within <= 0.85s.
    pacer.setTarget(full, { streaming: false })
    let drainMs = 0
    while (pacer.isAnimating && drainMs < 1500) {
      pacer.step(16.67)
      drainMs += 16.67
    }
    expect(pacer.currentText).toBe(full)
    expect(drainMs).toBeLessThanOrEqual(850)
  })

  test('HerdrStreamingRevealState paces livePreviewThinking smoothly and enforces 0ms snap guardrails', () => {
    const state = new HerdrStreamingRevealState()
    state.sync({
      sessionKey: 't-pi',
      committedMessageId: 'm0',
      committedText: 'Earlier reply',
      livePreviewText: null,
      livePreviewThinking: null,
      following: true,
    })

    const thoughtText =
      'Analyzing candidate modules for incremental syntax caching and checking edge cases.'
    const started = state.sync({
      sessionKey: 't-pi',
      committedMessageId: 'm0',
      committedText: 'Earlier reply',
      livePreviewText: null,
      livePreviewThinking: thoughtText,
      livePreviewPhase: 'streaming',
      following: true,
    })
    expect(started.isAnimating).toBe(true)
    expect(started.previewThinking).not.toBeNull()
    expect(started.previewThinking!.length).toBeLessThan(thoughtText.length)

    // Advance frames until thinking completes.
    for (let i = 0; i < 120; i++) state.step(16.67)
    expect(state.snapshot().previewThinking).toBe(thoughtText)

    // Hidden "Thinking..." placeholder passes through without partial slicing.
    const placeholder = state.sync({
      sessionKey: 't-pi',
      committedMessageId: 'm0',
      committedText: 'Earlier reply',
      livePreviewText: null,
      livePreviewThinking: 'Thinking...',
      livePreviewPhase: 'streaming',
      following: true,
    })
    expect(placeholder.previewThinking).toBe('Thinking...')
    expect(placeholder.isAnimating).toBe(false)

    // Reduced motion snaps thinking immediately at 0ms.
    const snapped = state.sync({
      sessionKey: 't-pi',
      committedMessageId: 'm0',
      committedText: 'Earlier reply',
      livePreviewText: null,
      livePreviewThinking: `${thoughtText} More reasoning details.`,
      livePreviewPhase: 'streaming',
      following: true,
      reducedMotion: true,
    })
    expect(snapped.isAnimating).toBe(false)
    expect(snapped.previewThinking).toBe(
      `${thoughtText} More reasoning details.`,
    )
  })

  test('HerdrRevealStore isolates subscriptions and NativeStreamMicroPacer smooths SSE jitter with 0ms first-token paint', () => {
    const store = new HerdrRevealStore()
    let notifications = 0
    const unsub = store.subscribe(() => {
      notifications++
    })
    store.sync({
      sessionKey: 't-leaf',
      committedMessageId: 'm0',
      committedText: 'History',
      livePreviewText: null,
      following: true,
    })
    expect(store.getSnapshot().isAnimating).toBe(false)
    store.sync({
      sessionKey: 't-leaf',
      committedMessageId: 'm1',
      committedText: 'Brand new single-chunk reply arriving live.',
      livePreviewText: null,
      following: true,
    })
    expect(store.getSnapshot().isAnimating).toBe(true)
    expect(notifications).toBe(0) // sync itself does not spam parent subscribers before rAF
    store.markHidden()
    expect(store.getSnapshot().isAnimating).toBe(false)
    expect(notifications).toBe(1)
    unsub()
    store.dispose()

    // NativeStreamMicroPacer: 0ms first-token paint, smooth follow-up chunks, instant snap on guardrail.
    const micro = new NativeStreamMicroPacer()
    const first = micro.sync({
      key: 's1:r1:text:0',
      text: 'Hello ',
      streaming: true,
      snap: false,
      nowMs: 0,
    })
    expect(first).toBe('Hello ')
    expect(micro.isAnimating).toBe(false)

    const delta = micro.sync({
      key: 's1:r1:text:0',
      text: 'Hello world from native SSE stream!',
      streaming: true,
      snap: false,
      nowMs: 80,
    })
    expect(delta).toBe('Hello ')
    expect(micro.isAnimating).toBe(true)

    let ms = 0
    while (micro.isAnimating && ms < 500) {
      micro.step(16.67)
      ms += 16.67
    }
    expect(micro.currentText).toBe('Hello world from native SSE stream!')
    expect(ms).toBeLessThanOrEqual(250)

    // Guardrail snap (`!following` / `reducedMotion` / `suspended`) snaps immediately at 0ms.
    const snapped = micro.sync({
      key: 's1:r1:text:0',
      text: 'Hello world from native SSE stream! Immediate snap.',
      streaming: true,
      snap: true,
      nowMs: 400,
    })
    expect(snapped).toBe('Hello world from native SSE stream! Immediate snap.')
    expect(micro.isAnimating).toBe(false)
  })
})

describe('HerdrStreamingRevealState guardrails & Layer 1 -> Layer 2 handoff', () => {
  test('Guardrail 1: zero animation on initial mount, loading hydration, session switch, and loadEarlier', () => {
    const state = new HerdrStreamingRevealState()

    // Initial mount with history -> 0ms snap
    const mount = state.sync({
      sessionKey: 't1',
      loading: false,
      committedMessageId: 'a1',
      committedText: 'Historical assistant reply.',
      livePreviewText: null,
      following: true,
    })
    expect(mount.isAnimating).toBe(false)
    expect(mount.committedVisibleText).toBe('Historical assistant reply.')

    // Switch to another session starting in loading -> then resolves with history -> 0ms snap
    const switching = state.sync({
      sessionKey: 't2',
      loading: true,
      committedMessageId: null,
      committedText: '',
      livePreviewText: null,
      following: true,
    })
    expect(switching.isAnimating).toBe(false)
    const hydrated = state.sync({
      sessionKey: 't2',
      loading: false,
      committedMessageId: 'b9',
      committedText: 'Loaded session t2 history.',
      livePreviewText: null,
      following: true,
    })
    expect(hydrated.isAnimating).toBe(false)
    expect(hydrated.committedVisibleText).toBe('Loaded session t2 history.')

    // loadEarlier prepends older history -> never animates
    const earlier = state.sync({
      sessionKey: 't2',
      loadingEarlier: true,
      committedMessageId: 'b9',
      committedText: 'Loaded session t2 history.',
      livePreviewText: null,
      following: true,
    })
    expect(earlier.isAnimating).toBe(false)
  })

  test('Guardrail 3: seamless Layer 1 -> Layer 2 handoff (240 -> 320 chars, zero reset/blink/duplicate)', () => {
    const state = new HerdrStreamingRevealState()
    state.sync({
      sessionKey: 't1',
      committedMessageId: 'old',
      committedText: 'Earlier turn.',
      livePreviewText: null,
      following: true,
    })

    // Layer 1 streams 240 plain chars
    const prefix240 =
      'Amberlake opens beside a long quiet valley where the westbound train pauses every morning and the platform overlooks fresh water and narrow footpaths leading toward the timber bridge across the river where villagers gather at dawn for bread.'
    expect(prefix240.length).toBeGreaterThanOrEqual(240)
    state.sync({
      sessionKey: 't1',
      committedMessageId: 'old',
      committedText: 'Earlier turn.',
      livePreviewText: prefix240,
      following: true,
    })
    // Advance frames until all 240 chars of Layer 1 preview are revealed
    for (let i = 0; i < 60; i++) state.step(16.67)
    const beforeCommit = state.snapshot()
    expect(beforeCommit.previewText).toBe(prefix240)

    // Now JSONL commits real assistant message (~320 chars with Markdown + 80 new tail chars)
    const committed320 = `${prefix240.replace('Amberlake', '**Amberlake**')} The ferry bell rings twice before sunrise as fog lifts cleanly over the valley.`
    const handedOff = state.sync({
      sessionKey: 't1',
      committedMessageId: 'new-msg-2',
      committedText: committed320,
      livePreviewText: prefix240, // even if stale preview hasn't cleared yet!
      following: true,
    })

    // Same render pass: Layer 1 retired (no duplicate), Layer 2 starts at ~244 (never resets to 0!)
    expect(handedOff.previewText).toBeNull()
    expect(handedOff.isRevealingCommitted).toBe(true)
    expect(handedOff.committedVisibleText.length).toBeGreaterThanOrEqual(240)
    expect(handedOff.committedVisibleText.length).toBeLessThan(
      committed320.length,
    )

    // Smoothly finishes remaining ~244 -> 320 chars
    for (let i = 0; i < 40; i++) state.step(16.67)
    const finished = state.snapshot()
    expect(finished.committedVisibleText).toBe(committed320)
    expect(finished.isAnimating).toBe(false)

    // Mid-reveal handoff: Layer 1 still mid-flight when JSONL commits -> continues from exact revealed char
    const mid = new HerdrStreamingRevealState()
    mid.sync({
      sessionKey: 't-mid',
      committedMessageId: null,
      committedText: '',
      livePreviewText: null,
      following: true,
    })
    mid.sync({
      sessionKey: 't-mid',
      committedMessageId: null,
      committedText: '',
      livePreviewText: prefix240,
      following: true,
    })
    for (let i = 0; i < 10; i++) mid.step(16.67)
    const partialShownLen = mid.snapshot().previewText?.length ?? 0
    expect(partialShownLen).toBeGreaterThan(40)
    expect(partialShownLen).toBeLessThan(prefix240.length)
    const midHandoff = mid.sync({
      sessionKey: 't-mid',
      committedMessageId: 'm-mid',
      committedText: committed320,
      livePreviewText: prefix240,
      following: true,
    })
    expect(midHandoff.previewText).toBeNull()
    expect(midHandoff.isRevealingCommitted).toBe(true)
    expect(midHandoff.committedVisibleText.length).toBeGreaterThanOrEqual(
      partialShownLen,
    )
    expect(midHandoff.committedVisibleText.length).toBeLessThan(
      committed320.length,
    )
  })

  test('Guardrail 2: instant 0ms snap on !following, reducedMotion, selection, and hidden tab', () => {
    const freshText =
      'A brand new single-chunk JSONL reply from Antigravity or pi!'.repeat(4)

    // !following mid-reveal snaps immediately
    const s1 = new HerdrStreamingRevealState()
    s1.sync({
      sessionKey: 't1',
      committedMessageId: null,
      committedText: '',
      livePreviewText: null,
      following: true,
    })
    const started = s1.sync({
      sessionKey: 't1',
      committedMessageId: 'm1',
      committedText: freshText,
      livePreviewText: null,
      following: true,
    })
    expect(started.isAnimating).toBe(true)
    const scrolledUp = s1.sync({
      sessionKey: 't1',
      committedMessageId: 'm1',
      committedText: freshText,
      livePreviewText: null,
      following: false,
    })
    expect(scrolledUp.isAnimating).toBe(false)
    expect(scrolledUp.committedVisibleText).toBe(freshText)

    // prefers-reduced-motion snaps immediately
    const s2 = new HerdrStreamingRevealState()
    s2.sync({
      sessionKey: 't1',
      committedMessageId: null,
      committedText: '',
      livePreviewText: null,
      following: true,
      reducedMotion: true,
    })
    const reduced = s2.sync({
      sessionKey: 't1',
      committedMessageId: 'm1',
      committedText: freshText,
      livePreviewText: null,
      following: true,
      reducedMotion: true,
    })
    expect(reduced.isAnimating).toBe(false)
    expect(reduced.committedVisibleText).toBe(freshText)

    // Active text selection snaps immediately
    const s3 = new HerdrStreamingRevealState()
    s3.sync({
      sessionKey: 't1',
      committedMessageId: null,
      committedText: '',
      livePreviewText: null,
      following: true,
    })
    s3.sync({
      sessionKey: 't1',
      committedMessageId: 'm1',
      committedText: freshText,
      livePreviewText: null,
      following: true,
    })
    const selected = s3.sync({
      sessionKey: 't1',
      committedMessageId: 'm1',
      committedText: freshText,
      livePreviewText: null,
      following: true,
      selecting: true,
    })
    expect(selected.isAnimating).toBe(false)
    expect(selected.committedVisibleText).toBe(freshText)

    // Hidden window snaps and suppresses replay EVEN when `hidden: false` renders synchronously
    // with the old committedMessageId BEFORE async `fetchWatched()` resolves!
    const s4 = new HerdrStreamingRevealState()
    s4.sync({
      sessionKey: 't1',
      committedMessageId: 'm-old',
      committedText: 'Earlier reply',
      livePreviewText: null,
      following: true,
    })
    s4.markHidden()
    const syncVisible = s4.sync({
      sessionKey: 't1',
      committedMessageId: 'm-old',
      committedText: 'Earlier reply',
      livePreviewText: null,
      following: true,
      revalidating: true,
      hidden: false,
    })
    expect(syncVisible.isAnimating).toBe(false)
    const resumed = s4.sync({
      sessionKey: 't1',
      committedMessageId: 'm-bg',
      committedText: freshText,
      livePreviewText: null,
      following: true,
      revalidating: false,
      silentSyncSeq: 1,
      hidden: false,
    })
    expect(resumed.isAnimating).toBe(false)
    expect(resumed.committedVisibleText).toBe(freshText)

    // Same hidden -> visible race even without `revalidating`/`silentSyncSeq` (pure state machine!)
    const s5 = new HerdrStreamingRevealState()
    s5.sync({
      sessionKey: 't1',
      committedMessageId: 'm-old',
      committedText: 'Earlier reply',
      livePreviewText: null,
      following: true,
    })
    s5.markHidden()
    s5.sync({
      sessionKey: 't1',
      committedMessageId: 'm-old',
      committedText: 'Earlier reply',
      livePreviewText: null,
      following: true,
      hidden: false,
    })
    const delayedBg = s5.sync({
      sessionKey: 't1',
      committedMessageId: 'm-bg-2',
      committedText: freshText,
      livePreviewText: null,
      following: true,
      hidden: false,
    })
    expect(delayedBg.isAnimating).toBe(false)
    expect(delayedBg.committedVisibleText).toBe(freshText)

    // Cached A -> B -> A session switch: stale cache resolves, backgroundRefresh bumps silentSyncSeq -> 0ms snap;
    // subsequent genuinely live Turn 3 still animates smoothly!
    const s6 = new HerdrStreamingRevealState()
    s6.sync({
      sessionKey: 't-A',
      committedMessageId: 'a-1',
      committedText: 'Turn 1 cached',
      livePreviewText: null,
      following: true,
      silentSyncSeq: 1,
    })
    const bgRefresh = s6.sync({
      sessionKey: 't-A',
      committedMessageId: 'a-2',
      committedText: freshText,
      livePreviewText: null,
      following: true,
      silentSyncSeq: 2,
    })
    expect(bgRefresh.isAnimating).toBe(false)
    expect(bgRefresh.committedVisibleText).toBe(freshText)
    const liveTurn3 = s6.sync({
      sessionKey: 't-A',
      committedMessageId: 'a-3',
      committedText: `${freshText} Live turn 3!`,
      livePreviewText: null,
      following: true,
      silentSyncSeq: 2,
    })
    expect(liveTurn3.isAnimating).toBe(true)
  })

  test('useHerdrStreamingReveal renders cleanly in SSR with 0ms initial history snap', () => {
    function Probe() {
      const out = useHerdrStreamingReveal({
        sessionKey: 't-ssr',
        committedMessageId: 'm1',
        committedText: 'SSR initial history',
        livePreviewText: null,
        following: true,
      })
      return createElement(
        'div',
        { 'data-anim': String(out.isAnimating) },
        out.committedVisibleText,
      )
    }
    const html = renderToStaticMarkup(createElement(Probe))
    expect(html).toContain('data-anim="false"')
    expect(html).toContain('SSR initial history')
  })
})

describe('previewMatchesCommittedMessage & truncatePreviewUtf8', () => {
  test('matches exact, wrapped, surpassed, and markdown-formatted committed replies', () => {
    expect(previewMatchesCommittedMessage('Hello world', 'Hello world')).toBe(
      true,
    )
    expect(
      previewMatchesCommittedMessage(
        'Hello\nworld',
        'Hello world, plus extra committed detail.',
      ),
    ).toBe(true)
    expect(
      previewMatchesCommittedMessage(
        'Check our docs and run build now',
        'Check [our docs](https://example.com/a/b) and run `build` **now**!',
      ),
    ).toBe(true)
    expect(previewMatchesCommittedMessage('OK', '**OK**!')).toBe(true)
    expect(previewMatchesCommittedMessage('你好', '你好世界')).toBe(true)
    for (const lang of ['typescript', 'bash', 'python', 'json']) {
      expect(
        previewMatchesCommittedMessage(
          'Here is code:\nconst x = 1\nDone',
          `Here is code:\n\`\`\`${lang}\nconst x = 1\n\`\`\`\nDone and verified.`,
        ),
      ).toBe(true)
    }
    expect(
      previewMatchesCommittedMessage(
        'See the docs here for deploy steps',
        'See [the docs](https://docs.example.com/guide/deploy) here for deploy steps and more.',
      ),
    ).toBe(true)
    expect(
      previewMatchesCommittedMessage(
        'Check file shows errors',
        'Check [file](src/foo.ts) shows errors clearly.',
      ),
    ).toBe(true)
  })

  test('rejects shorter partial commits, word splits, and unrelated replies', () => {
    expect(previewMatchesCommittedMessage('Hello world', 'Hello')).toBe(false)
    expect(previewMatchesCommittedMessage('Hi', 'History of Unix')).toBe(false)
    expect(
      previewMatchesCommittedMessage(
        'Amberlake village',
        'Completely different',
      ),
    ).toBe(false)
    expect(previewMatchesCommittedMessage('', 'Hello')).toBe(false)
    expect(previewMatchesCommittedMessage('Hello', null)).toBe(false)
  })

  test('truncates UTF-8 safely without splitting multi-byte chars or surrogate pairs', () => {
    const prefix = 'a'.repeat(LIVE_PREVIEW_STREAM_MAX_BYTES - 2)
    const truncated = truncatePreviewUtf8(
      `${prefix}🌿`,
      LIVE_PREVIEW_STREAM_MAX_BYTES,
    )
    expect(Buffer.byteLength(truncated, 'utf8')).toBeLessThanOrEqual(
      LIVE_PREVIEW_STREAM_MAX_BYTES,
    )
    expect(truncated).toBe(prefix)
  })
})
