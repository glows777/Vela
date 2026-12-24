/**
 * Oversized JSONL line compaction and bounded head/tail salvage for large
 * (> 64 MiB) Herdr transcripts so giant tool outputs never drop turns or stall
 * memory/parsing while preserving branch links and tool call/result pairing.
 */

import { codexCallFailed } from './parsers/codex.ts'
import { asRecord, truncateUtf16 } from './parsers/normalize.ts'
import type { TranscriptEngine } from './parsers/types.ts'
import {
  decodeJsonFragment,
  extractAgyUsageFields,
  extractAssistantUsageMeta,
  extractContentToolCalls,
  extractContentToolResults,
  extractTailObjectKeyStrings,
  matchTailBool,
  matchTailInt,
  matchTailString,
  scanDepthOneObject,
} from './transcript-byte-scan.ts'

export const LARGE_OUTPUT_PLACEHOLDER =
  '[Large tool output omitted — view full output in Terminal]'
const LARGE_ATTACHMENT_PLACEHOLDER = '[Large attachment omitted]'
const MAX_COMPACT_TEXT_CHARS = 64 * 1024
const MAX_COMPACT_FIELD_CHARS = 64 * 1024
const MAX_ERROR_PREFIX_CHARS = 2_000

const CODEX_FAILURE_HEAD_RE =
  /^(?:Script failed\b|Process exited with code [1-9]\d*|Exit code: [1-9]\d*|.*apply_patch verification failed)/m
const CODEX_JSON_EXIT_RE = /"exit_code":\s*([1-9]\d*)/
const CLAUDE_ENTRY_TYPES = new Set([
  'user',
  'assistant',
  'system',
  'progress',
  'summary',
])
const CLAUDE_TOOL_CALL_TYPES = new Set(['tool_use'])
const PI_TOOL_CALL_TYPES = new Set(['toolCall', 'tool_use'])
const CODEX_TOP_TYPES = new Set([
  'response_item',
  'event_msg',
  'turn_context',
  'session_meta',
])
const CODEX_EVENT_MSG_TYPES = new Set(['user_message', 'agent_message'])

function extractCodexFailurePrefix(value: unknown, isRawJson = false): string {
  let sample = ''
  if (typeof value === 'string') {
    const raw = value.slice(0, MAX_ERROR_PREFIX_CHARS * 2)
    sample = isRawJson ? decodeJsonFragment(raw) : raw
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
  if (!codexCallFailed(head)) return ''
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

const MAX_SMALL_STRING_CHARS = 8_192
const MAX_SMALL_OBJECT_CHARS = 16_384
const MAX_PASSTHROUGH_CHARS = 64_000
const EMPTY_SKIP = new Set<string>()
const CODEX_TOP_SKIP = new Set(['payload'])
const CODEX_PAYLOAD_SKIP = new Set(['message', 'content', 'text', 'summary'])
const CODEX_CALL_SKIP = new Set(['arguments', 'input'])
const CODEX_OUTPUT_SKIP = new Set(['output'])
const CLAUDE_TOP_SKIP = new Set(['message'])
const CLAUDE_MSG_SKIP = new Set(['content'])
const PI_TOP_SKIP = new Set(['summary', 'message'])
const PI_MSG_SKIP = new Set(['content'])
const AGY_TOP_SKIP = new Set(['content', 'thinking', 'tool_calls'])

/**
 * Copies scalar metadata (numbers, booleans, null) unconditionally and small
 * strings/objects under a cumulative budget so compaction never drops usage
 * counters or unknown metadata while shedding oversized blobs.
 */
function copySmallFields(
  src: Record<string, unknown>,
  skipKeys: ReadonlySet<string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  let budget = MAX_PASSTHROUGH_CHARS
  for (const key of Object.keys(src)) {
    if (skipKeys.has(key)) continue
    const val = src[key]
    if (val === null || typeof val === 'number' || typeof val === 'boolean') {
      out[key] = val
      continue
    }
    if (typeof val === 'string') {
      if (val.length <= MAX_SMALL_STRING_CHARS && val.length <= budget) {
        out[key] = val
        budget -= val.length
      }
      continue
    }
    if (typeof val === 'object') {
      const size = estimateJsonSize(val)
      if (size <= MAX_SMALL_OBJECT_CHARS && size <= budget) {
        out[key] = val
        budget -= size
      }
    }
  }
  return out
}

function compactCodexRecord(rec: Record<string, unknown>): string {
  const payload = asRecord(rec.payload)
  if (!payload) return JSON.stringify(copySmallFields(rec, EMPTY_SKIP))
  const out = copySmallFields(rec, CODEX_TOP_SKIP)

  const itemType = typeof payload.type === 'string' ? payload.type : ''
  if (
    rec.type === 'response_item' &&
    (itemType === 'custom_tool_call_output' ||
      itemType === 'function_call_output')
  ) {
    const prefix = extractCodexFailurePrefix(payload.output)
    const nextPayload = copySmallFields(payload, CODEX_OUTPUT_SKIP)
    nextPayload.output = `${prefix}${LARGE_OUTPUT_PLACEHOLDER}`
    out.payload = nextPayload
    return JSON.stringify(out)
  }

  if (
    rec.type === 'response_item' &&
    (itemType === 'custom_tool_call' || itemType === 'function_call')
  ) {
    const argKey = itemType === 'function_call' ? 'arguments' : 'input'
    const nextPayload = copySmallFields(payload, CODEX_CALL_SKIP)
    if (Object.hasOwn(payload, argKey)) {
      nextPayload[argKey] =
        estimateJsonSize(payload[argKey]) > MAX_COMPACT_FIELD_CHARS
          ? LARGE_OUTPUT_PLACEHOLDER
          : payload[argKey]
    }
    out.payload = nextPayload
    return JSON.stringify(out)
  }

  const nextPayload = copySmallFields(payload, CODEX_PAYLOAD_SKIP)
  if (typeof payload.message === 'string') {
    nextPayload.message = compactTextValue(payload.message)
  } else if (Array.isArray(payload.message)) {
    nextPayload.message = compactContentArray(payload.message, 'codex')
  }
  if (typeof payload.content === 'string') {
    nextPayload.content = compactTextValue(payload.content)
  } else if (Array.isArray(payload.content)) {
    nextPayload.content = compactContentArray(payload.content, 'codex')
  }
  if (typeof payload.text === 'string') {
    nextPayload.text = compactTextValue(payload.text)
  }
  if (Array.isArray(payload.summary)) {
    nextPayload.summary = compactContentArray(payload.summary, 'codex')
  }
  out.payload = nextPayload
  return JSON.stringify(out)
}

function compactClaudeRecord(rec: Record<string, unknown>): string {
  const out = copySmallFields(rec, CLAUDE_TOP_SKIP)
  const msg = asRecord(rec.message)
  if (!msg) return JSON.stringify(out)
  const nextMsg = copySmallFields(msg, CLAUDE_MSG_SKIP)
  if (typeof msg.content === 'string') {
    nextMsg.content = compactTextValue(msg.content)
  } else if (Array.isArray(msg.content)) {
    nextMsg.content = compactContentArray(msg.content, 'claude')
  }
  out.message = nextMsg
  return JSON.stringify(out)
}

function compactPiRecord(rec: Record<string, unknown>): string {
  const out = copySmallFields(rec, PI_TOP_SKIP)
  if (typeof rec.summary === 'string') {
    out.summary = compactTextValue(rec.summary)
  }
  const msg = asRecord(rec.message)
  if (!msg) return JSON.stringify(out)
  const nextMsg = copySmallFields(msg, PI_MSG_SKIP)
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

function compactAgyContent(type: unknown, content: string): string {
  if (content.length <= MAX_COMPACT_TEXT_CHARS) return content
  if (type === 'GENERIC') return LARGE_OUTPUT_PLACEHOLDER
  const compacted = compactTextValue(content)
  if (
    type === 'USER_INPUT' &&
    content.trimStart().startsWith('<USER_REQUEST>') &&
    content.includes('</USER_REQUEST>') &&
    !compacted.includes('</USER_REQUEST>')
  ) {
    return `${compacted}\n</USER_REQUEST>`
  }
  return compacted
}

function compactAgyRecord(rec: Record<string, unknown>): string {
  const out = copySmallFields(rec, AGY_TOP_SKIP)
  if (typeof rec.content === 'string') {
    out.content = compactAgyContent(rec.type, rec.content)
  }
  if (typeof rec.thinking === 'string') {
    out.thinking = compactTextValue(rec.thinking)
  }
  if (Array.isArray(rec.tool_calls)) {
    out.tool_calls =
      estimateJsonSize(rec.tool_calls) > MAX_COMPACT_FIELD_CHARS
        ? compactAgyToolCalls(rec.tool_calls)
        : rec.tool_calls
  }
  return JSON.stringify(out)
}

function compactAgyToolCalls(calls: unknown[]): unknown[] {
  const out: unknown[] = []
  for (const item of calls) {
    const call = asRecord(item)
    if (!call || typeof call.name !== 'string' || !call.name) continue
    if (estimateJsonSize(call) <= MAX_COMPACT_FIELD_CHARS) {
      out.push(call)
      continue
    }
    const next: Record<string, unknown> = { name: call.name }
    if (typeof call.id === 'string' && call.id) next.id = call.id
    const argKey = Object.hasOwn(call, 'args')
      ? 'args'
      : Object.hasOwn(call, 'arguments')
        ? 'arguments'
        : null
    if (argKey) {
      next[argKey] =
        estimateJsonSize(call[argKey]) > MAX_COMPACT_FIELD_CHARS
          ? { summary: LARGE_OUTPUT_PLACEHOLDER }
          : call[argKey]
    }
    out.push(next)
  }
  return out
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

function salvageCodex(head: string, tail: string): string {
  const top = scanDepthOneObject(head)
  const payloadSlice = top.objectSlices.get('payload') ?? ''
  const payload = payloadSlice ? scanDepthOneObject(payloadSlice) : null
  const rawTopType = top.strings.get('type') ?? matchTailString(tail, 'type')
  const topType =
    rawTopType && CODEX_TOP_TYPES.has(rawTopType) ? rawTopType : 'response_item'
  const timestamp =
    top.strings.get('timestamp') ?? matchTailString(tail, 'timestamp')
  const itemType = payload?.strings.get('type')
  const callId =
    payload?.strings.get('call_id') ?? matchTailString(tail, 'call_id')

  if (
    topType === 'event_msg' &&
    itemType &&
    CODEX_EVENT_MSG_TYPES.has(itemType)
  ) {
    return JSON.stringify({
      type: 'event_msg',
      ...(timestamp ? { timestamp } : {}),
      payload: { type: itemType, message: LARGE_OUTPUT_PLACEHOLDER },
    })
  }

  if (
    itemType === 'custom_tool_call_output' ||
    itemType === 'function_call_output'
  ) {
    const outputIdx = payloadSlice.indexOf('"output"')
    const outputSlice = outputIdx >= 0 ? payloadSlice.slice(outputIdx) : ''
    const outputMatch =
      /"output"\s*:\s*"((?:[^"\\]|\\.){0,4000})/.exec(outputSlice) ??
      /"text"\s*:\s*"((?:[^"\\]|\\.){0,4000})/.exec(outputSlice)
    const prefix = extractCodexFailurePrefix(outputMatch?.[1] ?? '', true)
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
    const name = payload?.strings.get('name') ?? 'tool'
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

  const role = payload?.strings.get('role')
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

function salvageClaude(head: string, tail: string): string {
  const top = scanDepthOneObject(head)
  const tailStrings = extractTailObjectKeyStrings(
    tail,
    new Set([
      'type',
      'uuid',
      'parentUuid',
      'timestamp',
      'effort',
      'permissionMode',
    ]),
  )
  const rawHeadType = top.strings.get('type')
  const rawTailType = tailStrings.get('type')
  const type =
    (rawHeadType && CLAUDE_ENTRY_TYPES.has(rawHeadType)
      ? rawHeadType
      : undefined) ??
    (rawTailType && CLAUDE_ENTRY_TYPES.has(rawTailType)
      ? rawTailType
      : undefined)
  const isSidechain =
    top.bools.get('isSidechain') ?? matchTailBool(tail, 'isSidechain')
  if (isSidechain === true) return ''

  const uuid = top.strings.get('uuid') ?? tailStrings.get('uuid')
  const parentUuid =
    top.strings.get('parentUuid') ?? tailStrings.get('parentUuid')
  const hasParentNull =
    top.nulls.has('parentUuid') || /"parentUuid"\s*:\s*null\b/.test(tail)
  const timestamp = top.strings.get('timestamp') ?? tailStrings.get('timestamp')
  const msgSlice = top.objectSlices.get('message') ?? ''
  const msg = msgSlice ? scanDepthOneObject(msgSlice) : null
  const msgId = msg?.strings.get('id')
  const msgRole = msg?.strings.get('role')
  const contentSlice = msg?.arraySlices.get('content') ?? ''
  const extractedResults =
    msgRole !== 'assistant'
      ? extractContentToolResults(contentSlice, tail, LARGE_OUTPUT_PLACEHOLDER)
      : []
  const fallbackToolResultMatch =
    extractedResults.length === 0 &&
    msgRole !== 'assistant' &&
    /"type"\s*:\s*"tool_result"/.test(msgSlice)
  const fallbackToolUseId = fallbackToolResultMatch
    ? matchTailString(msgSlice, 'tool_use_id')
    : undefined
  const toolResults =
    extractedResults.length > 0
      ? extractedResults
      : fallbackToolUseId
        ? [
            {
              toolUseId: fallbackToolUseId,
              ...((matchTailBool(msgSlice, 'is_error') ??
              matchTailBool(tail, 'is_error'))
                ? { isError: true }
                : {}),
              content: LARGE_OUTPUT_PLACEHOLDER,
            },
          ]
        : []
  const toolCalls =
    toolResults.length > 0
      ? []
      : extractContentToolCalls(contentSlice, CLAUDE_TOOL_CALL_TYPES)

  if (!type && !uuid && toolResults.length === 0 && toolCalls.length === 0)
    return ''
  const resolvedType =
    type ??
    (toolResults.length > 0
      ? 'user'
      : toolCalls.length > 0 || msgRole === 'assistant'
        ? 'assistant'
        : 'user')
  const effort = top.strings.get('effort') ?? tailStrings.get('effort')
  const permissionMode =
    top.strings.get('permissionMode') ?? tailStrings.get('permissionMode')
  const baseFields = {
    type: resolvedType,
    ...(uuid ? { uuid } : {}),
    ...(parentUuid
      ? { parentUuid }
      : hasParentNull
        ? { parentUuid: null }
        : {}),
    ...(timestamp ? { timestamp } : {}),
    ...(effort ? { effort } : {}),
    ...(permissionMode ? { permissionMode } : {}),
  }
  if (
    toolResults.length === 0 &&
    toolCalls.length === 0 &&
    resolvedType !== 'user' &&
    resolvedType !== 'assistant'
  ) {
    return JSON.stringify(baseFields)
  }
  const msgMeta =
    resolvedType === 'assistant' ? extractAssistantUsageMeta(msg, tail) : {}
  const content =
    toolResults.length > 0
      ? toolResults.map((res) => ({
          type: 'tool_result',
          tool_use_id: res.toolUseId,
          ...(res.isError ? { is_error: true } : {}),
          content: res.content,
        }))
      : [
          { type: 'text', text: LARGE_OUTPUT_PLACEHOLDER },
          ...toolCalls.map((call) => ({
            type: 'tool_use',
            ...(call.id ? { id: call.id } : {}),
            name: call.name,
            input: { summary: LARGE_OUTPUT_PLACEHOLDER },
          })),
        ]
  return JSON.stringify({
    ...baseFields,
    message: {
      ...(msgId ? { id: msgId } : {}),
      ...msgMeta,
      role: resolvedType === 'user' ? 'user' : 'assistant',
      content,
    },
  })
}

function salvagePi(head: string, tail: string): string {
  const top = scanDepthOneObject(head)
  const msgSlice = top.objectSlices.get('message') ?? ''
  const msg = msgSlice ? scanDepthOneObject(msgSlice) : null
  const tailStrings = extractTailObjectKeyStrings(
    tail,
    new Set(['type', 'id', 'parentId', 'firstKeptEntryId', 'timestamp']),
  )
  const type = top.strings.get('type') ?? tailStrings.get('type') ?? 'message'
  const id = top.strings.get('id') ?? tailStrings.get('id')
  const parentId = top.strings.get('parentId') ?? tailStrings.get('parentId')
  const firstKeptEntryId =
    top.strings.get('firstKeptEntryId') ?? tailStrings.get('firstKeptEntryId')
  const timestamp = top.strings.get('timestamp') ?? tailStrings.get('timestamp')
  const chainFields = {
    ...(id ? { id } : {}),
    ...(parentId ? { parentId } : {}),
    ...(timestamp ? { timestamp } : {}),
  }
  if (type === 'compaction') {
    return JSON.stringify({
      type: 'compaction',
      ...chainFields,
      ...(firstKeptEntryId ? { firstKeptEntryId } : {}),
      summary: LARGE_OUTPUT_PLACEHOLDER,
    })
  }
  if (type === 'branch_summary') {
    return JSON.stringify({
      type: 'branch_summary',
      ...chainFields,
      summary: LARGE_OUTPUT_PLACEHOLDER,
    })
  }
  const role = msg?.strings.get('role')
  const toolCallId =
    msg?.strings.get('toolCallId') ?? msg?.strings.get('tool_use_id')
  const isError = msg?.bools.get('isError') ?? matchTailBool(tail, 'isError')
  if (role === 'toolResult' || toolCallId) {
    const toolName = msg?.strings.get('toolName')
    return JSON.stringify({
      type: 'message',
      ...chainFields,
      message: {
        role: 'toolResult',
        ...(toolCallId ? { toolCallId } : {}),
        ...(toolName ? { toolName } : {}),
        ...(isError ? { isError: true } : {}),
        content: [{ type: 'text', text: LARGE_OUTPUT_PLACEHOLDER }],
      },
    })
  }
  const toolCalls = extractContentToolCalls(
    msg?.arraySlices.get('content') ?? '',
    PI_TOOL_CALL_TYPES,
  )
  if (
    role === 'user' ||
    role === 'assistant' ||
    type === 'message' ||
    toolCalls.length > 0
  ) {
    const outRole = role === 'user' ? 'user' : 'assistant'
    const msgMeta =
      outRole === 'assistant' ? extractAssistantUsageMeta(msg, tail, true) : {}
    return JSON.stringify({
      type: 'message',
      ...chainFields,
      message: {
        role: outRole,
        ...msgMeta,
        content: [
          { type: 'text', text: LARGE_OUTPUT_PLACEHOLDER },
          ...toolCalls.map((call) => ({
            type: 'toolCall',
            ...(call.id ? { id: call.id } : {}),
            name: call.name,
            arguments: { summary: LARGE_OUTPUT_PLACEHOLDER },
          })),
        ],
      },
    })
  }
  if (id) {
    return JSON.stringify({ type, ...chainFields })
  }
  return ''
}

function salvageAgy(head: string, tail: string): string {
  const top = scanDepthOneObject(head)
  const agyType =
    top.strings.get('type') ?? matchTailString(tail, 'type') ?? 'GENERIC'
  const status =
    top.strings.get('status') ?? matchTailString(tail, 'status') ?? 'DONE'
  const stepIndex =
    top.ints.get('step_index') ?? matchTailInt(tail, 'step_index')
  const toolCallId =
    top.strings.get('tool_call_id') ?? matchTailString(tail, 'tool_call_id')
  const createdAt =
    top.strings.get('created_at') ?? matchTailString(tail, 'created_at')
  const model = top.strings.get('model') ?? matchTailString(tail, 'model')
  const usageFields = extractAgyUsageFields(top, tail)
  const toolCalls =
    agyType === 'PLANNER_RESPONSE'
      ? extractContentToolCalls(top.arraySlices.get('tool_calls') ?? '', null)
      : []
  return JSON.stringify({
    type: agyType,
    status,
    ...usageFields,
    ...(model ? { model } : {}),
    ...(stepIndex !== undefined ? { step_index: stepIndex } : {}),
    ...(toolCallId ? { tool_call_id: toolCallId } : {}),
    ...(createdAt ? { created_at: createdAt } : {}),
    ...(toolCalls.length > 0
      ? {
          tool_calls: toolCalls.map((call) => ({
            ...(call.id ? { id: call.id } : {}),
            name: call.name,
            args: { summary: LARGE_OUTPUT_PLACEHOLDER },
          })),
        }
      : {}),
    content: LARGE_OUTPUT_PLACEHOLDER,
  })
}

/**
 * Salvages a minimal valid JSONL record from only the bounded head & tail of a
 * line that exceeds the hard single-line read cap (8 MiB locally, 2 MiB remote).
 * Uses a depth-1 scanner so nested keys never shadow top-level metadata.
 */
export function salvageTruncatedOversizedLine(
  headBuf: Buffer,
  tailBuf: Buffer,
  engine: TranscriptEngine,
): string {
  const head = headBuf.toString('utf8')
  const tail = tailBuf.toString('utf8')
  switch (engine) {
    case 'codex':
      return salvageCodex(head, tail)
    case 'claude':
      return salvageClaude(head, tail)
    case 'pi':
      return salvagePi(head, tail)
    case 'agy':
      return salvageAgy(head, tail)
  }
}
