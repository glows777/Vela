import type {
  RuntimeEvent,
  StreamDeltaEvent,
  VelaRuntime,
} from '@glows777/vela'
import type { Event, MessageToolCall, StreamEvent } from '../shared/bridge.ts'

const TOOL_OUTPUT_PREVIEW_MAX = 12_000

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
      if (part.type === 'text' && typeof part.text === 'string') {
        return part.text
      }
      if (part.type === 'image') return '[image]'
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
      return clipToolOutput(JSON.stringify(obj.value, null, 2))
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
    return clipToolOutput(JSON.stringify(raw, null, 2))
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

export function extractToolCalls(content: unknown): MessageToolCall[] {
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
        ...(rec.input !== undefined ? { input: rec.input } : {}),
        status: 'pending',
      }
      calls.push(entry)
      byId.set(entry.id, entry)
    } else if (
      rec.type === 'tool_result' &&
      typeof rec.toolCallId === 'string'
    ) {
      const target = byId.get(rec.toolCallId)
      if (!target) continue
      const isError = isToolResultError(rec)
      const output = formatToolOutputPreview(rec.output)
      if (output !== undefined) target.output = output
      target.status = isError ? 'error' : 'done'
      if (isError) {
        target.isError = true
      }
    }
  }
  return calls
}

function extractToolResults(
  content: unknown,
): Array<{ toolCallId: string; output?: string; isError: boolean }> {
  if (!Array.isArray(content)) return []
  const results: Array<{
    toolCallId: string
    output?: string
    isError: boolean
  }> = []
  for (const part of content) {
    if (typeof part !== 'object' || part === null) continue
    const rec = part as Record<string, unknown>
    if (rec.type !== 'tool_result' || typeof rec.toolCallId !== 'string') {
      continue
    }
    const isError = isToolResultError(rec)
    const output = formatToolOutputPreview(rec.output)
    results.push({
      toolCallId: rec.toolCallId,
      ...(output !== undefined ? { output } : {}),
      isError,
    })
  }
  return results
}

/** Applies persisted `tool_result` outputs and errors onto matching `tool_call` entries. */
export function foldToolResults(
  content: unknown,
  byId: ReadonlyMap<string, MessageToolCall>,
): void {
  for (const res of extractToolResults(content)) {
    const target = byId.get(res.toolCallId)
    if (!target) continue
    target.status = res.isError ? 'error' : 'done'
    if (res.output !== undefined) target.output = res.output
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
          input: delta.toolCall.input,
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
  options?: { deltaSeq?: number },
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
        input: event.input,
      }
    case 'tool_finished': {
      const output = formatToolOutputPreview(event.result)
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
        ...(output !== undefined ? { output } : {}),
      }
    }
    case 'message_committed': {
      if (!isStreamStepCommit(event)) return undefined
      return {
        type: 'message_committed',
        sessionId: event.sessionId,
        runId: event.runId,
        messageId: event.messageId,
        role: event.message.role,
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
