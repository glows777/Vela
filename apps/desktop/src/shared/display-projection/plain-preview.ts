/**
 * Single-point user turn normalization (`displayText` + `plainSummary`) and
 * compact single-line `plainPreview` derivation from projected
 * `CanonicalDisplaySegment[]` for HUD, sidebar previews, and search.
 *
 * Strictly Electron-free, DOM-free, and Node-free.
 */

import { stripPlainMark } from '../herdr-plain-prompt.ts'
import { extractMdxFallbackMarkdown } from '../intelligent-ui/mdx-scanner.ts'
import {
  stripTruncatedTrailerPrefix,
  stripUiTurnContract,
} from '../intelligent-ui/ui-turn-contract.ts'
import type { ProjectPendingMainUpdate } from '../projects.ts'
import type {
  CanonicalDisplaySegment,
  UserTurnNormalizationResult,
} from './types.ts'

export const DEFAULT_PLAIN_PREVIEW_MAX_CHARS = 320

const PROJECT_UPDATES_TRAILER_PREFIX =
  '[Vela project updates since your last turn:'
const PROJECT_UPDATES_TRAILER_SENTINEL = '[Vela project updates'
const PROJECT_UPDATES_TRAILER_SUFFIX =
  'Use `vela project read <threadId>` only if you need full details.]'

function collapseSingleLine(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim()
}

/**
 * Formats the hidden per-turn piggyback delta trailer appended to user messages
 * sent to a Project Main Coordinator (0 Prompt Cache prefix drift).
 */
export function formatProjectUpdatesTrailer(
  entries: readonly Pick<
    ProjectPendingMainUpdate,
    'threadId' | 'threadTitle' | 'status' | 'summary'
  >[],
): string {
  if (entries.length === 0) return ''
  const lines: string[] = [PROJECT_UPDATES_TRAILER_PREFIX]
  for (const entry of entries) {
    const title = collapseSingleLine(entry.threadTitle) || entry.threadId
    const summary = collapseSingleLine(entry.summary)
    const detail = summary ? `${entry.status}: ${summary}` : entry.status
    lines.push(`- [[thread:${entry.threadId}]] ${title} — ${detail}`)
  }
  lines.push(PROJECT_UPDATES_TRAILER_SUFFIX)
  return lines.join('\n')
}

/** True when `text` already carries a piggyback project updates trailer. */
export function hasProjectUpdatesTrailer(text: string): boolean {
  return text.includes(PROJECT_UPDATES_TRAILER_PREFIX)
}

function findPrecedingSeparatorStart(text: string, blockStart: number): number {
  let cut = blockStart
  if (cut === 0) return 0
  let lineBreaks = 0
  while (cut > 0 && lineBreaks < 2) {
    if (text[cut - 1] === '\n') {
      cut -= 1
      if (cut > 0 && text[cut - 1] === '\r') cut -= 1
      lineBreaks += 1
    } else if (text[cut - 1] === '\r') {
      cut -= 1
      lineBreaks += 1
    } else {
      break
    }
  }
  if (lineBreaks > 0) return cut
  while (cut > 0 && (text[cut - 1] === ' ' || text[cut - 1] === '\t')) {
    cut -= 1
  }
  return cut
}

/**
 * Strips the hidden piggyback `[Vela project updates since your last turn: ...]`
 * trailer from a user message, session title, or bounded SQLite/search preview
 * while preserving the user's request, reply quotes, and any trailing attachments.
 */
export function stripProjectUpdatesTrailer(text: string): string {
  if (!text.includes(PROJECT_UPDATES_TRAILER_SENTINEL)) return text
  let cleaned = text
  let searchFrom = 0
  while (searchFrom < cleaned.length) {
    const startIdx = cleaned.indexOf(PROJECT_UPDATES_TRAILER_PREFIX, searchFrom)
    if (startIdx < 0) break
    if (startIdx > 0 && !/[\s\r\n]/.test(cleaned[startIdx - 1]!)) {
      searchFrom = startIdx + PROJECT_UPDATES_TRAILER_PREFIX.length
      continue
    }
    const cutStart = findPrecedingSeparatorStart(cleaned, startIdx)
    const suffixIdx = cleaned.indexOf(
      PROJECT_UPDATES_TRAILER_SUFFIX,
      startIdx + PROJECT_UPDATES_TRAILER_PREFIX.length,
    )
    if (suffixIdx >= 0) {
      const cutEnd = suffixIdx + PROJECT_UPDATES_TRAILER_SUFFIX.length
      cleaned = `${cleaned.slice(0, cutStart)}${cleaned.slice(cutEnd)}`
      searchFrom = cutStart
    } else {
      cleaned = cleaned.slice(0, cutStart)
      break
    }
  }

  // Handle bounded previews (e.g. 180-char SQLite slices or 78-char search excerpts) truncated mid-prefix.
  cleaned = stripTruncatedTrailerPrefix(
    cleaned,
    PROJECT_UPDATES_TRAILER_SENTINEL,
    PROJECT_UPDATES_TRAILER_PREFIX,
  )
  return cleaned === text ? text : cleaned.trim()
}

/** Truncates plain text cleanly by Unicode code points with a trailing ellipsis. */
export function truncatePlainText(
  text: string,
  maxChars = DEFAULT_PLAIN_PREVIEW_MAX_CHARS,
): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (!collapsed) return ''
  const chars = Array.from(collapsed)
  if (chars.length <= maxChars) return collapsed
  return `${chars
    .slice(0, Math.max(1, maxChars - 1))
    .join('')
    .trimEnd()}…`
}

/** Strips Markdown syntax and CommonMark escapes into compact plain text. */
export function stripMarkdownToPlain(raw: string, maxChars = 0): string {
  if (!raw) return ''
  const bounded =
    maxChars > 0
      ? raw.slice(0, Math.max(4_096, maxChars * 16))
      : raw.slice(0, 16_384)
  let text = bounded.replace(/\r\n?/g, '\n')
  text = text.replace(/^[ \t]*```[^\n]*$/gm, ' ')
  text = text.replace(/^[ \t]*~~~[^\n]*$/gm, ' ')
  text = text.replace(
    /<\/[A-Za-z][A-Za-z0-9-]*\s*>|(?<![\w$])<[A-Za-z][A-Za-z0-9-]*(?:\s[^>]*)?\/?>/g,
    ' ',
  )
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  text = text.replace(/^[ \t]*([-*_])\1{2,}[ \t]*$/gm, ' ')
  text = text.replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '')
  text = text.replace(/^[ \t]{0,3}(?:>[ \t]?)+/gm, '')
  text = text.replace(/^[ \t]*(?:[-*+]|\d+\.)[ \t]+/gm, '')
  text = text.replace(/`([^`]+)`/g, '$1')
  text = text.replace(/\*\*([^*]+)\*\*/g, '$1')
  text = text.replace(/~~([^~]+)~~/g, '$1')
  text = text.replace(/(^|[^\w])__([^_]+)__(?=$|[^\w])/g, '$1$2')
  text = text.replace(/\*([^*\n]+)\*/g, '$1')
  text = text.replace(/(^|[^\w])_([^_\n]+)_(?=$|[^\w])/g, '$1$2')
  // Unescape CommonMark backslash-escaped ASCII punctuation (including currency `\$`).
  text = text.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, '$1')
  const collapsed = text.replace(/\s+/g, ' ').trim()
  return maxChars > 0 ? truncatePlainText(collapsed, maxChars) : collapsed
}

/**
 * Single-point user turn normalization: keeps full `wireText` intact for engines
 * (0 Prompt Cache drift) while computing clean `displayText` (via
 * `stripProjectUpdatesTrailer` + `stripUiTurnContract`) and bounded `plainSummary`.
 */
export function normalizeUserTurnDisplay(
  wireText: string,
  maxSummaryChars = DEFAULT_PLAIN_PREVIEW_MAX_CHARS,
): UserTurnNormalizationResult {
  const displayText = stripPlainMark(
    stripUiTurnContract(stripProjectUpdatesTrailer(wireText)),
  )
  const plainSummary = truncatePlainText(
    stripMarkdownToPlain(displayText, maxSummaryChars),
    maxSummaryChars,
  )
  return { wireText, displayText, plainSummary }
}

/** Derives a clean compact single-line preview from projected `CanonicalDisplaySegment[]`. */
export function buildPlainPreviewFromSegments(
  segments: readonly CanonicalDisplaySegment[],
  maxChars = DEFAULT_PLAIN_PREVIEW_MAX_CHARS,
): string {
  if (segments.length === 0) return ''

  const primaryParts: string[] = []
  const fallbackParts: string[] = []

  for (const seg of segments) {
    switch (seg.kind) {
      case 'prose': {
        const plain = stripMarkdownToPlain(seg.markdown, maxChars)
        if (plain) primaryParts.push(plain)
        break
      }
      case 'mdx': {
        const fallbackMd =
          seg.mode === 'mdx'
            ? extractMdxFallbackMarkdown(seg.source, !seg.isClosed)
            : ''
        const plain = stripMarkdownToPlain(fallbackMd, maxChars)
        if (plain) primaryParts.push(plain)
        else fallbackParts.push('Interactive View')
        break
      }
      case 'project_inline': {
        const { inline } = seg
        if (inline.kind === 'thread_pill') {
          primaryParts.push(inline.label?.trim() || inline.threadId)
        } else if (inline.kind === 'propose_threads_card') {
          const title = inline.title?.trim() || 'Start new threads'
          primaryParts.push(`${title} (${inline.items.length})`)
        } else if (inline.kind === 'p2p_approval_card') {
          const excerpt = truncatePlainText(inline.messageBody, 120)
          primaryParts.push(
            `${inline.fromProject} → ${inline.toProject}: ${excerpt}`,
          )
        }
        break
      }
      case 'code': {
        const firstLine = seg.code
          .split('\n')
          .map((line) => line.trim())
          .find(Boolean)
        if (firstLine) fallbackParts.push(firstLine)
        else if (seg.lang) fallbackParts.push(`${seg.lang} code`)
        break
      }
      case 'artifact_card': {
        if (seg.card.title.trim()) fallbackParts.push(seg.card.title.trim())
        break
      }
    }
  }

  const chosen = primaryParts.length > 0 ? primaryParts : fallbackParts
  return truncatePlainText(chosen.join(' '), maxChars)
}
