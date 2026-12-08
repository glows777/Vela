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

/** Every persisted client token on a message, including batched input IDs. */
export function clientMessageIdsOf(message: Message): string[] {
  const ids = message.clientMessageIds ?? []
  return message.clientMessageId && !ids.includes(message.clientMessageId)
    ? [...ids, message.clientMessageId]
    : ids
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

/**
 * A live turn whose step has committed: its words and reasoning are the message now, and the tools
 * that are still running stay until they finish.
 */
function clearCommittedStep(cur: LiveStreamState): LiveStreamState {
  return {
    ...cur,
    text: '',
    thinking: '',
    thinkingActive: false,
    textStepCommitted: false,
    thinkingStepCommitted: false,
    tools: cur.tools.filter((tool) => tool.status === 'running'),
  }
}

/**
 * Takes a Local assistant step off the live turn because the message it became has landed.
 *
 * The host announces a commit twice — the committed message, then the `message_committed` stream
 * event that clears the live turn — and the message arrives first. Clearing the live copy only when
 * that second frame came left one render holding the committed answer and its live twin, with the
 * caret (#645). The store therefore calls this in the same publish as the message, keyed on the
 * commit and the run it belongs to rather than on the words, so a later step that repeats them is
 * still streamed. Returns `undefined` when this commit is not on screen as a live turn.
 */
export function commitLiveStep(
  streams: Record<string, LiveStreamState>,
  message: Message,
  runId: string | undefined,
): Record<string, LiveStreamState> | undefined {
  const cur = streams[message.sessionId]
  if (cur?.channel !== 'local' || message.role !== 'assistant') return undefined
  if (runId && cur.runId && runId !== cur.runId) return undefined
  return { ...streams, [message.sessionId]: clearCommittedStep(cur) }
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
    let nextFinishedRuns = finishedRuns
    if (event.reset && isFinishedRun(event.runId)) {
      const remaining = (finishedRuns[sessionId] ?? []).filter(
        (id) => id !== event.runId,
      )
      nextFinishedRuns = { ...finishedRuns, [sessionId]: remaining }
    }
    return {
      streams: {
        ...streams,
        [sessionId]: emptyStream(event.runId, streamChannel),
      },
      messages,
      finishedRuns: nextFinishedRuns,
    }
  }

  if (event.type === 'replay_end') {
    // The host's replay boundary stays for orientation, but it decides nothing: the dispatcher
    // already withholds snapshots that belong to committed steps, so what it replayed is the active
    // step and must stay drawn even when it repeats an earlier answer (#625).
    return { streams, messages, finishedRuns }
  }

  if (event.type === 'run_finished') {
    // Suspending for human approval/input ends the active turn stream, but the same `runId`
    // resumes after the decision and must not be tombstoned before tool execution completes.
    const nextFinished = event.suspended
      ? finishedRuns
      : recordFinishedRun(finishedRuns, sessionId, event.runId)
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
          return {
            streams: { ...streams, [sessionId]: clearCommittedStep(cur) },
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
 * The live turn to draw.
 *
 * A Local commit is taken off the live turn in the same publish that lands its message
 * (`commitLiveStep`, #645), and the dispatcher withholds a hydrated snapshot that belongs to a
 * committed step, so Local never compares live text with committed messages (#625).
 *
 * A Lark `message_committed` deliberately keeps the step's text until a history read strips it
 * (#619), so a Lark live turn equal to the last committed answer is not drawn either. That text
 * fallback stays until the Lark handoff has its own identity; it is not a Local rule.
 */
export function visibleStream(
  streams: Record<string, LiveStreamState>,
  sessionId: string,
  messages: readonly Message[],
): LiveStreamState | undefined {
  const cur = streams[sessionId]
  if (!cur?.text.trim()) return cur
  if (cur.channel !== 'lark') return cur
  const committed = committedAnswersFor(messages)
  if (committed.length === 0) return cur
  const text = cur.text.trim()
  const duplicate = text === committed.join('\n\n') || text === committed.at(-1)
  if (!duplicate) return cur
  return { ...cur, text: '', thinking: '', thinkingStepCommitted: false }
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
