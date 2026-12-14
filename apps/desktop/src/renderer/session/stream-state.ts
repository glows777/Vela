import type {
  Message,
  MessageToolCall,
  StreamEvent,
} from '../../shared/bridge.ts'

type LiveToolState = MessageToolCall & {
  startedAt?: number
}

/** A Lark step that committed before its history row landed, with the span that commit closed. */
type PendingLarkCommit = {
  messageId: string
  text: string
  thinking: string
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
  /**
   * Lark commits still on screen as a preview. A history row carrying the same
   * `sourceMessageId` retires exactly its span, in the same publish that admits the row.
   */
  pendingCommits?: PendingLarkCommit[]
  /**
   * Highest per-session delta cursor a commit covers. Frames at or below it were already
   * represented by the commit and must not repaint the step when they arrive late.
   */
  deltaSeqCommitted?: number
  /** Where the current uncommitted text step starts inside `text` (Lark multi-step buffer). */
  textStepStart?: number
  /** Where the current uncommitted thinking step starts inside `thinking`. */
  thinkingStepStart?: number
  /** Receipt already representing the open Lark step while its commit frame is in flight. */
  awaitingCommitId?: string
  /** Persisted message IDs whose commit was already applied to this turn (bounded). */
  retiredCommits?: string[]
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
function clearCommittedStep(
  cur: LiveStreamState,
  committed?: MessageToolCall[],
): LiveStreamState {
  return {
    ...cur,
    text: '',
    thinking: '',
    thinkingActive: false,
    textStepCommitted: false,
    thinkingStepCommitted: false,
    tools: cur.tools.filter(
      (tool) =>
        tool.status === 'running' &&
        !committed?.some((call) => call.id === tool.id),
    ),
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
  if (cur.retiredCommits?.includes(message.id)) return undefined
  return {
    ...streams,
    [message.sessionId]: {
      ...clearCommittedStep(cur, message.tools),
      retiredCommits: [...(cur.retiredCommits ?? []), message.id].slice(-20),
    },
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
    if (isFinishedRun(event.runId)) {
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
  if (
    (event.type === 'text_delta' ||
      event.type === 'thinking_delta' ||
      event.type === 'reasoning_state') &&
    (event.sourceMessageId
      ? messages[sessionId]?.some(
          (row) =>
            row.sourceMessageId === event.sourceMessageId ||
            row.nativePart?.messageIds?.includes(event.sourceMessageId!),
        )
      : active.awaitingCommitId)
  ) {
    return { streams, messages, finishedRuns }
  }

  switch (event.type) {
    case 'reasoning_state': {
      // Activity alone cannot reopen a suspended turn. Resume and replay start the stream first.
      if (
        !cur ||
        isCommitCovered(active, event.seq) ||
        active.thinkingActive === event.active
      ) {
        return { streams, messages, finishedRuns }
      }
      return {
        streams: {
          ...streams,
          [sessionId]: { ...active, thinkingActive: event.active },
        },
        messages,
        finishedRuns,
      }
    }
    case 'thinking_delta': {
      if (isCommitCovered(active, event.seq)) {
        return { streams, messages, finishedRuns }
      }
      const nextThinking = appendStepBlock(
        active.thinking,
        event.delta,
        active.thinkingStepCommitted,
      )
      return {
        streams: {
          ...streams,
          [sessionId]: {
            ...active,
            thinking: nextThinking,
            thinkingActive: true,
            thinkingStepCommitted: false,
            ...(active.thinkingStepCommitted
              ? {
                  thinkingStepStart: nextThinking.length - event.delta.length,
                }
              : {}),
          },
        },
        messages,
        finishedRuns,
      }
    }
    case 'text_delta': {
      if (isCommitCovered(active, event.seq)) {
        return { streams, messages, finishedRuns }
      }
      const nextText = appendStepBlock(
        active.text,
        event.delta,
        active.textStepCommitted,
      )
      return {
        streams: {
          ...streams,
          [sessionId]: {
            ...active,
            thinkingActive: false,
            text: nextText,
            textStepCommitted: false,
            ...(active.textStepCommitted
              ? { textStepStart: nextText.length - event.delta.length }
              : {}),
          },
        },
        messages,
        finishedRuns,
      }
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
      if (isCommitCovered(active, event.seq)) {
        return { streams, messages, finishedRuns }
      }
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
        const deltaSeqCommitted =
          event.deltaSeq === undefined
            ? cur.deltaSeqCommitted
            : Math.max(cur.deltaSeqCommitted ?? -1, event.deltaSeq)
        if (channel === 'local') {
          return {
            streams: {
              ...streams,
              [sessionId]: {
                ...(cur.retiredCommits?.includes(event.messageId)
                  ? cur
                  : clearCommittedStep(cur)),
                deltaSeqCommitted,
              },
            },
            messages,
            finishedRuns,
          }
        }
        const handedOff = cur.awaitingCommitId === event.messageId
        const commit: PendingLarkCommit = {
          messageId: event.messageId,
          text: handedOff ? '' : stepSpan(cur.text, cur.textStepStart),
          thinking: handedOff
            ? ''
            : stepSpan(cur.thinking, cur.thinkingStepStart),
        }
        let next: LiveStreamState = {
          ...cur,
          thinkingActive: false,
          textStepCommitted: Boolean(cur.text),
          thinkingStepCommitted: Boolean(cur.thinking),
          pendingCommits: [...(cur.pendingCommits ?? []), commit],
          awaitingCommitId: handedOff ? undefined : cur.awaitingCommitId,
          textStepStart: cur.text.length,
          thinkingStepStart: cur.thinking.length,
          deltaSeqCommitted,
        }
        // A row can be admitted before its commit frame (history first, commit second). Retire the
        // span in this publish so that order needs no later read to clear the preview.
        if (
          handedOff ||
          messages[sessionId]?.some(
            (message) =>
              message.role === 'assistant' &&
              (message.sourceMessageId === event.messageId ||
                message.nativePart?.messageIds?.includes(event.messageId)),
          )
        ) {
          next = retirePendingCommit(next, commit)
        }
        return {
          streams: { ...streams, [sessionId]: next },
          messages,
          finishedRuns,
        }
      }
      return { streams, messages, finishedRuns }
    }
  }
}

/**
 * The live turn to draw for a session.
 *
 * Nothing here compares the live text with committed messages. Each duplicate is retired by
 * identity instead: a Local commit is taken off in the same publish that lands its message
 * (`commitLiveStep`, #645), a hydrated snapshot belonging to a committed step is dropped by the
 * dispatcher before it is replayed, and a Lark commit's span is retired when the history row with
 * the matching `sourceMessageId` arrives (#625). Text equality is left to the legacy-only
 * `stripCommittedStreamTurn` fallback.
 */
export function visibleStream(
  streams: Record<string, LiveStreamState>,
  sessionId: string,
  _messages: readonly Message[],
): LiveStreamState | undefined {
  return streams[sessionId]
}

function isCommitCovered(
  active: LiveStreamState,
  seq: number | undefined,
): boolean {
  return (
    typeof seq === 'number' &&
    active.deltaSeqCommitted !== undefined &&
    seq <= active.deltaSeqCommitted
  )
}

/** The part of a Lark live buffer the step that just committed wrote. */
function stepSpan(text: string, start: number | undefined): string {
  const span =
    start === undefined || start >= text.length ? text : text.slice(start)
  // The buffer joins steps with a blank line. Those newlines belong to the separator, not to the
  // step, and an earlier retirement trims them, so they must not be part of the recorded span.
  return span.replace(/^\n+/, '')
}

/** Removes one committed step from a Lark live buffer, keeping later steps and their separator. */
function removeStepSpan(text: string, rawSpan: string): string {
  let span = rawSpan
  if (!text || !span) return text
  let at = text.indexOf(span)
  if (at < 0) {
    // A span recorded before separators were stripped may still lead with them.
    const trimmed = span.replace(/^\n+/, '')
    if (!trimmed) return text
    at = text.indexOf(trimmed)
    if (at >= 0) span = trimmed
  }
  if (at < 0) return text
  const before = text.slice(0, at)
  const after = text.slice(at + span.length)
  if (!before) return after.replace(/^\n+/, '')
  if (!after) return before.replace(/\n+$/, '')
  return `${before.replace(/\n+$/, '')}\n\n${after.replace(/^\n+/, '')}`
}

/** Moves a step start after a prefix removal, keeping it on the same uncommitted tail. */
function shiftStepStart(
  text: string,
  start: number | undefined,
  nextText: string,
): number | undefined {
  if (start === undefined) return undefined
  const tail = start < text.length ? text.slice(start) : ''
  if (!tail) return nextText.length
  return nextText.endsWith(tail)
    ? nextText.length - tail.length
    : Math.min(start, nextText.length)
}

function retirePendingCommit(
  state: LiveStreamState,
  commit: PendingLarkCommit,
): LiveStreamState {
  const remaining = (state.pendingCommits ?? []).filter(
    (candidate) => candidate !== commit,
  )
  const retired = [
    ...(state.retiredCommits ?? []).filter((id) => id !== commit.messageId),
    commit.messageId,
  ].slice(-20)
  const text = removeStepSpan(state.text, commit.text)
  const thinking = removeStepSpan(state.thinking, commit.thinking)
  return {
    ...state,
    text,
    thinking,
    retiredCommits: retired,
    textStepStart: shiftStepStart(state.text, state.textStepStart, text),
    thinkingStepStart: shiftStepStart(
      state.thinking,
      state.thinkingStepStart,
      thinking,
    ),
    ...(remaining.length > 0
      ? { pendingCommits: remaining }
      : { pendingCommits: undefined }),
  }
}

/**
 * Retires the exact Lark live spans whose history rows just landed, keyed on the persisted
 * assistant message the row was delivered as. Returns the same record when nothing matched.
 *
 * A newly admitted receipt for the active run can arrive before its commit frame. Hand off the
 * open step at admission and keep earlier pending previews until their own receipts arrive.
 */
export function retireCommittedLarkSpans(
  streams: Record<string, LiveStreamState>,
  sessionId: string,
  messages: readonly Message[],
  previousMessages: readonly Message[] = [],
): Record<string, LiveStreamState> {
  const cur = streams[sessionId]
  if (cur?.channel !== 'lark') return streams
  const landed = new Set<string>()
  const deliveredTools = new Set<string>()
  for (const message of messages) {
    if (message.role === 'assistant' && message.sourceMessageId) {
      landed.add(message.sourceMessageId)
      if (message.nativePart?.runId === cur.runId) {
        for (const id of message.nativePart.messageIds ?? []) landed.add(id)
        for (const tool of message.tools ?? []) deliveredTools.add(tool.id)
      }
    }
  }
  const pending = cur.pendingCommits ?? []
  let state = cur
  if (deliveredTools.size && cur.tools.length) {
    state = {
      ...cur,
      tools: cur.tools.filter((tool) => !deliveredTools.has(tool.id)),
    }
  }
  for (const commit of pending) {
    if (landed.has(commit.messageId)) state = retirePendingCommit(state, commit)
  }
  // Only the last assistant can hand off. Behind the tail it must identify the active run.
  const tail = messages.at(-1)
  const assistant = messages.findLast((message) => message.role === 'assistant')
  if (
    assistant?.sourceMessageId &&
    (assistant.sourceRunId
      ? assistant.sourceRunId === state.runId
      : assistant === tail) &&
    !previousMessages.some((message) => message.id === assistant.id) &&
    !state.retiredCommits?.includes(assistant.sourceMessageId) &&
    !pending.some((commit) => commit.messageId === assistant.sourceMessageId)
  ) {
    const remaining = state.pendingCommits ?? []
    const text = remaining.reduce(
      (preview, step) => appendStepBlock(preview, step.text, true),
      '',
    )
    const thinking = remaining.reduce(
      (preview, step) => appendStepBlock(preview, step.thinking, true),
      '',
    )
    state = {
      ...state,
      awaitingCommitId: assistant.sourceMessageId,
      text,
      thinking,
      thinkingActive: false,
      textStepStart: text.length,
      thinkingStepStart: thinking.length,
    }
  }
  return state === cur ? streams : { ...streams, [sessionId]: state }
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
 * Clears text/thinking from an active Lark `LiveStreamState` for committed history rows that carry
 * no delivery identity, preventing duplicate turns. A Lark group keeps a step's text in the buffer
 * until a read commits it, so a read can also find the buffer holding committed text plus the step
 * that follows — hence the prefix rule here, which the render path does not use.
 *
 * Rows with a `sourceMessageId` are retired exactly by `retireCommittedLarkSpans`; they are ignored
 * here so a fresh step that repeats a modern row's words is never trimmed by text.
 */
export function stripCommittedStreamTurn(
  streams: Record<string, LiveStreamState>,
  sessionId: string,
  committedMessages: readonly Message[],
): Record<string, LiveStreamState> {
  const cur = streams[sessionId]
  if (cur?.channel !== 'lark') return streams
  const currentTurnCommitted = committedAnswersFor(
    committedMessages.filter(
      (message) => message.role !== 'assistant' || !message.sourceMessageId,
    ),
  )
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
