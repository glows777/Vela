/**
 * Pure Layer 2 reveal pacing math, grapheme/markdown-safe slicing, Layer 1 -> Layer 2
 * Markdown-aware prefix handoff, and session/guardrail state machine.
 * Zero DOM, `node:*`, `electron`, or `bun:*` imports.
 */

const MIN_REVEAL_CPS = 160
const MAX_STEADY_CPS = 900
const TARGET_DRAIN_SEC = 0.32
const MAX_BURST_SEC = 1.0
const MAX_FRAME_DT_MS = 50
const MAX_INLINE_LINK_LOOKAHEAD = 240
const MD_LINK_RE = /\[([^\]]+)\]\([^)]+\)/g
const ALNUM_CHAR_RE = /[\p{L}\p{N}]/u
const NON_ALNUM_RE = /[^\p{L}\p{N}]/gu
const INLINE_CLOSER_RE = /[*_`~)\]]/

/** Clamps `targetIndex` onto a grapheme/surrogate/inline-link-safe boundary in `text`. */
export function safeRevealBoundary(text: string, targetIndex: number): number {
  let idx = Math.max(0, Math.min(text.length, Math.floor(targetIndex)))
  if (idx === 0 || idx >= text.length) return idx

  const prev = text.charCodeAt(idx - 1)
  if (prev >= 0xd800 && prev <= 0xdbff) idx = Math.min(text.length, idx + 1)

  while (idx < text.length) {
    const code = text.charCodeAt(idx)
    if (
      (code >= 0x0300 && code <= 0x036f) ||
      (code >= 0xfe00 && code <= 0xfe0f)
    ) {
      idx++
      continue
    }
    if (code === 0x200d) {
      idx++
      if (idx < text.length) {
        const next = text.charCodeAt(idx)
        idx += next >= 0xd800 && next <= 0xdbff && idx + 1 < text.length ? 2 : 1
      }
      continue
    }
    break
  }

  // Never flash half-open `](https://...` while revealing a complete inline `[label](url)`.
  const lineStart = text.lastIndexOf('\n', idx - 1) + 1
  const openUrl = text.lastIndexOf('](', idx - 1)
  if (openUrl >= lineStart && text.lastIndexOf('[', openUrl - 1) >= lineStart) {
    const close = text.indexOf(')', openUrl + 2)
    if (
      close >= idx &&
      close - openUrl <= MAX_INLINE_LINK_LOOKAHEAD &&
      !/[\s\n]/.test(text.slice(openUrl + 2, close))
    ) {
      idx = close + 1
    }
  }
  return idx
}

function collectAlnumWithLinks(md: string) {
  const chars: string[] = []
  const ends: number[] = []
  const linkSkip = new Map<number, number>()
  const spans: Array<[number, number]> = []
  for (let i = 0; i < md.length; ) {
    const open = md.indexOf('](', i)
    if (open < 0) break
    const lineStart = md.lastIndexOf('\n', open) + 1
    const close = md.indexOf(')', open + 2)
    if (
      md.lastIndexOf('[', open - 1) >= lineStart &&
      close > open + 2 &&
      !/[\s\n]/.test(md.slice(open + 2, close))
    ) {
      spans.push([open + 2, close])
      i = close + 1
    } else {
      i = open + 2
    }
  }
  let s = 0
  let spanStart = -1
  let offset = 0
  for (const ch of md) {
    const nextOffset = offset + ch.length
    while (s < spans.length && offset >= spans[s]![1]) {
      if (spanStart >= 0) linkSkip.set(spanStart, chars.length)
      spanStart = -1
      s++
    }
    for (const c of ch.normalize('NFKC').toLowerCase()) {
      if (!ALNUM_CHAR_RE.test(c)) continue
      if (s < spans.length && offset >= spans[s]![0] && spanStart < 0) {
        spanStart = chars.length
      }
      chars.push(c)
      ends.push(nextOffset)
    }
    offset = nextOffset
  }
  if (spanStart >= 0) linkSkip.set(spanStart, chars.length)
  return { chars, ends, linkSkip }
}

/**
 * Maps an already-revealed plain Layer 1 prefix onto its equivalent UTF-16 offset inside
 * newly committed raw Markdown so Layer 1 -> Layer 2 hands off with zero reset or duplicate.
 */
export function computeMarkdownPrefixHandoff(
  revealedPlain: string,
  committedMarkdown: string,
): number {
  if (!revealedPlain || !committedMarkdown) return 0
  if (committedMarkdown.startsWith(revealedPlain)) {
    return safeRevealBoundary(committedMarkdown, revealedPlain.length)
  }
  const rev = [...revealedPlain.normalize('NFKC').toLowerCase()].filter((c) =>
    ALNUM_CHAR_RE.test(c),
  )
  if (rev.length === 0) return 0
  const { chars: md, ends, linkSkip } = collectAlnumWithLinks(committedMarkdown)
  let r = 0
  let m = 0
  let matched = 0
  let lastOffset = 0
  while (r < rev.length && m < md.length) {
    if (rev[r] === md[m]) {
      matched++
      lastOffset = ends[m]!
      r++
      m++
      continue
    }
    const skip = linkSkip.get(m)
    if (skip !== undefined && skip <= md.length) {
      m = skip
      continue
    }
    let synced = false
    for (let d = 1; d <= 3 && !synced; d++) {
      if (m + d < md.length && rev[r] === md[m + d]) {
        m += d
        synced = true
      } else if (r + d < rev.length && rev[r + d] === md[m]) {
        r += d
        synced = true
      }
    }
    if (!synced) {
      r++
      m++
    }
  }
  const ok =
    rev.length < 8 ? matched === rev.length : matched / rev.length >= 0.85
  if (!ok || lastOffset === 0) return 0
  while (
    lastOffset < committedMarkdown.length &&
    INLINE_CLOSER_RE.test(committedMarkdown[lastOffset]!)
  ) {
    lastOffset++
  }
  return safeRevealBoundary(committedMarkdown, lastOffset)
}

const collapseWs = (s: string) => s.replace(/\s+/g, ' ').trim()
const normalizeAlnum = (s: string) =>
  s
    .replace(MD_LINK_RE, '$1')
    .normalize('NFKC')
    .toLowerCase()
    .replace(NON_ALNUM_RE, '')

/** Returns `null` once committed assistant text already covers `previewText`, preventing duplicates. */
export function reconcileLivePreview(
  previewText: string | null,
  lastAssistantText: string | null | undefined,
): string | null {
  if (!previewText) return null
  if (!lastAssistantText) return previewText
  const wsP = collapseWs(previewText.normalize('NFKC'))
  const wsC = collapseWs(lastAssistantText.normalize('NFKC'))
  if (!wsP) return null
  if (wsC === wsP) return null
  const next = wsC[wsP.length]
  if (
    wsC.startsWith(wsP) &&
    !(next && /[A-Za-z0-9_]$/.test(wsP) && /[A-Za-z0-9_]/.test(next))
  ) {
    return null
  }
  const aP = normalizeAlnum(previewText)
  const aC = normalizeAlnum(lastAssistantText)
  if (
    aP &&
    aC &&
    (aC === aP ||
      (aP.length >= 6 && aC.startsWith(aP)) ||
      (aP.length >= 24 && aC.includes(aP)))
  ) {
    return null
  }
  return previewText
}

/** Pure, deterministic 60fps adaptive reveal pacer (140–900+ cps, bounded <= 1.15s on long bursts). */
export class StreamingRevealPacer {
  private targetStr: string
  private cursor: number
  private burstFloorCps = 0

  constructor(initialText = '') {
    this.targetStr = initialText
    this.cursor = initialText.length
  }

  get targetText(): string {
    return this.targetStr
  }

  get targetLength(): number {
    return this.targetStr.length
  }

  get revealedLength(): number {
    return this.cursor >= this.targetStr.length
      ? this.targetStr.length
      : safeRevealBoundary(this.targetStr, this.cursor)
  }

  get currentText(): string {
    const len = this.revealedLength
    return len >= this.targetStr.length
      ? this.targetStr
      : this.targetStr.slice(0, len)
  }

  get isAnimating(): boolean {
    return this.revealedLength < this.targetStr.length
  }

  reset(initialText = ''): void {
    this.targetStr = initialText
    this.cursor = initialText.length
    this.burstFloorCps = 0
  }

  snap(): string {
    this.cursor = this.targetStr.length
    this.burstFloorCps = 0
    return this.targetStr
  }

  setTarget(
    text: string,
    options?: { snap?: boolean; minRevealedLen?: number },
  ): void {
    if (options?.snap) {
      this.reset(text)
      return
    }
    if (text === this.targetStr) return
    const shown = this.currentText
    let base = this.cursor
    if (options?.minRevealedLen !== undefined) {
      base = Math.min(text.length, Math.max(0, options.minRevealedLen))
    } else if (shown && !text.startsWith(shown)) {
      base = Math.min(text.length, computeMarkdownPrefixHandoff(shown, text))
    } else if (text.length < base) {
      base = text.length
    }
    if (base === 0 && text.trim().length > 0) {
      const firstNonWs = text.search(/\S/)
      base = safeRevealBoundary(
        text,
        Math.min(text.length, Math.max(3, firstNonWs + 3)),
      )
    }
    const backlog = Math.max(0, text.length - base)
    if (backlog > 0) {
      this.burstFloorCps = Math.max(this.burstFloorCps, backlog / MAX_BURST_SEC)
    }
    this.targetStr = text
    this.cursor = base
  }

  step(dtMs: number): { text: string; revealedLen: number; done: boolean } {
    if (this.cursor >= this.targetStr.length) {
      this.burstFloorCps = 0
      return {
        text: this.targetStr,
        revealedLen: this.targetStr.length,
        done: true,
      }
    }
    const dtSec = Math.min(Math.max(dtMs, 0), MAX_FRAME_DT_MS) / 1000
    const backlog = this.targetStr.length - this.cursor
    const cps = Math.max(
      MIN_REVEAL_CPS,
      Math.min(MAX_STEADY_CPS, backlog / TARGET_DRAIN_SEC),
      this.burstFloorCps,
    )
    const nextCursor = Math.min(
      this.targetStr.length,
      this.cursor + cps * dtSec,
    )
    const safeLen =
      nextCursor >= this.targetStr.length
        ? this.targetStr.length
        : safeRevealBoundary(this.targetStr, nextCursor)
    this.cursor = Math.max(nextCursor, safeLen)
    const done = safeLen >= this.targetStr.length
    if (done) {
      this.cursor = this.targetStr.length
      this.burstFloorCps = 0
    }
    return {
      text: done ? this.targetStr : this.targetStr.slice(0, safeLen),
      revealedLen: safeLen,
      done,
    }
  }
}

export type RevealSyncInput = {
  sessionKey: string
  loading?: boolean
  loadingEarlier?: boolean
  committedMessageId: string | null
  committedText: string
  livePreviewText: string | null
  following: boolean
  reducedMotion?: boolean
  selecting?: boolean
  hidden?: boolean
}

export type StreamingRevealOutput = {
  previewText: string | null
  committedVisibleText: string
  isRevealingCommitted: boolean
  isAnimating: boolean
}

/** Pure state machine enforcing all 4 Layer 1 -> Layer 2 UX guardrails deterministically. */
export class HerdrStreamingRevealState {
  private hydratedKey: string | null = null
  private readonly seenIds = new Set<string>()
  private activeCommitId: string | null = null
  private lastPreviewShown = ''
  private suppressNextCommit = false
  private forceSnap = false
  private readonly previewPacer = new StreamingRevealPacer('')
  private readonly committedPacer = new StreamingRevealPacer('')

  markHidden(): void {
    this.suppressNextCommit = true
    this.previewPacer.snap()
    this.committedPacer.snap()
  }

  sync(input: RevealSyncInput): StreamingRevealOutput {
    const {
      sessionKey,
      loading = false,
      loadingEarlier = false,
      committedMessageId,
      committedText,
      livePreviewText,
      following,
      reducedMotion = false,
      selecting = false,
      hidden = false,
    } = input
    if (hidden) this.suppressNextCommit = true
    this.forceSnap = reducedMotion || !following || selecting || hidden

    let activePreview = reconcileLivePreview(livePreviewText, committedText)
    if (this.hydratedKey !== sessionKey) {
      this.seenIds.clear()
      this.activeCommitId = committedMessageId
      this.lastPreviewShown = ''
      this.suppressNextCommit = false
      this.previewPacer.reset(activePreview ?? '')
      this.committedPacer.reset(committedText)
      if (!loading) {
        this.hydratedKey = sessionKey
        if (committedMessageId) this.seenIds.add(committedMessageId)
      }
      return this.snapshot()
    }

    const committedChanged = committedMessageId !== this.activeCommitId
    const isFreshCommitted =
      committedMessageId !== null && !this.seenIds.has(committedMessageId)
    const committedGrew =
      !committedChanged &&
      committedMessageId !== null &&
      committedText.length > this.committedPacer.targetLength

    if (loadingEarlier || this.suppressNextCommit) {
      if (committedMessageId) this.seenIds.add(committedMessageId)
      this.activeCommitId = committedMessageId
      this.committedPacer.reset(committedText)
      if (!hidden) this.suppressNextCommit = false
    } else if (isFreshCommitted) {
      this.seenIds.add(committedMessageId)
      this.activeCommitId = committedMessageId
      const shownPreview =
        this.previewPacer.currentText || this.lastPreviewShown
      this.lastPreviewShown = ''
      const handoff = shownPreview
        ? computeMarkdownPrefixHandoff(shownPreview, committedText)
        : 0
      this.committedPacer.setTarget(committedText, {
        snap: this.forceSnap,
        minRevealedLen: handoff,
      })
      if (handoff > 0) activePreview = null
    } else if (committedGrew) {
      const shownPreview =
        this.previewPacer.currentText || this.lastPreviewShown
      this.lastPreviewShown = ''
      const handoff = shownPreview
        ? Math.max(
            this.committedPacer.revealedLength,
            computeMarkdownPrefixHandoff(shownPreview, committedText),
          )
        : undefined
      this.committedPacer.setTarget(committedText, {
        snap: this.forceSnap,
        ...(handoff !== undefined ? { minRevealedLen: handoff } : {}),
      })
      if (handoff !== undefined && handoff > 0) activePreview = null
    } else if (
      committedChanged ||
      committedText !== this.committedPacer.targetText
    ) {
      this.activeCommitId = committedMessageId
      this.committedPacer.reset(committedText)
    }

    if (activePreview) {
      this.previewPacer.setTarget(activePreview, { snap: this.forceSnap })
      if (this.previewPacer.currentText) {
        this.lastPreviewShown = this.previewPacer.currentText
      }
    } else {
      this.previewPacer.reset('')
    }
    if (this.forceSnap) {
      this.previewPacer.snap()
      this.committedPacer.snap()
    }
    return this.snapshot()
  }

  step(dtMs: number): { done: boolean; output: StreamingRevealOutput } {
    if (this.forceSnap) {
      this.previewPacer.snap()
      this.committedPacer.snap()
      return { done: true, output: this.snapshot() }
    }
    const p = this.previewPacer.step(dtMs)
    if (p.text) this.lastPreviewShown = p.text
    const c = this.committedPacer.step(dtMs)
    return { done: p.done && c.done, output: this.snapshot() }
  }

  snapshot(): StreamingRevealOutput {
    const animating =
      !this.forceSnap &&
      (this.previewPacer.isAnimating || this.committedPacer.isAnimating)
    return {
      previewText:
        this.previewPacer.targetLength > 0
          ? this.previewPacer.currentText
          : null,
      committedVisibleText: this.committedPacer.currentText,
      isRevealingCommitted: !this.forceSnap && this.committedPacer.isAnimating,
      isAnimating: animating,
    }
  }
}
