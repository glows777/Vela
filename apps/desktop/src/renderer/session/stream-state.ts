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
  /**
   * The text the host replayed verbatim when a window attached to a running run. While the live turn
   * still holds exactly this string and the session also has it as a message, the page stops drawing
   * it: the reader already sees that answer. Once the model streams past it the text differs and
   * nothing here applies, so a later step that repeats the same words is never touched.
   */
  replayed?: string
  /**
   * Highest per-session delta `seq` a commit has already retired for this run. Deltas at or below
   * it belong to the committed step, so a frame that arrives after its own commit is dropped
   * instead of repainting text the reader already has.
   */
  committedThroughSeq?: number
  /**
   * End offset in `text` of each streamed chunk, with its delta `seq`, so a commit can retire
   * exactly the frames it covers and keep text streamed after it.
   */
  textChunks?: { seq: number; end: number }[]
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
    // The replayed text is now the committed message this just cleared, so the marker has done
    // its job: what streams next is a new step, even if it repeats those words.
    replayed: undefined,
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
    // Remember what was replayed. The session may not have those messages yet (they load on their
    // own), so the decision to stop drawing it belongs at render time, where the committed messages
    // are known — and it keys on this exact string, so no fresh text can be mistaken for it.
    const replayed = streams[sessionId]
    if (!replayed?.text.trim()) return { streams, messages, finishedRuns }
    return {
      streams: {
        ...streams,
        [sessionId]: { ...replayed, replayed: replayed.text },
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
    case 'thinking_delta': {
      const seq = 'seq' in event ? event.seq : undefined
      if (
        typeof seq === 'number' &&
        active.committedThroughSeq !== undefined &&
        seq <= active.committedThroughSeq
      ) {
        return { streams, messages, finishedRuns }
      }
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
    }
    case 'text_delta': {
      const seq = 'seq' in event ? event.seq : undefined
      if (
        typeof seq === 'number' &&
        active.committedThroughSeq !== undefined &&
        seq <= active.committedThroughSeq
      ) {
        // This frame belongs to a step a commit already retired. Appending it would repaint the
        // answer the reader has as a message, so it is dropped before it touches the buffer.
        return { streams, messages, finishedRuns }
      }
      const text = appendStepBlock(
        active.text,
        event.delta,
        active.textStepCommitted,
      )
      const textChunks =
        typeof seq === 'number'
          ? [...(active.textChunks ?? []), { seq, end: text.length }].slice(
              -500,
            )
          : active.textChunks
      return {
        streams: {
          ...streams,
          [sessionId]: {
            ...active,
            thinkingActive: false,
            text,
            textStepCommitted: false,
            ...(textChunks ? { textChunks } : {}),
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
      if (event.role !== 'assistant') return { streams, messages, finishedRuns }
      const deltaSeq = 'deltaSeq' in event ? event.deltaSeq : undefined
      if (channel === 'local') {
        if (!cur) return { streams, messages, finishedRuns }
        return {
          streams: { ...streams, [sessionId]: clearCommittedStep(cur) },
          messages,
          finishedRuns,
        }
      }
      if (typeof deltaSeq === 'number') {
        // The commit carries the last delta `seq` of the step it covers. That is the boundary the
        // reader needs: frames at or below it belong to the answer now on screen as a message, so
        // retire them and drop any that arrive late (#625, group-history handoff).
        const watermark = Math.max(cur?.committedThroughSeq ?? 0, deltaSeq)
        if (!cur) {
          // The row landed before the frame and the live buffer is already gone. Keep a contentless
          // placeholder so a delta from the retired step cannot repaint it; `run_finished` drops it.
          return {
            streams: {
              ...streams,
              [sessionId]: {
                ...emptyStream(event.runId ?? '', 'lark'),
                committedThroughSeq: watermark,
              },
            },
            messages,
            finishedRuns,
          }
        }
        const covered = (cur.textChunks ?? []).filter(
          (chunk) => chunk.seq <= watermark,
        )
        const coveredEnd = covered.at(-1)?.end ?? 0
        return {
          streams: {
            ...streams,
            [sessionId]: {
              ...cur,
              thinkingActive: false,
              text:
                coveredEnd > 0
                  ? cur.text.slice(coveredEnd)
                  : event.text
                    ? trimCommittedBlock(cur.text, event.text)
                    : cur.text,
              textStepCommitted: false,
              thinkingStepCommitted: Boolean(cur.thinking),
              committedThroughSeq: watermark,
              textChunks: (cur.textChunks ?? []).filter(
                (chunk) => chunk.seq > watermark,
              ),
              // Any assistant commit means the step on screen became a message; what streams
              // next is fresh even when it repeats the replayed words.
              replayed: undefined,
            },
          },
          messages,
          finishedRuns,
        }
      }
      if (!cur) return { streams, messages, finishedRuns }
      // A commit without a cursor (a replayed frame, or a driver that predates it) still names the
      // step it covers, so trim exactly that block and leave text streamed after it.
      return {
        streams: {
          ...streams,
          [sessionId]: {
            ...cur,
            thinkingActive: false,
            text: event.text
              ? trimCommittedBlock(cur.text, event.text)
              : cur.text,
            textStepCommitted: event.text ? false : Boolean(cur.text),
            thinkingStepCommitted: Boolean(cur.thinking),
            // Any assistant commit means the step on screen became a message; what streams
            // next is fresh even when it repeats the replayed words.
            replayed: undefined,
          },
        },
        messages,
        finishedRuns,
      }
    }
  }
}

/**
 * The live turn to draw, with a replayed duplicate of a committed answer taken off.
 *
 * A window that attaches to a running run receives the run's buffered text (`replay_end` marks it).
 * When the session also has that text as a message — now or once history loads — drawing it live
 * shows it twice. Only the replayed string is compared, so text the model streams afterwards is
 * never mistaken for it, even when it repeats the same words (#623 review round 3).
 *
 * Lark and Local commits already remove their step from the live turn (`trimCommittedBlock` /
 * `commitLiveStep`), so this no longer compares fresh text against committed messages (#625).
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

  // Only the whole live text is compared with the replayed string: once the model streams past it,
  // the step is new output and nothing here may touch it — not even when it repeats the same words.
  const replayed = cur.replayed?.trim()
  if (replayed && text === replayed && committed.includes(replayed))
    return { ...cur, text: '', thinking: '', thinkingStepCommitted: false }
  return cur
}

/**
 * Removes the block a Lark commit covers, leaving text streamed after it untouched.
 *
 * The commit names the step that just streamed, so that step is the tail of the buffer. It is
 * usually the whole buffer, but an earlier step can still sit in front of it when the window
 * attached mid-run or a replayed buffer outlived its own commit; that is a suffix, not a prefix.
 */
function trimCommittedBlock(live: string, committed: string): string {
  const trimmedLive = live.trim()
  const trimmedCommitted = committed.trim()
  if (!trimmedCommitted) return live
  if (trimmedLive === trimmedCommitted) return ''
  if (trimmedLive.startsWith(`${trimmedCommitted}\n`)) {
    return trimmedLive.slice(trimmedCommitted.length).trimStart()
  }
  if (trimmedLive.endsWith(`\n${trimmedCommitted}`)) {
    return trimmedLive.slice(0, -trimmedCommitted.length).trimEnd()
  }
  return live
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
 * Clears text/thinking from an active Lark `LiveStreamState` once a history read has committed
 * that step into `messages[sessionId]`, preventing duplicate turns.
 *
 * Trimming needs evidence that this read brought a committed step: only answers appended after the
 * last message already shown count. An unchanged refresh or a "show earlier" backfill says nothing
 * about the live step, and a fresh step may legitimately repeat the last answer's words (#625), so
 * matching text alone must not erase it. Commits trim their own block on the event path instead.
 */
export function stripCommittedStreamTurn(
  streams: Record<string, LiveStreamState>,
  sessionId: string,
  committedMessages: readonly Message[],
  previouslyShown: readonly Message[] = [],
): Record<string, LiveStreamState> {
  const cur = streams[sessionId]
  if (cur?.channel !== 'lark') return streams
  const shownIds = new Set(previouslyShown.map((message) => message.id))
  // Only an append is evidence: a backfill of older messages is prepended, and a vanished anchor
  // means this read did not extend what the window already showed.
  const anchorId = previouslyShown.at(-1)?.id
  const anchorIndex = anchorId
    ? committedMessages.findIndex((message) => message.id === anchorId)
    : -1
  if (anchorId !== undefined && anchorIndex < 0) return streams
  const appended = committedMessages
    .slice(anchorIndex + 1)
    .filter((message) => !shownIds.has(message.id))
  const currentTurnCommitted = committedAnswersFor(appended)
  if (currentTurnCommitted.length === 0) return streams
  const combinedCommitted = currentTurnCommitted.join('\n\n')
  const trimmedStream = cur.text.trim()
  if (!trimmedStream) return streams

  const latestCommitted = currentTurnCommitted.at(-1)!
  let remainingText = cur.text
  if (
    trimmedStream === combinedCommitted ||
    trimmedStream === latestCommitted
  ) {
    remainingText = ''
  } else if (trimmedStream.startsWith(`${combinedCommitted}\n`)) {
    remainingText = trimmedStream.slice(combinedCommitted.length).trimStart()
  } else if (trimmedStream.endsWith(`\n${latestCommitted}`)) {
    // A buffer that still holds an earlier step in front of the committed one: the read found the
    // commit, so the committed block is the tail and the earlier text stays until its own commit.
    remainingText = trimmedStream.slice(0, -latestCommitted.length).trimEnd()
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
