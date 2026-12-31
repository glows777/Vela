/**
 * Pure text-folding, JSONL message extraction, and match/anchor helpers
 * for `HerdrTranscriptSearchService`.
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

export function foldSearchText(text: string): string {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) >= 0x80)
      return text.normalize('NFD').replace(COMBINING_MARKS_RE, '').toLowerCase()
  }
  return text.toLowerCase()
}

export function tokenizeSearchQuery(rawQuery: string): string[] {
  const t = rawQuery.trim()
  return !t || (t.length < 2 && !CJK_CHAR_RE.test(t))
    ? []
    : foldSearchText(t).split(/\s+/).filter(Boolean)
}

const collapseWs = (raw: string): string => {
  const c = raw.replace(/\s+/g, ' ').trim()
  return c.length > MAX_MESSAGE_CHARS ? c.slice(0, MAX_MESSAGE_CHARS) : c
}

const nonEmptyId = (v: unknown) =>
  typeof v === 'string' && v.trim() ? v.trim() : undefined

function extractBlocksText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    const r = asRecord(item)
    if (
      r &&
      (r.type === 'text' ||
        r.type === 'input_text' ||
        r.type === 'output_text') &&
      typeof r.text === 'string' &&
      r.text
    ) {
      parts.push(r.text)
    }
  }
  return parts.join('\n')
}

export function extractChatMessagesFromRecord(
  engine: TranscriptEngine,
  rec: Record<string, unknown>,
): Array<{ role: 'user' | 'assistant'; text: string; messageId?: string }> {
  const emit = (
    role: 'user' | 'assistant',
    raw: string,
    messageId?: string,
  ) => {
    const text = collapseWs(raw)
    return text ? [{ role, text, ...(messageId ? { messageId } : {}) }] : []
  }
  if (engine === 'claude') {
    const msg =
      rec.isSidechain !== true &&
      rec.isMeta !== true &&
      (rec.type === 'user' || rec.type === 'assistant')
        ? asRecord(rec.message)
        : null
    return msg
      ? emit(
          rec.type as 'user' | 'assistant',
          extractBlocksText(msg.content),
          nonEmptyId(rec.uuid),
        )
      : []
  }
  if (engine === 'pi') {
    const msg = rec.type === 'message' ? asRecord(rec.message) : null
    return msg && (msg.role === 'user' || msg.role === 'assistant')
      ? emit(msg.role, extractBlocksText(msg.content), nonEmptyId(rec.id))
      : []
  }
  if (engine === 'codex') {
    const p = asRecord(rec.payload)
    if (!p) return []
    const id = nonEmptyId(p.id) ?? nonEmptyId(rec.id)
    const pair =
      rec.type === 'event_msg' &&
      (p.type === 'user_message' || p.type === 'agent_message')
        ? ([
            p.type === 'user_message' ? 'user' : 'assistant',
            extractBlocksText(p.message),
          ] as const)
        : rec.type === 'response_item' &&
            p.type === 'message' &&
            (p.role === 'user' || p.role === 'assistant')
          ? ([p.role, extractBlocksText(p.content)] as const)
          : null
    return pair?.[1] && !CODEX_CONTEXT_PREFIX_RE.test(pair[1].trim())
      ? emit(pair[0], pair[1], id)
      : []
  }
  if (
    (typeof rec.status === 'string' && rec.status !== 'DONE') ||
    typeof rec.content !== 'string' ||
    !rec.content
  ) {
    return []
  }
  const step =
    typeof rec.step_index === 'number' && Number.isSafeInteger(rec.step_index)
      ? String(rec.step_index)
      : undefined
  if (rec.type === 'USER_INPUT')
    return emit('user', stripAgyUserEnvelope(rec.content), step)
  if (rec.type === 'PLANNER_RESPONSE')
    return emit('assistant', rec.content, step)
  return []
}

function sliceWindow(
  text: string,
  folded: string,
  terms: readonly string[],
  width: number,
) {
  const first = terms[0] ?? ''
  const at =
    first && folded.length === text.length
      ? Math.max(0, folded.indexOf(first))
      : 0
  const start = Math.max(0, at - Math.floor(width / 3))
  const end = Math.min(text.length, start + width)
  return { slice: text.slice(start, end).trim(), start, end }
}

export function extractSnippetForTerms(
  text: string,
  folded: string,
  terms: readonly string[],
  width = DEFAULT_SNIPPET_WIDTH,
): string {
  const { slice, start, end } = sliceWindow(text, folded, terms, width)
  return `${start > 0 ? '…' : ''}${slice}${end < text.length ? '…' : ''}`
}

function buildHit(
  role: 'user' | 'assistant',
  text: string,
  folded: string,
  terms: readonly string[],
  width: number,
  meta?: { messageId?: string; byteOffset?: number },
): SearchHitMatch | null {
  for (const term of terms) if (!folded.includes(term)) return null
  const excerpt = sliceWindow(text, folded, terms, 88).slice
  return {
    role,
    snippet: extractSnippetForTerms(text, folded, terms, width),
    anchor: {
      ...(meta?.messageId ? { messageId: meta.messageId } : {}),
      ...(meta?.byteOffset !== undefined
        ? { byteOffset: meta.byteOffset }
        : {}),
      ...(excerpt ? { excerpt } : {}),
    },
  }
}

export function findNewestMatchInIndexed(
  messages: readonly SearchableChatMessage[],
  terms: readonly string[],
  width = DEFAULT_SNIPPET_WIDTH,
): SearchHitMatch | null {
  if (!terms.length) return null
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    const hit = buildHit(m.role, m.text, m.folded, terms, width, m)
    if (hit) return hit
  }
  return null
}

export function matchTranscriptMessages(
  messages: readonly Message[],
  terms: readonly string[],
): SearchHitMatch | null {
  if (!terms.length) return null
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    if ((m.role !== 'user' && m.role !== 'assistant') || !m.text.trim())
      continue
    const text = collapseWs(m.text)
    if (!text) continue
    const hit = buildHit(
      m.role,
      text,
      foldSearchText(text),
      terms,
      DEFAULT_SNIPPET_WIDTH,
      { messageId: m.id },
    )
    if (hit) return hit
  }
  return null
}

export const matchParsedChatLines = (
  engine: TranscriptEngine,
  lines: readonly IndexedLine[],
  sessionId: string,
  terms: readonly string[],
): SearchHitMatch | null =>
  matchTranscriptMessages(
    parseTranscript(engine, lines, sessionId).messages,
    terms,
  )
