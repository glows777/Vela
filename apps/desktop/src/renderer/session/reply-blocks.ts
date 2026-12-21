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

type BlockInput =
  | {
      type: 'text_delta' | 'thinking_delta'
      contentIndex?: number
      delta: string
      commentary?: true
    }
  | {
      type: 'toolcall_end' | 'tool_started'
      contentIndex?: number
      toolCallId: string
    }

/** Only a step owns indices. Execution-only calls have no index and stay in arrival order. */
export function updateBlocks(
  blocks: ReplyBlock[] = [],
  event: BlockInput,
  driver?: string,
): ReplyBlock[] {
  const index = event.contentIndex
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

export function commitResultImages(
  messages: Record<string, Message[]>,
  event: {
    sessionId: string
    runId: string
    toolImages?: {
      toolCallId: string
      resultBlocks: import('../../shared/images.ts').ToolOutputBlock[]
    }[]
  },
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
  activeText?: string
  activeThinking?: string
  thinkingActive: boolean
  blocks?: readonly ReplyBlock[]
  tools: readonly (MessageToolCall & { startedAt?: number })[]
  pendingCommits?: readonly {
    messageId: string
    text: string
    thinking: string
  }[]
  textStepCommitted?: boolean
  thinkingStepCommitted?: boolean
  suspended?: boolean
}

function hasStreamContent(stream: StreamEntryLike): boolean {
  return Boolean(
    stream.text.trim() || stream.thinking.trim() || stream.tools.length,
  )
}

/**
 * Lark keeps already-committed assistant steps in `pendingCommits` until the channel history row
 * lands. On `waiting_human`, drop those pending previews so a pause never leaves a stale preview
 * beside the approval card while keeping any uncommitted tail intact.
 */
function stripCommittedLarkStep<T extends StreamEntryLike>(stream: T): T {
  const hasCommitted =
    stream.channel === 'lark' &&
    Boolean(
      stream.pendingCommits?.length ||
        stream.textStepCommitted ||
        stream.thinkingStepCommitted,
    )
  if (!hasCommitted) return stream
  const openToolIds = new Set(
    (stream.blocks ?? []).flatMap((block) =>
      block.type === 'tool' ? [block.id] : [],
    ),
  )
  return {
    ...stream,
    text: stream.pendingCommits?.length
      ? (stream.activeText ?? '')
      : stream.text,
    thinking: stream.pendingCommits?.length
      ? (stream.activeThinking ?? '')
      : stream.thinking,
    activeText: undefined,
    activeThinking: undefined,
    tools: stream.tools.filter((tool) => openToolIds.has(tool.id)),
    pendingCommits: undefined,
    textStepCommitted: false,
    thinkingStepCommitted: false,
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

import type {
  LiveTurnDeltaOpDto,
  LiveTurnPatchDto,
} from '../../shared/stream-event.ts'

const STREAM_TOOL_OUTPUT_TAIL_MAX = 16_000

const clipTail = (text: string): string =>
  text.length <= STREAM_TOOL_OUTPUT_TAIL_MAX
    ? text
    : text.slice(text.length - STREAM_TOOL_OUTPUT_TAIL_MAX)

const appendTail = (current: string | undefined, delta: string): string =>
  clipTail((current ?? '') + delta)

export function applyDeltaOp<
  T extends {
    runId: string
    text: string
    thinking: string
    activeText?: string
    activeThinking?: string
    thinkingActive: boolean
    suspended?: boolean
    blocks?: ReplyBlock[]
    tools: (MessageToolCall & { startedAt?: number })[]
    pendingCommits?: readonly { text: string; thinking: string }[]
    textStepCommitted?: boolean
    thinkingStepCommitted?: boolean
  },
>(params: {
  stream: T
  messages: Record<string, Message[]>
  sessionId: string
  streamChannel: 'local' | 'lark'
  op: LiveTurnDeltaOpDto
  driver?: string
  nowMs: number
}): { stream: T; messages: Record<string, Message[]> } {
  const { stream, messages, sessionId, streamChannel, op, driver, nowMs } =
    params
  switch (op.kind) {
    case 'reasoning_state':
      return {
        stream:
          stream.suspended || stream.thinkingActive === op.active
            ? stream
            : { ...stream, thinkingActive: op.active },
        messages,
      }
    case 'thinking_delta': {
      const nextActiveThinking =
        (stream.pendingCommits?.length
          ? (stream.activeThinking ?? '')
          : stream.thinking) + op.delta
      const nextThinking = stream.pendingCommits?.length
        ? [
            ...stream.pendingCommits.map((c) => c.thinking).filter(Boolean),
            nextActiveThinking,
          ]
            .filter(Boolean)
            .join('\n\n')
        : nextActiveThinking
      return {
        stream: {
          ...resumeStream(stream),
          blocks: updateBlocks(
            stream.blocks,
            {
              type: 'thinking_delta',
              contentIndex: op.contentIndex,
              delta: op.delta,
            },
            driver,
          ),
          thinking: nextThinking,
          ...(stream.pendingCommits?.length
            ? { activeThinking: nextActiveThinking }
            : {}),
          thinkingActive: true,
          thinkingStepCommitted: false,
        },
        messages,
      }
    }
    case 'text_delta': {
      const nextActiveText =
        (stream.pendingCommits?.length
          ? (stream.activeText ?? '')
          : stream.text) + op.delta
      const nextText = stream.pendingCommits?.length
        ? [
            ...stream.pendingCommits.map((c) => c.text).filter(Boolean),
            nextActiveText,
          ]
            .filter(Boolean)
            .join('\n\n')
        : nextActiveText
      return {
        stream: {
          ...resumeStream(stream),
          thinkingActive: false,
          blocks: updateBlocks(
            stream.blocks,
            {
              type: 'text_delta',
              contentIndex: op.contentIndex,
              delta: op.delta,
              ...(op.commentary ? { commentary: true } : {}),
            },
            driver,
          ),
          text: nextText,
          ...(stream.pendingCommits?.length
            ? { activeText: nextActiveText }
            : {}),
          textStepCommitted: false,
        },
        messages,
      }
    }
    case 'toolcall_end': {
      if (stream.tools.some((t) => t.id === op.toolCallId)) {
        return { stream, messages }
      }
      const nextTool = {
        id: op.toolCallId,
        name: op.toolName,
        ...(op.input !== undefined ? { input: op.input } : {}),
        status: 'pending' as const,
      }
      return {
        stream: {
          ...resumeStream(stream),
          thinkingActive: false,
          blocks: updateBlocks(
            stream.blocks,
            {
              type: 'toolcall_end',
              contentIndex: op.contentIndex,
              toolCallId: op.toolCallId,
            },
            driver,
          ),
          tools: [...stream.tools, nextTool],
        },
        messages,
      }
    }
    case 'tool_output_delta': {
      const outOf = (prev: string | undefined) =>
        op.replace ? clipTail(op.delta) : appendTail(prev, op.delta)
      const liveIdx = stream.tools.findLastIndex((t) => t.id === op.toolCallId)
      if (liveIdx >= 0) {
        return {
          stream: {
            ...stream,
            tools: stream.tools.map((t, i) =>
              i === liveIdx
                ? {
                    ...t,
                    ...(!stream.suspended && t.status === 'pending'
                      ? { status: 'running' as const, startedAt: nowMs }
                      : {}),
                    output: outOf(t.output),
                  }
                : t,
            ),
          },
          messages,
        }
      }
      if (streamChannel === 'local') {
        const patched = patchCommittedTool(
          messages,
          sessionId,
          stream.runId,
          op.toolCallId,
          (t) => ({
            ...t,
            status: t.status === 'pending' ? 'running' : t.status,
            output: outOf(t.output),
          }),
        )
        if (patched) return { stream, messages: patched }
      }
      return { stream, messages }
    }
  }
}

const legacyStreamMeta = new WeakMap<
  object,
  { deltaSeq?: number; retired?: ReadonlySet<string> }
>()

export function copyLegacyMeta(
  from: object | undefined,
  to: object,
  patch?: { deltaSeq?: number; retireId?: string },
): void {
  const prev = from ? legacyStreamMeta.get(from) : undefined
  if (!prev && !patch) return
  const deltaSeq =
    patch?.deltaSeq === undefined
      ? prev?.deltaSeq
      : Math.max(prev?.deltaSeq ?? -1, patch.deltaSeq)
  let retired = prev?.retired
  if (patch?.retireId && !retired?.has(patch.retireId)) {
    const next = new Set(retired)
    next.add(patch.retireId)
    retired = next
  }
  legacyStreamMeta.set(to, { deltaSeq, retired })
}

export function isLegacyCommitRetired(
  stream: object | undefined,
  messageId: string,
): boolean {
  return Boolean(
    stream && legacyStreamMeta.get(stream)?.retired?.has(messageId),
  )
}

export function isLegacyDeltaCovered(
  stream: object | undefined,
  seq: number | undefined,
): boolean {
  if (typeof seq !== 'number' || !stream) return false
  const deltaSeq = legacyStreamMeta.get(stream)?.deltaSeq
  return deltaSeq !== undefined && seq <= deltaSeq
}

export function legacyEventToPatch(
  event: Exclude<
    StreamEvent,
    { type: 'live_turn_snapshot' | 'live_turn_patch' | 'replay_end' }
  >,
  cur:
    | {
        text: string
        thinking: string
        activeText?: string
        activeThinking?: string
        pendingCommits?: readonly unknown[]
        blocks?: readonly ReplyBlock[]
      }
    | undefined,
): LiveTurnPatchDto | undefined {
  switch (event.type) {
    case 'run_started':
      return { kind: 'run_started', runId: event.runId, reset: event.reset }
    case 'run_finished':
      return {
        kind: 'run_finished',
        runId: event.runId,
        status: event.suspended ? 'waiting_human' : 'completed',
      }
    case 'reasoning_state':
      return {
        kind: 'deltas',
        runId: event.runId,
        ops: [{ kind: 'reasoning_state', active: event.active }],
      }
    case 'thinking_delta':
      return {
        kind: 'deltas',
        runId: event.runId,
        ops: [
          {
            kind: 'thinking_delta',
            contentIndex: event.contentIndex ?? 0,
            delta: event.delta,
          },
        ],
      }
    case 'text_delta':
      return {
        kind: 'deltas',
        runId: event.runId,
        ops: [
          {
            kind: 'text_delta',
            contentIndex: event.contentIndex ?? 0,
            delta: event.delta,
            ...(event.commentary ? { commentary: true } : {}),
          },
        ],
      }
    case 'toolcall_end':
      return {
        kind: 'deltas',
        runId: event.runId,
        ops: [
          {
            kind: 'toolcall_end',
            contentIndex: event.contentIndex,
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            input: event.input,
          },
        ],
      }
    case 'tool_output_delta':
      if (!event.toolCallId) return undefined
      return {
        kind: 'deltas',
        runId: event.runId ?? '',
        ops: [
          {
            kind: 'tool_output_delta',
            toolCallId: event.toolCallId,
            toolName: event.toolName ?? '',
            delta: event.delta,
            ...(event.replace ? { replace: true } : {}),
          },
        ],
      }
    case 'tool_started':
      return {
        kind: 'tool_started',
        runId: event.runId,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        ...(event.input !== undefined ? { input: event.input } : {}),
      }
    case 'tool_finished':
      return {
        kind: 'tool_finished',
        runId: event.runId,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        isError: event.isError,
        ...(event.durationMs !== undefined
          ? { durationMs: event.durationMs }
          : {}),
        ...(event.output !== undefined ? { output: event.output } : {}),
        ...(event.resultBlocks ? { resultBlocks: event.resultBlocks } : {}),
        ...(event.mcpApp ? { mcpApp: event.mcpApp } : {}),
      }
    case 'message_committed':
      if (event.role === 'assistant') {
        const activeText = cur?.pendingCommits?.length
          ? (cur.activeText ?? '')
          : (cur?.text ?? '')
        const activeThinking = cur?.pendingCommits?.length
          ? (cur.activeThinking ?? '')
          : (cur?.thinking ?? '')
        return {
          kind: 'step_committed',
          runId: event.runId,
          messageId: event.messageId,
          role: 'assistant',
          committedToolIds: [],
          stepText: activeText,
          stepThinking: activeThinking,
          stepBlocks: cur?.blocks ? [...cur.blocks] : [],
        }
      }
      return {
        kind: 'tool_committed',
        runId: event.runId,
        messageId: event.messageId,
        ...(event.toolImages ? { toolImages: event.toolImages } : {}),
      }
  }
}

export type { StreamEvent }
