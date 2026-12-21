import type {
  Message,
  MessageToolCall,
  ReplyBlock,
  StreamEvent,
} from '../../shared/bridge.ts'
import type { LiveTurnPatchDto } from '../../shared/stream-event.ts'
import {
  applyDeltaOp,
  commitResultImages,
  copyLegacyMeta,
  finishStreamRun,
  isLegacyCommitRetired,
  isLegacyDeltaCovered,
  legacyEventToPatch,
  legacySuffix,
  patchCommittedTool,
  resumeStream,
  setOrDropEmptySuspended,
  updateBlocks,
} from './reply-blocks.ts'

type LiveToolState = MessageToolCall & {
  startedAt?: number
}

/** A Lark step that committed before its history row landed, keyed by persisted `messageId`. */
type PendingLarkCommit = {
  blocks?: ReplyBlock[]
  messageId: string
  text: string
  thinking: string
  toolIds?: string[]
}

export type LiveStreamState = {
  channel: 'local' | 'lark'
  runId: string
  revision?: number
  text: string
  thinking: string
  /** Uncommitted tail text/thinking while `pendingCommits` holds earlier unlanded Lark steps. */
  activeText?: string
  activeThinking?: string
  thinkingActive: boolean
  /** True while the run is parked on `waiting_human` with uncommitted content kept visible. */
  suspended?: boolean
  blocks?: ReplyBlock[]
  tools: LiveToolState[]
  textStepCommitted?: boolean
  thinkingStepCommitted?: boolean
  /**
   * Lark commits still on screen as a preview. A history row carrying the same
   * `sourceMessageId` retires exactly its entry, in the same publish that admits the row.
   */
  pendingCommits?: PendingLarkCommit[]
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

function putStream(
  streams: Record<string, LiveStreamState>,
  sessionId: string,
  prev: LiveStreamState | undefined,
  next: LiveStreamState,
  meta?: { deltaSeq?: number; retireId?: string },
): Record<string, LiveStreamState> {
  if (prev && prev !== next) copyLegacyMeta(prev, next, meta)
  else if (meta) copyLegacyMeta(undefined, next, meta)
  return { ...streams, [sessionId]: next }
}

function emptyStream(
  runId: string,
  channel: 'local' | 'lark',
  revision?: number,
): LiveStreamState {
  return {
    channel,
    runId,
    ...(revision !== undefined ? { revision } : {}),
    text: '',
    thinking: '',
    thinkingActive: false,
    tools: [],
  }
}

function clearCommittedStep(
  cur: LiveStreamState,
  committedIds?: readonly string[],
): LiveStreamState {
  const committedSet = committedIds ? new Set(committedIds) : undefined
  return {
    ...cur,
    blocks: undefined,
    text: '',
    thinking: '',
    thinkingActive: false,
    textStepCommitted: false,
    thinkingStepCommitted: false,
    tools: cur.tools.filter(
      (tool) => tool.status === 'running' && !committedSet?.has(tool.id),
    ),
  }
}

/**
 * Takes a Local assistant step off the live turn because the message it became has landed.
 * Called in the same publish as the message, keyed on the commit and run rather than on text.
 */
export function commitLiveStep(
  streams: Record<string, LiveStreamState>,
  message: Message,
  runId: string | undefined,
): Record<string, LiveStreamState> | undefined {
  const cur = streams[message.sessionId]
  if (cur?.channel !== 'local' || message.role !== 'assistant') return undefined
  if (runId && cur.runId && runId !== cur.runId) return undefined
  if (isLegacyCommitRetired(cur, message.id)) return undefined
  const cleared = clearCommittedStep(
    cur,
    message.tools?.map((t) => t.id),
  )
  copyLegacyMeta(cur, cleared, { retireId: message.id })
  const next = setOrDropEmptySuspended(streams, message.sessionId, cleared)
  if (next[message.sessionId]) {
    copyLegacyMeta(cleared, next[message.sessionId]!)
  }
  return next
}

function isLarkMessageLanded(
  messages: LiveMessagesPatch,
  sessionId: string,
  messageId: string,
): boolean {
  return Boolean(
    messages[sessionId]?.some(
      (row) =>
        row.role === 'assistant' &&
        (row.sourceMessageId === messageId ||
          row.nativePart?.messageIds?.includes(messageId)),
    ),
  )
}

function applyPatchToState(params: {
  streams: Record<string, LiveStreamState>
  messages: LiveMessagesPatch
  finishedRuns: FinishedRunsPatch
  sessionId: string
  streamChannel: 'local' | 'lark'
  revision?: number
  patch: LiveTurnPatchDto
  replayed?: boolean
  driver?: string
  nowMs: number
}): {
  streams: Record<string, LiveStreamState>
  messages: LiveMessagesPatch
  finishedRuns: FinishedRunsPatch
} {
  const {
    streams,
    messages,
    finishedRuns,
    sessionId,
    streamChannel,
    revision,
    patch,
    replayed,
    driver,
    nowMs,
  } = params
  const cur = streams[sessionId]
  const isFinishedRun = (runId: string | undefined) =>
    Boolean(runId && finishedRuns[sessionId]?.includes(runId))

  switch (patch.kind) {
    case 'reset': {
      if (!cur) return { streams, messages, finishedRuns }
      const next = { ...streams }
      delete next[sessionId]
      return { streams: next, messages, finishedRuns }
    }
    case 'run_started': {
      if (isFinishedRun(patch.runId)) return { streams, messages, finishedRuns }
      if (!patch.reset && cur && cur.runId === patch.runId) {
        return cur.suspended || revision !== undefined
          ? {
              streams: putStream(streams, sessionId, cur, {
                ...resumeStream(cur),
                ...(revision !== undefined ? { revision } : {}),
              }),
              messages,
              finishedRuns,
            }
          : { streams, messages, finishedRuns }
      }
      return {
        streams: {
          ...streams,
          [sessionId]: emptyStream(patch.runId, streamChannel, revision),
        },
        messages,
        finishedRuns,
      }
    }
    case 'deltas': {
      if (isFinishedRun(patch.runId)) return { streams, messages, finishedRuns }
      if (patch.runId && cur?.runId && cur.runId !== patch.runId) {
        return { streams, messages, finishedRuns }
      }
      let nextStream = cur ?? emptyStream(patch.runId, streamChannel, revision)
      if (revision !== undefined) nextStream = { ...nextStream, revision }
      let nextMessages = messages
      for (const op of patch.ops) {
        const applied = applyDeltaOp({
          stream: nextStream,
          messages: nextMessages,
          sessionId,
          streamChannel,
          op,
          driver,
          nowMs,
        })
        nextStream = applied.stream
        nextMessages = applied.messages
      }
      if (
        !cur &&
        patch.ops.length === 1 &&
        patch.ops[0]?.kind === 'reasoning_state'
      ) {
        return { streams, messages, finishedRuns }
      }
      return {
        streams: putStream(streams, sessionId, cur, nextStream),
        messages: nextMessages,
        finishedRuns,
      }
    }
    case 'tool_started': {
      if (isFinishedRun(patch.runId)) return { streams, messages, finishedRuns }
      if (patch.runId && cur?.runId && cur.runId !== patch.runId) {
        return { streams, messages, finishedRuns }
      }
      const active = cur ?? emptyStream(patch.runId, streamChannel, revision)
      const started = replayed ? {} : { startedAt: nowMs }
      if (streamChannel === 'local') {
        const patched = patchCommittedTool(
          messages,
          sessionId,
          active.runId,
          patch.toolCallId,
          (t) =>
            ({
              ...t,
              status: 'running',
              ...started,
            }) as MessageToolCall,
        )
        if (patched) {
          return {
            streams: cur
              ? putStream(streams, sessionId, cur, {
                  ...active,
                  ...(revision !== undefined ? { revision } : {}),
                  thinkingActive: false,
                })
              : streams,
            messages: patched,
            finishedRuns,
          }
        }
      }
      const nextTool: LiveToolState = {
        id: patch.toolCallId,
        name: patch.toolName,
        ...(patch.input !== undefined ? { input: patch.input } : {}),
        status: 'running',
        ...started,
      }
      const idx = active.tools.findIndex((t) => t.id === patch.toolCallId)
      const nextTools =
        idx >= 0
          ? active.tools.map((t, i) => (i === idx ? nextTool : t))
          : [...active.tools, nextTool]
      return {
        streams: putStream(streams, sessionId, cur, {
          ...resumeStream(active),
          ...(revision !== undefined ? { revision } : {}),
          thinkingActive: false,
          blocks:
            idx >= 0
              ? active.blocks
              : updateBlocks(active.blocks, {
                  type: 'tool_started',
                  toolCallId: patch.toolCallId,
                }),
          tools: nextTools,
        }),
        messages,
        finishedRuns,
      }
    }
    case 'tool_finished': {
      if (isFinishedRun(patch.runId)) return { streams, messages, finishedRuns }
      if (patch.runId && cur?.runId && cur.runId !== patch.runId) {
        return { streams, messages, finishedRuns }
      }
      const active = cur ?? emptyStream(patch.runId, streamChannel, revision)
      const liveIdx = active.tools.findIndex((t) => t.id === patch.toolCallId)
      const nextTools =
        liveIdx >= 0
          ? active.tools.map((t, i) => {
              if (i !== liveIdx) return t
              const elapsed =
                patch.durationMs ??
                (!replayed && t.startedAt !== undefined
                  ? Math.max(0, nowMs - t.startedAt)
                  : undefined)
              const nextOutput =
                patch.output !== undefined && patch.output !== ''
                  ? patch.output
                  : t.output
              return {
                ...t,
                status: patch.isError ? ('error' as const) : ('done' as const),
                isError: patch.isError,
                ...(elapsed !== undefined ? { durationMs: elapsed } : {}),
                ...(nextOutput !== undefined ? { output: nextOutput } : {}),
                ...(patch.resultBlocks
                  ? { resultBlocks: patch.resultBlocks }
                  : {}),
                ...(patch.mcpApp ? { mcpApp: patch.mcpApp } : {}),
              }
            })
          : undefined
      const nextStreams = nextTools
        ? putStream(streams, sessionId, cur, {
            ...active,
            ...(revision !== undefined ? { revision } : {}),
            tools: nextTools,
          })
        : cur && revision !== undefined
          ? putStream(streams, sessionId, cur, { ...cur, revision })
          : streams
      if (streamChannel === 'local') {
        const patched = patchCommittedTool(
          messages,
          sessionId,
          active.runId,
          patch.toolCallId,
          (t) => {
            const elapsed =
              patch.durationMs ??
              (!replayed && (t as LiveToolState).startedAt !== undefined
                ? Math.max(0, nowMs - (t as LiveToolState).startedAt!)
                : undefined)
            return {
              ...t,
              status: patch.isError ? 'error' : 'done',
              isError: patch.isError,
              ...(elapsed !== undefined ? { durationMs: elapsed } : {}),
              ...(patch.output !== undefined && patch.output !== ''
                ? { output: patch.output }
                : {}),
              ...(patch.resultBlocks
                ? { resultBlocks: patch.resultBlocks }
                : {}),
              ...(patch.mcpApp ? { mcpApp: patch.mcpApp } : {}),
            }
          },
        )
        if (patched) {
          return { streams: nextStreams, messages: patched, finishedRuns }
        }
      }
      return { streams: nextStreams, messages, finishedRuns }
    }
    case 'step_committed': {
      if (!cur) return { streams, messages, finishedRuns }
      if (streamChannel === 'local') {
        if (isLegacyCommitRetired(cur, patch.messageId)) {
          return {
            streams:
              revision !== undefined
                ? putStream(streams, sessionId, cur, { ...cur, revision })
                : streams,
            messages,
            finishedRuns,
          }
        }
        const cleared = {
          ...clearCommittedStep(cur, patch.committedToolIds),
          ...(revision !== undefined ? { revision } : {}),
        }
        copyLegacyMeta(cur, cleared, { retireId: patch.messageId })
        const next = setOrDropEmptySuspended(streams, sessionId, cleared)
        if (next[sessionId]) copyLegacyMeta(cleared, next[sessionId]!)
        return {
          streams: next,
          messages,
          finishedRuns,
        }
      }
      const activeText = cur.pendingCommits?.length
        ? (cur.activeText ?? '')
        : cur.text
      const activeThinking = cur.pendingCommits?.length
        ? (cur.activeThinking ?? '')
        : cur.thinking
      const landed = isLarkMessageLanded(messages, sessionId, patch.messageId)
      const pendingCommits = landed
        ? cur.pendingCommits
        : [
            ...(cur.pendingCommits ?? []),
            {
              messageId: patch.messageId,
              blocks: patch.stepBlocks.length ? patch.stepBlocks : cur.blocks,
              text: patch.stepText || activeText,
              thinking: patch.stepThinking || activeThinking,
              toolIds: patch.committedToolIds,
            },
          ]
      const joinedText = (pendingCommits ?? [])
        .map((c) => c.text)
        .filter(Boolean)
        .join('\n\n')
      const joinedThinking = (pendingCommits ?? [])
        .map((c) => c.thinking)
        .filter(Boolean)
        .join('\n\n')
      return {
        streams: setOrDropEmptySuspended(streams, sessionId, {
          ...cur,
          ...(revision !== undefined ? { revision } : {}),
          blocks: undefined,
          text: joinedText,
          thinking: joinedThinking,
          activeText: pendingCommits?.length ? '' : undefined,
          activeThinking: pendingCommits?.length ? '' : undefined,
          thinkingActive: false,
          textStepCommitted: false,
          thinkingStepCommitted: false,
          ...(pendingCommits?.length
            ? { pendingCommits }
            : { pendingCommits: undefined }),
        }),
        messages,
        finishedRuns,
      }
    }
    case 'tool_committed': {
      const nextStreams =
        cur && revision !== undefined
          ? putStream(streams, sessionId, cur, { ...cur, revision })
          : streams
      return {
        streams: nextStreams,
        messages:
          streamChannel === 'local'
            ? commitResultImages(messages, {
                sessionId,
                runId: patch.runId,
                toolImages: patch.toolImages,
              })
            : messages,
        finishedRuns,
      }
    }
    case 'run_finished':
      return finishStreamRun({
        streams:
          cur && revision !== undefined
            ? putStream(streams, sessionId, cur, { ...cur, revision })
            : streams,
        messages,
        finishedRuns,
        sessionId,
        runId: patch.runId,
        suspended: patch.status === 'waiting_human',
      })
  }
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
  driver?: string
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

  if (event.type === 'live_turn_snapshot') {
    const snap = event.liveTurn
    if (!snap) {
      if (!streams[sessionId]) return { streams, messages, finishedRuns }
      const next = { ...streams }
      delete next[sessionId]
      return { streams: next, messages, finishedRuns }
    }
    const prev = streams[sessionId]
    const nextStream: LiveStreamState = {
      channel: streamChannel,
      runId: snap.runId,
      revision: event.revision,
      text: snap.text,
      thinking: snap.thinking,
      thinkingActive: snap.thinkingActive,
      ...(snap.status === 'waiting_human' ? { suspended: true } : {}),
      blocks: snap.blocks.length > 0 ? snap.blocks : undefined,
      tools: snap.tools,
    }
    return {
      streams: putStream(
        streams,
        sessionId,
        prev?.runId === snap.runId ? prev : undefined,
        nextStream,
        snap.lastCommittedMessageId
          ? { retireId: snap.lastCommittedMessageId }
          : undefined,
      ),
      messages,
      finishedRuns,
    }
  }

  if (event.type === 'live_turn_patch') {
    const cur = streams[sessionId]
    if (cur?.revision !== undefined) {
      if (event.revision <= cur.revision) {
        return { streams, messages, finishedRuns }
      }
      if (event.baseRevision > cur.revision) {
        return { streams, messages, finishedRuns }
      }
    }
    return applyPatchToState({
      streams,
      messages,
      finishedRuns,
      sessionId,
      streamChannel,
      revision: event.revision,
      patch: event.patch,
      driver: params.driver,
      nowMs,
    })
  }

  if (event.type === 'replay_end') {
    return { streams, messages, finishedRuns }
  }

  if (
    (event.type === 'text_delta' ||
      event.type === 'thinking_delta' ||
      event.type === 'toolcall_end' ||
      event.type === 'reasoning_state') &&
    event.sourceMessageId &&
    isLarkMessageLanded(messages, sessionId, event.sourceMessageId)
  ) {
    return { streams, messages, finishedRuns }
  }

  if (
    (event.type === 'text_delta' ||
      event.type === 'thinking_delta' ||
      event.type === 'toolcall_end' ||
      event.type === 'reasoning_state' ||
      event.type === 'tool_output_delta') &&
    isLegacyDeltaCovered(streams[sessionId], event.seq)
  ) {
    return { streams, messages, finishedRuns }
  }

  const patch = legacyEventToPatch(event, streams[sessionId])
  if (!patch) return { streams, messages, finishedRuns }
  const prevStream = streams[sessionId]
  const res = applyPatchToState({
    streams,
    messages,
    finishedRuns,
    sessionId,
    streamChannel,
    patch,
    replayed: 'replayed' in event ? event.replayed : undefined,
    driver: params.driver,
    nowMs,
  })
  const nextStream = res.streams[sessionId]
  if (nextStream && nextStream.revision === undefined) {
    const deltaSeq =
      event.type === 'message_committed' && event.role === 'assistant'
        ? event.deltaSeq
        : undefined
    const retireId =
      event.type === 'message_committed' &&
      event.role === 'assistant' &&
      streamChannel === 'local'
        ? event.messageId
        : undefined
    if (prevStream !== nextStream || deltaSeq !== undefined || retireId) {
      copyLegacyMeta(prevStream, nextStream, {
        ...(deltaSeq !== undefined ? { deltaSeq } : {}),
        ...(retireId ? { retireId } : {}),
      })
    }
  }
  return res
}

/** The live turn to draw for a session. */
export function visibleStream(
  streams: Record<string, LiveStreamState>,
  sessionId: string,
  _messages: readonly Message[],
): LiveStreamState | undefined {
  return streams[sessionId]
}

/**
 * Retires the exact Lark `pendingCommits` entries whose history rows just landed,
 * keyed strictly by `sourceMessageId`. Uncommitted active tail state is untouched.
 */
export function retireCommittedLarkSpans(
  streams: Record<string, LiveStreamState>,
  sessionId: string,
  messages: readonly Message[],
  _previousMessages: readonly Message[] = [],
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
  const remaining = pending.filter((commit) => !landed.has(commit.messageId))
  for (const commit of pending) {
    if (landed.has(commit.messageId)) {
      for (const toolId of commit.toolIds ?? []) deliveredTools.add(toolId)
    }
  }
  const nextTools =
    deliveredTools.size && cur.tools.length
      ? cur.tools.filter((tool) => !deliveredTools.has(tool.id))
      : cur.tools
  if (
    remaining.length === pending.length &&
    nextTools.length === cur.tools.length
  ) {
    return streams
  }
  const activeText = cur.pendingCommits?.length
    ? (cur.activeText ?? '')
    : cur.text
  const activeThinking = cur.pendingCommits?.length
    ? (cur.activeThinking ?? '')
    : cur.thinking
  const nextText = [...remaining.map((c) => c.text), activeText]
    .filter(Boolean)
    .join('\n\n')
  const nextThinking = [...remaining.map((c) => c.thinking), activeThinking]
    .filter(Boolean)
    .join('\n\n')
  return setOrDropEmptySuspended(streams, sessionId, {
    ...cur,
    text: nextText,
    thinking: nextThinking,
    activeText: remaining.length > 0 ? activeText : undefined,
    activeThinking: remaining.length > 0 ? activeThinking : undefined,
    tools: nextTools,
    ...(remaining.length > 0
      ? { pendingCommits: remaining }
      : { pendingCommits: undefined }),
  })
}

function committedAnswersFor(messages: readonly Message[]): string[] {
  const texts: string[] = []
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!
    if (message.role === 'user' || message.postedByApp) break
    if (message.role === 'assistant' && message.text.trim()) {
      texts.unshift(message.text.trim())
    }
  }
  return texts
}

/**
 * Clears text/thinking from an active Lark `LiveStreamState` for legacy committed history rows
 * that carry no `sourceMessageId`. Rows with `sourceMessageId` are ignored here.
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
  return setOrDropEmptySuspended(streams, sessionId, {
    ...cur,
    blocks: legacySuffix(
      cur.blocks,
      remainingText,
      remainingText || cur.thinkingActive ? cur.thinking : '',
    ),
    pendingCommits: undefined,
    text: remainingText,
    textStepCommitted: false,
    ...(remainingText === '' && !cur.thinkingActive
      ? { thinking: '', thinkingStepCommitted: false }
      : {}),
  })
}
