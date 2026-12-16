import { afterEach, expect, test } from 'bun:test'
import { openDatabase, type VelaDatabase } from '../../../src/db/index.ts'
import { RuntimeEventBus } from '../../../src/runtime/event-bus.ts'
import type { StreamDeltaEvent } from '../../../src/runtime/events.ts'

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

test('a steer and command finish preserve the open reply until its assistant boundary', () => {
  const { bus, sessionId } = busAndSession()
  const runId = 'r1'
  const scope = { sessionId, projectId: null, runId }
  const first = bus.emitDelta({
    ...scope,
    type: 'text_delta',
    contentIndex: 0,
    delta: 'First answer',
  })
  bus.append({
    ...scope,
    payload: {
      type: 'message_committed',
      runId,
      messageId: 'steer',
      message: { role: 'user', content: 'Follow-up' },
    },
  })
  expect(bus.bufferedDeltas(sessionId)).toEqual([first])

  const call = bus.emitDelta({
    ...scope,
    type: 'toolcall_end',
    contentIndex: 1,
    toolCall: { toolCallId: 'call', toolName: 'commandExecution', input: 'ls' },
  })
  bus.emitDelta({
    ...scope,
    type: 'tool_output_delta',
    toolCallId: 'call',
    toolName: 'commandExecution',
    delta: 'progress',
  })
  bus.append({
    ...scope,
    payload: {
      type: 'tool_finished',
      runId,
      toolCallId: 'call',
      toolName: 'commandExecution',
      isError: false,
    },
  })
  expect(bus.bufferedDeltas(sessionId)).toEqual([first, call])
  const last = bus.emitDelta({
    ...scope,
    type: 'text_delta',
    contentIndex: 2,
    delta: 'Later answer',
  })
  expect(bus.bufferedDeltas(sessionId, first.seq)).toEqual([call, last])

  const commit = {
    type: 'message_committed' as const,
    messageId: 'assistant',
    message: {
      role: 'assistant' as const,
      content: 'First answer\n\nLater answer',
    },
  }
  bus.append({
    ...scope,
    runId: 'other-run',
    payload: { ...commit, runId: 'other-run' },
  })
  expect(bus.bufferedDeltas(sessionId)).toEqual([first, call, last])
  bus.append({ ...scope, payload: { ...commit, runId } })
  expect(bus.bufferedDeltas(sessionId)).toEqual([])
})

test('retry and interruption retire their own frames without resetting the cursor', () => {
  const { bus, sessionId } = busAndSession()
  const runId = 'r1'
  const scope = { sessionId, projectId: null, runId }
  const stream = { ...scope, type: 'text_delta' as const, contentIndex: 0 }
  const first = bus.emitDelta({ ...stream, delta: 'failed attempt' })
  bus.append({
    ...scope,
    payload: {
      type: 'auto_retry_start',
      runId,
      attempt: 1,
      maxAttempts: 2,
      delayMs: 10,
      errorMessage: 'Interrupted',
    },
  })
  expect(bus.bufferedDeltas(sessionId)).toEqual([])
  const retry = bus.emitDelta({ ...stream, delta: 'new attempt' })
  expect(retry.seq).toBe(first.seq + 1)
  bus.append({
    ...scope,
    payload: { type: 'run_finished', runId, status: 'stopped' },
  })
  expect(bus.bufferedDeltas(sessionId, first.seq)).toEqual([])
  const next = bus.emitDelta({ ...stream, runId: 'r2', delta: 'new turn' })
  expect(next.seq).toBe(retry.seq + 1)
  expect(bus.bufferedDeltas(sessionId, retry.seq)).toEqual([next])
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
