import type {
  Message,
  MessageToolCall,
  ReplyBlock,
  StreamEvent,
} from '../../shared/bridge.ts'

// A native commit can flatten several indexed answers before the last frame paints.
// Keep only source boundaries, scoped to this exact message and out of stored history.
export const committedTextStarts = new WeakMap<
  Pick<Message, 'text'>,
  ReadonlyMap<number, number>
>()

export function rememberTextStarts(message: Message, blocks?: ReplyBlock[]) {
  if (!blocks || blocks.length < 2 || message.blocks?.length) return
  const starts = new Map<number, number>()
  let offset = 0
  for (const part of blocks) {
    if (part.type !== 'text' || !part.text.trim()) continue
    if (part.index === undefined || starts.has(part.index)) return
    if (offset) {
      if (!message.text.startsWith('\n\n', offset)) return
      offset += 2
    }
    if (!message.text.startsWith(part.text, offset)) return
    starts.set(part.index, offset)
    offset += part.text.length
  }
  if (starts.size > 1 && offset === message.text.length)
    committedTextStarts.set(message, starts)
}

type Input = Extract<
  StreamEvent,
  { type: 'text_delta' | 'thinking_delta' | 'toolcall_end' | 'tool_started' }
>

/** Only a step owns indices. Execution-only calls have no index and stay in arrival order. */
export function updateBlocks(
  blocks: ReplyBlock[] = [],
  event: Input,
  driver?: string,
): ReplyBlock[] {
  const index = 'contentIndex' in event ? event.contentIndex : undefined
  // pi restarts contentIndex after each message. An execution-only call separates
  // those steps even if the driver commits only the final response.
  const start =
    driver === 'pi'
      ? blocks.findLastIndex(
          (b) => b.type === 'tool' && b.index === undefined,
        ) + 1
      : 0
  let block: ReplyBlock
  if ('toolCallId' in event) {
    block = { type: 'tool', id: event.toolCallId, index }
  } else {
    const type = event.type === 'text_delta' ? 'text' : 'thinking'
    const commentary =
      event.type === 'text_delta' && event.commentary ? true : undefined
    const match =
      index === undefined
        ? blocks.length - 1
        : blocks.findIndex(
            (b, i) =>
              i >= start &&
              b.type === type &&
              b.index === index &&
              (type !== 'text' ||
                Boolean(b.commentary) === Boolean(commentary)),
          )
    const previous = blocks[match]
    if (
      previous?.type === type &&
      previous.index === index &&
      (type !== 'text' || Boolean(previous.commentary) === Boolean(commentary))
    ) {
      return blocks.with(match, {
        ...previous,
        text: previous.text + event.delta,
      })
    }
    block = {
      type,
      text: event.delta,
      index,
      ...(commentary ? { commentary: true } : {}),
    }
  }
  const before =
    index === undefined
      ? -1
      : blocks.findIndex(
          (b, i) => i >= start && b.index !== undefined && b.index > index,
        )
  return before < 0 ? [...blocks, block] : blocks.toSpliced(before, 0, block)
}

/** A legacy history prefix can leave the entire current step or only a suffix. */
export function legacySuffix(
  blocks: ReplyBlock[] | undefined,
  text: string,
  thinking: string,
): ReplyBlock[] | undefined {
  const parts = blocks?.flatMap((b) => (b.type === 'text' ? [b] : []))
  if (
    text &&
    parts
      ?.map((b) => b.text)
      .join('')
      .trim() === text
  )
    return blocks
  const suffix: ReplyBlock[] = []
  if (thinking) suffix.push({ type: 'thinking', text: thinking })
  if (text) suffix.push({ type: 'text', text, index: parts?.at(-1)?.index })
  return suffix.length ? suffix : undefined
}

export function isCommitCovered(
  active: { deltaSeqCommitted?: number },
  seq: number | undefined,
): boolean {
  return (
    typeof seq === 'number' &&
    active.deltaSeqCommitted !== undefined &&
    seq <= active.deltaSeqCommitted
  )
}

export function commitResultImages(
  messages: Record<string, Message[]>,
  event: Extract<StreamEvent, { type: 'message_committed' }>,
) {
  return (
    event.toolImages?.reduce(
      (updated, { toolCallId, resultBlocks }) =>
        patchCommittedTool(
          updated,
          event.sessionId,
          event.runId,
          toolCallId,
          (tool) => ({ ...tool, resultBlocks }),
        ) ?? updated,
      messages,
    ) ?? messages
  )
}

/** A committed call keeps its slot as execution events update that same run. */
export function patchCommittedTool(
  messages: Record<string, Message[]>,
  sessionId: string,
  runId: string,
  callId: string,
  update?: (tool: MessageToolCall) => MessageToolCall,
) {
  const list = messages[sessionId]
  if (!list) return
  for (let i = list.length - 1; i >= 0; i--) {
    const message = list[i]!
    if (!message.tools?.length || (message.runId && message.runId !== runId))
      continue
    const index = message.tools.findLastIndex((t) => t.id === callId)
    if (index < 0) continue
    if (!update) return messages
    const tools = message.tools.with(index, update(message.tools[index]!))
    return { ...messages, [sessionId]: list.with(i, { ...message, tools }) }
  }
}

const FINISHED_RUNS_LIMIT = 8

/** Settles committed calls still marked running once their run ends without `tool_finished`. */
function settleRunningTools(
  messages: Record<string, Message[]>,
  sessionId: string,
  runId: string,
  includeUntagged: boolean,
): Record<string, Message[]> {
  const list = messages[sessionId]
  if (!list) return messages
  let nextList: Message[] | undefined
  for (let i = 0; i < list.length; i++) {
    const message = list[i]!
    if (!message.tools?.length) continue
    const messageRunId = message.runId ?? message.nativePart?.runId
    if (runId && (messageRunId ? messageRunId !== runId : !includeUntagged))
      continue
    if (!message.tools.some((t) => t.status === 'running')) continue
    const tools = message.tools.map((t) =>
      t.status === 'running'
        ? { ...t, status: 'error' as const, isError: true }
        : t,
    )
    nextList ??= [...list]
    nextList[i] = { ...message, tools }
  }
  return nextList ? { ...messages, [sessionId]: nextList } : messages
}

type StreamEntryLike = {
  channel?: 'local' | 'lark'
  runId: string
  text: string
  thinking: string
  thinkingActive: boolean
  blocks?: readonly ReplyBlock[]
  tools: readonly (MessageToolCall & { startedAt?: number })[]
  pendingCommits?: readonly { messageId: string }[]
  retiredCommits?: readonly string[]
  textStepCommitted?: boolean
  thinkingStepCommitted?: boolean
  textStepStart?: number
  thinkingStepStart?: number
  awaitingCommitId?: string
  suspended?: boolean
}

function hasStreamContent(stream: StreamEntryLike): boolean {
  return Boolean(
    stream.text.trim() || stream.thinking.trim() || stream.tools.length,
  )
}

/**
 * Lark keeps already-committed assistant steps in `pendingCommits` (and their tools in `tools`)
 * until the channel history row lands. On `waiting_human`, drop only those committed spans so a
 * built-in `wait_for_input` or tool-approval pause never leaves a stale live preview beside the
 * approval card while keeping any uncommitted tail intact.
 */
function stripCommittedLarkStep<T extends StreamEntryLike>(stream: T): T {
  const hasCommitted =
    stream.channel === 'lark' &&
    Boolean(
      stream.pendingCommits?.length ||
        stream.retiredCommits?.length ||
        stream.textStepCommitted ||
        stream.thinkingStepCommitted ||
        stream.awaitingCommitId,
    )
  if (!hasCommitted) return stream
  const droppedIds = (stream.pendingCommits ?? []).map(
    (commit) => commit.messageId,
  )
  const retiredCommits = droppedIds.length
    ? [
        ...(stream.retiredCommits ?? []).filter(
          (id) => !droppedIds.includes(id),
        ),
        ...droppedIds,
      ].slice(-20)
    : stream.retiredCommits
  const text =
    stream.textStepStart === undefined
      ? stream.text
      : stream.text.slice(stream.textStepStart)
  const thinking =
    stream.thinkingStepStart === undefined
      ? stream.thinking
      : stream.thinking.slice(stream.thinkingStepStart)
  const openToolIds = new Set(
    (stream.blocks ?? []).flatMap((block) =>
      block.type === 'tool' ? [block.id] : [],
    ),
  )
  return {
    ...stream,
    text,
    thinking,
    tools: stream.tools.filter((tool) => openToolIds.has(tool.id)),
    pendingCommits: undefined,
    ...(retiredCommits ? { retiredCommits } : {}),
    textStepCommitted: false,
    thinkingStepCommitted: false,
    textStepStart: undefined,
    thinkingStepStart: undefined,
  }
}

export function resumeStream<T extends { suspended?: boolean }>(stream: T): T {
  if (!stream.suspended) return stream
  const { suspended: _cleared, ...resumed } = stream
  return resumed as T
}

export function setOrDropEmptySuspended<T extends StreamEntryLike>(
  streams: Record<string, T>,
  sessionId: string,
  next: T,
): Record<string, T> {
  if (!next.suspended) {
    return { ...streams, [sessionId]: next }
  }
  const trimmed = stripCommittedLarkStep(next)
  if (hasStreamContent(trimmed)) {
    return { ...streams, [sessionId]: trimmed }
  }
  const copy = { ...streams }
  delete copy[sessionId]
  return copy
}

/** Ends a stream's active entry, records terminal run tombstones, and settles stale running tools. */
export function finishStreamRun<T extends StreamEntryLike>(params: {
  streams: Record<string, T>
  messages: Record<string, Message[]>
  finishedRuns: Record<string, string[]>
  sessionId: string
  runId: string
  suspended?: boolean
}): {
  streams: Record<string, T>
  messages: Record<string, Message[]>
  finishedRuns: Record<string, string[]>
} {
  const { streams, messages, finishedRuns, sessionId, runId, suspended } =
    params
  // Suspending for human approval/input pauses the same `runId` until the decision resumes it;
  // do not tombstone it before terminal completion or cancellation.
  const nextFinished =
    suspended || !runId
      ? finishedRuns
      : {
          ...finishedRuns,
          [sessionId]: [
            ...(finishedRuns[sessionId] ?? []).filter((id) => id !== runId),
            runId,
          ].slice(-FINISHED_RUNS_LIMIT),
        }
  const cur = streams[sessionId]
  const otherRun = Boolean(runId && cur?.runId && cur.runId !== runId)
  const nextMessages = suspended
    ? messages
    : settleRunningTools(messages, sessionId, runId, !otherRun)
  if (!cur || otherRun) {
    return { streams, messages: nextMessages, finishedRuns: nextFinished }
  }
  if (suspended) {
    const trimmed = stripCommittedLarkStep(cur)
    if (hasStreamContent(trimmed)) {
      const tools = trimmed.tools.some((tool) => tool.status === 'running')
        ? trimmed.tools.map((tool) => {
            if (tool.status !== 'running') return tool
            const { startedAt: _started, ...rest } = tool
            return { ...rest, status: 'pending' as const }
          })
        : trimmed.tools
      return {
        streams: {
          ...streams,
          [sessionId]: {
            ...trimmed,
            thinkingActive: false,
            suspended: true,
            tools,
          },
        },
        messages: nextMessages,
        finishedRuns: nextFinished,
      }
    }
  }
  const nextStreams = { ...streams }
  delete nextStreams[sessionId]
  return {
    streams: nextStreams,
    messages: nextMessages,
    finishedRuns: nextFinished,
  }
}
