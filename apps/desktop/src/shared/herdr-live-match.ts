/**
 * Shared pure Layer 1 / Layer 2 text-matching, Markdown-aware prefix handoff, and
 * grapheme/link-safe reveal boundary helpers.
 * Zero `node:*`, `electron`, or `bun:*` imports so both `main/` and `renderer/` share one source of truth.
 */

export const LIVE_PREVIEW_MAX_BYTES = 16 * 1024

const WIDE_RANGES: readonly [number, number][] = [
  [0x1100, 0x115f],
  [0x2329, 0x232a],
  [0x2e80, 0x303e],
  [0x3040, 0xa4cf],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe10, 0xfe19],
  [0xfe30, 0xfe6f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  [0x1f300, 0x1faff],
  [0x20000, 0x3fffd],
]
const utf8Encoder = new TextEncoder()

/** Pure-JS terminal column width (East-Asian fullwidth + emoji = 2, combining/control = 0). */
export function visualWidth(text: string): number {
  let width = 0
  for (const ch of text) {
    const cp = ch.codePointAt(0)!
    if (
      cp <= 0x1f ||
      (cp >= 0x7f && cp <= 0x9f) ||
      (cp >= 0x0300 && cp <= 0x036f) ||
      cp === 0x200d ||
      (cp >= 0xfe00 && cp <= 0xfe0f)
    )
      continue
    width += WIDE_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi) ? 2 : 1
  }
  return width
}

/** Truncates `text` to at most `maxBytes` UTF-8 bytes without splitting multi-byte chars/surrogates. */
export function truncatePreviewUtf8(
  text: string,
  maxBytes = LIVE_PREVIEW_MAX_BYTES,
): string {
  if (maxBytes <= 0 || !text) return ''
  if (text.length * 3 <= maxBytes) return text
  const { read } = utf8Encoder.encodeInto(text, new Uint8Array(maxBytes))
  return read === text.length ? text : text.slice(0, read)
}

/** Slices the trailing `maxUnits` UTF-16 code units without starting on a lone low surrogate. */
export function sliceTailSafe(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text
  let start = text.length - maxUnits
  const code = text.charCodeAt(start)
  if (code >= 0xdc00 && code <= 0xdfff) start++
  return text.slice(start)
}

/** Returns the first or last full Unicode scalar value of `text` (surrogate-pair safe). */
export function edgeChar(text: string, atEnd: boolean): string {
  if (!text) return ''
  if (!atEnd) return String.fromCodePoint(text.codePointAt(0)!)
  const lo = text.charCodeAt(text.length - 1)
  if (lo >= 0xdc00 && lo <= 0xdfff && text.length >= 2) {
    const hi = text.charCodeAt(text.length - 2)
    if (hi >= 0xd800 && hi <= 0xdbff) return text.slice(-2)
  }
  return text.slice(-1)
}

const MAX_INLINE_LINK_LOOKAHEAD = 240
const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})([^\r\n]*)$/
const FENCE_CLOSE_RE = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/
const MD_LINK_RE = /\[([^\]]+)\]\([^)\s\n]+\)/g
const ALNUM_CHAR_RE = /[\p{L}\p{N}]/u
const NON_ALNUM_RE = /[^\p{L}\p{N}]/gu
const INLINE_CLOSER_RE = /[*_`~)\]]/

type Span = readonly [start: number, end: number]

function codePointAtOffset(
  text: string,
  offset: number,
): { cp: number; len: number } {
  const cp = text.codePointAt(offset)!
  return { cp, len: cp > 0xffff ? 2 : 1 }
}

function countPrecedingRegionalIndicators(text: string, idx: number): number {
  let count = 0
  let pos = idx
  while (pos >= 2) {
    const lo = text.charCodeAt(pos - 1)
    const hi = text.charCodeAt(pos - 2)
    if (hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff) {
      const cp = ((hi - 0xd800) << 10) + (lo - 0xdc00) + 0x10000
      if (cp >= 0x1f1e6 && cp <= 0x1f1ff) {
        count++
        pos -= 2
        continue
      }
    }
    break
  }
  return count
}

/** Clamps `targetIndex` onto a grapheme/surrogate/flag/skin-tone/inline-link-safe boundary in `text`. */
export function safeRevealBoundary(text: string, targetIndex: number): number {
  let idx = Math.max(0, Math.min(text.length, Math.floor(targetIndex)))
  if (idx === 0 || idx >= text.length) return idx

  const prev = text.charCodeAt(idx - 1)
  if (prev >= 0xd800 && prev <= 0xdbff) idx = Math.min(text.length, idx + 1)

  // Keep Regional Indicator flag pairs (e.g. 🇺🇸) intact.
  if (idx < text.length) {
    const next = codePointAtOffset(text, idx)
    if (
      next.cp >= 0x1f1e6 &&
      next.cp <= 0x1f1ff &&
      countPrecedingRegionalIndicators(text, idx) % 2 === 1
    ) {
      idx = Math.min(text.length, idx + next.len)
    }
  }

  while (idx < text.length) {
    const { cp, len } = codePointAtOffset(text, idx)
    if (
      (cp >= 0x0300 && cp <= 0x036f) ||
      (cp >= 0xfe00 && cp <= 0xfe0f) ||
      (cp >= 0x1f3fb && cp <= 0x1f3ff)
    ) {
      idx += len
      continue
    }
    if (cp === 0x200d) {
      idx += len
      if (idx < text.length) idx += codePointAtOffset(text, idx).len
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

function findMarkdownSkipSpans(md: string): {
  fenceSpans: Span[]
  linkUrlSpans: Span[]
} {
  const fenceSpans: Span[] = []
  const linkUrlSpans: Span[] = []
  let fence: { char: '`' | '~'; len: number } | null = null
  let pos = 0

  while (pos <= md.length) {
    const nl = md.indexOf('\n', pos)
    const lineEnd = nl < 0 ? md.length : nl
    const contentEnd =
      lineEnd > pos && md[lineEnd - 1] === '\r' ? lineEnd - 1 : lineEnd
    const line = md.slice(pos, contentEnd)

    if (fence) {
      const close = FENCE_CLOSE_RE.exec(line)
      if (
        close &&
        close[1]![0] === fence.char &&
        close[1]!.length >= fence.len
      ) {
        fenceSpans.push([pos, lineEnd])
        fence = null
      }
    } else {
      const open = FENCE_OPEN_RE.exec(line)
      if (open && (open[1]![0] !== '`' || !(open[2] ?? '').includes('`'))) {
        fence = { char: open[1]![0] as '`' | '~', len: open[1]!.length }
        fenceSpans.push([pos, lineEnd])
      } else {
        for (let i = pos; i < contentEnd; ) {
          const openUrl = md.indexOf('](', i)
          if (openUrl < 0 || openUrl >= contentEnd) break
          const close = md.indexOf(')', openUrl + 2)
          if (
            close > openUrl + 2 &&
            close < contentEnd &&
            md.lastIndexOf('[', openUrl - 1) >= pos &&
            !/[\s\n]/.test(md.slice(openUrl + 2, close))
          ) {
            linkUrlSpans.push([openUrl + 2, close])
            i = close + 1
          } else {
            i = openUrl + 2
          }
        }
      }
    }
    if (nl < 0) break
    pos = nl + 1
  }
  return { fenceSpans, linkUrlSpans }
}

function collectAlnumSkipping(md: string, skipSpans: readonly Span[]) {
  const sorted = [...skipSpans].sort((a, b) => a[0] - b[0])
  const chars: string[] = []
  const ends: number[] = []
  let s = 0
  let offset = 0
  for (const ch of md) {
    const nextOffset = offset + ch.length
    while (s < sorted.length && offset >= sorted[s]![1]) s++
    const skipped = s < sorted.length && offset >= sorted[s]![0]
    if (!skipped) {
      for (const c of ch.normalize('NFKC').toLowerCase()) {
        if (!ALNUM_CHAR_RE.test(c)) continue
        chars.push(c)
        ends.push(nextOffset)
      }
    }
    offset = nextOffset
  }
  return { chars, ends }
}

function alignAlnumPrefix(
  rev: readonly string[],
  md: readonly string[],
  ends: readonly number[],
  committedMarkdown: string,
): number {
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

  while (lastOffset < committedMarkdown.length) {
    if (committedMarkdown.startsWith('](', lastOffset)) {
      const close = committedMarkdown.indexOf(')', lastOffset + 2)
      if (
        close > lastOffset + 2 &&
        close - lastOffset <= MAX_INLINE_LINK_LOOKAHEAD &&
        !/[\s\n]/.test(committedMarkdown.slice(lastOffset + 2, close))
      ) {
        lastOffset = close + 1
        continue
      }
    }
    if (INLINE_CLOSER_RE.test(committedMarkdown[lastOffset]!)) {
      lastOffset++
      continue
    }
    break
  }
  return safeRevealBoundary(committedMarkdown, lastOffset)
}

/**
 * Maps an already-revealed plain Layer 1 prefix onto its equivalent UTF-16 offset inside
 * newly committed raw Markdown (handling fenced code info strings and inline link URLs).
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
  const { fenceSpans, linkUrlSpans } = findMarkdownSkipSpans(committedMarkdown)
  const primary = collectAlnumSkipping(committedMarkdown, [
    ...fenceSpans,
    ...linkUrlSpans,
  ])
  const hit = alignAlnumPrefix(
    rev,
    primary.chars,
    primary.ends,
    committedMarkdown,
  )
  if (hit > 0 || linkUrlSpans.length === 0) return hit

  // Fallback for TUIs (e.g. Codex) that print bare link destinations verbatim beside the label.
  const withUrls = collectAlnumSkipping(committedMarkdown, fenceSpans)
  return alignAlnumPrefix(rev, withUrls.chars, withUrls.ends, committedMarkdown)
}

const collapseWs = (s: string) => s.replace(/\s+/g, ' ').trim()

function stripFences(text: string): string {
  const { fenceSpans } = findMarkdownSkipSpans(text)
  if (fenceSpans.length === 0) return text
  let out = ''
  let pos = 0
  for (const [start, end] of fenceSpans) {
    if (start > pos) out += text.slice(pos, start)
    pos = end
  }
  if (pos < text.length) out += text.slice(pos)
  return out
}

const toAlnum = (s: string) =>
  s.normalize('NFKC').toLowerCase().replace(NON_ALNUM_RE, '')

/** Markdown-stripped alphanumeric forms of `text` (link labels only, and with link URLs). */
export function markdownAlnumForms(text: string): {
  stripped: string
  withUrls: string
} {
  const noFences = stripFences(text)
  return {
    stripped: toAlnum(noFences.replace(MD_LINK_RE, '$1')),
    withUrls: toAlnum(noFences),
  }
}

/**
 * Returns true once committed JSONL assistant text has caught up to (or surpassed) the Layer 1
 * plain-text preview, accounting for TUI wrap, fenced code info strings, and Markdown link targets.
 */
export function previewMatchesCommittedMessage(
  previewText: string,
  lastAssistantText: string | null | undefined,
): boolean {
  if (!previewText || !lastAssistantText) return false
  const wsP = collapseWs(previewText.normalize('NFKC'))
  const wsC = collapseWs(lastAssistantText.normalize('NFKC'))
  if (!wsP || !wsC) return false
  if (wsC === wsP) return true
  const next = wsC[wsP.length]
  if (
    wsC.startsWith(wsP) &&
    !(next && /[A-Za-z0-9_]$/.test(wsP) && /[A-Za-z0-9_]/.test(next))
  ) {
    return true
  }
  const p = markdownAlnumForms(previewText)
  const c = markdownAlnumForms(lastAssistantText)
  const matches = (a: string, b: string) =>
    Boolean(a && b) &&
    (b === a ||
      (a.length >= 6 && b.startsWith(a)) ||
      (a.length >= 24 && b.includes(a)))
  return matches(p.stripped, c.stripped) || matches(p.withUrls, c.withUrls)
}
