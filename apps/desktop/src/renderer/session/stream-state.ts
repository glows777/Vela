import type {
  Message,
  MessageToolCall,
  StreamEvent,
} from '../../shared/bridge.ts'

type LiveToolState = MessageToolCall & {
  startedAt?: number
}

export type LiveStreamState = {
  runId: string
  text: string
  thinking: string
  thinkingActive: boolean
  tools: LiveToolState[]
}

export type LiveMessagesPatch = Record<string, Message[]>

const STREAM_TOOL_OUTPUT_TAIL_MAX = 16_000

function appendTail(current: string | undefined, delta: string): string {
  const combined = (current ?? '') + delta
  if (combined.length <= STREAM_TOOL_OUTPUT_TAIL_MAX) return combined
  return combined.slice(combined.length - STREAM_TOOL_OUTPUT_TAIL_MAX)
}

function emptyStream(runId: string): LiveStreamState {
  return {
    runId,
    text: '',
    thinking: '',
    thinkingActive: false,
    tools: [],
  }
}

function hasCommittedTool(
  messages: readonly Message[] | undefined,
  toolCallId: string,
): boolean {
  if (!messages?.length) return false
  for (let i = messages.length - 1; i >= 0; i--) {
    const tools = messages[i]?.tools
    if (tools?.some((t) => t.id === toolCallId)) return true
  }
  return false
}

function patchCommittedMessagesTool(
  messagesBySession: LiveMessagesPatch,
  sessionId: string,
  match: (tool: MessageToolCall) => boolean,
  updater: (tool: MessageToolCall) => MessageToolCall,
): { matched: boolean; messages: LiveMessagesPatch } {
  const list = messagesBySession[sessionId]
  if (!list?.length) return { matched: false, messages: messagesBySession }
  for (let mi = list.length - 1; mi >= 0; mi--) {
    const msg = list[mi]!
    if (!msg.tools?.length) continue
    const ti = msg.tools.findLastIndex(match)
    if (ti === -1) continue
    const nextTools = msg.tools.map((t, idx) => (idx === ti ? updater(t) : t))
    const nextList = list.map((m, idx) =>
      idx === mi ? { ...m, tools: nextTools } : m,
    )
    return {
      matched: true,
      messages: { ...messagesBySession, [sessionId]: nextList },
    }
  }
  return { matched: false, messages: messagesBySession }
}

/**
 * Applies a unified `stream` event across `streams` (in-flight assistant state) and, for
 * Local sessions whose `tool_call` already committed before execution, updates that tool card in place.
 */
export function applyStreamEvent(params: {
  streams: Record<string, LiveStreamState>
  messages: LiveMessagesPatch
  channel: string
  event: StreamEvent
  nowMs?: number
}): {
  streams: Record<string, LiveStreamState>
  messages: LiveMessagesPatch
} {
  const { streams, messages, channel, event, nowMs = Date.now() } = params
  const { sessionId } = event

  if (event.type === 'run_started') {
    return {
      streams: { ...streams, [sessionId]: emptyStream(event.runId) },
      messages,
    }
  }

  if (event.type === 'run_finished') {
    const cur = streams[sessionId]
    if (!cur) return { streams, messages }
    if (event.runId && cur.runId && cur.runId !== event.runId) {
      return { streams, messages }
    }
    const next = { ...streams }
    delete next[sessionId]
    return { streams: next, messages }
  }

  const cur = streams[sessionId]
  if (event.runId && cur?.runId && cur.runId !== event.runId) {
    return { streams, messages }
  }
  const active = cur ?? emptyStream(event.runId ?? '')

  switch (event.type) {
    case 'thinking_delta':
      return {
        streams: {
          ...streams,
          [sessionId]: {
            ...active,
            thinking: active.thinking + event.delta,
            thinkingActive: true,
          },
        },
        messages,
      }
    case 'text_delta':
      return {
        streams: {
          ...streams,
          [sessionId]: {
            ...active,
            thinkingActive: false,
            text: active.text + event.delta,
          },
        },
        messages,
      }
    case 'tool_started': {
      if (
        channel === 'local' &&
        hasCommittedTool(messages[sessionId], event.toolCallId)
      ) {
        const patched = patchCommittedMessagesTool(
          messages,
          sessionId,
          (t) => t.id === event.toolCallId,
          (t) => ({
            ...t,
            status: 'running',
            startedAt: nowMs,
          }),
        )
        return {
          streams: active.thinkingActive
            ? { ...streams, [sessionId]: { ...active, thinkingActive: false } }
            : streams,
          messages: patched.messages,
        }
      }
      const nextTool: LiveToolState = {
        id: event.toolCallId,
        name: event.toolName,
        ...(event.input !== undefined ? { input: event.input } : {}),
        status: 'running',
        startedAt: nowMs,
      }
      const idx = active.tools.findIndex((t) => t.id === event.toolCallId)
      const nextTools =
        idx >= 0
          ? active.tools.map((t, i) => (i === idx ? nextTool : t))
          : [...active.tools, nextTool]
      return {
        streams: {
          ...streams,
          [sessionId]: {
            ...active,
            thinkingActive: false,
            tools: nextTools,
          },
        },
        messages,
      }
    }
    case 'tool_output_delta': {
      const matchTool = (tool: MessageToolCall) =>
        event.toolCallId
          ? tool.id === event.toolCallId
          : tool.status === 'running' &&
            (!event.toolName || tool.name === event.toolName)

      const liveIdx = active.tools.findLastIndex(matchTool)
      if (liveIdx >= 0) {
        const nextTools = active.tools.map((t, i) =>
          i === liveIdx
            ? { ...t, output: appendTail(t.output, event.delta) }
            : t,
        )
        return {
          streams: {
            ...streams,
            [sessionId]: { ...active, tools: nextTools },
          },
          messages,
        }
      }
      if (channel === 'local') {
        const patched = patchCommittedMessagesTool(
          messages,
          sessionId,
          matchTool,
          (t) => ({ ...t, output: appendTail(t.output, event.delta) }),
        )
        if (patched.matched) return { streams, messages: patched.messages }
      }
      return { streams, messages }
    }
    case 'tool_finished': {
      const updateTool = (t: LiveToolState): LiveToolState => {
        const elapsed =
          event.durationMs ??
          (t.startedAt !== undefined
            ? Math.max(0, nowMs - t.startedAt)
            : undefined)
        const nextOutput =
          event.output !== undefined && event.output !== ''
            ? event.output
            : t.output
        return {
          ...t,
          status: event.isError ? 'error' : 'done',
          isError: event.isError,
          ...(elapsed !== undefined ? { durationMs: elapsed } : {}),
          ...(nextOutput !== undefined ? { output: nextOutput } : {}),
        }
      }
      let nextStreams = streams
      const liveIdx = active.tools.findIndex((t) => t.id === event.toolCallId)
      if (liveIdx >= 0) {
        const nextTools = active.tools.map((t, i) =>
          i === liveIdx ? updateTool(t) : t,
        )
        nextStreams = {
          ...streams,
          [sessionId]: { ...active, tools: nextTools },
        }
      }
      if (channel === 'local') {
        const patched = patchCommittedMessagesTool(
          messages,
          sessionId,
          (t) => t.id === event.toolCallId,
          (t) => updateTool(t as LiveToolState),
        )
        if (patched.matched) {
          return { streams: nextStreams, messages: patched.messages }
        }
      }
      return { streams: nextStreams, messages }
    }
    case 'message_committed': {
      if (channel === 'local' && event.role === 'assistant' && cur) {
        const stillRunning = cur.tools.filter((t) => t.status === 'running')
        return {
          streams: {
            ...streams,
            [sessionId]: {
              ...cur,
              text: '',
              thinking: '',
              thinkingActive: false,
              tools: stillRunning,
            },
          },
          messages,
        }
      }
      return { streams, messages }
    }
  }
}
