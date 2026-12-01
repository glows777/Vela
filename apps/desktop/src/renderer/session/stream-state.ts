import type {
  Message,
  MessageToolCall,
  StreamEvent,
} from '../../shared/bridge.ts'

type LiveToolState = MessageToolCall & {
  startedAt?: number
}

export type LiveStreamState = {
  channel: 'local' | 'lark'
  runId: string
  text: string
  thinking: string
  thinkingActive: boolean
  tools: LiveToolState[]
  textStepCommitted?: boolean
  thinkingStepCommitted?: boolean
}

export type LiveMessagesPatch = Record<string, Message[]>
export type FinishedRunsPatch = Record<string, string[]>

const STREAM_TOOL_OUTPUT_TAIL_MAX = 16_000
const FINISHED_RUNS_LIMIT = 8

function clipTail(text: string): string {
  if (text.length <= STREAM_TOOL_OUTPUT_TAIL_MAX) return text
  return text.slice(text.length - STREAM_TOOL_OUTPUT_TAIL_MAX)
}

function appendTail(current: string | undefined, delta: string): string {
  return clipTail((current ?? '') + delta)
}

function appendStepBlock(
  current: string,
  delta: string,
  separateStep?: boolean,
): string {
  if (!separateStep || !current || !delta) return current + delta
  if (current.endsWith('\n\n') || delta.startsWith('\n\n')) {
    return current + delta
  }
  const joiner =
    current.endsWith('\n') || delta.startsWith('\n') ? '\n' : '\n\n'
  return `${current}${joiner}${delta}`
}

function emptyStream(
  runId: string,
  channel: 'local' | 'lark',
): LiveStreamState {
  return {
    channel,
    runId,
    text: '',
    thinking: '',
    thinkingActive: false,
    tools: [],
  }
}

function recordFinishedRun(
  finishedRuns: FinishedRunsPatch,
  sessionId: string,
  runId: string | undefined,
): FinishedRunsPatch {
  if (!runId) return finishedRuns
  const prev = finishedRuns[sessionId] ?? []
  const next = [...prev.filter((id) => id !== runId), runId].slice(
    -FINISHED_RUNS_LIMIT,
  )
  return { ...finishedRuns, [sessionId]: next }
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
  finishedRuns?: FinishedRunsPatch
  channel: string
  event: StreamEvent
  nowMs?: number
}): {
  streams: Record<string, LiveStreamState>
  messages: LiveMessagesPatch
  finishedRuns: FinishedRunsPatch
} {
  const {
    streams,
    messages,
    finishedRuns = {},
    channel,
    event,
    nowMs = Date.now(),
  } = params
  const { sessionId } = event
  const streamChannel: 'local' | 'lark' = channel === 'lark' ? 'lark' : 'local'
  const isFinishedRun = (runId: string | undefined) =>
    Boolean(runId && finishedRuns[sessionId]?.includes(runId))

  if (event.type === 'run_started') {
    if (!event.reset && isFinishedRun(event.runId)) {
      return { streams, messages, finishedRuns }
    }
    const existing = streams[sessionId]
    if (!event.reset && existing && existing.runId === event.runId) {
      return { streams, messages, finishedRuns }
    }
    return {
      streams: {
        ...streams,
        [sessionId]: emptyStream(event.runId, streamChannel),
      },
      messages,
      finishedRuns,
    }
  }

  if (event.type === 'run_finished') {
    const nextFinished = recordFinishedRun(finishedRuns, sessionId, event.runId)
    const cur = streams[sessionId]
    if (!cur) return { streams, messages, finishedRuns: nextFinished }
    if (event.runId && cur.runId && cur.runId !== event.runId) {
      return { streams, messages, finishedRuns: nextFinished }
    }
    const next = { ...streams }
    delete next[sessionId]
    return { streams: next, messages, finishedRuns: nextFinished }
  }

  const cur = streams[sessionId]
  if (isFinishedRun(event.runId)) {
    return { streams, messages, finishedRuns }
  }
  if (event.runId && cur?.runId && cur.runId !== event.runId) {
    return { streams, messages, finishedRuns }
  }
  const active = cur ?? emptyStream(event.runId ?? '', streamChannel)

  switch (event.type) {
    case 'thinking_delta':
      return {
        streams: {
          ...streams,
          [sessionId]: {
            ...active,
            thinking: appendStepBlock(
              active.thinking,
              event.delta,
              active.thinkingStepCommitted,
            ),
            thinkingActive: true,
            thinkingStepCommitted: false,
          },
        },
        messages,
        finishedRuns,
      }
    case 'text_delta':
      return {
        streams: {
          ...streams,
          [sessionId]: {
            ...active,
            thinkingActive: false,
            text: appendStepBlock(
              active.text,
              event.delta,
              active.textStepCommitted,
            ),
            textStepCommitted: false,
          },
        },
        messages,
        finishedRuns,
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
          finishedRuns,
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
        finishedRuns,
      }
    }
    case 'tool_output_delta': {
      if (!event.toolCallId) return { streams, messages, finishedRuns }
      const matchTool = (tool: MessageToolCall) => tool.id === event.toolCallId
      const nextOutput = (prev: string | undefined) =>
        event.replace ? clipTail(event.delta) : appendTail(prev, event.delta)

      const liveIdx = active.tools.findLastIndex(matchTool)
      if (liveIdx >= 0) {
        const nextTools = active.tools.map((t, i) =>
          i === liveIdx ? { ...t, output: nextOutput(t.output) } : t,
        )
        return {
          streams: {
            ...streams,
            [sessionId]: { ...active, tools: nextTools },
          },
          messages,
          finishedRuns,
        }
      }
      if (channel === 'local') {
        const patched = patchCommittedMessagesTool(
          messages,
          sessionId,
          matchTool,
          (t) => ({
            ...t,
            status: t.status === 'pending' ? 'running' : t.status,
            output: nextOutput(t.output),
          }),
        )
        if (patched.matched) {
          return { streams, messages: patched.messages, finishedRuns }
        }
      }
      return { streams, messages, finishedRuns }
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
          return {
            streams: nextStreams,
            messages: patched.messages,
            finishedRuns,
          }
        }
      }
      return { streams: nextStreams, messages, finishedRuns }
    }
    case 'message_committed': {
      if (event.role === 'assistant' && cur) {
        if (channel === 'local') {
          const stillRunning = cur.tools.filter((t) => t.status === 'running')
          return {
            streams: {
              ...streams,
              [sessionId]: {
                ...cur,
                text: '',
                thinking: '',
                thinkingActive: false,
                textStepCommitted: false,
                thinkingStepCommitted: false,
                tools: stillRunning,
              },
            },
            messages,
            finishedRuns,
          }
        }
        return {
          streams: {
            ...streams,
            [sessionId]: {
              ...cur,
              thinkingActive: false,
              textStepCommitted: Boolean(cur.text),
              thinkingStepCommitted: Boolean(cur.thinking),
            },
          },
          messages,
          finishedRuns,
        }
      }
      return { streams, messages, finishedRuns }
    }
  }
}

/**
 * The live turn to draw after taking away an answer the committed messages already show. A commit
 * can reach `messages` before the stream is cleared (a history read, a hydration replay of a running
 * run, or any path that adds a message without going through the read), so stripping only on reads
 * leaves a window where the same answer renders twice: once committed, once live. Deriving it at
 * render time closes that window whichever event committed the text, on every channel.
 *
 * Only an exact duplicate is dropped here. Text that merely opens with the committed words is left
 * alone: a Local run empties its buffer when a step commits, so what it streams next is a new step
 * even when it repeats the previous one's opening, and cutting that would hide real output. The
 * prefix rule stays in `stripCommittedStreamTurn`, where a Lark read commits text the buffer still
 * holds.
 */
export function visibleStream(
  streams: Record<string, LiveStreamState>,
  sessionId: string,
  messages: readonly Message[],
): LiveStreamState | undefined {
  const cur = streams[sessionId]
  if (!cur?.text.trim()) return cur
  const committed = committedAnswersFor(messages)
  if (committed.length === 0) return cur
  const text = cur.text.trim()
  const duplicate = text === committed.join('\n\n') || text === committed.at(-1)
  if (!duplicate) return cur
  return {
    ...cur,
    text: '',
    thinking: '',
    thinkingStepCommitted: false,
  }
}

/** The assistant text committed since the last person's message, oldest first. */
function committedAnswersFor(messages: readonly Message[]): string[] {
  const texts: string[] = []
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!
    if (message.role === 'user' || message.postedByApp) break
    if (message.role === 'assistant' && message.text.trim())
      texts.unshift(message.text.trim())
  }
  return texts
}

/**
 * Clears text/thinking from an active Lark `LiveStreamState` once `channel_history_changed` has
 * already committed that step into `messages[sessionId]`, preventing duplicate turns. A Lark group
 * keeps a step's text in the buffer until a read commits it, so a read can also find the buffer
 * holding committed text plus the step that follows — hence the prefix rule here, which the render
 * path does not use.
 */
export function stripCommittedStreamTurn(
  streams: Record<string, LiveStreamState>,
  sessionId: string,
  committedMessages: readonly Message[],
): Record<string, LiveStreamState> {
  const cur = streams[sessionId]
  if (cur?.channel !== 'lark') return streams
  const currentTurnCommitted = committedAnswersFor(committedMessages)
  if (currentTurnCommitted.length === 0) return streams
  const combinedCommitted = currentTurnCommitted.join('\n\n')
  const trimmedStream = cur.text.trim()
  if (!trimmedStream) return streams

  let remainingText = cur.text
  if (
    trimmedStream === combinedCommitted ||
    trimmedStream === currentTurnCommitted.at(-1)
  ) {
    remainingText = ''
  } else if (trimmedStream.startsWith(`${combinedCommitted}\n`)) {
    remainingText = trimmedStream.slice(combinedCommitted.length).trimStart()
  } else {
    return streams
  }

  if (remainingText === cur.text) return streams
  return {
    ...streams,
    [sessionId]: {
      ...cur,
      text: remainingText,
      textStepCommitted: false,
      ...(remainingText === '' && !cur.thinkingActive
        ? { thinking: '', thinkingStepCommitted: false }
        : {}),
    },
  }
}
