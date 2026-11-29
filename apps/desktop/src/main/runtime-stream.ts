import type { RuntimeEvent, StreamDeltaEvent } from '@glows777/vela'
import type { Event, MessageToolCall, StreamEvent } from '../shared/bridge.ts'

const TOOL_OUTPUT_PREVIEW_MAX = 12_000

function clipToolOutput(text: string): string {
  if (text.length <= TOOL_OUTPUT_PREVIEW_MAX) return text
  return `${text.slice(0, TOOL_OUTPUT_PREVIEW_MAX)}\n…(truncated)`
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

/** Converts a Runtime tool result payload into a bounded readable preview string. */
function formatToolOutputPreview(raw: unknown): string | undefined {
  if (raw == null) return undefined
  if (typeof raw === 'string') {
    return raw ? clipToolOutput(raw) : undefined
  }
  if (typeof raw !== 'object') return String(raw)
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
    const parts = obj.value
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
    return parts.length > 0 ? clipToolOutput(parts.join('\n')) : undefined
  }
  if (Array.isArray(obj.content)) {
    const text = readTextArray(obj.content)
    if (text) return clipToolOutput(text)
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
        status: 'done',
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
      if (isError) {
        target.isError = true
        target.status = 'error'
      }
    }
  }
  return calls
}

export function extractToolResults(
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

/** Maps a high-frequency in-memory Runtime delta frame onto the unified desktop `stream` event. */
export function mapStreamDeltaEvent(
  delta: StreamDeltaEvent,
  channel: 'local' | 'lark',
): Event | undefined {
  switch (delta.type) {
    case 'text_delta':
      return {
        type: 'stream',
        channel,
        value: {
          type: 'text_delta',
          sessionId: delta.sessionId,
          runId: delta.runId,
          delta: delta.delta,
        },
      }
    case 'thinking_delta':
      return {
        type: 'stream',
        channel,
        value: {
          type: 'thinking_delta',
          sessionId: delta.sessionId,
          runId: delta.runId,
          delta: delta.delta,
        },
      }
    case 'tool_output_delta':
      return {
        type: 'stream',
        channel,
        value: {
          type: 'tool_output_delta',
          sessionId: delta.sessionId,
          runId: delta.runId,
          toolCallId: delta.toolCallId,
          toolName: delta.toolName,
          delta: delta.delta,
        },
      }
    case 'bash_output_delta':
      return {
        type: 'stream',
        channel,
        value: {
          type: 'tool_output_delta',
          sessionId: delta.sessionId,
          ...(delta.runId ? { runId: delta.runId } : {}),
          toolName: 'bash',
          delta: delta.delta,
        },
      }
    default:
      return undefined
  }
}

export function mapStreamRuntimeEvent(
  event: RuntimeEvent,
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
      const role = event.message.role
      if (role !== 'assistant' && role !== 'tool') return undefined
      return {
        type: 'message_committed',
        sessionId: event.sessionId,
        runId: event.runId,
        messageId: event.messageId,
        role,
      }
    }
    case 'run_finished':
      return {
        type: 'run_finished',
        sessionId: event.sessionId,
        runId: event.runId,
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
