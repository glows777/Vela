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
const CLAUDE_ENTRY_TYPES = new Set([
  'user',
  'assistant',
  'system',
  'progress',
  'summary',
])
const CODEX_TOP_TYPES = new Set([
  'response_item',
  'event_msg',
  'turn_context',
  'session_meta',
])
const CODEX_EVENT_MSG_TYPES = new Set(['user_message', 'agent_message'])

function decodeJsonFragment(raw: string): string {
  if (!raw.includes('\\')) return raw
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    if (ch !== '\\' || i + 1 >= raw.length) {
      out += ch
      continue
    }
    const next = raw[++i]!
    switch (next) {
      case 'n':
        out += '\n'
        break
      case 'r':
        out += '\r'
        break
      case 't':
        out += '\t'
        break
      case '"':
        out += '"'
        break
      case '\\':
        out += '\\'
        break
      case '/':
        out += '/'
        break
      case 'u': {
        const hex = raw.slice(i + 1, i + 5)
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(Number.parseInt(hex, 16))
          i += 4
        } else {
          out += `\\u`
        }
        break
      }
      default:
        out += next
        break
    }
  }
  return out
}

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
    out.content = compactAgyContent(rec.type, rec.content)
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

type DepthOneFields = {
  strings: Map<string, string>
  bools: Map<string, boolean>
  ints: Map<string, number>
  nulls: Set<string>
  objectSlices: Map<string, string>
}

function skipJsonString(text: string, quoteIdx: number): number {
  let i = quoteIdx + 1
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '"') return i
    i += 1
  }
  return -1
}

function skipWhitespace(text: string, start: number): number {
  let i = start
  while (i < text.length && /\s/.test(text[i]!)) i += 1
  return i
}

/**
 * Lightweight depth-1 JSON object scanner for truncated line prefixes.
 * Never allows nested keys (e.g. `message.content[0].type` or `.id`) to shadow
 * top-level fields.
 */
function scanDepthOneObject(text: string): DepthOneFields {
  const fields: DepthOneFields = {
    strings: new Map(),
    bools: new Map(),
    ints: new Map(),
    nulls: new Set(),
    objectSlices: new Map(),
  }
  const start = text.indexOf('{')
  if (start < 0) return fields
  let i = start + 1
  while (i < text.length) {
    i = skipWhitespace(text, i)
    if (i >= text.length || text[i] === '}') break
    if (text[i] === ',') {
      i += 1
      continue
    }
    if (text[i] !== '"') break
    const keyEnd = skipJsonString(text, i)
    if (keyEnd < 0) break
    let key: string
    try {
      key = JSON.parse(text.slice(i, keyEnd + 1)) as string
    } catch {
      break
    }
    i = skipWhitespace(text, keyEnd + 1)
    if (text[i] !== ':') break
    i = skipWhitespace(text, i + 1)
    const ch = text[i]
    if (ch === '"') {
      const valEnd = skipJsonString(text, i)
      if (valEnd < 0) break
      try {
        const val = JSON.parse(text.slice(i, valEnd + 1))
        if (typeof val === 'string') fields.strings.set(key, val)
      } catch {
        fields.strings.set(key, decodeJsonFragment(text.slice(i + 1, valEnd)))
      }
      i = valEnd + 1
    } else if (ch === '{' || ch === '[') {
      if (ch === '{') fields.objectSlices.set(key, text.slice(i))
      let depth = 1
      i += 1
      while (i < text.length && depth > 0) {
        const c = text[i]
        if (c === '"') {
          const sEnd = skipJsonString(text, i)
          if (sEnd < 0) return fields
          i = sEnd + 1
          continue
        }
        if (c === '{' || c === '[') depth += 1
        else if (c === '}' || c === ']') depth -= 1
        i += 1
      }
    } else {
      const atomMatch =
        /^(true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(
          text.slice(i),
        )
      if (!atomMatch) break
      const atom = atomMatch[1]!
      if (atom === 'true' || atom === 'false') {
        fields.bools.set(key, atom === 'true')
      } else if (atom === 'null') {
        fields.nulls.add(key)
      } else if (/^-?\d+$/.test(atom)) {
        const num = Number.parseInt(atom, 10)
        if (Number.isSafeInteger(num)) fields.ints.set(key, num)
      }
      i += atom.length
    }
  }
  return fields
}

function matchTailString(tail: string, key: string): string | undefined {
  const re = new RegExp(`(?:^|[,{\\s])"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`)
  const match = re.exec(tail)
  if (!match?.[1]) return undefined
  try {
    const decoded: unknown = JSON.parse(`"${match[1]}"`)
    return typeof decoded === 'string' ? decoded : undefined
  } catch {
    return decodeJsonFragment(match[1])
  }
}

function matchTailBool(tail: string, key: string): boolean | undefined {
  const re = new RegExp(`(?:^|[,{\\s])"${key}"\\s*:\\s*(true|false)\\b`)
  const match = re.exec(tail)
  return match?.[1] ? match[1] === 'true' : undefined
}

function matchTailInt(tail: string, key: string): number | undefined {
  const re = new RegExp(`(?:^|[,{\\s])"${key}"\\s*:\\s*(-?\\d+)\\b`)
  const match = re.exec(tail)
  if (!match?.[1]) return undefined
  const num = Number.parseInt(match[1], 10)
  return Number.isSafeInteger(num) ? num : undefined
}

function extractTailObjectKeyStrings(
  tail: string,
  allowedKeys: ReadonlySet<string>,
): Map<string, string> {
  const out = new Map<string, string>()
  for (const key of allowedKeys) {
    const val = matchTailString(tail, key)
    if (val !== undefined) out.set(key, val)
  }
  return out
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
      /"output"\s*:\s*"((?:[^"\\]|\\.){0,1024})/.exec(outputSlice) ??
      /"text"\s*:\s*"((?:[^"\\]|\\.){0,1024})/.exec(outputSlice)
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
    new Set(['type', 'uuid', 'parentUuid', 'timestamp']),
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
  const toolResultMatch = /"type"\s*:\s*"tool_result"/.test(msgSlice)
  const toolUseId = toolResultMatch
    ? matchTailString(msgSlice, 'tool_use_id')
    : undefined
  const isError = toolResultMatch
    ? matchTailBool(msgSlice, 'is_error')
    : undefined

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
    ...(parentUuid
      ? { parentUuid }
      : hasParentNull
        ? { parentUuid: null }
        : {}),
    ...(timestamp ? { timestamp } : {}),
    message: {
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
    new Set(['type', 'id', 'parentId', 'timestamp']),
  )
  const type = top.strings.get('type') ?? tailStrings.get('type') ?? 'message'
  const id = top.strings.get('id') ?? tailStrings.get('id')
  const parentId = top.strings.get('parentId') ?? tailStrings.get('parentId')
  const timestamp = top.strings.get('timestamp') ?? tailStrings.get('timestamp')
  const role = msg?.strings.get('role')
  const toolCallId =
    msg?.strings.get('toolCallId') ?? msg?.strings.get('tool_use_id')
  const isError = msg?.bools.get('isError')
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
  return JSON.stringify({
    type: agyType,
    status,
    ...(stepIndex !== undefined ? { step_index: stepIndex } : {}),
    ...(toolCallId ? { tool_call_id: toolCallId } : {}),
    ...(createdAt ? { created_at: createdAt } : {}),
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
