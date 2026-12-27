import type {
  RuntimeEvent,
  StreamDeltaEvent,
  VelaRuntime,
} from '@glows777/vela'
import type { Event, StreamEvent } from '../shared/bridge.ts'
import { extractToolMcpApp } from './artifacts/mcp-tool-meta.ts'
import {
  clipToolInput,
  extractContentText,
  extractToolCalls,
  extractToolResults,
  foldToolResults,
  formatToolOutputPreview,
} from './herdr/vela-message-helpers.ts'
import { outputBlocks } from './output-image-parts.ts'

export {
  clipToolInput,
  extractToolCalls,
  foldToolResults,
  formatToolOutputPreview,
}

const TOOL_OUTPUT_PREVIEW_MAX = 12_000

function clipToolOutputTail(text: string): string {
  if (text.length <= TOOL_OUTPUT_PREVIEW_MAX) return text
  return `…(truncated)\n${text.slice(text.length - TOOL_OUTPUT_PREVIEW_MAX)}`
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
          const text = extractContentText(obj.content)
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

function isStreamStepCommit(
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
