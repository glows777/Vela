/**
 * Pure Layer 2 reveal pacing math and session/guardrail state machine.
 * Uses EMA incoming-velocity estimation + soft floor (~22 cps) + elastic streaming cushion
 * (~170ms) so steady streams flow at ~100% duty cycle while bursts drain within <= 0.85s.
 * Shares Markdown-aware matching and grapheme/link-safe boundaries via `shared/herdr-live-match.ts`.
 * Zero DOM, `node:*`, `electron`, or `bun:*` imports.
 */

import type {
  HerdrLivePreviewPhase,
  HerdrLivePreviewSource,
} from '../../shared/herdr.ts'
import {
  computeMarkdownPrefixHandoff,
  previewMatchesCommittedMessage,
  safeRevealBoundary,
} from '../../shared/herdr-live-match.ts'
import {
  hasVelaMdxSignal,
  scanVelaMdx,
} from '../../shared/intelligent-ui/mdx-scanner.ts'
import {
  maskScrapedIntelligentUiPreview,
  stripScrapedVelaUiHeader,
} from './herdr-live-iui-mask.ts'

export { computeMarkdownPrefixHandoff, safeRevealBoundary }

const DEFAULT_SOFT_FLOOR_CPS = 22
const DEFAULT_MAX_STEADY_CPS = 960
const DEFAULT_CUSHION_SEC = 0.17
const DEFAULT_DRAIN_SEC = 0.28
const DEFAULT_MAX_BURST_SEC = 0.85
const DEFAULT_INITIAL_PAINT_CHARS = 3
const MAX_FRAME_DT_MS = 50
const EMA_ALPHA = 0.35
const MIN_ARRIVAL_DT_MS = 16
const MAX_ARRIVAL_DT_MS = 2000
const STREAM_IDLE_CUSHION_HOLD_MS = 420
const STREAM_IDLE_CUSHION_DECAY_MS = 220
const MAX_CUSHION_CHARS = 140
const HIDDEN_THINKING_LABEL_RE = /^thinking(?:\.{3}|…)$/i

export type StreamingRevealPacerOptions = {
  softFloorCps?: number
  maxSteadyCps?: number
  cushionSec?: number
  drainSec?: number
  maxBurstSec?: number
  initialPaintChars?: number
}

export type PacerTargetOptions = {
  snap?: boolean
  minRevealedLen?: number
  streaming?: boolean
  nowMs?: number
}

function stripMdxTagsForAgyMatch(committed: string): string {
  const { segments } = scanVelaMdx(committed, { streaming: false })
  const parts: string[] = []
  for (const seg of segments) {
    if (seg.kind === 'static-markdown') parts.push(seg.markdown)
    else if (seg.kind === 'reactive-markdown') parts.push(seg.raw)
    else if (seg.kind === 'js-block') parts.push(seg.code)
  }
  return parts.join('\n')
}

/** Returns `null` once committed assistant text already covers `previewText`, preventing duplicates. */
export function reconcileLivePreview(
  previewText: string | null,
  lastAssistantText: string | null | undefined,
  source?: HerdrLivePreviewSource,
  engine?: string | null,
): string | null {
  if (!previewText) return null
  if (previewMatchesCommittedMessage(previewText, lastAssistantText)) {
    return null
  }
  if (source !== 'structured') {
    if (lastAssistantText && hasVelaMdxSignal(lastAssistantText)) {
      const agyShape = stripMdxTagsForAgyMatch(lastAssistantText)
      if (previewMatchesCommittedMessage(previewText, agyShape)) {
        return null
      }
    }
    const masked = maskScrapedIntelligentUiPreview(previewText, {
      engine,
      source,
    })
    if (masked.maskedIntelligentUi) {
      const withoutHeader = stripScrapedVelaUiHeader(previewText)
      if (
        withoutHeader &&
        previewMatchesCommittedMessage(withoutHeader, lastAssistantText)
      ) {
        return null
      }
      if (
        lastAssistantText &&
        hasVelaMdxSignal(lastAssistantText) &&
        masked.prose.trim().length >= 12 &&
        previewMatchesCommittedMessage(masked.prose, lastAssistantText)
      ) {
        return null
      }
    }
  }
  return previewText
}

/**
 * Pure, deterministic EMA velocity-tracking reveal pacer.
 * - While `streaming: true`, tracks incoming arrival rate via EMA, holds a ~170ms elastic
 *   cushion (auto-decaying on pauses), and never starves to 0 between chunks.
 * - While draining (`streaming: false` / settling / single-chunk commit), drains smoothly to 0
 *   within `<= 0.85s` with bounded catch-up on large dumps.
 */
export class StreamingRevealPacer {
  private readonly softFloorCps: number
  private readonly maxSteadyCps: number
  private readonly cushionSec: number
  private readonly drainSec: number
  private readonly maxBurstSec: number
  private readonly initialPaintChars: number

  private targetStr: string
  private cursor: number
  private clockMs = 0
  private lastArrivalMs: number | null = null
  private emaCps: number | null = null
  private streaming = false
  private drainFloorCps = 0
  private burstFloorCps = 0

  constructor(initialText = '', options?: StreamingRevealPacerOptions) {
    this.softFloorCps = options?.softFloorCps ?? DEFAULT_SOFT_FLOOR_CPS
    this.maxSteadyCps = options?.maxSteadyCps ?? DEFAULT_MAX_STEADY_CPS
    this.cushionSec = options?.cushionSec ?? DEFAULT_CUSHION_SEC
    this.drainSec = options?.drainSec ?? DEFAULT_DRAIN_SEC
    this.maxBurstSec = options?.maxBurstSec ?? DEFAULT_MAX_BURST_SEC
    this.initialPaintChars =
      options?.initialPaintChars ?? DEFAULT_INITIAL_PAINT_CHARS
    this.targetStr = initialText
    this.cursor = initialText.length
  }

  get targetText(): string {
    return this.targetStr
  }

  get targetLength(): number {
    return this.targetStr.length
  }

  get estimatedCps(): number | null {
    return this.emaCps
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
    this.lastArrivalMs = null
    this.emaCps = null
    this.streaming = false
    this.drainFloorCps = 0
    this.burstFloorCps = 0
  }

  snap(): string {
    this.cursor = this.targetStr.length
    this.drainFloorCps = 0
    this.burstFloorCps = 0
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
        this.streaming = false
        const backlog = Math.max(0, this.targetStr.length - this.cursor)
        if (backlog > 0) {
          const finishSec = Math.min(
            this.maxBurstSec,
            Math.max(this.drainSec, 0.22 + backlog / 900),
          )
          this.drainFloorCps = Math.max(this.drainFloorCps, backlog / finishSec)
          this.burstFloorCps = Math.max(
            this.burstFloorCps,
            backlog / this.maxBurstSec,
          )
        }
      } else {
        this.streaming = nextStreaming
      }
      return
    }

    const prevLen = this.targetStr.length
    const shown = this.currentText
    let base = this.cursor
    if (options?.minRevealedLen !== undefined) {
      base = Math.min(text.length, Math.max(0, options.minRevealedLen))
    } else if (shown && !text.startsWith(shown)) {
      base = Math.min(text.length, computeMarkdownPrefixHandoff(shown, text))
    } else if (text.length < base) {
      base = text.length
    }

    if (base === 0 && text.trim().length > 0 && this.initialPaintChars > 0) {
      const firstNonWs = text.search(/\S/)
      base = safeRevealBoundary(
        text,
        Math.min(
          text.length,
          Math.max(this.initialPaintChars, firstNonWs + this.initialPaintChars),
        ),
      )
    }

    if (nextStreaming && text.length > prevLen) {
      if (this.lastArrivalMs !== null) {
        const dtMs = Math.min(
          MAX_ARRIVAL_DT_MS,
          Math.max(MIN_ARRIVAL_DT_MS, this.clockMs - this.lastArrivalMs),
        )
        const instCps = ((text.length - prevLen) / dtMs) * 1000
        this.emaCps =
          this.emaCps === null
            ? instCps
            : this.emaCps * (1 - EMA_ALPHA) + instCps * EMA_ALPHA
      }
      this.lastArrivalMs = this.clockMs
    } else if (!nextStreaming) {
      this.lastArrivalMs = null
    }

    this.streaming = nextStreaming
    const backlog = Math.max(0, text.length - base)
    if (backlog > 0) {
      this.burstFloorCps = Math.max(
        this.burstFloorCps,
        backlog / this.maxBurstSec,
      )
      if (!nextStreaming) {
        const finishSec = Math.min(
          this.maxBurstSec,
          Math.max(this.drainSec, 0.22 + backlog / 900),
        )
        this.drainFloorCps = Math.max(this.drainFloorCps, backlog / finishSec)
      } else {
        this.drainFloorCps = 0
      }
    }
    this.targetStr = text
    this.cursor = base
  }

  step(dtMs: number): { text: string; revealedLen: number; done: boolean } {
    const rawDtMs = Math.max(0, dtMs)
    this.clockMs += rawDtMs
    if (this.cursor >= this.targetStr.length) {
      this.burstFloorCps = 0
      this.drainFloorCps = 0
      return {
        text: this.targetStr,
        revealedLen: this.targetStr.length,
        done: true,
      }
    }
    const dtSec = Math.min(rawDtMs, MAX_FRAME_DT_MS) / 1000
    const backlog = this.targetStr.length - this.cursor
    let cps: number

    if (this.streaming) {
      const idleMs =
        this.lastArrivalMs !== null
          ? Math.max(0, this.clockMs - this.lastArrivalMs)
          : 0
      const cushionFactor =
        idleMs <= STREAM_IDLE_CUSHION_HOLD_MS
          ? 1
          : Math.max(
              0,
              1 -
                (idleMs - STREAM_IDLE_CUSHION_HOLD_MS) /
                  STREAM_IDLE_CUSHION_DECAY_MS,
            )
      const estCps =
        this.emaCps ??
        Math.max(this.softFloorCps, Math.min(140, backlog / 0.35))
      const targetCushion =
        Math.min(estCps * this.cushionSec, MAX_CUSHION_CHARS) * cushionFactor

      if (backlog > targetCushion) {
        cps = estCps + (backlog - targetCushion) / this.drainSec
      } else if (targetCushion > 0) {
        const ratio = backlog / targetCushion
        cps = Math.max(this.softFloorCps, estCps * (0.45 + 0.55 * ratio))
      } else {
        cps = Math.max(this.softFloorCps, backlog / this.drainSec)
      }
      cps = Math.max(
        this.softFloorCps,
        Math.min(this.maxSteadyCps, cps),
        this.burstFloorCps,
      )
    } else {
      cps = Math.max(
        this.softFloorCps,
        Math.min(this.maxSteadyCps, backlog / this.drainSec),
        this.drainFloorCps,
        this.burstFloorCps,
      )
    }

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
      this.drainFloorCps = 0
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
  /** True while a visibility-resume fetch is in flight so returning never replays background turns. */
  revalidating?: boolean
  /** Monotonic counter bumped on non-live history syncs (resume, `loadEarlier`, cached background refresh). */
  silentSyncSeq?: number
  committedMessageId: string | null
  committedText: string
  livePreviewText: string | null
  livePreviewThinking?: string | null
  livePreviewPhase?: HerdrLivePreviewPhase
  livePreviewSource?: HerdrLivePreviewSource
  livePreviewEngine?: string | null
  following: boolean
  reducedMotion?: boolean
  selecting?: boolean
  hidden?: boolean
  nowMs?: number
}

export type StreamingRevealOutput = {
  previewText: string | null
  previewMaskedIntelligentUi: boolean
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
  private previewMaskedIntelligentUi = false
  private rawThinkingPlaceholder: string | null = null
  private readonly previewPacer = new StreamingRevealPacer('')
  private readonly thinkingPacer = new StreamingRevealPacer('')
  private readonly committedPacer = new StreamingRevealPacer('')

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
      livePreviewSource,
      livePreviewEngine,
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

    const activePreview = reconcileLivePreview(
      livePreviewText,
      committedText,
      livePreviewSource,
      livePreviewEngine,
    )
    let maskedPreview: { prose: string; maskedIntelligentUi: boolean } | null =
      null
    if (activePreview) {
      maskedPreview =
        livePreviewSource === 'structured'
          ? { prose: activePreview, maskedIntelligentUi: false }
          : maskScrapedIntelligentUiPreview(activePreview, {
              engine: livePreviewEngine,
              source: livePreviewSource,
            })
    }
    let previewProse: string | null = maskedPreview?.prose || null
    let previewMasked = maskedPreview?.maskedIntelligentUi ?? false

    if (this.hydratedKey !== sessionKey) {
      this.seenIds.clear()
      this.activeCommitId = committedMessageId
      this.lastPreviewShown = previewProse ?? ''
      this.previewMaskedIntelligentUi = previewMasked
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
        previewMasked = false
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
        previewMasked = false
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
      (revalidationSettled ||
        previewProse ||
        previewMasked ||
        committedMessageId === null)
    ) {
      this.suppressNextCommit = false
      this.hiddenCommitId = null
    }

    this.previewMaskedIntelligentUi = previewMasked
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

    const thinkingStreaming =
      isStreamingPhase && !previewProse && !previewMasked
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
      previewMaskedIntelligentUi: this.previewMaskedIntelligentUi,
      previewThinking,
      committedVisibleText: this.committedPacer.currentText,
      isRevealingCommitted: !this.forceSnap && this.committedPacer.isAnimating,
      isAnimating: animating,
    }
  }
}
