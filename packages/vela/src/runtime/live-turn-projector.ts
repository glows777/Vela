import type { VelaDatabase } from '../db/index.ts'
import type {
  LiveReplyBlock,
  LiveToolSnapshot,
  LiveTurnDeltaOp,
  LiveTurnPatch,
  LiveTurnPatchEvent,
  LiveTurnPatchListener,
  LiveTurnSnapshot,
  LiveTurnState,
  LiveTurnStatus,
  RuntimeEvent,
  StreamDeltaFrame,
} from './events.ts'

export type {
  LiveReplyBlock,
  LiveToolSnapshot,
  LiveTurnDeltaOp,
  LiveTurnPatch,
  LiveTurnPatchEvent,
  LiveTurnPatchListener,
  LiveTurnSnapshot,
  LiveTurnState,
  LiveTurnStatus,
}

interface PendingDeltaBatch {
  runId: string
  ops: LiveTurnDeltaOp[]
  timer: ReturnType<typeof setTimeout> | undefined
}

interface SessionProjectorState {
  revision: number
  durableThroughSeq: number
  snapshot: LiveTurnSnapshot | null
  pending: PendingDeltaBatch | null
  committedRunId: string | null
  committedToolIds: Set<string>
}

const DEFAULT_COALESCE_MS = 16
const MAX_TRACKED_SESSIONS = 256
const MAX_RETIRED_REVISIONS = 4096
const MAX_TOOL_OUTPUT_TAIL = 16_000

const clipTail = (text: string): string =>
  text.length <= MAX_TOOL_OUTPUT_TAIL
    ? text
    : text.slice(text.length - MAX_TOOL_OUTPUT_TAIL)

const replaceDelta = (
  text: string,
): { text: string; replace: boolean } | undefined =>
  text
    ? {
        text:
          text.length <= MAX_TOOL_OUTPUT_TAIL
            ? text
            : `…(truncated)\n${clipTail(text)}`,
        replace: true,
      }
    : undefined

function parseDeltaOutput(
  raw: string,
): { text: string; replace: boolean } | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown> | null
      if (obj && typeof obj === 'object') {
        if (Array.isArray(obj.content)) {
          const text = obj.content
            .filter(
              (p): p is { type: string; text: string } =>
                typeof p === 'object' &&
                p !== null &&
                (p as { type?: unknown }).type === 'text' &&
                typeof (p as { text?: unknown }).text === 'string',
            )
            .map((p) => p.text)
            .join('\n')
          return replaceDelta(text)
        }
        if (
          (obj.type === 'text' || obj.type === 'error-text') &&
          typeof obj.value === 'string'
        ) {
          return replaceDelta(obj.value)
        }
      }
    } catch {}
  }
  return { text: raw, replace: false }
}

function insertBlockSorted(
  blocks: LiveReplyBlock[],
  block: LiveReplyBlock,
  index: number | undefined,
  driver: string | undefined,
): LiveReplyBlock[] {
  const start =
    driver === 'pi'
      ? blocks.findLastIndex(
          (b) => b.type === 'tool' && b.index === undefined,
        ) + 1
      : 0
  if (block.type !== 'tool') {
    const match = blocks.findIndex(
      (b, i) =>
        i >= start &&
        b.type === block.type &&
        b.index === index &&
        (block.type !== 'text' ||
          Boolean(b.commentary) === Boolean(block.commentary)),
    )
    const prev = blocks[match]
    if (prev && prev.type === block.type) {
      return blocks.with(match, { ...prev, text: prev.text + block.text })
    }
  } else if (blocks.some((b) => b.type === 'tool' && b.id === block.id)) {
    return blocks
  }
  const before =
    index === undefined
      ? -1
      : blocks.findIndex(
          (b, i) => i >= start && b.index !== undefined && b.index > index,
        )
  return before < 0 ? [...blocks, block] : blocks.toSpliced(before, 0, block)
}

function emptySnapshot(
  sessionId: string,
  runId: string,
  state: SessionProjectorState,
): LiveTurnSnapshot {
  return {
    sessionId,
    runId,
    revision: state.revision,
    durableThroughSeq: state.durableThroughSeq,
    status: 'streaming',
    text: '',
    thinking: '',
    thinkingActive: false,
    blocks: [],
    tools: [],
  }
}

function extractToolIds(
  content: unknown,
  detailsTools?: { id: string }[],
): string[] {
  const ids = new Set<string>(
    Array.isArray(content)
      ? content
          .filter(
            (p) => p?.type === 'tool_call' && typeof p.toolCallId === 'string',
          )
          .map((p) => p.toolCallId as string)
      : [],
  )
  for (const tool of detailsTools ?? []) if (tool.id) ids.add(tool.id)
  return [...ids]
}

function extractToolOutputs(
  content: unknown,
): { toolCallId: string; output: unknown }[] {
  if (!Array.isArray(content)) return []
  return content
    .filter(
      (p) => p?.type === 'tool_result' && typeof p.toolCallId === 'string',
    )
    .map((p) => ({ toolCallId: p.toolCallId as string, output: p.output }))
}

export class LiveTurnProjector {
  private readonly sessions = new Map<string, SessionProjectorState>()
  private readonly retiredRevisionBySession = new Map<string, number>()
  private readonly listeners = new Set<LiveTurnPatchListener>()
  private readonly coalesceMs: number
  private disposed = false

  constructor(
    private readonly db?: VelaDatabase,
    options?: { coalesceMs?: number },
  ) {
    this.coalesceMs = Math.max(0, options?.coalesceMs ?? DEFAULT_COALESCE_MS)
  }

  private getDriver(sessionId: string): string | undefined {
    if (!this.db?.open) return undefined
    try {
      return this.db.get<{ driver: string }>(
        'SELECT driver FROM sessions WHERE id = ?',
        sessionId,
      )?.driver
    } catch {
      return undefined
    }
  }

  private rememberRetiredRevision(sessionId: string, revision: number): void {
    if (revision <= 0) return
    const prev = this.retiredRevisionBySession.get(sessionId) ?? 0
    this.retiredRevisionBySession.delete(sessionId)
    this.retiredRevisionBySession.set(sessionId, Math.max(prev, revision))
    while (this.retiredRevisionBySession.size > MAX_RETIRED_REVISIONS) {
      const oldest = this.retiredRevisionBySession.keys().next().value
      if (oldest === undefined) break
      this.retiredRevisionBySession.delete(oldest)
    }
  }

  private pruneSessionsIfNeeded(): void {
    if (this.sessions.size < MAX_TRACKED_SESSIONS) return
    for (const [sid, state] of this.sessions) {
      if (!state.snapshot && !state.pending) {
        this.rememberRetiredRevision(sid, state.revision)
        this.sessions.delete(sid)
        if (this.sessions.size < MAX_TRACKED_SESSIONS) return
      }
    }
    while (this.sessions.size >= MAX_TRACKED_SESSIONS) {
      const oldest = this.sessions.keys().next().value
      if (oldest === undefined) break
      const state = this.sessions.get(oldest)
      if (state?.pending?.timer) clearTimeout(state.pending.timer)
      if (state) this.rememberRetiredRevision(oldest, state.revision)
      this.sessions.delete(oldest)
    }
  }

  private getOrCreateState(sessionId: string): SessionProjectorState {
    let state = this.sessions.get(sessionId)
    if (state) {
      this.sessions.delete(sessionId)
      this.sessions.set(sessionId, state)
      return state
    }
    this.pruneSessionsIfNeeded()
    const priorRevision = this.retiredRevisionBySession.get(sessionId) ?? 0
    this.retiredRevisionBySession.delete(sessionId)
    state = {
      revision: priorRevision,
      durableThroughSeq: 0,
      snapshot: null,
      pending: null,
      committedRunId: null,
      committedToolIds: new Set(),
    }
    this.sessions.set(sessionId, state)
    return state
  }

  private emit(
    sessionId: string,
    state: SessionProjectorState,
    patch: LiveTurnPatch,
  ): void {
    const baseRevision = state.revision
    const revision = baseRevision + 1
    state.revision = revision
    if (state.snapshot) {
      state.snapshot.revision = revision
      state.snapshot.durableThroughSeq = state.durableThroughSeq
    }
    const event: LiveTurnPatchEvent = {
      type: 'live_turn_patch',
      sessionId,
      baseRevision,
      revision,
      durableThroughSeq: state.durableThroughSeq,
      patch,
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch {}
    }
  }

  private frameToOp(
    frame: StreamDeltaFrame,
    replaceToolOutput: boolean,
  ): LiveTurnDeltaOp | undefined {
    switch (frame.type) {
      case 'reasoning_state':
        return { kind: 'reasoning_state', active: frame.active }
      case 'thinking_delta':
        return {
          kind: 'thinking_delta',
          contentIndex: frame.contentIndex,
          delta: frame.delta,
        }
      case 'text_delta':
        return {
          kind: 'text_delta',
          contentIndex: frame.contentIndex,
          delta: frame.delta,
        }
      case 'commentary_delta':
        return {
          kind: 'text_delta',
          contentIndex: frame.contentIndex,
          delta: frame.delta,
          commentary: true,
        }
      case 'toolcall_end':
        return {
          kind: 'toolcall_end',
          contentIndex: frame.contentIndex,
          toolCallId: frame.toolCall.toolCallId,
          toolName: frame.toolCall.toolName,
          input: frame.toolCall.input,
        }
      case 'tool_output_delta': {
        const parsed = parseDeltaOutput(frame.delta)
        if (!parsed) return undefined
        return {
          kind: 'tool_output_delta',
          toolCallId: frame.toolCallId,
          toolName: frame.toolName,
          delta: parsed.text,
          ...(replaceToolOutput || parsed.replace ? { replace: true } : {}),
        }
      }
      case 'bash_output_delta':
        return undefined
    }
  }

  private pushCoalescedOp(ops: LiveTurnDeltaOp[], op: LiveTurnDeltaOp): void {
    const last = ops.at(-1)
    if (
      last &&
      ((op.kind === 'text_delta' &&
        last.kind === 'text_delta' &&
        last.contentIndex === op.contentIndex &&
        Boolean(last.commentary) === Boolean(op.commentary)) ||
        (op.kind === 'thinking_delta' &&
          last.kind === 'thinking_delta' &&
          last.contentIndex === op.contentIndex))
    ) {
      ops[ops.length - 1] = { ...last, delta: last.delta + op.delta }
      return
    }
    if (op.kind === 'tool_output_delta') {
      if (op.replace) {
        const prevIdx = ops.findLastIndex(
          (i) =>
            i.kind === 'tool_output_delta' && i.toolCallId === op.toolCallId,
        )
        if (prevIdx >= 0) ops.splice(prevIdx, 1)
      } else if (
        last &&
        last.kind === 'tool_output_delta' &&
        last.toolCallId === op.toolCallId &&
        !last.replace
      ) {
        ops[ops.length - 1] = {
          ...last,
          delta: clipTail(last.delta + op.delta),
        }
        return
      }
    }
    ops.push(op)
  }

  private applyOp(
    snapshot: LiveTurnSnapshot,
    op: LiveTurnDeltaOp,
    driver: string | undefined,
  ): void {
    snapshot.status = 'streaming'
    switch (op.kind) {
      case 'reasoning_state':
        snapshot.thinkingActive = op.active
        return
      case 'thinking_delta':
        snapshot.thinking += op.delta
        snapshot.thinkingActive = true
        snapshot.blocks = insertBlockSorted(
          snapshot.blocks,
          { type: 'thinking', text: op.delta, index: op.contentIndex },
          op.contentIndex,
          driver,
        )
        return
      case 'text_delta':
        snapshot.thinkingActive = false
        snapshot.text += op.delta
        snapshot.blocks = insertBlockSorted(
          snapshot.blocks,
          {
            type: 'text',
            text: op.delta,
            index: op.contentIndex,
            ...(op.commentary ? { commentary: true } : {}),
          },
          op.contentIndex,
          driver,
        )
        return
      case 'toolcall_end':
        snapshot.thinkingActive = false
        if (!snapshot.tools.some((t) => t.id === op.toolCallId)) {
          snapshot.tools.push({
            id: op.toolCallId,
            name: op.toolName,
            ...(op.input !== undefined ? { input: op.input } : {}),
            status: 'pending',
          })
          snapshot.blocks = insertBlockSorted(
            snapshot.blocks,
            { type: 'tool', id: op.toolCallId, index: op.contentIndex },
            op.contentIndex,
            driver,
          )
        }
        return
      case 'tool_output_delta': {
        const idx = snapshot.tools.findLastIndex((t) => t.id === op.toolCallId)
        if (idx >= 0) {
          const tool = snapshot.tools[idx]!
          snapshot.tools[idx] = {
            ...tool,
            ...(tool.status === 'pending'
              ? { status: 'running' as const, startedAt: Date.now() }
              : {}),
            output: op.replace
              ? clipTail(op.delta)
              : clipTail((tool.output ?? '') + op.delta),
          }
        }
      }
    }
  }

  onDelta(frame: StreamDeltaFrame, replaceToolOutput = false): void {
    if (this.disposed) return
    const op = this.frameToOp(frame, replaceToolOutput)
    if (!op) return
    const runId = frame.runId ?? ''
    const state = this.getOrCreateState(frame.sessionId)
    if (state.pending && state.pending.runId !== runId)
      this.flush(frame.sessionId)
    let pending = state.pending
    if (!pending) {
      pending = { runId, ops: [], timer: undefined }
      state.pending = pending
    }
    this.pushCoalescedOp(pending.ops, op)
    if (this.coalesceMs === 0) {
      this.flush(frame.sessionId)
      return
    }
    if (!pending.timer) {
      pending.timer = setTimeout(
        () => this.flush(frame.sessionId),
        this.coalesceMs,
      )
      pending.timer.unref?.()
    }
  }

  flush(sessionId?: string): void {
    if (sessionId === undefined) {
      for (const sid of [...this.sessions.keys()]) this.flush(sid)
      return
    }
    const state = this.sessions.get(sessionId)
    const pending = state?.pending
    if (!state || !pending) return
    if (pending.timer) clearTimeout(pending.timer)
    state.pending = null
    if (pending.ops.length === 0) return
    if (
      !state.snapshot ||
      state.snapshot.status === 'committed' ||
      (pending.runId && state.snapshot.runId !== pending.runId)
    ) {
      state.snapshot = emptySnapshot(sessionId, pending.runId, state)
    }
    const driver = this.getDriver(sessionId)
    for (const op of pending.ops) this.applyOp(state.snapshot, op, driver)
    this.emit(sessionId, state, {
      kind: 'deltas',
      runId: pending.runId,
      ops: pending.ops,
    })
  }

  onDurableEvent(event: RuntimeEvent): void {
    if (this.disposed) return
    this.flush(event.sessionId)
    const state = this.getOrCreateState(event.sessionId)
    state.durableThroughSeq = Math.max(state.durableThroughSeq, event.seq)

    switch (event.type) {
      case 'session_reset':
      case 'branch_changed':
        if (event.type === 'branch_changed' && !event.navigation) return
        state.committedRunId = null
        state.committedToolIds.clear()
        if (state.snapshot !== null || state.revision > 0) {
          state.snapshot = null
          this.emit(event.sessionId, state, { kind: 'reset' })
        }
        return
      case 'run_started':
        if (state.committedRunId !== event.runId) {
          state.committedRunId = event.runId
          state.committedToolIds.clear()
        }
        if (
          state.snapshot?.runId === event.runId &&
          state.snapshot.status === 'waiting_human'
        ) {
          state.snapshot.status = 'streaming'
        } else {
          state.snapshot = emptySnapshot(event.sessionId, event.runId, state)
        }
        this.emit(event.sessionId, state, {
          kind: 'run_started',
          runId: event.runId,
        })
        return
      case 'auto_retry_start':
        state.committedRunId = event.runId
        state.committedToolIds.clear()
        state.snapshot = emptySnapshot(event.sessionId, event.runId, state)
        this.emit(event.sessionId, state, {
          kind: 'run_started',
          runId: event.runId,
          reset: true,
        })
        return
      case 'tool_started': {
        if (state.committedRunId !== event.runId) {
          state.committedRunId = event.runId
          state.committedToolIds.clear()
        }
        const alreadyCommitted = state.committedToolIds.has(event.toolCallId)
        if (!state.snapshot || state.snapshot.runId !== event.runId) {
          state.snapshot = emptySnapshot(event.sessionId, event.runId, state)
        }
        state.snapshot.thinkingActive = false
        state.snapshot.status = 'streaming'
        const idx = state.snapshot.tools.findIndex(
          (t) => t.id === event.toolCallId,
        )
        const nextTool: LiveToolSnapshot = {
          id: event.toolCallId,
          name: event.toolName,
          ...(event.input !== undefined ? { input: event.input } : {}),
          status: 'running',
          startedAt: Date.now(),
        }
        if (idx >= 0) state.snapshot.tools[idx] = nextTool
        else if (!alreadyCommitted) {
          state.snapshot.tools.push(nextTool)
          state.snapshot.blocks = insertBlockSorted(
            state.snapshot.blocks,
            { type: 'tool', id: event.toolCallId, index: undefined },
            undefined,
            this.getDriver(event.sessionId),
          )
        }
        this.emit(event.sessionId, state, {
          kind: 'tool_started',
          runId: event.runId,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          ...(event.input !== undefined ? { input: event.input } : {}),
        })
        return
      }
      case 'tool_finished': {
        if (state.snapshot && state.snapshot.runId === event.runId) {
          const idx = state.snapshot.tools.findIndex(
            (t) => t.id === event.toolCallId,
          )
          if (idx >= 0) {
            state.snapshot.tools[idx] = {
              ...state.snapshot.tools[idx]!,
              status: event.isError ? 'error' : 'done',
              isError: event.isError,
              ...(event.durationMs !== undefined
                ? { durationMs: event.durationMs }
                : {}),
              ...(event.result !== undefined
                ? { result: event.result, finishSeq: event.seq }
                : {}),
            }
          }
        }
        this.emit(event.sessionId, state, {
          kind: 'tool_finished',
          runId: event.runId,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          isError: event.isError,
          ...(event.durationMs !== undefined
            ? { durationMs: event.durationMs }
            : {}),
          ...(event.result !== undefined ? { result: event.result } : {}),
          seq: event.seq,
        })
        return
      }
      case 'message_committed': {
        if (event.message.role === 'assistant') {
          const committedToolIds = extractToolIds(
            event.message.content,
            event.details?.tools,
          )
          if (state.committedRunId !== event.runId) {
            state.committedRunId = event.runId
            state.committedToolIds.clear()
          }
          for (const id of committedToolIds) state.committedToolIds.add(id)
          const committedSet = new Set(committedToolIds)
          const snap =
            state.snapshot?.runId === event.runId ? state.snapshot : null
          const stepText = snap?.text ?? ''
          const stepThinking = snap?.thinking ?? ''
          const stepBlocks = snap?.blocks ?? []
          if (snap) {
            snap.text = ''
            snap.thinking = ''
            snap.thinkingActive = false
            snap.blocks = []
            snap.lastCommittedMessageId = event.messageId
            snap.tools = snap.tools.filter(
              (t) => t.status === 'running' && !committedSet.has(t.id),
            )
          }
          this.emit(event.sessionId, state, {
            kind: 'step_committed',
            runId: event.runId,
            messageId: event.messageId,
            role: 'assistant',
            committedToolIds,
            stepText,
            stepThinking,
            stepBlocks,
          })
        } else if (event.message.role === 'tool') {
          const toolOutputs = extractToolOutputs(event.message.content)
          this.emit(event.sessionId, state, {
            kind: 'tool_committed',
            runId: event.runId,
            messageId: event.messageId,
            ...(toolOutputs.length > 0 ? { toolOutputs } : {}),
          })
        }
        return
      }
      case 'run_finished': {
        if (event.status === 'waiting_human') {
          const snap =
            state.snapshot?.runId === event.runId ? state.snapshot : null
          if (snap) {
            if (
              snap.text.trim() ||
              snap.thinking.trim() ||
              snap.tools.length > 0
            ) {
              snap.status = 'waiting_human'
              snap.thinkingActive = false
              snap.tools = snap.tools.map((t) => {
                if (t.status !== 'running') return t
                const { startedAt: _started, ...rest } = t
                return { ...rest, status: 'pending' as const }
              })
            } else state.snapshot = null
          }
        } else if (!event.runId || state.snapshot?.runId === event.runId) {
          state.snapshot = null
        }
        this.emit(event.sessionId, state, {
          kind: 'run_finished',
          runId: event.runId,
          status: event.status,
        })
        return
      }
      case 'approval_resolved': {
        const snap = state.snapshot
        if (!event.runId || snap?.runId !== event.runId || !this.db?.open)
          return
        const run = this.db.get<{ status: string }>(
          'SELECT status FROM runs WHERE id = ?',
          event.runId,
        )
        if (
          run &&
          !['queued', 'running', 'waiting_human'].includes(run.status)
        ) {
          state.snapshot = null
          this.emit(event.sessionId, state, {
            kind: 'run_finished',
            runId: event.runId,
            status: 'completed',
          })
        }
        return
      }
    }
  }

  getLiveState(sessionId: string): LiveTurnState {
    if (
      this.db?.open &&
      !this.db.get('SELECT 1 FROM sessions WHERE id = ?', sessionId)
    ) {
      this.clear(sessionId)
      this.retiredRevisionBySession.delete(sessionId)
      return { durableThroughSeq: 0, revision: 0, liveTurn: null }
    }
    this.flush(sessionId)
    const state = this.sessions.get(sessionId)
    if (!state) {
      return {
        durableThroughSeq: 0,
        revision: this.retiredRevisionBySession.get(sessionId) ?? 0,
        liveTurn: null,
      }
    }
    return {
      durableThroughSeq: state.durableThroughSeq,
      revision: state.revision,
      liveTurn: state.snapshot
        ? {
            ...state.snapshot,
            blocks: state.snapshot.blocks.map((b) => ({ ...b })),
            tools: state.snapshot.tools.map((t) => ({ ...t })),
          }
        : null,
    }
  }

  subscribe(listener: LiveTurnPatchListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  clear(sessionId: string): void {
    const state = this.sessions.get(sessionId)
    if (!state) return
    if (state.pending?.timer) clearTimeout(state.pending.timer)
    state.pending = null
    state.snapshot = null
    state.committedRunId = null
    state.committedToolIds.clear()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const state of this.sessions.values()) {
      if (state.pending?.timer) clearTimeout(state.pending.timer)
      state.pending = null
    }
    this.listeners.clear()
  }
}
