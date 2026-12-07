import type { VelaDatabase } from '../db/index.ts'
import type {
  ChannelRuntimeEvent,
  RuntimeEvent,
  RuntimeEventPayload,
  StreamDeltaEvent,
  StreamDeltaFrame,
} from './events.ts'

export type RuntimeEventListener = (event: RuntimeEvent) => void
export type StreamDeltaListener = (delta: StreamDeltaEvent) => void
export type ChannelRuntimeEventListener = (event: ChannelRuntimeEvent) => void

interface EventRow {
  seq: number
  session_id: string
  project_id: string | null
  run_id: string | null
  type: string
  payload_json: string
  created_at: string
}

function rowToEvent(row: EventRow): RuntimeEvent {
  const payload = JSON.parse(row.payload_json) as RuntimeEventPayload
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
  beforePublish?: () => void,
  /**
   * Optional live-only decoration applied before the event is published and returned. Used for
   * values that must reach subscribers but must never be persisted (e.g. a process-local cursor).
   */
  decorate?: (event: RuntimeEvent) => RuntimeEvent,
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
  const published = decorate ? decorate(event) : event
  db.afterCommit(() => {
    beforePublish?.()
    for (const listener of [...(durableListeners.get(db) ?? [])]) {
      try {
        const maybePromise = listener(published) as unknown
        if (
          maybePromise &&
          typeof (maybePromise as PromiseLike<unknown>).then === 'function'
        ) {
          Promise.resolve(maybePromise).catch(() => {})
        }
      } catch {}
    }
  })
  return published
}

/**
 * Dual-track Runtime event bus:
 * - Structural state transitions are persisted to SQLite `events(seq)` with post-commit delivery.
 * - High-frequency streaming deltas are held/broadcast strictly in memory per active run.
 */
const MAX_DELTA_BUFFER_EVENTS = 2000
const MAX_DELTA_BUFFER_CHARS = 512 * 1024

export class RuntimeEventBus {
  private readonly deltaListeners = new Set<StreamDeltaListener>()
  private readonly channelListeners = new Set<ChannelRuntimeEventListener>()
  private readonly activeDeltaBuffer = new Map<
    string,
    { events: StreamDeltaEvent[]; chars: number }
  >()
  private readonly deltaSeqBySession = new Map<string, number>()

  constructor(private readonly db: VelaDatabase) {}

  append(input: EventInput): RuntimeEvent {
    // Read synchronously, before appending: the stamp must be the last delta the step emitted, and
    // it has to be applied to the object subscribers receive, not only to this call's return value.
    const deltaSeq =
      input.payload.type === 'message_committed'
        ? this.lastDeltaSeq(input.sessionId)
        : 0
    return appendDurableEvent(
      this.db,
      input,
      () => {
        if (
          input.payload.type === 'message_committed' ||
          input.payload.type === 'tool_finished'
        ) {
          this.activeDeltaBuffer.delete(input.sessionId)
        }
      },
      // Live-only stamp: `appendDurableEvent` serialized the payload before this runs, so it never
      // reaches `events.payload_json`. A replayed commit carries no cursor because a persisted
      // delta `seq` would belong to a different process.
      deltaSeq > 0
        ? (event) =>
            event.type === 'message_committed' ? { ...event, deltaSeq } : event
        : undefined,
    )
  }

  /** Highest in-memory delta cursor emitted for a session in this daemon process (0 if none). */
  lastDeltaSeq(sessionId: string): number {
    return this.deltaSeqBySession.get(sessionId) ?? 0
  }

  list(
    options: {
      sessionId?: string
      projectId?: string
      afterSeq?: number
      limit?: number
    } = {},
  ): RuntimeEvent[] {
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
    let limitClause = ''
    if (options.limit !== undefined) {
      if (!Number.isFinite(options.limit) || options.limit < 1) {
        throw new Error(`Invalid events limit: "${options.limit}"`)
      }
      limitClause = 'LIMIT ?'
      params.push(Math.max(1, Math.trunc(options.limit)))
    }
    const sql = `SELECT * FROM events ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY seq ASC ${limitClause}`
    const rows = this.db.all<Record<string, unknown>>(
      sql,
      ...params,
    ) as unknown as EventRow[]
    return rows.map(rowToEvent)
  }

  emitDelta(delta: StreamDeltaFrame): StreamDeltaEvent {
    const seq = (this.deltaSeqBySession.get(delta.sessionId) ?? 0) + 1
    this.deltaSeqBySession.set(delta.sessionId, seq)
    const event: StreamDeltaEvent = { ...delta, seq }
    const deltaChars =
      'delta' in event
        ? event.delta.length
        : JSON.stringify(event.toolCall).length
    let entry = this.activeDeltaBuffer.get(event.sessionId)
    if (!entry) {
      entry = { events: [], chars: 0 }
      this.activeDeltaBuffer.set(event.sessionId, entry)
    }
    entry.events.push(event)
    entry.chars += deltaChars
    while (
      entry.events.length > MAX_DELTA_BUFFER_EVENTS ||
      (entry.chars > MAX_DELTA_BUFFER_CHARS && entry.events.length > 1)
    ) {
      const removed = entry.events.shift()!
      entry.chars -=
        'delta' in removed
          ? removed.delta.length
          : JSON.stringify(removed.toolCall).length
    }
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
    const events = this.activeDeltaBuffer.get(sessionId)?.events ?? []
    if (afterSeq === undefined) return [...events]
    return events.filter((event) => event.seq > afterSeq)
  }

  /**
   * Clears the active step buffer only. The per-session delta cursor deliberately survives, so a
   * next turn in the same process continues above what a connected client has already applied.
   */
  clearDeltas(sessionId: string): void {
    this.activeDeltaBuffer.delete(sessionId)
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
