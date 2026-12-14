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
  beforePublish?: () => void,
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
    beforePublish?.()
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
    return appendDurableEvent(this.db, input, () => {
      if (
        input.payload.type === 'message_committed' ||
        input.payload.type === 'tool_finished'
      ) {
        this.activeDeltaBuffer.delete(input.sessionId)
      }
    })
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
    return rows.map((row) => rowToEvent(this.db, row))
  }

  emitDelta(delta: StreamDeltaFrame): StreamDeltaEvent {
    const seq = (this.deltaSeqBySession.get(delta.sessionId) ?? 0) + 1
    this.deltaSeqBySession.set(delta.sessionId, seq)
    const event: StreamDeltaEvent = { ...delta, seq }
    const deltaChars =
      'delta' in event
        ? event.delta.length
        : 'toolCall' in event
          ? JSON.stringify(event.toolCall).length
          : 1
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
          : 'toolCall' in removed
            ? JSON.stringify(removed.toolCall).length
            : 1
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
