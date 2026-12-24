/**
 * Oversized JSONL line compaction and bounded head/tail salvage for large
 * (> 64 MiB) Herdr transcripts so giant tool outputs never drop turns or stall
 * memory/parsing while preserving branch links and tool call/result pairing.
 */

import { asRecord, truncateUtf16 } from './parsers/normalize.ts'
import type { TranscriptEngine } from './parsers/types.ts'

export const LARGE_OUTPUT_PLACEHOLDER =
  '[Large tool output omitted — view full output in Terminal]'
const LARGE_ATTACHMENT_PLACEHOLDER = '[Large attachment omitted]'
const MAX_COMPACT_TEXT_CHARS = 64 * 1024
const MAX_COMPACT_FIELD_CHARS = 64 * 1024
const MAX_ERROR_PREFIX_CHARS = 512

const CODEX_FAILURE_HEAD_RE =
  /^(?:Script failed\b|Process exited with code [1-9]\d*|Exit code: [1-9]\d*|.*apply_patch verification failed)/m
const CODEX_JSON_EXIT_RE = /"exit_code":\s*([1-9]\d*)/

function extractCodexFailurePrefix(value: unknown): string {
  let sample = ''
  if (typeof value === 'string') {
    sample = value.slice(0, MAX_ERROR_PREFIX_CHARS)
  } else if (Array.isArray(value)) {
    for (const item of value) {
      const rec = asRecord(item)
      if (rec && typeof rec.text === 'string') {
        sample += `${rec.text.slice(0, MAX_ERROR_PREFIX_CHARS)}\n`
        if (sample.length >= MAX_ERROR_PREFIX_CHARS) break
      }
    }
  }
  const head = sample.slice(0, MAX_ERROR_PREFIX_CHARS)
  const lineMatch = CODEX_FAILURE_HEAD_RE.exec(head)
  if (lineMatch) return `${lineMatch[0]}\n`
  const jsonMatch = CODEX_JSON_EXIT_RE.exec(head)
  if (jsonMatch) return `Exit code: ${jsonMatch[1]}\n`
  return ''
}

function estimateJsonSize(value: unknown): number {
  if (typeof value === 'string') return value.length
  if (value === null || typeof value !== 'object') return 16
  try {
    return JSON.stringify(value).length
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

function compactTextValue(text: string): string {
  if (text.length <= MAX_COMPACT_TEXT_CHARS) return text
  return `${truncateUtf16(text, MAX_COMPACT_TEXT_CHARS)}\n${LARGE_OUTPUT_PLACEHOLDER}`
}

function compactContentArray(
  items: unknown[],
  engine: 'codex' | 'claude' | 'pi',
): unknown[] {
  const out: unknown[] = []
  for (const item of items) {
    const rec = asRecord(item)
    if (!rec) {
      out.push(item)
      continue
    }
    const type = typeof rec.type === 'string' ? rec.type : ''
    if (
      type === 'image' ||
      type === 'input_image' ||
      type === 'local_image' ||
      type === 'document'
    ) {
      if (estimateJsonSize(rec) > MAX_COMPACT_FIELD_CHARS) {
        out.push({
          type: engine === 'codex' ? 'input_text' : 'text',
          text: LARGE_ATTACHMENT_PLACEHOLDER,
        })
        continue
      }
    }
    if (type === 'tool_result') {
      if (estimateJsonSize(rec.content) > MAX_COMPACT_FIELD_CHARS) {
        out.push({
          type: 'tool_result',
          ...(typeof rec.tool_use_id === 'string'
            ? { tool_use_id: rec.tool_use_id }
            : {}),
          ...(rec.is_error === true ? { is_error: true } : {}),
          content: LARGE_OUTPUT_PLACEHOLDER,
        })
        continue
      }
    }
    if (type === 'tool_use' || type === 'toolCall') {
      const argKey = type === 'tool_use' ? 'input' : 'arguments'
      if (estimateJsonSize(rec[argKey]) > MAX_COMPACT_FIELD_CHARS) {
        out.push({
          ...rec,
          [argKey]: { summary: LARGE_OUTPUT_PLACEHOLDER },
        })
        continue
      }
    }
    if (type === 'thinking' && typeof rec.thinking === 'string') {
      out.push({ ...rec, thinking: compactTextValue(rec.thinking) })
      continue
    }
    if (
      (type === 'text' ||
        type === 'input_text' ||
        type === 'output_text' ||
        type === 'summary_text') &&
      typeof rec.text === 'string'
    ) {
      out.push({ ...rec, text: compactTextValue(rec.text) })
      continue
    }
    if (estimateJsonSize(rec) > MAX_COMPACT_FIELD_CHARS) {
      out.push({
        type: engine === 'codex' ? 'input_text' : 'text',
        text: LARGE_OUTPUT_PLACEHOLDER,
      })
      continue
    }
    out.push(rec)
  }
  return out
}

function compactCodexRecord(rec: Record<string, unknown>): string {
  const payload = asRecord(rec.payload)
  const out: Record<string, unknown> = {}
  if (typeof rec.type === 'string') out.type = rec.type
  if (rec.timestamp !== undefined) out.timestamp = rec.timestamp
  if (!payload) return JSON.stringify(rec)

  const itemType = typeof payload.type === 'string' ? payload.type : ''
  if (
    rec.type === 'response_item' &&
    (itemType === 'custom_tool_call_output' ||
      itemType === 'function_call_output')
  ) {
    const prefix = extractCodexFailurePrefix(payload.output)
    out.payload = {
      type: itemType,
      ...(typeof payload.call_id === 'string'
        ? { call_id: payload.call_id }
        : {}),
      output: `${prefix}${LARGE_OUTPUT_PLACEHOLDER}`,
    }
    return JSON.stringify(out)
  }

  if (
    rec.type === 'response_item' &&
    (itemType === 'custom_tool_call' || itemType === 'function_call')
  ) {
    const argKey = itemType === 'function_call' ? 'arguments' : 'input'
    const nextPayload: Record<string, unknown> = { ...payload }
    if (estimateJsonSize(payload[argKey]) > MAX_COMPACT_FIELD_CHARS) {
      nextPayload[argKey] = LARGE_OUTPUT_PLACEHOLDER
    }
    out.payload = nextPayload
    return JSON.stringify(out)
  }

  const nextPayload: Record<string, unknown> = { ...payload }
  if (typeof nextPayload.message === 'string') {
    nextPayload.message = compactTextValue(nextPayload.message)
  } else if (Array.isArray(nextPayload.message)) {
    nextPayload.message = compactContentArray(nextPayload.message, 'codex')
  }
  if (typeof nextPayload.content === 'string') {
    nextPayload.content = compactTextValue(nextPayload.content)
  } else if (Array.isArray(nextPayload.content)) {
    nextPayload.content = compactContentArray(nextPayload.content, 'codex')
  }
  if (typeof nextPayload.text === 'string') {
    nextPayload.text = compactTextValue(nextPayload.text)
  }
  if (Array.isArray(nextPayload.summary)) {
    nextPayload.summary = compactContentArray(nextPayload.summary, 'codex')
  }
  out.payload = nextPayload
  return JSON.stringify(out)
}

function compactClaudeRecord(rec: Record<string, unknown>): string {
  const out: Record<string, unknown> = {}
  for (const key of [
    'type',
    'uuid',
    'parentUuid',
    'isSidechain',
    'isMeta',
    'timestamp',
    'effort',
    'permissionMode',
  ] as const) {
    if (Object.hasOwn(rec, key)) out[key] = rec[key]
  }
  const msg = asRecord(rec.message)
  if (!msg) return JSON.stringify(out)
  const nextMsg: Record<string, unknown> = {}
  for (const key of ['id', 'role', 'model', 'usage'] as const) {
    if (Object.hasOwn(msg, key)) nextMsg[key] = msg[key]
  }
  if (typeof msg.content === 'string') {
    nextMsg.content = compactTextValue(msg.content)
  } else if (Array.isArray(msg.content)) {
    nextMsg.content = compactContentArray(msg.content, 'claude')
  }
  out.message = nextMsg
  return JSON.stringify(out)
}

function compactPiRecord(rec: Record<string, unknown>): string {
  const out: Record<string, unknown> = {}
  for (const key of [
    'type',
    'id',
    'parentId',
    'timestamp',
    'firstKeptEntryId',
  ] as const) {
    if (Object.hasOwn(rec, key)) out[key] = rec[key]
  }
  if (typeof rec.summary === 'string') {
    out.summary = compactTextValue(rec.summary)
  }
  const msg = asRecord(rec.message)
  if (!msg) return JSON.stringify(out)
  const nextMsg: Record<string, unknown> = { ...msg }
  if (msg.role === 'toolResult') {
    nextMsg.content = [{ type: 'text', text: LARGE_OUTPUT_PLACEHOLDER }]
  } else if (typeof msg.content === 'string') {
    nextMsg.content = compactTextValue(msg.content)
  } else if (Array.isArray(msg.content)) {
    nextMsg.content = compactContentArray(msg.content, 'pi')
  }
  out.message = nextMsg
  return JSON.stringify(out)
}

function compactAgyRecord(rec: Record<string, unknown>): string {
  const out: Record<string, unknown> = {}
  for (const key of [
    'type',
    'step_index',
    'status',
    'model',
    'created_at',
    'tool_call_id',
    'truncated_fields',
    'usage',
    'token_usage',
    'metadata',
  ] as const) {
    if (Object.hasOwn(rec, key)) out[key] = rec[key]
  }
  if (typeof rec.content === 'string') {
    out.content =
      rec.type === 'GENERIC' && rec.content.length > MAX_COMPACT_TEXT_CHARS
        ? LARGE_OUTPUT_PLACEHOLDER
        : compactTextValue(rec.content)
  }
  if (typeof rec.thinking === 'string') {
    out.thinking = compactTextValue(rec.thinking)
  }
  if (Array.isArray(rec.tool_calls)) {
    out.tool_calls =
      estimateJsonSize(rec.tool_calls) > MAX_COMPACT_FIELD_CHARS
        ? []
        : rec.tool_calls
  }
  return JSON.stringify(out)
}

/**
 * Compacts a single valid JSONL line larger than the soft byte budget (2 MiB)
 * so huge tool outputs / embedded images never bloat `lineStore` while keeping
 * roles, timestamps, branch links, and tool pairing intact.
 */
export function compactOversizedLine(
  rawText: string,
  engine: TranscriptEngine,
): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    const sample = Buffer.from(rawText.slice(0, 65_536), 'utf8')
    const tail = Buffer.from(rawText.slice(-4_096), 'utf8')
    return salvageTruncatedOversizedLine(sample, tail, engine)
  }
  const rec = asRecord(parsed)
  if (!rec) return ''
  try {
    switch (engine) {
      case 'codex':
        return compactCodexRecord(rec)
      case 'claude':
        return compactClaudeRecord(rec)
      case 'pi':
        return compactPiRecord(rec)
      case 'agy':
        return compactAgyRecord(rec)
    }
  } catch {
    const sample = Buffer.from(rawText.slice(0, 65_536), 'utf8')
    const tail = Buffer.from(rawText.slice(-4_096), 'utf8')
    return salvageTruncatedOversizedLine(sample, tail, engine)
  }
}

function matchJsonString(text: string, key: string): string | undefined {
  const re = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`)
  const match = re.exec(text)
  if (!match?.[1]) return undefined
  try {
    const decoded: unknown = JSON.parse(`"${match[1]}"`)
    return typeof decoded === 'string' ? decoded : undefined
  } catch {
    return match[1]
  }
}

function matchJsonBool(text: string, key: string): boolean | undefined {
  const re = new RegExp(`"${key}"\\s*:\\s*(true|false)\\b`)
  const match = re.exec(text)
  if (!match?.[1]) return undefined
  return match[1] === 'true'
}

function matchJsonInt(text: string, key: string): number | undefined {
  const re = new RegExp(`"${key}"\\s*:\\s*(-?\\d+)\\b`)
  const match = re.exec(text)
  if (!match?.[1]) return undefined
  const num = Number.parseInt(match[1], 10)
  return Number.isSafeInteger(num) ? num : undefined
}

function firstJsonString(
  head: string,
  tail: string,
  key: string,
): string | undefined {
  return matchJsonString(head, key) ?? matchJsonString(tail, key)
}

function firstJsonBool(
  head: string,
  tail: string,
  key: string,
): boolean | undefined {
  return matchJsonBool(head, key) ?? matchJsonBool(tail, key)
}

/**
 * Salvages a minimal valid JSONL record from only the bounded head & tail of a
 * line that exceeds the hard single-line read cap (8 MiB locally, 2 MiB remote).
 * Preserves branch links (`parentUuid`/`parentId`), tool pairing (`call_id`/
 * `tool_use_id`/`toolCallId`), and `step_index` without reading the full line.
 */
export function salvageTruncatedOversizedLine(
  headBuf: Buffer,
  tailBuf: Buffer,
  engine: TranscriptEngine,
): string {
  const head = headBuf.toString('utf8')
  const tail = tailBuf.toString('utf8')
  const timestamp = firstJsonString(head, tail, 'timestamp')

  if (engine === 'codex') {
    const payloadIdx = head.indexOf('"payload"')
    const payloadHead = payloadIdx >= 0 ? head.slice(payloadIdx) : head
    const topType = firstJsonString(head, tail, 'type') ?? 'response_item'
    const itemType =
      matchJsonString(payloadHead, 'type') ?? matchJsonString(tail, 'type')
    const callId =
      matchJsonString(payloadHead, 'call_id') ??
      matchJsonString(tail, 'call_id')
    if (
      itemType === 'custom_tool_call_output' ||
      itemType === 'function_call_output'
    ) {
      const outputIdx = payloadHead.indexOf('"output"')
      const outputSlice = outputIdx >= 0 ? payloadHead.slice(outputIdx) : ''
      const outputMatch =
        /"output"\s*:\s*"((?:[^"\\]|\\.){0,512})/.exec(outputSlice) ??
        /"text"\s*:\s*"((?:[^"\\]|\\.){0,512})/.exec(outputSlice)
      const prefix = extractCodexFailurePrefix(outputMatch?.[1] ?? '')
      return JSON.stringify({
        type: 'response_item',
        ...(timestamp ? { timestamp } : {}),
        payload: {
          type: itemType,
          ...(callId ? { call_id: callId } : {}),
          output: `${prefix}${LARGE_OUTPUT_PLACEHOLDER}`,
        },
      })
    }
    if (itemType === 'custom_tool_call' || itemType === 'function_call') {
      const name =
        matchJsonString(payloadHead, 'name') ??
        matchJsonString(tail, 'name') ??
        'tool'
      return JSON.stringify({
        type: 'response_item',
        ...(timestamp ? { timestamp } : {}),
        payload: {
          type: itemType,
          name,
          ...(callId ? { call_id: callId } : {}),
          ...(itemType === 'function_call'
            ? { arguments: LARGE_OUTPUT_PLACEHOLDER }
            : { input: LARGE_OUTPUT_PLACEHOLDER }),
        },
      })
    }
    const role =
      matchJsonString(payloadHead, 'role') ?? matchJsonString(tail, 'role')
    if (role === 'user' || role === 'assistant') {
      return JSON.stringify({
        type: topType === 'event_msg' ? 'response_item' : topType,
        ...(timestamp ? { timestamp } : {}),
        payload: {
          type: 'message',
          role,
          content: [
            {
              type: role === 'user' ? 'input_text' : 'output_text',
              text: LARGE_OUTPUT_PLACEHOLDER,
            },
          ],
        },
      })
    }
    return ''
  }

  if (engine === 'claude') {
    const type = firstJsonString(head, tail, 'type')
    const uuid = firstJsonString(head, tail, 'uuid')
    const parentUuid = firstJsonString(head, tail, 'parentUuid')
    const hasParent =
      head.includes('"parentUuid"') || tail.includes('"parentUuid"')
    const isSidechain = firstJsonBool(head, tail, 'isSidechain')
    const toolUseId = firstJsonString(head, tail, 'tool_use_id')
    const isError = firstJsonBool(head, tail, 'is_error')
    if (isSidechain === true) return ''
    if (!type && !uuid && !toolUseId) return ''
    const resolvedType = type ?? (toolUseId ? 'user' : 'assistant')
    const content = toolUseId
      ? [
          {
            type: 'tool_result',
            tool_use_id: toolUseId,
            ...(isError ? { is_error: true } : {}),
            content: LARGE_OUTPUT_PLACEHOLDER,
          },
        ]
      : [{ type: 'text', text: LARGE_OUTPUT_PLACEHOLDER }]
    return JSON.stringify({
      type: resolvedType,
      ...(uuid ? { uuid } : {}),
      ...(parentUuid ? { parentUuid } : hasParent ? { parentUuid: null } : {}),
      ...(timestamp ? { timestamp } : {}),
      message: {
        role: resolvedType === 'user' ? 'user' : 'assistant',
        content,
      },
    })
  }

  if (engine === 'pi') {
    const type = firstJsonString(head, tail, 'type') ?? 'message'
    const id = firstJsonString(head, tail, 'id')
    const parentId = firstJsonString(head, tail, 'parentId')
    const role = firstJsonString(head, tail, 'role')
    const toolCallId =
      firstJsonString(head, tail, 'toolCallId') ??
      firstJsonString(head, tail, 'tool_use_id')
    const isError = firstJsonBool(head, tail, 'isError')
    if (role === 'toolResult' || toolCallId) {
      return JSON.stringify({
        type: 'message',
        ...(id ? { id } : {}),
        ...(parentId ? { parentId } : {}),
        ...(timestamp ? { timestamp } : {}),
        message: {
          role: 'toolResult',
          ...(toolCallId ? { toolCallId } : {}),
          ...(isError ? { isError: true } : {}),
          content: [{ type: 'text', text: LARGE_OUTPUT_PLACEHOLDER }],
        },
      })
    }
    if (role === 'user' || role === 'assistant' || type === 'message') {
      return JSON.stringify({
        type: 'message',
        ...(id ? { id } : {}),
        ...(parentId ? { parentId } : {}),
        ...(timestamp ? { timestamp } : {}),
        message: {
          role: role === 'user' ? 'user' : 'assistant',
          content: [{ type: 'text', text: LARGE_OUTPUT_PLACEHOLDER }],
        },
      })
    }
    return ''
  }

  // agy
  const agyType = firstJsonString(head, tail, 'type') ?? 'GENERIC'
  const stepIndex =
    matchJsonInt(head, 'step_index') ?? matchJsonInt(tail, 'step_index')
  const toolCallId = firstJsonString(head, tail, 'tool_call_id')
  const createdAt = firstJsonString(head, tail, 'created_at')
  return JSON.stringify({
    type: agyType,
    status: 'DONE',
    ...(stepIndex !== undefined ? { step_index: stepIndex } : {}),
    ...(toolCallId ? { tool_call_id: toolCallId } : {}),
    ...(createdAt ? { created_at: createdAt } : {}),
    content: LARGE_OUTPUT_PLACEHOLDER,
  })
}
