/**
 * Pure text-folding, JSONL message extraction, and match/anchor helpers
 * shared by `HerdrTranscriptSearchService`.
 */

import type { Message } from '../../shared/bridge.ts'
import type { HerdrTranscriptSearchAnchor } from '../../shared/herdr.ts'
import { stripAgyUserEnvelope } from './parsers/agy.ts'
import { parseTranscript } from './parsers/index.ts'
import { asRecord } from './parsers/normalize.ts'
import type { IndexedLine, TranscriptEngine } from './parsers/types.ts'

const MAX_MESSAGE_CHARS = 4_000
const DEFAULT_SNIPPET_WIDTH = 110
const COMBINING_MARKS_RE = /[\u0300-\u036f]+/g
const CJK_CHAR_RE = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/
const CODEX_CONTEXT_PREFIX_RE =
  /^(?:# AGENTS\.md instructions|<environment_context>|<permissions instructions>|<turn_aborted>|<subagent_notification>)/

export type SearchableChatMessage = {
  role: 'user' | 'assistant'
  text: string
  folded: string
  messageId?: string
  byteOffset?: number
}

export type SearchHitMatch = {
  snippet: string
  role: 'user' | 'assistant'
  anchor: HerdrTranscriptSearchAnchor
}

/** Case-folds and strips Unicode diacritics so `"cafe"` matches `"Café"`. */
export function foldSearchText(text: string): string {
  let ascii = true
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) >= 0x80) {
      ascii = false
      break
    }
  }
  if (ascii) return text.toLowerCase()
  return text.normalize('NFD').replace(COMBINING_MARKS_RE, '').toLowerCase()
}

/** Tokenizes a query into folded AND terms. Requires >=2 chars (or >=1 CJK char). */
export function tokenizeSearchQuery(rawQuery: string): string[] {
  const trimmed = rawQuery.trim()
  if (!trimmed) return []
  if (trimmed.length < 2 && !CJK_CHAR_RE.test(trimmed)) return []
  return foldSearchText(trimmed).split(/\s+/).filter(Boolean)
}

function collapseWhitespace(raw: string): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim()
  return collapsed.length > MAX_MESSAGE_CHARS
    ? collapsed.slice(0, MAX_MESSAGE_CHARS)
    : collapsed
}

function extractBlocksText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    const rec = asRecord(item)
    if (
      rec &&
      (rec.type === 'text' ||
        rec.type === 'input_text' ||
        rec.type === 'output_text') &&
      typeof rec.text === 'string' &&
      rec.text
    ) {
      parts.push(rec.text)
    }
  }
  return parts.join('\n')
}

/** Extracts user/assistant prose lines from a single JSONL transcript record. */
export function extractChatMessagesFromRecord(
  engine: TranscriptEngine,
  rec: Record<string, unknown>,
): Array<{ role: 'user' | 'assistant'; text: string; messageId?: string }> {
  if (engine === 'claude') {
    if (rec.isSidechain === true || rec.isMeta === true) return []
    if (rec.type !== 'user' && rec.type !== 'assistant') return []
    const msg = asRecord(rec.message)
    if (!msg) return []
    const text = collapseWhitespace(extractBlocksText(msg.content))
    const messageId =
      typeof rec.uuid === 'string' && rec.uuid.trim()
        ? rec.uuid.trim()
        : undefined
    return text
      ? [{ role: rec.type, text, ...(messageId ? { messageId } : {}) }]
      : []
  }

  if (engine === 'pi') {
    if (rec.type !== 'message') return []
    const msg = asRecord(rec.message)
    if (!msg || (msg.role !== 'user' && msg.role !== 'assistant')) return []
    const text = collapseWhitespace(extractBlocksText(msg.content))
    const messageId =
      typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : undefined
    return text
      ? [{ role: msg.role, text, ...(messageId ? { messageId } : {}) }]
      : []
  }

  if (engine === 'codex') {
    const payload = asRecord(rec.payload)
    if (!payload) return []
    const messageId =
      typeof payload.id === 'string' && payload.id.trim()
        ? payload.id.trim()
        : typeof rec.id === 'string' && rec.id.trim()
          ? rec.id.trim()
          : undefined
    if (
      rec.type === 'event_msg' &&
      (payload.type === 'user_message' || payload.type === 'agent_message')
    ) {
      const raw = extractBlocksText(payload.message)
      if (!raw || CODEX_CONTEXT_PREFIX_RE.test(raw.trim())) return []
      const text = collapseWhitespace(raw)
      return text
        ? [
            {
              role: payload.type === 'user_message' ? 'user' : 'assistant',
              text,
              ...(messageId ? { messageId } : {}),
            },
          ]
        : []
    }
    if (
      rec.type === 'response_item' &&
      payload.type === 'message' &&
      (payload.role === 'user' || payload.role === 'assistant')
    ) {
      const raw = extractBlocksText(payload.content)
      if (!raw || CODEX_CONTEXT_PREFIX_RE.test(raw.trim())) return []
      const text = collapseWhitespace(raw)
      return text
        ? [{ role: payload.role, text, ...(messageId ? { messageId } : {}) }]
        : []
    }
    return []
  }

  // engine === 'agy'
  if (typeof rec.status === 'string' && rec.status !== 'DONE') return []
  if (typeof rec.content !== 'string' || !rec.content) return []
  const stepIdx =
    typeof rec.step_index === 'number' && Number.isSafeInteger(rec.step_index)
      ? String(rec.step_index)
      : undefined
  if (rec.type === 'USER_INPUT') {
    const text = collapseWhitespace(stripAgyUserEnvelope(rec.content))
    return text
      ? [{ role: 'user', text, ...(stepIdx ? { messageId: stepIdx } : {}) }]
      : []
  }
  if (rec.type === 'PLANNER_RESPONSE') {
    const text = collapseWhitespace(rec.content)
    return text
      ? [
          {
            role: 'assistant',
            text,
            ...(stepIdx ? { messageId: stepIdx } : {}),
          },
        ]
      : []
  }
  return []
}

function sliceWindowAroundTerms(
  text: string,
  folded: string,
  terms: readonly string[],
  width: number,
): { slice: string; start: number; end: number } {
  const first = terms[0] ?? ''
  const at =
    first && folded.length === text.length
      ? Math.max(0, folded.indexOf(first))
      : 0
  const start = Math.max(0, at - Math.floor(width / 3))
  const end = Math.min(text.length, start + width)
  return { slice: text.slice(start, end).trim(), start, end }
}

function buildAnchorExcerpt(
  text: string,
  folded: string,
  terms: readonly string[],
  width = 88,
): string {
  return sliceWindowAroundTerms(text, folded, terms, width).slice
}

/** Extracts a single-line bounded snippet centered around the first matching term. */
export function extractSnippetForTerms(
  text: string,
  folded: string,
  terms: readonly string[],
  width = DEFAULT_SNIPPET_WIDTH,
): string {
  const { slice, start, end } = sliceWindowAroundTerms(
    text,
    folded,
    terms,
    width,
  )
  return `${start > 0 ? '…' : ''}${slice}${end < text.length ? '…' : ''}`
}

function hasAllTerms(folded: string, terms: readonly string[]): boolean {
  for (const term of terms) {
    if (!folded.includes(term)) return false
  }
  return true
}

/** Finds the newest message containing every query term and returns its snippet & anchor. */
export function findNewestMatchInIndexed(
  messages: readonly SearchableChatMessage[],
  terms: readonly string[],
  width = DEFAULT_SNIPPET_WIDTH,
): SearchHitMatch | null {
  if (terms.length === 0) return null
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!
    if (hasAllTerms(msg.folded, terms)) {
      const excerpt = buildAnchorExcerpt(msg.text, msg.folded, terms)
      return {
        role: msg.role,
        snippet: extractSnippetForTerms(msg.text, msg.folded, terms, width),
        anchor: {
          ...(msg.messageId ? { messageId: msg.messageId } : {}),
          ...(msg.byteOffset !== undefined
            ? { byteOffset: msg.byteOffset }
            : {}),
          ...(excerpt ? { excerpt } : {}),
        },
      }
    }
  }
  return null
}

export function findNewestMatchInPlain(
  messages: ReadonlyArray<{
    role: 'user' | 'assistant'
    text: string
    messageId?: string
  }>,
  terms: readonly string[],
): SearchHitMatch | null {
  if (terms.length === 0) return null
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!
    const collapsed = collapseWhitespace(msg.text)
    if (!collapsed) continue
    const folded = foldSearchText(collapsed)
    if (hasAllTerms(folded, terms)) {
      const excerpt = buildAnchorExcerpt(collapsed, folded, terms)
      return {
        role: msg.role,
        snippet: extractSnippetForTerms(collapsed, folded, terms),
        anchor: {
          ...(msg.messageId ? { messageId: msg.messageId } : {}),
          ...(excerpt ? { excerpt } : {}),
        },
      }
    }
  }
  return null
}

export function matchParsedChatLines(
  engine: TranscriptEngine,
  lines: readonly IndexedLine[],
  sessionId: string,
  terms: readonly string[],
): SearchHitMatch | null {
  const parsed = parseTranscript(engine, lines, sessionId)
  const plain = parsed.messages
    .filter(
      (m): m is Message & { role: 'user' | 'assistant' } =>
        (m.role === 'user' || m.role === 'assistant') && Boolean(m.text.trim()),
    )
    .map((m) => ({ role: m.role, text: m.text, messageId: m.id }))
  return findNewestMatchInPlain(plain, terms)
}
