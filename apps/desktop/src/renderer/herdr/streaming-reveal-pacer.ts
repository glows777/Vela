/**
 * Pure Layer 2 reveal pacing math and session/guardrail state machine.
 * Uses Alma's smooth `ByWord` locked-rate algorithm:
 * - Inter-burst gap EMA (gaps <= 1000ms: `gap = (gap*2 + g) / 3`)
 * - Locked linear burst rate `rate = backlog / clamp(gap, catchUp, 1000ms)`
 *   (floor `>= 240` chars/sec when `over === catchUp`), eliminating breathing slowdown
 * - Word-snap overdraft carry deduction (`carry -= Math.max(next - shown, n)`)
 *   so long words never multiply effective reveal speed
 * - `ByWord` snapping: Latin words + trailing whitespace; CJK ideographs and kana stand alone
 * - Shares Markdown-aware matching and grapheme/link-safe boundaries via `shared/herdr-live-match.ts`.
 * Zero DOM, `node:*`, `electron`, or `bun:*` imports.
 */

import type { HerdrLivePreviewPhase } from '../../shared/herdr.ts'
import {
  computeMarkdownPrefixHandoff,
  previewMatchesCommittedMessage,
  safeRevealBoundary,
} from '../../shared/herdr-live-match.ts'

export { computeMarkdownPrefixHandoff, safeRevealBoundary }

export const DEFAULT_CATCH_UP_MS = 220
export const HERDR_COMMIT_CATCH_UP_MS = 700
const DEFAULT_MAX_GAP_MS = 1000
const DEFAULT_MIN_CATCH_UP_RATE_CPS = 240
const MAX_FRAME_DT_MS = 100
const CLAMPED_FRAME_DT_MS = 16
const HIDDEN_THINKING_LABEL_RE = /^thinking(?:\.{3}|…)$/i
const CJK_SCRIPT_RE =
  /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]$/u
const WORD_CHAR_RE = /^[\p{L}\p{N}_]$/u

export type StreamingRevealPacerOptions = {
  /** Target catch-up window in milliseconds (default 220ms; 700ms for Herdr JSONL commits). */
  catchUpMs?: number
  /** Minimum reveal rate in chars/sec when `over === catchUpMs` (default 240). */
  minCatchUpRateCps?: number
  /** Longest inter-burst gap in milliseconds included in the gap EMA (default 1000ms). */
  maxGapMs?: number
  /** Paint the first word immediately when starting from `base === 0` (default true). */
  initialWordPaint?: boolean
}

export type PacerTargetOptions = {
  snap?: boolean
  minRevealedLen?: number
  streaming?: boolean
  nowMs?: number
}

export type PacerResetOptions = {
  nowMs?: number
  streaming?: boolean
}

function isWordGapCode(code: number): boolean {
  return code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09
}

function codePointBefore(text: string, end: number): number {
  const last = text.charCodeAt(end - 1)
  if (last >= 0xdc00 && last <= 0xdfff && end >= 2) {
    const prev = text.charCodeAt(end - 2)
    if (prev >= 0xd800 && prev <= 0xdbff) {
      return ((prev - 0xd800) << 10) + (last - 0xdc00) + 0x10000
    }
  }
  return last
}

/**
 * Reports whether `cp` stands alone as a `ByWord` reveal unit: Han ideographs
 * (including `々`), Hiragana, Katakana, and the prolonged sound marks `ー`/`ｰ`.
 */
export function isStandaloneWordCodePoint(cp: number): boolean {
  if (cp < 0x2e80) return false
  if (cp === 0x30fc || cp === 0xff70) return true
  const ch = String.fromCodePoint(cp)
  return WORD_CHAR_RE.test(ch) && CJK_SCRIPT_RE.test(ch)
}

/**
 * Snaps `targetIndex` forward onto a `ByWord` reveal boundary within `[0, limit]`:
 * - Latin words expand to their end plus trailing spaces/newlines
 * - Each CJK ideograph and kana stands alone as its own word unit
 * - Preserves surrogate pairs, Regional Indicator flags, combining marks, ZWJ,
 *   and inline `[label](url)` safety via `safeRevealBoundary`.
 */
export function snapWordRevealBoundary(
  text: string,
  targetIndex: number,
  limit = text.length,
): number {
  const target = Math.max(0, Math.min(text.length, limit))
  let idx = Math.max(0, Math.min(target, Math.floor(targetIndex)))
  if (idx === 0 || idx >= target) return idx

  // Complete UTF-16 surrogate pair if `idx` landed between high and low surrogate.
  const prevCode = text.charCodeAt(idx - 1)
  if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
    idx = Math.min(target, idx + 1)
    if (idx >= target) return target
  }

  const prevCp = codePointBefore(text, idx)
  if (isWordGapCode(prevCp) || isStandaloneWordCodePoint(prevCp)) {
    while (idx < target && isWordGapCode(text.charCodeAt(idx))) idx++
  } else {
    while (idx < target && !isWordGapCode(text.charCodeAt(idx))) {
      const cp = text.codePointAt(idx)!
      if (isStandaloneWordCodePoint(cp)) break
      idx += cp > 0xffff ? 2 : 1
    }
    while (idx < target && isWordGapCode(text.charCodeAt(idx))) idx++
  }

  const safe = Math.min(target, safeRevealBoundary(text, idx))
  let finalIdx = safe
  if (finalIdx > idx) {
    while (finalIdx < target && isWordGapCode(text.charCodeAt(finalIdx))) {
      finalIdx++
    }
  }
  return finalIdx
}

/** Returns `null` once committed assistant text already covers `previewText`, preventing duplicates. */
export function reconcileLivePreview(
  previewText: string | null,
  lastAssistantText: string | null | undefined,
): string | null {
  if (!previewText) return null
  if (previewMatchesCommittedMessage(previewText, lastAssistantText)) {
    return null
  }
  return previewText
}

/**
 * Pure, deterministic `ByWord` locked-rate reveal pacer (ported from Alma's MIT `reveal.go`).
 * - Tracks inter-burst arrival gaps `<= 1000ms` via EMA `(gap*2 + g) / 3`.
 * - Computes `over = clamp(gap, catchUpMs, maxGapMs)` once per burst and locks linear
 *   `rate = backlog / over` (floor `>= 240` chars/sec when `over === catchUpMs`) so reveal
 *   velocity stays constant instead of breathing/slowing down as backlog shrinks.
 * - Deducts word-snap overdraft from `carry` (`carry -= Math.max(next - shown, n)`).
 */
export class StreamingRevealPacer {
  private readonly catchUpMs: number
  private readonly minCatchUpRateCps: number
  private readonly maxGapMs: number
  private readonly initialWordPaint: boolean

  private targetStr: string
  private shown: number
  private carry = 0
  private clockMs = 0
  private arrivedMs: number | null = null
  private gapMs = 0
  private lockedRateCps = 0
  private doneAtMs: number | null = null
  private doneRateCps = 0
  private streaming = false

  constructor(initialText = '', options?: StreamingRevealPacerOptions) {
    this.catchUpMs = Math.max(1, options?.catchUpMs ?? DEFAULT_CATCH_UP_MS)
    this.minCatchUpRateCps = Math.max(
      1,
      options?.minCatchUpRateCps ?? DEFAULT_MIN_CATCH_UP_RATE_CPS,
    )
    this.maxGapMs = Math.max(
      this.catchUpMs,
      options?.maxGapMs ?? DEFAULT_MAX_GAP_MS,
    )
    this.initialWordPaint = options?.initialWordPaint ?? true
    this.targetStr = initialText
    this.shown = initialText.length
  }

  get targetText(): string {
    return this.targetStr
  }

  get targetLength(): number {
    return this.targetStr.length
  }

  get currentRateCps(): number {
    return this.lockedRateCps
  }

  get estimatedGapMs(): number {
    return this.gapMs
  }

  get revealedLength(): number {
    return this.shown >= this.targetStr.length
      ? this.targetStr.length
      : this.shown
  }

  get currentText(): string {
    const len = this.revealedLength
    return len >= this.targetStr.length
      ? this.targetStr
      : this.targetStr.slice(0, len)
  }

  get isAnimating(): boolean {
    return this.shown < this.targetStr.length
  }

  reset(initialText = '', options?: PacerResetOptions): void {
    if (options?.nowMs !== undefined && Number.isFinite(options.nowMs)) {
      this.clockMs = Math.max(this.clockMs, options.nowMs)
    }
    const nextStreaming = options?.streaming ?? false
    this.targetStr = initialText
    this.shown = initialText.length
    this.carry = 0
    this.gapMs = 0
    this.lockedRateCps = 0
    this.doneAtMs = null
    this.doneRateCps = 0
    this.streaming = nextStreaming
    this.arrivedMs =
      nextStreaming && initialText.length > 0 ? this.clockMs : null
  }

  snap(): string {
    this.shown = this.targetStr.length
    this.carry = 0
    this.lockedRateCps = 0
    this.doneAtMs = null
    this.doneRateCps = 0
    return this.targetStr
  }

  setTarget(text: string, options?: PacerTargetOptions): void {
    if (options?.nowMs !== undefined && Number.isFinite(options.nowMs)) {
      this.clockMs = Math.max(this.clockMs, options.nowMs)
    }
    if (options?.snap) {
      this.reset(text)
      return
    }
    const nextStreaming = options?.streaming ?? false
    if (text === this.targetStr) {
      if (this.streaming && !nextStreaming) {
        // Stream ended: unlock rate so any remaining backlog finishes over `catchUpMs`.
        this.streaming = false
        this.lockedRateCps = 0
        this.carry = Math.min(this.carry, 0)
      } else {
        this.streaming = nextStreaming
      }
      return
    }

    const prevLen = this.targetStr.length
    const wasIdle = this.shown >= prevLen
    const shownText = this.currentText
    let base = this.shown
    let edited = false

    if (options?.minRevealedLen !== undefined) {
      base = safeRevealBoundary(
        text,
        Math.min(text.length, Math.max(0, options.minRevealedLen)),
      )
      edited = true
    } else if (shownText && !text.startsWith(shownText)) {
      base = Math.min(
        text.length,
        computeMarkdownPrefixHandoff(shownText, text),
      )
      edited = true
    } else if (text.length < base) {
      base = text.length
      edited = true
    }

    if (base === 0 && text.trim().length > 0 && this.initialWordPaint) {
      const firstNonWs = text.search(/\S/)
      base = snapWordRevealBoundary(text, firstNonWs + 1, text.length)
    }

    const isBurst = nextStreaming && !edited && text.length > prevLen
    if (isBurst) {
      if (this.arrivedMs !== null) {
        const g = Math.max(0, this.clockMs - this.arrivedMs)
        if (g <= this.maxGapMs) {
          this.gapMs = this.gapMs === 0 ? g : (this.gapMs * 2 + g) / 3
        }
      }
      this.arrivedMs = this.clockMs
      this.lockedRateCps = 0
    } else if (!nextStreaming) {
      this.arrivedMs = null
      this.gapMs = 0
      this.lockedRateCps = 0
    } else if (edited) {
      this.arrivedMs = this.clockMs
      this.gapMs = 0
      this.lockedRateCps = 0
    }

    if (edited) {
      this.carry = 0
    } else if (wasIdle && this.carry < 0 && this.doneAtMs !== null) {
      const idleSec = Math.max(0, this.clockMs - this.doneAtMs) / 1000
      this.carry = Math.min(0, this.carry + this.doneRateCps * idleSec)
    }
    this.doneAtMs = null
    this.doneRateCps = 0
    this.streaming = nextStreaming
    this.targetStr = text
    this.shown = base
  }

  step(dtMs: number): { text: string; revealedLen: number; done: boolean } {
    const rawDtMs = Math.max(0, dtMs)
    this.clockMs += rawDtMs
    const target = this.targetStr.length
    if (this.shown >= target) {
      this.carry = Math.min(this.carry, 0)
      this.lockedRateCps = 0
      return {
        text: this.targetStr,
        revealedLen: target,
        done: true,
      }
    }
    if (rawDtMs === 0) {
      return {
        text: this.currentText,
        revealedLen: this.shown,
        done: false,
      }
    }

    const effectiveDtMs =
      rawDtMs > MAX_FRAME_DT_MS ? CLAMPED_FRAME_DT_MS : rawDtMs
    const backlog = target - this.shown
    let rate = this.lockedRateCps
    if (rate <= 0) {
      let overMs = this.catchUpMs
      if (this.streaming && this.gapMs > this.catchUpMs) {
        overMs = Math.min(this.gapMs, this.maxGapMs)
      }
      rate = backlog / (overMs / 1000)
      if (overMs === this.catchUpMs) {
        rate = Math.max(rate, this.minCatchUpRateCps)
      }
      this.lockedRateCps = rate
    }

    this.carry += rate * (effectiveDtMs / 1000)
    const n = Math.floor(this.carry)
    if (n <= 0) {
      return {
        text: this.currentText,
        revealedLen: this.shown,
        done: false,
      }
    }

    const candidate = Math.min(this.shown + n, target)
    const next = snapWordRevealBoundary(this.targetStr, candidate, target)
    // Word-snap overdraft deduction: charge full revealed word span so long words
    // never multiply effective speed.
    this.carry -= Math.max(next - this.shown, n)
    if (next > this.shown) {
      this.shown = next
    }
    const done = this.shown >= target
    if (done) {
      this.shown = target
      this.carry = Math.min(this.carry, 0)
      this.doneAtMs = this.clockMs
      this.doneRateCps = rate
      this.lockedRateCps = 0
    }
    return {
      text: done ? this.targetStr : this.targetStr.slice(0, this.shown),
      revealedLen: this.shown,
      done,
    }
  }
}

export type RevealSyncInput = {
  sessionKey: string
  loading?: boolean
  loadingEarlier?: boolean
  /** True while a visibility-resume fetch is in flight so returning never replays background turns. */
  revalidating?: boolean
  /** Monotonic counter bumped on non-live history syncs (resume, `loadEarlier`, cached background refresh). */
  silentSyncSeq?: number
  committedMessageId: string | null
  committedText: string
  livePreviewText: string | null
  livePreviewThinking?: string | null
  livePreviewPhase?: HerdrLivePreviewPhase
  following: boolean
  reducedMotion?: boolean
  selecting?: boolean
  hidden?: boolean
  nowMs?: number
}

export type StreamingRevealOutput = {
  previewText: string | null
  previewThinking: string | null
  committedVisibleText: string
  isRevealingCommitted: boolean
  isAnimating: boolean
}

function isHiddenThinkingPlaceholder(
  thinking: string | null | undefined,
): boolean {
  const trimmed = thinking?.trim() ?? ''
  return trimmed.length > 0 && HIDDEN_THINKING_LABEL_RE.test(trimmed)
}

/** Pure state machine enforcing all Layer 1 -> Layer 2 UX guardrails deterministically. */
export class HerdrStreamingRevealState {
  private hydratedKey: string | null = null
  private readonly seenIds = new Set<string>()
  private activeCommitId: string | null = null
  private lastPreviewShown = ''
  private suppressNextCommit = false
  private hiddenCommitId: string | null = null
  private wasRevalidating = false
  private lastSilentSyncSeq = 0
  private forceSnap = false
  private rawThinkingPlaceholder: string | null = null
  private readonly previewPacer = new StreamingRevealPacer('', {
    catchUpMs: DEFAULT_CATCH_UP_MS,
  })
  private readonly thinkingPacer = new StreamingRevealPacer('', {
    catchUpMs: DEFAULT_CATCH_UP_MS,
  })
  private readonly committedPacer = new StreamingRevealPacer('', {
    catchUpMs: HERDR_COMMIT_CATCH_UP_MS,
  })

  markHidden(): void {
    this.suppressNextCommit = true
    this.hiddenCommitId = this.activeCommitId
    this.previewPacer.snap()
    this.thinkingPacer.snap()
    this.committedPacer.snap()
  }

  private syncThinking(
    livePreviewThinking: string | null | undefined,
    streaming: boolean,
    snap: boolean,
    nowMs?: number,
  ): void {
    const raw = livePreviewThinking?.trim() ? livePreviewThinking : null
    if (!raw) {
      this.rawThinkingPlaceholder = null
      this.thinkingPacer.reset('')
      return
    }
    if (isHiddenThinkingPlaceholder(raw)) {
      this.rawThinkingPlaceholder = raw
      this.thinkingPacer.reset('')
      return
    }
    this.rawThinkingPlaceholder = null
    this.thinkingPacer.setTarget(raw, { snap, streaming, nowMs })
  }

  sync(input: RevealSyncInput): StreamingRevealOutput {
    const {
      sessionKey,
      loading = false,
      loadingEarlier = false,
      revalidating = false,
      silentSyncSeq = 0,
      committedMessageId,
      committedText,
      livePreviewText,
      livePreviewThinking = null,
      livePreviewPhase = 'streaming',
      following,
      reducedMotion = false,
      selecting = false,
      hidden = false,
      nowMs,
    } = input
    if (hidden) {
      this.suppressNextCommit = true
      this.hiddenCommitId = this.activeCommitId
    }
    this.forceSnap = reducedMotion || !following || selecting || hidden
    const isStreamingPhase = livePreviewPhase !== 'settling'

    let previewProse: string | null = reconcileLivePreview(
      livePreviewText,
      committedText,
    )

    if (this.hydratedKey !== sessionKey) {
      this.seenIds.clear()
      this.activeCommitId = committedMessageId
      this.lastPreviewShown = previewProse ?? ''
      this.suppressNextCommit = false
      this.hiddenCommitId = null
      this.wasRevalidating = revalidating
      this.lastSilentSyncSeq = silentSyncSeq
      this.previewPacer.reset(previewProse ?? '')
      this.syncThinking(livePreviewThinking, false, true, nowMs)
      this.committedPacer.reset(committedText)
      if (!loading) {
        this.hydratedKey = sessionKey
        if (committedMessageId) this.seenIds.add(committedMessageId)
      }
      return this.snapshot()
    }

    const silentBump = silentSyncSeq !== this.lastSilentSyncSeq
    this.lastSilentSyncSeq = silentSyncSeq
    const revalidationSettled = this.wasRevalidating && !revalidating
    this.wasRevalidating = revalidating

    const committedChanged = committedMessageId !== this.activeCommitId
    const isFreshCommitted =
      committedMessageId !== null && !this.seenIds.has(committedMessageId)
    const committedGrew =
      !committedChanged &&
      committedMessageId !== null &&
      committedText.length > this.committedPacer.targetLength

    // Keep hidden-tab suppression armed across the synchronous `hidden: false` render until
    // the background commit / `fetchWatched()` actually arrives (or a fresh live turn begins).
    const hiddenCommitArrived =
      this.suppressNextCommit &&
      (committedChanged ||
        committedGrew ||
        committedMessageId !== this.hiddenCommitId)

    if (
      loadingEarlier ||
      revalidating ||
      silentBump ||
      hidden ||
      hiddenCommitArrived
    ) {
      if (committedMessageId) this.seenIds.add(committedMessageId)
      this.activeCommitId = committedMessageId
      this.committedPacer.reset(committedText)
      if (!hidden && !revalidating && (silentBump || hiddenCommitArrived)) {
        this.suppressNextCommit = false
        this.hiddenCommitId = null
      }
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
        streaming: false,
        nowMs,
      })
      if (handoff > 0) {
        previewProse = null
      }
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
        streaming: false,
        nowMs,
        ...(handoff !== undefined ? { minRevealedLen: handoff } : {}),
      })
      if (handoff !== undefined && handoff > 0) {
        previewProse = null
      }
    } else if (
      committedChanged ||
      committedText !== this.committedPacer.targetText
    ) {
      this.activeCommitId = committedMessageId
      this.committedPacer.reset(committedText)
    }

    if (
      !hidden &&
      !revalidating &&
      this.suppressNextCommit &&
      (revalidationSettled || previewProse || committedMessageId === null)
    ) {
      this.suppressNextCommit = false
      this.hiddenCommitId = null
    }

    if (previewProse) {
      this.previewPacer.setTarget(previewProse, {
        snap: this.forceSnap,
        streaming: isStreamingPhase,
        nowMs,
      })
      if (this.previewPacer.currentText) {
        this.lastPreviewShown = this.previewPacer.currentText
      }
    } else {
      this.previewPacer.reset('')
    }

    const thinkingStreaming = isStreamingPhase && !previewProse
    this.syncThinking(
      livePreviewThinking,
      thinkingStreaming,
      this.forceSnap,
      nowMs,
    )

    if (this.forceSnap) {
      this.previewPacer.snap()
      this.thinkingPacer.snap()
      this.committedPacer.snap()
    }
    return this.snapshot()
  }

  step(dtMs: number): { done: boolean; output: StreamingRevealOutput } {
    if (this.forceSnap) {
      this.previewPacer.snap()
      this.thinkingPacer.snap()
      this.committedPacer.snap()
      return { done: true, output: this.snapshot() }
    }
    const p = this.previewPacer.step(dtMs)
    if (p.text) this.lastPreviewShown = p.text
    const t = this.thinkingPacer.step(dtMs)
    const c = this.committedPacer.step(dtMs)
    return { done: p.done && t.done && c.done, output: this.snapshot() }
  }

  snapshot(): StreamingRevealOutput {
    const animating =
      !this.forceSnap &&
      (this.previewPacer.isAnimating ||
        this.thinkingPacer.isAnimating ||
        this.committedPacer.isAnimating)
    const previewThinking =
      this.rawThinkingPlaceholder ??
      (this.thinkingPacer.targetLength > 0
        ? this.thinkingPacer.currentText
        : null)
    return {
      previewText:
        this.previewPacer.targetLength > 0
          ? this.previewPacer.currentText
          : null,
      previewThinking,
      committedVisibleText: this.committedPacer.currentText,
      isRevealingCommitted: !this.forceSnap && this.committedPacer.isAnimating,
      isAnimating: animating,
    }
  }
}
