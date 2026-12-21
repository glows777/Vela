import type { VelaDatabase } from '../db/index.ts'
import {
  legacyWorktreeDisplay,
  worktreeTurnText,
} from '../shared/managed-worktree-message.ts'
import type {
  ChannelRuntimeEvent,
  RuntimeEvent,
  RuntimeEventPayload,
  StreamDeltaEvent,
  StreamDeltaFrame,
} from './events.ts'
import {
  type LiveTurnPatchListener,
  LiveTurnProjector,
  type LiveTurnState,
} from './live-turn-projector.ts'

export type RuntimeEventListener = (event: RuntimeEvent) => void
export type StreamDeltaListener = (delta: StreamDeltaEvent) => void
export type ChannelRuntimeEventListener = (event: ChannelRuntimeEvent) => void

export interface ListEventsOptions {
  sessionId?: string
  projectId?: string
  afterSeq?: number
  limit?: number
  types?: readonly RuntimeEvent['type'][]
  order?: 'asc' | 'desc'
}

interface EventRow {
  seq: number
  session_id: string
  project_id: string | null
  run_id: string | null
  type: string
  payload_json: string
  created_at: string
}

function rowToEvent(db: VelaDatabase, row: EventRow): RuntimeEvent {
  const payload = JSON.parse(row.payload_json) as RuntimeEventPayload
  if (
    payload.type === 'message_committed' &&
    !payload.customType &&
    worktreeTurnText(payload.message)
  ) {
    const source = db.get<{ details_json: string | null }>(
      'SELECT details_json FROM vela_messages WHERE session_id = ? AND id = ?',
      row.session_id,
      payload.messageId,
    )
    if (source?.details_json)
      payload.message = legacyWorktreeDisplay(
        payload.message,
        JSON.parse(source.details_json),
      )
  }
  return {
    ...payload,
    seq: row.seq,
    sessionId: row.session_id,
    projectId: row.project_id,
    timestamp: row.created_at,
  }
}

interface EventInput {
  sessionId: string
  projectId: string | null
  runId?: string | null
  payload: RuntimeEventPayload
}

// Stores and ingress handlers write through the same connection as the event bus.
const durableListeners = new WeakMap<VelaDatabase, Set<RuntimeEventListener>>()

export function appendDurableEvent(
  db: VelaDatabase,
  input: EventInput,
  beforePublish?: (event: RuntimeEvent) => void,
): RuntimeEvent {
  const createdAt = new Date().toISOString()
  const payloadJson = JSON.stringify(input.payload)
  const runId =
    input.runId ??
    ('runId' in input.payload && typeof input.payload.runId === 'string'
      ? input.payload.runId
      : null)
  const res = db.run(
    `INSERT INTO events (session_id, project_id, run_id, type, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    input.sessionId,
    input.projectId,
    runId,
    input.payload.type,
    payloadJson,
    createdAt,
  )
  const event: RuntimeEvent = {
    ...input.payload,
    seq: Number(res.lastInsertRowid),
    sessionId: input.sessionId,
    projectId: input.projectId,
    timestamp: createdAt,
  }
  db.afterCommit(() => {
    beforePublish?.(event)
    for (const listener of [...(durableListeners.get(db) ?? [])]) {
      try {
        const maybePromise = listener(event) as unknown
        if (
          maybePromise &&
          typeof (maybePromise as PromiseLike<unknown>).then === 'function'
        ) {
          Promise.resolve(maybePromise).catch(() => {})
        }
      } catch {}
    }
  })
  return event
}

/**
 * Dual-track Runtime event bus:
 * - Structural state transitions are persisted to SQLite `events(seq)` with post-commit delivery.
 * - High-frequency streaming deltas are held/broadcast strictly in memory per active run.
 */
const MAX_DELTA_BUFFER_EVENTS = 2000
const MAX_DELTA_BUFFER_CHARS = 512 * 1024
const MAX_DELTA_BUFFER_SESSIONS = 64

function deltaSize(frame: StreamDeltaEvent): number {
  if ('delta' in frame) return frame.delta.length
  if ('toolCall' in frame) return JSON.stringify(frame.toolCall).length
  return 1
}

export class RuntimeEventBus {
  private readonly deltaListeners = new Set<StreamDeltaListener>()
  private readonly channelListeners = new Set<ChannelRuntimeEventListener>()
  readonly liveTurnProjector: LiveTurnProjector
  private readonly activeDeltaBuffer = new Map<
    string,
    { events: StreamDeltaEvent[]; chars: number }
  >()
  private readonly deltaSeqBySession = new Map<string, number>()

  constructor(private readonly db: VelaDatabase) {
    this.liveTurnProjector = new LiveTurnProjector(db)
  }

  private pruneDeltaBuffers(): void {
    if (this.activeDeltaBuffer.size < MAX_DELTA_BUFFER_SESSIONS) return
    const nonRunning: string[] = []
    if (this.db.open) {
      for (const sid of this.activeDeltaBuffer.keys()) {
        const row = this.db.get<{ state: string }>(
          'SELECT state FROM sessions WHERE id = ?',
          sid,
        )
        if (!row) this.activeDeltaBuffer.delete(sid)
        else if (row.state !== 'running') nonRunning.push(sid)
      }
    }
    for (const sid of nonRunning) {
      if (this.activeDeltaBuffer.size < MAX_DELTA_BUFFER_SESSIONS) return
      this.activeDeltaBuffer.delete(sid)
    }
    while (this.activeDeltaBuffer.size >= MAX_DELTA_BUFFER_SESSIONS) {
      const oldest = this.activeDeltaBuffer.keys().next().value
      if (oldest === undefined) break
      this.activeDeltaBuffer.delete(oldest)
    }
  }

  append(input: EventInput): RuntimeEvent {
    const { payload, sessionId } = input
    return appendDurableEvent(this.db, input, (event) => {
      this.liveTurnProjector.onDurableEvent(event)
      if (
        payload.type === 'session_reset' ||
        (payload.type === 'branch_changed' && payload.navigation)
      ) {
        this.clearDeltas(sessionId)
        return
      }
      const entry = this.activeDeltaBuffer.get(sessionId)
      if (!entry) return
      const dropWhere = (predicate: (frame: StreamDeltaEvent) => boolean) => {
        entry.events = entry.events.filter((frame) => {
          if (!predicate(frame)) return true
          entry.chars -= deltaSize(frame)
          return false
        })
      }
      // A user receipt can arrive while a steer is still part of the open assistant step.
      // Tool completion settles one call. Its aggregate is durable, while the call and nearby
      // text still belong to the live step until an assistant commit or turn boundary.
      if (payload.type === 'run_started') {
        dropWhere((frame) => frame.runId !== payload.runId)
      } else if (payload.type === 'tool_finished') {
        dropWhere(
          (frame) =>
            frame.type === 'tool_output_delta' &&
            frame.runId === payload.runId &&
            frame.toolCallId === payload.toolCallId,
        )
      } else if (
        payload.type === 'run_finished' &&
        payload.status === 'waiting_human'
      ) {
        // Keep uncommitted reply and tool frames across an approval pause; drop only transient
        // reasoning activity so reattaching while parked does not restore a thinking indicator.
        dropWhere(
          (frame) =>
            frame.runId === payload.runId && frame.type === 'reasoning_state',
        )
      } else if (
        payload.type === 'auto_retry_start' ||
        payload.type === 'run_finished' ||
        (payload.type === 'message_committed' &&
          (payload.message.role === 'assistant' ||
            payload.message.role === 'tool'))
      ) {
        dropWhere((frame) => frame.runId === payload.runId)
      } else if (
        payload.type === 'approval_resolved' &&
        payload.runId &&
        this.db.open
      ) {
        // Built-in wait_for_input resolutions can close a waiting_human run without run_finished.
        const runId = payload.runId
        const run = this.db.get<{ status: string }>(
          'SELECT status FROM runs WHERE id = ?',
          runId,
        )
        if (
          run &&
          run.status !== 'queued' &&
          run.status !== 'running' &&
          run.status !== 'waiting_human'
        ) {
          dropWhere((frame) => frame.runId === runId)
        }
      }
      if (entry.events.length === 0) this.clearDeltas(sessionId)
    })
  }

  list(options: ListEventsOptions = {}): RuntimeEvent[] {
    const order = options.order === undefined ? 'asc' : options.order
    if (order !== 'asc' && order !== 'desc') {
      throw new Error(
        `Invalid events order: "${String(options.order)}" (expected "asc" or "desc")`,
      )
    }
    let uniqueTypes: string[] | undefined
    if (options.types !== undefined) {
      if (!Array.isArray(options.types)) {
        throw new Error(
          'Invalid events types: expected an array of non-empty strings',
        )
      }
      const seen = new Set<string>()
      for (const type of options.types) {
        if (typeof type !== 'string' || type.trim().length === 0) {
          throw new Error(
            'Invalid events types: every entry must be a non-empty string',
          )
        }
        seen.add(type)
      }
      uniqueTypes = [...seen]
    }
    let limitClause = ''
    let limitValue: number | undefined
    if (options.limit !== undefined) {
      if (!Number.isFinite(options.limit) || options.limit < 1) {
        throw new Error(`Invalid events limit: "${options.limit}"`)
      }
      limitClause = 'LIMIT ?'
      limitValue = Math.max(1, Math.trunc(options.limit))
    }
    if (uniqueTypes !== undefined && uniqueTypes.length === 0) return []
    const where: string[] = []
    const params: Array<string | number> = []
    if (options.sessionId !== undefined) {
      where.push('session_id = ?')
      params.push(options.sessionId)
    }
    if (options.projectId !== undefined) {
      where.push('project_id = ?')
      params.push(options.projectId)
    }
    if (options.afterSeq !== undefined) {
      where.push('seq > ?')
      params.push(options.afterSeq)
    }
    if (uniqueTypes !== undefined) {
      where.push(`type IN (${uniqueTypes.map(() => '?').join(', ')})`)
      params.push(...uniqueTypes)
    }
    if (limitValue !== undefined) {
      params.push(limitValue)
    }
    const direction = order === 'desc' ? 'DESC' : 'ASC'
    const sql = `SELECT * FROM events ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY seq ${direction} ${limitClause}`
    const rows = this.db.all<Record<string, unknown>>(
      sql,
      ...params,
    ) as unknown as EventRow[]
    return rows.map((row) => rowToEvent(this.db, row))
  }

  emitDelta(
    delta: StreamDeltaFrame,
    replaceToolOutput = false,
  ): StreamDeltaEvent {
    const seq = (this.deltaSeqBySession.get(delta.sessionId) ?? 0) + 1
    this.deltaSeqBySession.set(delta.sessionId, seq)
    const event: StreamDeltaEvent = { ...delta, seq }
    let entry = this.activeDeltaBuffer.get(event.sessionId)
    if (!entry) {
      this.pruneDeltaBuffers()
      entry = { events: [], chars: 0 }
      this.activeDeltaBuffer.set(event.sessionId, entry)
    }
    if (replaceToolOutput && event.type === 'tool_output_delta') {
      // A command can produce thousands of snapshots. Keep its latest preview from
      // taking the replay space that holds the call and surrounding answer.
      const previous = entry.events.findLastIndex(
        (frame) =>
          frame.type === 'tool_output_delta' &&
          frame.runId === event.runId &&
          frame.toolCallId === event.toolCallId,
      )
      if (previous >= 0)
        entry.chars -= deltaSize(entry.events.splice(previous, 1)[0]!)
    }
    entry.events.push(event)
    entry.chars += deltaSize(event)
    while (
      entry.events.length > MAX_DELTA_BUFFER_EVENTS ||
      (entry.chars > MAX_DELTA_BUFFER_CHARS && entry.events.length > 1)
    ) {
      entry.chars -= deltaSize(entry.events.shift()!)
    }
    this.liveTurnProjector.onDelta(delta, replaceToolOutput)
    for (const listener of this.deltaListeners) {
      try {
        const maybePromise = listener(event) as unknown
        if (
          maybePromise &&
          typeof (maybePromise as PromiseLike<unknown>).then === 'function'
        ) {
          Promise.resolve(maybePromise).catch(() => {})
        }
      } catch {}
    }
    return event
  }

  /** Frames still in the active step buffer, ordered by their monotonic cursor. */
  bufferedDeltas(sessionId: string, afterSeq?: number): StreamDeltaEvent[] {
    const entry = this.activeDeltaBuffer.get(sessionId)
    if (!entry) return []
    if (
      this.db.open &&
      !this.db.get('SELECT 1 FROM sessions WHERE id = ?', sessionId)
    ) {
      this.clearDeltas(sessionId)
      return []
    }
    if (afterSeq === undefined) return [...entry.events]
    return entry.events.filter((event) => event.seq > afterSeq)
  }

  /**
   * Clears the active step buffer only. The per-session delta cursor deliberately survives, so a
   * next turn in the same process continues above what a connected client has already applied.
   */
  clearDeltas(sessionId: string): void {
    this.activeDeltaBuffer.delete(sessionId)
    this.liveTurnProjector.clear(sessionId)
  }

  getLiveState(sessionId: string): LiveTurnState {
    return this.liveTurnProjector.getLiveState(sessionId)
  }

  subscribeLiveState(listener: LiveTurnPatchListener): () => void {
    return this.liveTurnProjector.subscribe(listener)
  }

  dispose(): void {
    this.liveTurnProjector.dispose()
  }

  subscribeEvents(listener: RuntimeEventListener): () => void {
    let listeners = durableListeners.get(this.db)
    if (!listeners) {
      listeners = new Set()
      durableListeners.set(this.db, listeners)
    }
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  subscribeDeltas(listener: StreamDeltaListener): () => void {
    this.deltaListeners.add(listener)
    return () => this.deltaListeners.delete(listener)
  }

  emitChannelEvent(event: ChannelRuntimeEvent): void {
    for (const listener of [...this.channelListeners]) {
      try {
        const maybePromise = listener(event) as unknown
        if (
          maybePromise &&
          typeof (maybePromise as PromiseLike<unknown>).then === 'function'
        ) {
          Promise.resolve(maybePromise).catch(() => {})
        }
      } catch {}
    }
  }

  subscribeChannelEvents(listener: ChannelRuntimeEventListener): () => void {
    this.channelListeners.add(listener)
    return () => this.channelListeners.delete(listener)
  }
}
