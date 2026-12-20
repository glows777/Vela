import type {
  RuntimeEvent,
  StreamDeltaEvent,
  VelaRuntime,
} from '@glows777/vela'
import type { Event, MessageToolCall, StreamEvent } from '../shared/bridge.ts'
import { extractToolMcpApp } from './artifacts/mcp-tool-meta.ts'
import {
  isOutputImagePart,
  outputBlocks,
  sourcePart,
} from './output-image-parts.ts'

const TOOL_OUTPUT_PREVIEW_MAX = 12_000
const TOOL_INPUT_LEAF_MAX = 12_000
const TOOL_INPUT_TOTAL_MAX = 24_000
const TOOL_INPUT_MAX_DEPTH = 64
const TRUNCATION_SUFFIX = '\n…(truncated)'
const TRUNCATION_SUFFIX_JSON_LEN = JSON.stringify(TRUNCATION_SUFFIX).length
const TOOL_INPUT_META_KEYS = new Set([
  'path',
  'file_path',
  'command',
  'pattern',
  'query',
  'url',
  'id',
])
const TOOL_INPUT_STRUCTURAL_KEYS = new Set([
  'old_string',
  'new_string',
  'oldText',
  'newText',
  'edits',
  'todos',
  'items',
])

function sliceUtf16Safe(text: string, maxUnits: number): string {
  if (maxUnits <= 0) return ''
  if (text.length <= maxUnits) return text
  const code = text.charCodeAt(maxUnits - 1)
  const end = code >= 0xd800 && code <= 0xdbff ? maxUnits - 1 : maxUnits
  return text.slice(0, end)
}

function minSerializedCost(value: unknown): number {
  if (value === null || value === true) return 4
  if (value === false) return 5
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value).length : 4
  }
  return 2
}

function fitsToolInput(
  value: unknown,
  budget: { remaining: number },
  ancestors: Set<object>,
  depth = 0,
): boolean {
  if (value === undefined) return true
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'number'
  ) {
    budget.remaining -= minSerializedCost(value)
    return budget.remaining >= 0
  }
  if (typeof value === 'string') {
    if (value.length > TOOL_INPUT_LEAF_MAX) return false
    if (value.length + 2 > budget.remaining) return false
    budget.remaining -= JSON.stringify(value).length
    return budget.remaining >= 0
  }
  if (
    typeof value !== 'object' ||
    ancestors.has(value) ||
    depth >= TOOL_INPUT_MAX_DEPTH
  ) {
    return false
  }
  ancestors.add(value)
  try {
    budget.remaining -= 2
    if (budget.remaining < 0) return false
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        if (i > 0) budget.remaining -= 1
        if (budget.remaining < 0) return false
        const item = value[i]
        if (
          !fitsToolInput(
            item === undefined ? null : item,
            budget,
            ancestors,
            depth + 1,
          )
        )
          return false
      }
      return true
    }
    let first = true
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined) continue
      if (!first) budget.remaining -= 1
      first = false
      budget.remaining -= JSON.stringify(key).length + 1
      if (budget.remaining < 0) return false
      if (!fitsToolInput(entry, budget, ancestors, depth + 1)) return false
    }
    return true
  } finally {
    ancestors.delete(value)
  }
}

function clipStringLeaf(text: string, maxSerialized: number): string {
  if (maxSerialized <= 2) return ''
  if (text.length <= TOOL_INPUT_LEAF_MAX && text.length + 2 <= maxSerialized) {
    if (JSON.stringify(text).length <= maxSerialized) return text
  }
  if (maxSerialized <= TRUNCATION_SUFFIX_JSON_LEN) {
    const label = '…(truncated)'
    let allowed = Math.min(label.length, Math.max(0, maxSerialized - 2))
    let short = sliceUtf16Safe(label, allowed)
    while (short.length > 0 && JSON.stringify(short).length > maxSerialized) {
      allowed -= 1
      short = sliceUtf16Safe(label, allowed)
    }
    return short
  }
  let allowed = Math.min(
    TOOL_INPUT_LEAF_MAX,
    maxSerialized - TRUNCATION_SUFFIX_JSON_LEN,
  )
  let clipped = sliceUtf16Safe(text, allowed)
  while (
    clipped.length > 0 &&
    JSON.stringify(`${clipped}${TRUNCATION_SUFFIX}`).length > maxSerialized
  ) {
    allowed = Math.floor((allowed * 3) / 4)
    clipped = sliceUtf16Safe(text, allowed)
  }
  return `${clipped}${TRUNCATION_SUFFIX}`
}

function toolInputKeyPriority(key: string, value: unknown): number {
  if (TOOL_INPUT_META_KEYS.has(key)) return 0
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'number' ||
    (typeof value === 'string' && value.length <= 64)
  ) {
    return 1
  }
  if (TOOL_INPUT_STRUCTURAL_KEYS.has(key)) return 2
  return 3
}

function clipToolInputNode(
  value: unknown,
  budget: { remaining: number },
  ancestors: Set<object>,
  depth: number,
  maxForNode?: number,
): unknown {
  const cap =
    maxForNode === undefined
      ? budget.remaining
      : Math.min(budget.remaining, maxForNode)
  if (value === undefined) return undefined
  if (value === null || typeof value === 'boolean') {
    budget.remaining -= minSerializedCost(value)
    return value
  }
  if (typeof value === 'number') {
    const encoded = Number.isFinite(value) ? value : null
    budget.remaining -= minSerializedCost(encoded)
    return encoded
  }
  if (typeof value === 'string' || typeof value !== 'object') {
    const raw = typeof value === 'string' ? value : String(value)
    const out = clipStringLeaf(raw, Math.max(2, cap))
    budget.remaining -= JSON.stringify(out).length
    return out
  }
  if (ancestors.has(value)) {
    const out = clipStringLeaf('[circular]', Math.max(2, cap))
    budget.remaining -= JSON.stringify(out).length
    return out
  }
  if (depth >= TOOL_INPUT_MAX_DEPTH) {
    const out = clipStringLeaf('[max depth]', Math.max(2, cap))
    budget.remaining -= JSON.stringify(out).length
    return out
  }
  ancestors.add(value)
  try {
    const nodeLimit =
      maxForNode === undefined ? Infinity : Math.max(0, maxForNode - 2)
    budget.remaining -= 2
    const startRemaining = budget.remaining
    if (Array.isArray(value)) {
      const out: unknown[] = []
      for (let i = 0; i < value.length; i++) {
        const item = value[i] === undefined ? null : value[i]
        const sep = out.length > 0 ? 1 : 0
        const avail =
          Math.min(
            budget.remaining,
            nodeLimit - (startRemaining - budget.remaining),
          ) - sep
        if (avail < minSerializedCost(item)) break
        budget.remaining -= sep
        const share = Math.max(
          minSerializedCost(item),
          Math.floor(avail / Math.max(1, value.length - i)),
        )
        out.push(clipToolInputNode(item, budget, ancestors, depth + 1, share))
      }
      return out
    }
    const entries = Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .sort(
        ([ka, va], [kb, vb]) =>
          toolInputKeyPriority(ka, va) - toolInputKeyPriority(kb, vb),
      )
    const out: Record<string, unknown> = {}
    let first = true
    for (let i = 0; i < entries.length; i++) {
      const [key, entry] = entries[i]!
      const sep = first ? 0 : 1
      const keyCost = JSON.stringify(key).length + 1
      const avail =
        Math.min(
          budget.remaining,
          nodeLimit - (startRemaining - budget.remaining),
        ) - sep
      const minVal = minSerializedCost(entry)
      if (avail < keyCost + minVal) continue
      const valAvail = avail - keyCost
      const tier = toolInputKeyPriority(key, entry)
      let sameTier = 1
      if (tier === 0 || tier >= 2) {
        for (let j = i + 1; j < entries.length; j++) {
          if (toolInputKeyPriority(entries[j]![0], entries[j]![1]) === tier) {
            sameTier += 1
          }
        }
      }
      const share =
        sameTier > 1
          ? Math.max(minVal, Math.floor(valAvail / sameTier))
          : valAvail
      budget.remaining -= sep + keyCost
      first = false
      Object.defineProperty(out, key, {
        value: clipToolInputNode(entry, budget, ancestors, depth + 1, share),
        enumerable: true,
        configurable: true,
        writable: true,
      })
    }
    return out
  } finally {
    ancestors.delete(value)
  }
}

/** Bounds a projected `tool.input` for IPC while preserving object shape and metadata keys. */
export function clipToolInput(input: unknown): unknown {
  if (
    input === undefined ||
    input === null ||
    typeof input === 'boolean' ||
    typeof input === 'number'
  ) {
    return input
  }
  if (typeof input === 'string') {
    if (
      input.length <= TOOL_INPUT_LEAF_MAX &&
      JSON.stringify(input).length <= TOOL_INPUT_TOTAL_MAX
    ) {
      return input
    }
    return clipStringLeaf(input, TOOL_INPUT_TOTAL_MAX)
  }
  if (
    fitsToolInput(input, { remaining: TOOL_INPUT_TOTAL_MAX }, new Set<object>())
  ) {
    return input
  }
  return clipToolInputNode(
    input,
    { remaining: TOOL_INPUT_TOTAL_MAX },
    new Set<object>(),
    0,
  )
}

function clipToolOutput(text: string): string {
  if (text.length <= TOOL_OUTPUT_PREVIEW_MAX) return text
  return `${text.slice(0, TOOL_OUTPUT_PREVIEW_MAX)}\n…(truncated)`
}

function clipToolOutputTail(text: string): string {
  if (text.length <= TOOL_OUTPUT_PREVIEW_MAX) return text
  return `…(truncated)\n${text.slice(text.length - TOOL_OUTPUT_PREVIEW_MAX)}`
}

function readTextArray(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .filter(
      (part): part is { type: string; text: string } =>
        typeof part === 'object' &&
        part !== null &&
        (part as { type?: unknown }).type === 'text' &&
        typeof (part as { text?: unknown }).text === 'string',
    )
    .map((part) => part.text)
    .join('\n')
}

function formatContentParts(content: readonly unknown[]): string | undefined {
  const parts = content
    .map((item) => {
      if (typeof item !== 'object' || item === null) return ''
      const part = item as Record<string, unknown>
      if (
        (part.type === 'text' || part.type === 'inputText') &&
        typeof part.text === 'string'
      ) {
        return part.text
      }
      if (isOutputImagePart(part)) return '[image]'
      return ''
    })
    .filter(Boolean)
  return parts.length > 0 ? parts.join('\n') : undefined
}

export function parseToolOutputDelta(
  raw: string,
): { text: string; replace: boolean } | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (typeof parsed === 'object' && parsed !== null) {
        const obj = parsed as Record<string, unknown>
        if (Array.isArray(obj.content)) {
          const text = readTextArray(obj.content)
          return text
            ? { text: clipToolOutputTail(text), replace: true }
            : undefined
        }
        const formatted = formatToolOutputPreview(obj)
        return formatted ? { text: formatted, replace: true } : undefined
      }
    } catch {
      // Plain text starting with `{` — fall through to incremental delta.
    }
  }
  return { text: raw, replace: false }
}

/** Converts a Runtime tool result payload into a bounded readable preview string. */
export function formatToolOutputPreview(raw: unknown): string | undefined {
  if (raw == null) return undefined
  if (isOutputImagePart(raw)) return '[image]'
  if (typeof raw === 'string') {
    return raw ? clipToolOutput(raw) : undefined
  }
  if (typeof raw !== 'object') return String(raw)
  if (Array.isArray(raw)) {
    const formatted = formatContentParts(raw)
    if (formatted) return clipToolOutput(formatted)
  }
  const obj = raw as Record<string, unknown>
  if (
    (obj.type === 'text' || obj.type === 'error-text') &&
    typeof obj.value === 'string'
  ) {
    return obj.value ? clipToolOutput(obj.value) : undefined
  }
  if (obj.type === 'execution-denied') {
    return typeof obj.reason === 'string' && obj.reason
      ? obj.reason
      : 'Execution denied'
  }
  if ((obj.type === 'json' || obj.type === 'error-json') && 'value' in obj) {
    try {
      return clipToolOutput(
        JSON.stringify(
          obj.value,
          (_key, value) => (isOutputImagePart(value) ? '[image]' : value),
          2,
        ),
      )
    } catch {
      return String(obj.value)
    }
  }
  if (obj.type === 'content' && Array.isArray(obj.value)) {
    const formatted = formatContentParts(obj.value)
    return formatted ? clipToolOutput(formatted) : undefined
  }
  if (Array.isArray(obj.content)) {
    const formatted = formatContentParts(obj.content)
    if (formatted) return clipToolOutput(formatted)
  }
  try {
    return clipToolOutput(
      JSON.stringify(
        raw,
        (_key, value) => (isOutputImagePart(value) ? '[image]' : value),
        2,
      ),
    )
  } catch {
    return undefined
  }
}

export function extractThinkingText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined
  const parts = content
    .filter(
      (part): part is { type: string; text: string } =>
        typeof part === 'object' &&
        part !== null &&
        (part as { type?: unknown }).type === 'thinking' &&
        typeof (part as { text?: unknown }).text === 'string',
    )
    .map((part) => part.text.trim())
    .filter(Boolean)
  return parts.length > 0 ? parts.join('\n\n') : undefined
}

function isToolResultError(rec: Record<string, unknown>): boolean {
  if (rec.isError === true) return true
  const out = rec.output
  if (typeof out !== 'object' || out === null) return false
  const outRec = out as Record<string, unknown>
  return (
    outRec.type === 'error-text' ||
    outRec.type === 'error-json' ||
    outRec.type === 'execution-denied' ||
    (outRec.type === 'content' && outRec.isError === true)
  )
}

export function extractToolCalls(
  content: unknown,
  source?: ToolResultSource,
): MessageToolCall[] {
  if (!Array.isArray(content)) return []
  const calls: MessageToolCall[] = []
  const byId = new Map<string, MessageToolCall>()
  for (const part of content) {
    if (typeof part !== 'object' || part === null) continue
    const rec = part as Record<string, unknown>
    if (
      rec.type === 'tool_call' &&
      typeof rec.toolCallId === 'string' &&
      typeof rec.toolName === 'string'
    ) {
      const entry: MessageToolCall = {
        id: rec.toolCallId,
        name: rec.toolName,
        ...(rec.input !== undefined ? { input: clipToolInput(rec.input) } : {}),
        status: 'pending',
      }
      calls.push(entry)
      byId.set(entry.id, entry)
    }
  }
  foldToolResults(content, byId, source)
  return calls
}

type ToolResultSource = { id: string; details?: unknown }

function extractToolResults(content: unknown, source?: ToolResultSource) {
  if (!Array.isArray(content)) return []
  const detailsByCall =
    source?.details &&
    typeof source.details === 'object' &&
    !Array.isArray(source.details)
      ? (source.details as Record<string, unknown>)
      : undefined
  return content.flatMap(
    (
      part,
      index,
    ): (Pick<MessageToolCall, 'output' | 'resultBlocks' | 'mcpApp'> & {
      toolCallId: string
      isError: boolean
      callDetails?: unknown
    })[] => {
      if (part?.type !== 'tool_result' || typeof part.toolCallId !== 'string')
        return []
      const { toolCallId } = part
      const output = formatToolOutputPreview(part.output)
      const refs = source && sourcePart(source.details, source.id, index)
      const resultBlocks =
        refs &&
        outputBlocks(part.output, undefined, (item) => ({
          kind: 'message',
          ...refs,
          callId: toolCallId,
          item,
        }))
      const isError = isToolResultError(part)
      const callDetails = detailsByCall?.[toolCallId]
      const mcpApp =
        !isError && typeof part.toolName === 'string'
          ? extractToolMcpApp(part.toolName, callDetails)
          : undefined
      return [
        {
          toolCallId,
          isError,
          ...(output !== undefined && { output }),
          ...(resultBlocks && { resultBlocks }),
          ...(mcpApp && { mcpApp }),
          ...(callDetails !== undefined && { callDetails }),
        },
      ]
    },
  )
}

/** Applies persisted `tool_result` outputs and errors onto matching `tool_call` entries. */
export function foldToolResults(
  content: unknown,
  byId: ReadonlyMap<string, MessageToolCall>,
  source?: ToolResultSource,
): void {
  for (const res of extractToolResults(content, source)) {
    const target = byId.get(res.toolCallId)
    if (!target) continue
    target.status = res.isError ? 'error' : 'done'
    if (res.output !== undefined) target.output = res.output
    if (res.resultBlocks) target.resultBlocks = res.resultBlocks
    const mcpApp =
      res.mcpApp ??
      (!res.isError
        ? extractToolMcpApp(target.name, res.callDetails)
        : undefined)
    if (mcpApp) target.mcpApp = mcpApp
    if (res.isError) target.isError = true
  }
}

/** Maps a high-frequency in-memory Runtime delta frame onto the unified desktop `stream` event. */
export function mapStreamDeltaEvent(
  delta: StreamDeltaEvent,
  channel: 'local' | 'lark',
  sourceMessageId?: string,
): Event | undefined {
  switch (delta.type) {
    case 'reasoning_state':
      return {
        type: 'stream',
        channel,
        value: {
          type: delta.type,
          sessionId: delta.sessionId,
          runId: delta.runId,
          active: delta.active,
          seq: delta.seq,
          ...(sourceMessageId ? { sourceMessageId } : {}),
        },
      }
    case 'text_delta':
    case 'commentary_delta':
      return {
        type: 'stream',
        channel,
        value: {
          type: 'text_delta',
          contentIndex: delta.contentIndex,
          ...(delta.type === 'commentary_delta' ? { commentary: true } : {}),
          ...(sourceMessageId ? { sourceMessageId } : {}),
          sessionId: delta.sessionId,
          runId: delta.runId,
          delta: delta.delta,
          ...(typeof delta.seq === 'number' ? { seq: delta.seq } : {}),
        },
      }
    case 'thinking_delta':
      return {
        type: 'stream',
        channel,
        value: {
          type: 'thinking_delta',
          contentIndex: delta.contentIndex,
          ...(sourceMessageId ? { sourceMessageId } : {}),
          sessionId: delta.sessionId,
          runId: delta.runId,
          delta: delta.delta,
          ...(typeof delta.seq === 'number' ? { seq: delta.seq } : {}),
        },
      }
    case 'toolcall_end':
      return {
        type: 'stream',
        channel,
        value: {
          type: delta.type,
          sessionId: delta.sessionId,
          runId: delta.runId,
          seq: delta.seq,
          contentIndex: delta.contentIndex,
          ...(sourceMessageId ? { sourceMessageId } : {}),
          toolCallId: delta.toolCall.toolCallId,
          toolName: delta.toolCall.toolName,
          input: clipToolInput(delta.toolCall.input),
        },
      }
    case 'tool_output_delta': {
      const parsed = parseToolOutputDelta(delta.delta)
      if (!parsed) return undefined
      return {
        type: 'stream',
        channel,
        value: {
          type: 'tool_output_delta',
          sessionId: delta.sessionId,
          runId: delta.runId,
          toolCallId: delta.toolCallId,
          toolName: delta.toolName,
          delta: parsed.text,
          ...(parsed.replace ? { replace: true } : {}),
          ...(typeof delta.seq === 'number' ? { seq: delta.seq } : {}),
        },
      }
    }
    case 'bash_output_delta':
      // Interactive CLI `execBash` (`bashId`) output is separate from agent tool cards.
      return undefined
    default:
      return undefined
  }
}

export function isStreamStepCommit(
  event: RuntimeEvent,
): event is Extract<RuntimeEvent, { type: 'message_committed' }> {
  return (
    event.type === 'message_committed' &&
    (event.message.role === 'assistant' || event.message.role === 'tool')
  )
}

export function mapStreamRuntimeEvent(
  event: RuntimeEvent,
  options?: { deltaSeq?: number; replayed?: boolean },
): StreamEvent | undefined {
  switch (event.type) {
    case 'run_started':
      return {
        type: 'run_started',
        sessionId: event.sessionId,
        runId: event.runId,
      }
    case 'tool_started':
      return {
        type: 'tool_started',
        sessionId: event.sessionId,
        runId: event.runId,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        input: clipToolInput(event.input),
        ...(options?.replayed ? { replayed: true as const } : {}),
      }
    case 'tool_finished': {
      const resultBlocks = outputBlocks(
        event.result,
        event.isError ? undefined : event.toolName,
        (item) => ({
          kind: 'event',
          seq: event.seq,
          runId: event.runId,
          callId: event.toolCallId,
          item,
        }),
      )
      const output = resultBlocks
        ? undefined
        : formatToolOutputPreview(event.result)
      const mcpApp = event.isError
        ? undefined
        : extractToolMcpApp(event.toolName, event.details)
      return {
        type: 'tool_finished',
        sessionId: event.sessionId,
        runId: event.runId,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        isError: event.isError,
        ...(event.durationMs !== undefined
          ? { durationMs: event.durationMs }
          : {}),
        ...(options?.replayed ? { replayed: true as const } : {}),
        ...(output !== undefined ? { output } : {}),
        ...(resultBlocks && { resultBlocks }),
        ...(mcpApp && { mcpApp }),
      }
    }
    case 'message_committed': {
      if (!isStreamStepCommit(event)) return undefined
      const role = event.message.role
      const toolImages =
        role === 'tool'
          ? extractToolResults(event.message.content, {
              id: event.messageId,
            }).flatMap(({ toolCallId, resultBlocks }) =>
              resultBlocks ? [{ toolCallId, resultBlocks }] : [],
            )
          : []
      return {
        type: 'message_committed',
        sessionId: event.sessionId,
        runId: event.runId,
        messageId: event.messageId,
        role,
        ...(toolImages.length > 0 && { toolImages }),
        ...(options?.deltaSeq !== undefined
          ? { deltaSeq: options.deltaSeq }
          : {}),
      }
    }
    case 'run_finished':
      return {
        type: 'run_finished',
        sessionId: event.sessionId,
        runId: event.runId,
        ...(event.status === 'waiting_human' ? { suspended: true } : {}),
      }
    case 'auto_retry_start':
      return {
        type: 'run_started',
        sessionId: event.sessionId,
        runId: event.runId,
        reset: true,
      }
    case 'session_reset':
      return {
        type: 'run_finished',
        sessionId: event.sessionId,
        runId: '',
      }
    default:
      return undefined
  }
}

/** Fail-closed check for whether Lark integration is currently enabled on the runtime. */
export async function isLarkChannelEnabled(rt: VelaRuntime): Promise<boolean> {
  try {
    const state = await rt.settings.get()
    return state.lark.enabled
  } catch {
    try {
      const statuses = await rt.channels.list()
      return statuses.find((s) => s.name === 'lark')?.enabled === true
    } catch {
      return false
    }
  }
}
