import { afterEach, expect, test } from 'bun:test'
import { openDatabase, type VelaDatabase } from '../../../src/db/index.ts'
import { RuntimeEventBus } from '../../../src/runtime/event-bus.ts'
import type {
  RuntimeEvent,
  StreamDeltaEvent,
} from '../../../src/runtime/events.ts'

let db: VelaDatabase | undefined

afterEach(() => {
  db?.close()
  db = undefined
})

function busAndSession() {
  db = openDatabase({ path: ':memory:' })
  const now = new Date().toISOString()
  db.run(
    `INSERT INTO sessions (id, kind, created_at, updated_at) VALUES (?, 'chat', ?, ?)`,
    's-deltas',
    now,
    now,
  )
  const bus = new RuntimeEventBus(db)
  return { bus, sessionId: 's-deltas' }
}

test('StreamDeltaEvent carries a per-session monotonic cursor aligned with bufferedDeltas', () => {
  const { bus, sessionId } = busAndSession()
  const live: StreamDeltaEvent[] = []
  const off = bus.subscribeDeltas((delta) => live.push(delta))

  const first = bus.emitDelta({
    type: 'text_delta',
    sessionId,
    runId: 'r1',
    contentIndex: 0,
    delta: 'Hello',
  })
  bus.emitDelta({
    type: 'thinking_delta',
    sessionId,
    runId: 'r1',
    contentIndex: 1,
    delta: 'thinking',
  })
  bus.emitDelta({
    type: 'text_delta',
    sessionId,
    runId: 'r1',
    contentIndex: 0,
    delta: ' world',
  })

  expect(first.seq).toBe(1)
  expect(live.map((delta) => delta.seq)).toEqual([1, 2, 3])
  expect(bus.bufferedDeltas(sessionId).map((delta) => delta.seq)).toEqual([
    1, 2, 3,
  ])
  expect(bus.bufferedDeltas(sessionId, 1).map((delta) => delta.seq)).toEqual([
    2, 3,
  ])

  // A commit clears the active step buffer, but the session cursor keeps going up so a
  // reconnecting client can never mistake the next step's frames for already-seen ones.
  bus.append({
    sessionId,
    projectId: null,
    runId: 'r1',
    payload: {
      type: 'message_committed',
      runId: 'r1',
      messageId: 'm1',
      message: { role: 'assistant', content: 'Hello world' },
    },
  })
  expect(bus.bufferedDeltas(sessionId)).toEqual([])
  const next = bus.emitDelta({
    type: 'text_delta',
    sessionId,
    runId: 'r1',
    contentIndex: 0,
    delta: 'Second step',
  })
  expect(next.seq).toBe(4)
  expect(bus.bufferedDeltas(sessionId, 3).map((delta) => delta.seq)).toEqual([
    4,
  ])
  off()
})

test('a new daemon instance starts its in-memory delta cursor at 1 on the same database', () => {
  const { bus, sessionId } = busAndSession()
  bus.emitDelta({
    type: 'text_delta',
    sessionId,
    runId: 'r-old',
    contentIndex: 0,
    delta: 'old instance',
  })
  bus.emitDelta({
    type: 'text_delta',
    sessionId,
    runId: 'r-old',
    contentIndex: 0,
    delta: ' still old',
  })
  expect(bus.bufferedDeltas(sessionId).map((delta) => delta.seq)).toEqual([
    1, 2,
  ])

  // A restarted daemon builds a new bus over the same vela.db: the delta cursor is process-local,
  // so it restarts at 1 and a reconnecting client must discard the old cursor before replay.
  const restarted = new RuntimeEventBus(db!)
  expect(restarted.bufferedDeltas(sessionId)).toEqual([])
  const first = restarted.emitDelta({
    type: 'text_delta',
    sessionId,
    runId: 'r-new',
    contentIndex: 0,
    delta: 'new instance',
  })
  expect(first.seq).toBe(1)
})

test('a live commit carries the step cursor it covers, and replay never does', () => {
  const { bus, sessionId } = busAndSession()
  bus.emitDelta({
    type: 'text_delta',
    sessionId,
    runId: 'r-step',
    contentIndex: 0,
    delta: 'Group answer',
  })
  bus.emitDelta({
    type: 'text_delta',
    sessionId,
    runId: 'r-step',
    contentIndex: 0,
    delta: ' after cancel.',
  })

  const received: RuntimeEvent[] = []
  const off = bus.subscribeEvents((event) => received.push(event))
  const committed = bus.append({
    sessionId,
    projectId: null,
    runId: 'r-step',
    payload: {
      type: 'message_committed',
      runId: 'r-step',
      messageId: 'm-step',
      message: { role: 'assistant', content: 'Group answer after cancel.' },
    },
  })
  expect(committed.type).toBe('message_committed')
  expect(committed.type === 'message_committed' && committed.deltaSeq).toBe(2)
  expect(bus.lastDeltaSeq(sessionId)).toBe(2)
  // Subscribers — what the daemon forwards and Desktop consumes — must get the stamped event too.
  const delivered = received.at(-1)
  expect(delivered?.type).toBe('message_committed')
  expect(delivered?.type === 'message_committed' && delivered.deltaSeq).toBe(2)
  off()

  // The cursor is live-only: a replay from the database has no deltaSeq, because a persisted
  // number would be another process's cursor.
  const replayed = bus.list({ sessionId }).at(-1)!
  expect(replayed.type).toBe('message_committed')
  expect(
    replayed.type === 'message_committed' && replayed.deltaSeq,
  ).toBeUndefined()

  // A restarted daemon starts with no cursor at all.
  const restarted = new RuntimeEventBus(db!)
  expect(restarted.lastDeltaSeq(sessionId)).toBe(0)
  const freshCommit = restarted.append({
    sessionId,
    projectId: null,
    runId: 'r-next',
    payload: {
      type: 'message_committed',
      runId: 'r-next',
      messageId: 'm-next',
      message: { role: 'assistant', content: 'no deltas yet' },
    },
  })
  expect(
    freshCommit.type === 'message_committed' && freshCommit.deltaSeq,
  ).toBeUndefined()
})
