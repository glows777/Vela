/**
 * Pure Projects inline token and structured card parser (`[[thread:<id>]]`,
 * `propose_threads_card`, and `p2p_approval_card`) shared across Desktop E1/E2
 * and iOS 26 F4 so no client ever writes duplicate regex parsers.
 *
 * Strictly Electron-free, DOM-free, and zero-throw.
 */

import type { MessageToolCall } from '../bridge-messages.ts'
import { findCodeSpanEnd } from '../streaming-markdown-split.ts'
import type {
  CanonicalDisplaySegment,
  CanonicalProjectInline,
  CanonicalProjectP2PApprovalStatus,
  CanonicalProjectP2PMode,
  CanonicalProjectProposalStatus,
  CanonicalProjectThreadProposalItem,
  CanonicalProjectThreadProposalItemStatus,
} from './types.ts'

const THREAD_PILL_TOKEN_RE =
  /\[\[thread:([A-Za-z0-9._:/-]{1,128})(?:\|([^\]\r\n]{1,120}))?\]\]/g

const SAFE_THREAD_ID_RE = /^[A-Za-z0-9._:/-]{1,128}$/
const THREAD_PILL_SENTINEL_PREFIX = 'vela-thread-pill:'
const BLOCK_STARTER_AFTER_PILL_RE = /^(?:[-*+]\s|\d+[.)]\s|#{1,6}\s|>\s)/
const BARE_BLOCK_PREFIX_BEFORE_PILL_RE =
  /(?:^|\n)[ \t]*(?:[-*+]|\d+[.)]|#{1,6}|>)$/
const TIGHT_BEFORE_PILL_RE = /[([（【「『“‘：/—]$/
const TIGHT_AFTER_PILL_RE = /^(?:[.,;:!?)\]）】」』”’，。；：！？、\s（])/
const CLOSING_EMPHASIS_AFTER_PILL_RE = /^(?:\*\*|__|~~|\*)/
const OPENING_EMPHASIS_BEFORE_PILL_RE = /(\*\*|__|~~|\*)$/

export type DecodedThreadPillSentinel = {
  readonly threadId: string
  readonly label?: string
  readonly status?: string
}

/** Encodes a host-projected `thread_pill` segment into an internal Markdown link sentinel. */
function encodeThreadPillSentinel(pill: {
  threadId: string
  label?: string
  status?: string
}): string | null {
  if (!SAFE_THREAD_ID_RE.test(pill.threadId)) return null
  const params = new URLSearchParams()
  const label = pill.label?.trim()
  const status = pill.status?.trim()
  if (label) params.set('label', label.slice(0, 120))
  if (status) params.set('status', status.slice(0, 32))
  const query = params.toString()
  return `${THREAD_PILL_SENTINEL_PREFIX}${encodeURIComponent(pill.threadId)}${query ? `?${query}` : ''}`
}

/** Decodes and validates an internal `vela-thread-pill:` Markdown link sentinel. */
export function decodeThreadPillSentinel(
  value: string | undefined,
): DecodedThreadPillSentinel | null {
  if (
    typeof value !== 'string' ||
    !value.startsWith(THREAD_PILL_SENTINEL_PREFIX)
  ) {
    return null
  }
  const rest = value.slice(THREAD_PILL_SENTINEL_PREFIX.length)
  const qIdx = rest.indexOf('?')
  const rawId = qIdx >= 0 ? rest.slice(0, qIdx) : rest
  const rawQuery = qIdx >= 0 ? rest.slice(qIdx + 1) : ''
  let threadId: string
  try {
    threadId = decodeURIComponent(rawId)
  } catch {
    return null
  }
  if (!SAFE_THREAD_ID_RE.test(threadId)) return null
  if (!rawQuery) return { threadId }
  const params = new URLSearchParams(rawQuery)
  const label = params.get('label')?.trim() || undefined
  const status = params.get('status')?.trim() || undefined
  return {
    threadId,
    ...(label ? { label: label.slice(0, 120) } : {}),
    ...(status ? { status: status.slice(0, 32) } : {}),
  }
}

export function isThreadPillSegment(
  seg: CanonicalDisplaySegment | undefined,
): seg is Extract<CanonicalDisplaySegment, { kind: 'project_inline' }> & {
  inline: Extract<CanonicalProjectInline, { kind: 'thread_pill' }>
} {
  return seg?.kind === 'project_inline' && seg.inline.kind === 'thread_pill'
}

function escapeMarkdownLinkText(text: string): string {
  return text.replace(/[\\[\]]/g, '\\$&').replace(/\r?\n/g, ' ')
}

function countEmphasisDelimiterOnLine(line: string, delim: string): number {
  const codeRanges = collectInlineCodeRanges(line)
  let count = 0
  let i = 0
  while (i <= line.length - delim.length) {
    if (line[i] === '\\') {
      i += 2
      continue
    }
    if (
      line.startsWith(delim, i) &&
      !overlapsAnyRange(i, i + delim.length, codeRanges)
    ) {
      // For single `*`, ignore `**` pairs so bold delimiters are not miscounted as italic.
      if (
        delim === '*' &&
        (line[i + 1] === '*' || (i > 0 && line[i - 1] === '*'))
      ) {
        i++
        continue
      }
      count++
      i += delim.length
      continue
    }
    i++
  }
  return count
}

function findUnclosedTrailingEmphasis(markdown: string): string | null {
  const nl = markdown.lastIndexOf('\n')
  const lastLine = nl < 0 ? markdown : markdown.slice(nl + 1)
  const match = OPENING_EMPHASIS_BEFORE_PILL_RE.exec(lastLine)
  if (!match?.[1]) return null
  const delim = match[1]
  return countEmphasisDelimiterOnLine(lastLine, delim) % 2 === 1 ? delim : null
}

/**
 * Reassembles a contiguous run of `prose` and `project_inline(thread_pill)` segments
 * into a single CommonMark string using internal `vela-thread-pill:` link sentinels so
 * inline pills flow natively inside bold text, bullet/numbered lists, blockquotes, and
 * GFM tables without raw stray `**` or forced block breaks.
 */
export function coalesceInlineThreadPillRun(
  segments: readonly (
    | Extract<CanonicalDisplaySegment, { kind: 'prose' }>
    | (Extract<CanonicalDisplaySegment, { kind: 'project_inline' }> & {
        inline: Extract<CanonicalProjectInline, { kind: 'thread_pill' }>
      })
  )[],
): string {
  const items: Array<
    { kind: 'prose'; text: string } | { kind: 'pill'; markdown: string }
  > = []

  for (const seg of segments) {
    if (seg.kind === 'prose') {
      items.push({ kind: 'prose', text: seg.markdown })
      continue
    }
    const sentinel = encodeThreadPillSentinel(seg.inline)
    const display = seg.inline.label?.trim() || seg.inline.threadId
    items.push({
      kind: 'pill',
      markdown: sentinel
        ? `[${escapeMarkdownLinkText(display)}](${sentinel})`
        : display,
    })
  }

  // Strip symmetric unmatched emphasis wrappers directly hugging a pill
  // (e.g. `**[[thread:...]]**`), which otherwise trip CommonMark flanking rules in CJK prose.
  for (let i = 0; i < items.length; i++) {
    const cur = items[i]!
    if (cur.kind !== 'pill') continue
    const prev = items[i - 1]
    const next = items[i + 1]
    if (prev?.kind !== 'prose' || next?.kind !== 'prose') continue
    const unclosed = findUnclosedTrailingEmphasis(prev.text)
    if (unclosed && next.text.startsWith(unclosed)) {
      prev.text = prev.text.slice(0, -unclosed.length).trimEnd()
      next.text = next.text.slice(unclosed.length).trimStart()
    }
  }

  let out = ''
  let prevKind: 'prose' | 'pill' | null = null
  for (const item of items) {
    if (item.kind === 'prose') {
      if (!item.text) continue
      if (prevKind === 'pill') {
        if (BLOCK_STARTER_AFTER_PILL_RE.test(item.text)) {
          out += `\n${item.text}`
        } else if (
          CLOSING_EMPHASIS_AFTER_PILL_RE.test(item.text) ||
          TIGHT_AFTER_PILL_RE.test(item.text)
        ) {
          out += item.text
        } else {
          out += ` ${item.text}`
        }
      } else if (prevKind === 'prose') {
        out += `\n\n${item.text}`
      } else {
        out += item.text
      }
      prevKind = 'prose'
      continue
    }

    if (prevKind === 'prose') {
      const unclosed = findUnclosedTrailingEmphasis(out)
      if (unclosed) {
        out += item.markdown
      } else if (BARE_BLOCK_PREFIX_BEFORE_PILL_RE.test(out)) {
        out += ` ${item.markdown}`
      } else if (TIGHT_BEFORE_PILL_RE.test(out) || /\s$/.test(out)) {
        out += item.markdown
      } else {
        out += ` ${item.markdown}`
      }
    } else if (prevKind === 'pill') {
      out += ` ${item.markdown}`
    } else {
      out += item.markdown
    }
    prevKind = 'pill'
  }

  return out
}

const PENDING_THREAD_PILL_TAIL_RE =
  /\[\[(?:t(?:h(?:r(?:e(?:a(?:d(?::[A-Za-z0-9._:/-]*(?:\|[^\]\r\n]*)?\]?)?)?)?)?)?)?)?$/

const PROPOSE_CARD_FENCE_LANGS = new Set([
  'vela-project-propose',
  'vela-propose-threads',
])

const P2P_CARD_FENCE_LANGS = new Set(['vela-project-p2p', 'vela-p2p-approval'])

const VALID_PROPOSAL_STATUSES = new Set<CanonicalProjectProposalStatus>([
  'pending',
  'started',
  'dismissed',
  'partial',
])

const VALID_ITEM_STATUSES = new Set<CanonicalProjectThreadProposalItemStatus>([
  'pending',
  'started',
  'dismissed',
])

const VALID_P2P_MODES = new Set<CanonicalProjectP2PMode>(['notify', 'ask'])

const VALID_P2P_STATUSES = new Set<CanonicalProjectP2PApprovalStatus>([
  'pending',
  'allowed_once',
  'always_allowed',
  'denied',
  'expired',
])

export type ProseOrThreadPillPiece =
  | { readonly kind: 'prose'; readonly text: string }
  | {
      readonly kind: 'thread_pill'
      readonly inline: Extract<CanonicalProjectInline, { kind: 'thread_pill' }>
    }

function isEscaped(text: string, idx: number): boolean {
  let count = 0
  for (let i = idx - 1; i >= 0 && text[i] === '\\'; i--) count++
  return (count & 1) === 1
}

/** Collects `[start, end)` ranges of closed inline backtick spans on a single line. */
function collectInlineCodeRanges(
  line: string,
): Array<readonly [number, number]> {
  if (!line.includes('`')) return []
  const ranges: Array<readonly [number, number]> = []
  let i = 0
  while (i < line.length) {
    if (line[i] === '\\') {
      i += 2
      continue
    }
    if (line[i] === '`') {
      const end = findCodeSpanEnd(line, i)
      if (end > 0) {
        ranges.push([i, end])
        i = end
        continue
      }
      while (i < line.length && line[i] === '`') i++
      continue
    }
    i++
  }
  return ranges
}

function overlapsAnyRange(
  start: number,
  end: number,
  ranges: readonly (readonly [number, number])[],
): boolean {
  for (const [rStart, rEnd] of ranges) {
    if (start < rEnd && end > rStart) return true
  }
  return false
}

/**
 * Holds back an incomplete trailing `[[thread:...` token at the very end of a
 * streaming prose chunk (outside inline code spans) so raw bracket syntax never flashes.
 */
export function holdbackPendingThreadPillTail(
  markdown: string,
  fencedLines?: ReadonlySet<number>,
): string {
  if (!markdown.includes('[')) return markdown
  const lastNl = markdown.lastIndexOf('\n')
  const lineIdx =
    lastNl < 0 ? 0 : markdown.slice(0, lastNl + 1).split('\n').length - 1
  if (fencedLines?.has(lineIdx)) return markdown

  const lastLine = lastNl < 0 ? markdown : markdown.slice(lastNl + 1)
  const match = PENDING_THREAD_PILL_TAIL_RE.exec(lastLine)
  if (!match) return markdown
  const localIdx = match.index
  if (isEscaped(lastLine, localIdx)) return markdown
  const codeRanges = collectInlineCodeRanges(lastLine)
  if (overlapsAnyRange(localIdx, lastLine.length, codeRanges)) return markdown
  const cutAt = (lastNl < 0 ? 0 : lastNl + 1) + localIdx
  return markdown.slice(0, cutAt)
}

/**
 * Splits a prose stretch around `[[thread:<id>]]` (or `[[thread:<id>|<label>]]`)
 * occurrences strictly outside container-nested code fences and inline backtick code spans.
 */
export function splitProseWithThreadPills(
  markdown: string,
  fencedLines?: ReadonlySet<number>,
): ProseOrThreadPillPiece[] {
  if (!markdown.includes('[[thread:')) {
    return markdown.trim() ? [{ kind: 'prose', text: markdown }] : []
  }

  const lines = markdown.split('\n')
  const pieces: ProseOrThreadPillPiece[] = []
  let proseBuf = ''

  const flushProse = () => {
    const trimmed = proseBuf.trim()
    proseBuf = ''
    if (trimmed) pieces.push({ kind: 'prose', text: trimmed })
  }

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx]!
    const lineSuffix = lineIdx < lines.length - 1 ? '\n' : ''

    if (fencedLines?.has(lineIdx) || !line.includes('[[thread:')) {
      proseBuf += line + lineSuffix
      continue
    }

    const codeRanges = collectInlineCodeRanges(line)
    THREAD_PILL_TOKEN_RE.lastIndex = 0
    let cursor = 0
    let matchedAnyOnLine = false
    let m = THREAD_PILL_TOKEN_RE.exec(line)
    while (m) {
      const start = m.index
      const end = start + m[0]!.length
      if (
        !isEscaped(line, start) &&
        !overlapsAnyRange(start, end, codeRanges)
      ) {
        matchedAnyOnLine = true
        if (start > cursor) {
          proseBuf += line.slice(cursor, start)
        }
        flushProse()
        const threadId = m[1]!
        const label = m[2]?.trim()
        pieces.push({
          kind: 'thread_pill',
          inline: {
            kind: 'thread_pill',
            threadId,
            ...(label ? { label } : {}),
            raw: m[0]!,
          },
        })
        cursor = end
      }
      m = THREAD_PILL_TOKEN_RE.exec(line)
    }

    if (!matchedAnyOnLine) {
      proseBuf += line + lineSuffix
    } else {
      const rest = line.slice(cursor)
      if (rest) proseBuf += rest
      if (lineSuffix && proseBuf) proseBuf += lineSuffix
    }
  }

  flushProse()
  return pieces
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

function parseProposalItem(
  raw: unknown,
  idx: number,
): CanonicalProjectThreadProposalItem | null {
  const rec = asRecord(raw)
  if (!rec) return null
  const title = nonEmptyString(rec.title)
  const prompt = nonEmptyString(rec.prompt)
  if (!title || !prompt) return null
  const itemId = nonEmptyString(rec.itemId ?? rec.id) ?? `item-${idx + 1}`
  const description = nonEmptyString(rec.description)
  const engine = nonEmptyString(rec.engine)
  const repoId = nonEmptyString(rec.repoId)
  const branch = nonEmptyString(rec.branch)
  const threadId = nonEmptyString(rec.threadId)
  const rawStatus = nonEmptyString(rec.status)
  const status =
    rawStatus &&
    VALID_ITEM_STATUSES.has(
      rawStatus as CanonicalProjectThreadProposalItemStatus,
    )
      ? (rawStatus as CanonicalProjectThreadProposalItemStatus)
      : undefined
  return {
    itemId,
    title,
    ...(description ? { description } : {}),
    prompt,
    ...(engine ? { engine } : {}),
    ...(repoId ? { repoId } : {}),
    ...(branch ? { branch } : {}),
    ...(status ? { status } : {}),
    ...(threadId ? { threadId } : {}),
  }
}

function parseProposeThreadsPayload(
  rec: Record<string, unknown>,
): Extract<CanonicalProjectInline, { kind: 'propose_threads_card' }> | null {
  const proposalId = nonEmptyString(rec.proposalId ?? rec.id)
  const rawItems = Array.isArray(rec.items)
    ? rec.items
    : Array.isArray(rec.proposals)
      ? rec.proposals
      : null
  if (!proposalId || !rawItems || rawItems.length === 0) return null
  const items: CanonicalProjectThreadProposalItem[] = []
  for (let i = 0; i < rawItems.length; i++) {
    const parsed = parseProposalItem(rawItems[i], i)
    if (parsed) items.push(parsed)
  }
  if (items.length === 0) return null
  const projectSlug = nonEmptyString(rec.projectSlug ?? rec.project)
  const title = nonEmptyString(rec.title)
  const rawStatus = nonEmptyString(rec.status)
  const status =
    rawStatus &&
    VALID_PROPOSAL_STATUSES.has(rawStatus as CanonicalProjectProposalStatus)
      ? (rawStatus as CanonicalProjectProposalStatus)
      : undefined
  return {
    kind: 'propose_threads_card',
    proposalId,
    ...(projectSlug ? { projectSlug } : {}),
    ...(title ? { title } : {}),
    ...(status ? { status } : {}),
    items,
  }
}

function parseP2PApprovalPayload(
  rec: Record<string, unknown>,
): Extract<CanonicalProjectInline, { kind: 'p2p_approval_card' }> | null {
  const requestId = nonEmptyString(rec.requestId ?? rec.id)
  const fromProject = nonEmptyString(rec.fromProject ?? rec.from)
  const toProject = nonEmptyString(rec.toProject ?? rec.to)
  const messageBody = nonEmptyString(rec.messageBody ?? rec.message ?? rec.body)
  if (!requestId || !fromProject || !toProject || !messageBody) return null
  const rawMode = nonEmptyString(rec.mode)
  const mode: CanonicalProjectP2PMode =
    rawMode && VALID_P2P_MODES.has(rawMode as CanonicalProjectP2PMode)
      ? (rawMode as CanonicalProjectP2PMode)
      : 'notify'
  const correlationId = nonEmptyString(rec.correlationId)
  const hop =
    typeof rec.hop === 'number' && Number.isInteger(rec.hop) && rec.hop >= 0
      ? rec.hop
      : undefined
  const rawStatus = nonEmptyString(rec.status)
  const status =
    rawStatus &&
    VALID_P2P_STATUSES.has(rawStatus as CanonicalProjectP2PApprovalStatus)
      ? (rawStatus as CanonicalProjectP2PApprovalStatus)
      : undefined
  return {
    kind: 'p2p_approval_card',
    requestId,
    fromProject,
    toProject,
    mode,
    messageBody,
    ...(correlationId ? { correlationId } : {}),
    ...(hop !== undefined ? { hop } : {}),
    ...(status ? { status } : {}),
  }
}

export function isProjectCardFenceLanguage(lang: string): boolean {
  const lower = lang.trim().toLowerCase()
  return PROPOSE_CARD_FENCE_LANGS.has(lower) || P2P_CARD_FENCE_LANGS.has(lower)
}

/** Parses a fenced `vela-project-propose` or `vela-project-p2p` JSON envelope without throwing. */
export function parseProjectCardFence(
  lang: string,
  body: string,
): CanonicalProjectInline | null {
  const lower = lang.trim().toLowerCase()
  if (!isProjectCardFenceLanguage(lower)) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return null
  }
  const rec = asRecord(parsed)
  if (!rec) return null
  if (PROPOSE_CARD_FENCE_LANGS.has(lower)) {
    return parseProposeThreadsPayload(rec)
  }
  return parseP2PApprovalPayload(rec)
}

function parseProjectCardJsonRecord(
  rec: Record<string, unknown>,
): CanonicalProjectInline | null {
  if (rec.kind === 'propose_threads_card') {
    return parseProposeThreadsPayload(rec)
  }
  if (rec.kind === 'p2p_approval_card') {
    return parseP2PApprovalPayload(rec)
  }
  return null
}

/**
 * Extracts validated `propose_threads_card` and `p2p_approval_card` envelopes
 * emitted in successful tool JSON outputs (e.g. `vela project propose --json` or
 * `vela project message --json`).
 */
export function extractProjectCardsFromTools(
  tools: readonly MessageToolCall[],
  seenKeys: Set<string>,
): CanonicalProjectInline[] {
  const cards: CanonicalProjectInline[] = []
  for (const tool of tools) {
    if (tool.status === 'error' || tool.isError) continue
    if (typeof tool.output !== 'string') continue
    const trimmed = tool.output.trim()
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) continue
    if (
      !trimmed.includes('propose_threads_card') &&
      !trimmed.includes('p2p_approval_card')
    ) {
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue
    }
    const rec = asRecord(parsed)
    if (!rec) continue
    const card = parseProjectCardJsonRecord(rec)
    if (!card) continue
    const dedupeKey =
      card.kind === 'propose_threads_card'
        ? `proj:propose:${card.proposalId}`
        : card.kind === 'p2p_approval_card'
          ? `proj:p2p:${card.requestId}`
          : ''
    if (dedupeKey && seenKeys.has(dedupeKey)) continue
    if (dedupeKey) seenKeys.add(dedupeKey)
    cards.push(card)
  }
  return cards
}
