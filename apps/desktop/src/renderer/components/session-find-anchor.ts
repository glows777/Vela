/**
 * Pure text-matching, anchored match resolution & bounded backward-paging
 * helpers for `SessionFindBar`.
 *
 * When `⌘K -> In Agent Chats` opens a transcript to a matched hit, the hit's
 * anchor (`messageId` / `byteOffset` / `excerpt`) may live in an earlier
 * unloaded page. These pure helpers resolve the exact anchored match in loaded
 * DOM nodes and enforce strict cancel/timeout/page-count bounds on `loadEarlier`.
 */

import type { HerdrTranscriptSearchAnchor } from '../../shared/herdr.ts'

export const FIND_MAX_MATCHES = 2000
const FIND_BOTTOM_THRESHOLD_PX = 160
export const FIND_AUTO_PAGE_TIMEOUT_MS = 8_000
export const FIND_AUTO_PAGE_MAX_PAGES = 20
export const FIND_AUTO_PAGE_MAX_STALLS = 2

export type TextMatchSpan = { start: number; end: number }

export type FindMatchAnchor = {
  readingId: string | null
  occurrenceInReading: number
  mergedReadingIds?: readonly string[]
  hostText?: string | null
}

/** True when the scroll viewport is positioned near the bottom of the transcript. */
export function isNearBottomForFind(
  scrollTop: number,
  clientHeight: number,
  scrollHeight: number,
  thresholdPx = FIND_BOTTOM_THRESHOLD_PX,
): boolean {
  if (scrollHeight <= clientHeight) return true
  return scrollHeight - clientHeight - scrollTop <= thresholdPx
}

/** Picks the starting match index: bottom-most (`total - 1`) when near bottom, else top (`0`). */
export function resolveInitialFindIndex(
  total: number,
  nearBottom: boolean,
): number {
  if (total <= 0) return 0
  return nearBottom ? total - 1 : 0
}

/** Resolves the preserved active index across streaming/DOM updates using its `(readingId, occurrence)` anchor. */
export function resolvePreservedFindIndex(
  anchors: readonly FindMatchAnchor[],
  previousAnchor: FindMatchAnchor | null,
  fallbackIndex: number,
): number {
  if (anchors.length === 0) return 0
  if (previousAnchor && previousAnchor.readingId !== null) {
    const matched = anchors.findIndex(
      (anchor) =>
        anchor.readingId === previousAnchor.readingId &&
        anchor.occurrenceInReading === previousAnchor.occurrenceInReading,
    )
    if (matched >= 0) return matched
  }
  return Math.max(0, Math.min(fallbackIndex, anchors.length - 1))
}

function foldForFind(text: string): {
  folded: string
  starts: number[]
  ends: number[]
} {
  let folded = ''
  const starts: number[] = []
  const ends: number[] = []
  let sourceOffset = 0
  let prevPlainI = false
  for (const codePoint of text) {
    const nextOffset = sourceOffset + codePoint.length
    if (prevPlainI && codePoint === '\u0307') {
      ends[ends.length - 1] = nextOffset
      prevPlainI = false
      sourceOffset = nextOffset
      continue
    }
    prevPlainI = codePoint === 'i' || codePoint === 'I'
    // İ (U+0130) lowercases to i + U+0307 in JS; fold it to plain i so lowercase queries match it.
    const piece = codePoint === '\u0130' ? 'i' : codePoint.toLowerCase()
    for (let i = 0; i < piece.length; i++) {
      starts.push(sourceOffset)
      ends.push(nextOffset)
    }
    folded += piece
    sourceOffset = nextOffset
  }
  return { folded, starts, ends }
}

/**
 * Returns every non-overlapping case-insensitive match of `needle` inside `haystack`
 * as original UTF-16 spans.
 */
export function findTextMatches(
  haystack: string,
  needle: string,
): TextMatchSpan[] {
  if (!needle) return []
  const { folded: lower, starts, ends } = foldForFind(haystack)
  const target = foldForFind(needle).folded
  const spans: TextMatchSpan[] = []
  let from = 0
  while (from <= lower.length - target.length) {
    const at = lower.indexOf(target, from)
    if (at < 0) break
    spans.push({
      start: starts[at]!,
      end: ends[at + target.length - 1]!,
    })
    from = at + target.length
    if (spans.length >= FIND_MAX_MATCHES) break
  }
  return spans
}

export type AnchoredMatchCandidate = {
  readingId: string | null
  mergedReadingIds?: readonly string[]
  hostText?: string | null
}

const COMBINING_MARKS_RE = /[\u0300-\u036f]+/g

function normalizeForAnchor(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(COMBINING_MARKS_RE, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

export function parseMergedReadingIds(
  raw: string | null | undefined,
): readonly string[] | undefined {
  if (!raw) return undefined
  if (raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw) as unknown
      if (Array.isArray(parsed)) {
        const ids = parsed.filter(
          (entry): entry is string => typeof entry === 'string' && entry !== '',
        )
        return ids.length > 0 ? ids : undefined
      }
    } catch {
      return undefined
    }
  }
  const ids = raw.split(/\s+/).filter(Boolean)
  return ids.length > 0 ? ids : undefined
}

function matchesAnchorId(
  candidate: AnchoredMatchCandidate,
  targetId: string,
): boolean {
  const suffix = `:${targetId}`
  if (
    candidate.readingId === targetId ||
    candidate.readingId?.endsWith(suffix)
  ) {
    return true
  }
  if (!candidate.mergedReadingIds) return false
  return candidate.mergedReadingIds.some(
    (id) => id === targetId || id.endsWith(suffix),
  )
}

export function hasUsableFindAnchor(
  anchor: HerdrTranscriptSearchAnchor | null | undefined,
): anchor is HerdrTranscriptSearchAnchor {
  return Boolean(anchor?.messageId?.trim() || anchor?.excerpt?.trim())
}

/**
 * Resolves the match index corresponding to `targetAnchor` inside the currently
 * loaded transcript DOM. Returns `-1` when an explicit anchor is provided and
 * none of the currently loaded matches satisfy it (signaling backward paging
 * should keep searching earlier pages rather than jumping to a tail decoy).
 */
export function resolveAnchoredFindMatchIndex(
  candidates: readonly AnchoredMatchCandidate[],
  targetAnchor: HerdrTranscriptSearchAnchor | null | undefined,
): number {
  if (!hasUsableFindAnchor(targetAnchor) || candidates.length === 0) return -1
  const targetId = targetAnchor.messageId?.trim() || ''
  const targetExcerpt = targetAnchor.excerpt?.trim()
    ? normalizeForAnchor(targetAnchor.excerpt)
    : ''

  if (targetId) {
    let fallbackIdIdx = -1
    for (let i = candidates.length - 1; i >= 0; i--) {
      const candidate = candidates[i]!
      if (!matchesAnchorId(candidate, targetId)) continue
      if (fallbackIdIdx < 0) fallbackIdIdx = i
      if (
        targetExcerpt &&
        candidate.hostText &&
        normalizeForAnchor(candidate.hostText).includes(targetExcerpt)
      ) {
        return i
      }
    }
    if (fallbackIdIdx >= 0) return fallbackIdIdx
  }

  if (targetExcerpt) {
    for (let i = candidates.length - 1; i >= 0; i--) {
      const hostText = candidates[i]?.hostText
      if (hostText && normalizeForAnchor(hostText).includes(targetExcerpt)) {
        return i
      }
    }
  }

  return -1
}

export type AutoPageContinuationInput = {
  active: boolean
  open: boolean
  loadingInitial?: boolean
  hasEarlier: boolean
  loadingEarlier: boolean
  hasLoadEarlier: boolean
  matchCount: number
  anchoredIndex: number
  hasAnchor: boolean
  pagesLoaded: number
  stalls: number
  elapsedMs: number
  maxPages?: number
  maxStalls?: number
  timeoutMs?: number
}

/**
 * Decides whether `SessionFindBar` should request another `loadEarlier` page
 * for an external search jump (`⌘K -> In Agent Chats`) or stop/settle.
 */
export function evaluateFindAutoPage(
  input: AutoPageContinuationInput,
): 'load' | 'wait' | 'found' | 'stop' {
  if (!input.active || !input.open) return 'stop'
  const found = input.hasAnchor
    ? input.anchoredIndex >= 0
    : input.matchCount > 0
  if (found) return 'found'
  const maxPages = input.maxPages ?? FIND_AUTO_PAGE_MAX_PAGES
  const maxStalls = input.maxStalls ?? FIND_AUTO_PAGE_MAX_STALLS
  const timeoutMs = input.timeoutMs ?? FIND_AUTO_PAGE_TIMEOUT_MS
  if (
    input.pagesLoaded >= maxPages ||
    input.stalls >= maxStalls ||
    input.elapsedMs >= timeoutMs
  ) {
    return 'stop'
  }
  if (input.loadingInitial) return 'wait'
  if (!input.hasEarlier || !input.hasLoadEarlier) return 'stop'
  return input.loadingEarlier ? 'wait' : 'load'
}
