import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connectRuntime, startDaemonServer } from '../../../src/daemon/index.ts'
import { openDatabase, type VelaDatabase } from '../../../src/db/index.ts'
import { createApprovalRequest } from '../../../src/runtime/approvals.ts'
import { RuntimeEventBus } from '../../../src/runtime/event-bus.ts'
import {
  type LiveTurnPatchEvent,
  LiveTurnProjector,
} from '../../../src/runtime/live-turn-projector.ts'
import { createFauxModel, fauxText } from '../../../src/testing/index.ts'

let db: VelaDatabase | undefined
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
  db?.close()
  db = undefined
})

function setupDb(sessionId = 's-proj', driver = 'vela') {
  db = openDatabase({ path: ':memory:' })
  const now = new Date().toISOString()
  db.run(
    `INSERT INTO sessions (id, kind, driver, created_at, updated_at) VALUES (?, 'chat', ?, ?, ?)`,
    sessionId,
    driver,
    now,
    now,
  )
  return db
}

test('LiveTurnProjector coalesces deltas on 16ms frame boundary and flushes synchronously before durable folds', async () => {
  const database = setupDb()
  const projector = new LiveTurnProjector(database, { coalesceMs: 16 })
  const patches: LiveTurnPatchEvent[] = []
  const off = projector.subscribe((ev) => patches.push(ev))

  projector.onDurableEvent({
    seq: 1,
    sessionId: 's-proj',
    projectId: null,
    timestamp: new Date().toISOString(),
    type: 'run_started',
    runId: 'r1',
    trigger: 'user',
  })

  expect(patches).toHaveLength(1)
  expect(patches[0]).toMatchObject({
    sessionId: 's-proj',
    baseRevision: 0,
    revision: 1,
    durableThroughSeq: 1,
    patch: { kind: 'run_started', runId: 'r1' },
  })

  // Rapid burst of text and thinking deltas is buffered pre-revision without emitting immediately.
  projector.onDelta({
    type: 'thinking_delta',
    sessionId: 's-proj',
    runId: 'r1',
    contentIndex: 0,
    delta: 'Plan ',
  })
  projector.onDelta({
    type: 'thinking_delta',
    sessionId: 's-proj',
    runId: 'r1',
    contentIndex: 0,
    delta: 'carefully',
  })
  projector.onDelta({
    type: 'text_delta',
    sessionId: 's-proj',
    runId: 'r1',
    contentIndex: 1,
    delta: 'Hel',
  })
  projector.onDelta({
    type: 'text_delta',
    sessionId: 's-proj',
    runId: 'r1',
    contentIndex: 1,
    delta: 'lo',
  })
  expect(patches).toHaveLength(1)

  // Waiting past 16ms emits one coalesced delta patch.
  await new Promise((r) => setTimeout(r, 30))
  expect(patches).toHaveLength(2)
  expect(patches[1]).toMatchObject({
    baseRevision: 1,
    revision: 2,
    durableThroughSeq: 1,
    patch: {
      kind: 'deltas',
      runId: 'r1',
      ops: [
        { kind: 'thinking_delta', contentIndex: 0, delta: 'Plan carefully' },
        { kind: 'text_delta', contentIndex: 1, delta: 'Hello' },
      ],
    },
  })

  // Burst right before a durable commit flushes synchronously BEFORE the commit patch.
  projector.onDelta({
    type: 'text_delta',
    sessionId: 's-proj',
    runId: 'r1',
    contentIndex: 1,
    delta: ' world',
  })
  expect(patches).toHaveLength(2)

  projector.onDurableEvent({
    seq: 2,
    sessionId: 's-proj',
    projectId: null,
    timestamp: new Date().toISOString(),
    type: 'message_committed',
    runId: 'r1',
    messageId: 'm1',
    message: { role: 'assistant', content: 'Hello world' },
  })

  expect(patches).toHaveLength(4)
  expect(patches[2]).toMatchObject({
    baseRevision: 2,
    revision: 3,
    durableThroughSeq: 1,
    patch: {
      kind: 'deltas',
      ops: [{ kind: 'text_delta', contentIndex: 1, delta: ' world' }],
    },
  })
  expect(patches[3]).toMatchObject({
    baseRevision: 3,
    revision: 4,
    durableThroughSeq: 2,
    patch: {
      kind: 'step_committed',
      runId: 'r1',
      messageId: 'm1',
      role: 'assistant',
      stepText: 'Hello world',
      stepThinking: 'Plan carefully',
    },
  })

  const state = projector.getLiveState('s-proj')
  expect(state.revision).toBe(4)
  expect(state.durableThroughSeq).toBe(2)
  expect(state.liveTurn).toMatchObject({
    text: '',
    thinking: '',
    thinkingActive: false,
    lastCommittedMessageId: 'm1',
  })

  off()
  projector.dispose()
})

test('RuntimeEventBus folds live turn state atomically inside appendDurableEvent before listeners run', () => {
  const database = setupDb('s-bus')
  const bus = new RuntimeEventBus(database)
  const observedStates: Array<{ seq: number; text: string; rev: number }> = []

  const offEvents = bus.subscribeEvents((event) => {
    const live = bus.getLiveState('s-bus')
    observedStates.push({
      seq: event.seq,
      text: live.liveTurn?.text ?? '',
      rev: live.revision,
    })
  })

  const start = bus.append({
    sessionId: 's-bus',
    projectId: null,
    runId: 'r-bus',
    payload: { type: 'run_started', runId: 'r-bus', trigger: 'user' },
  })
  bus.emitDelta({
    type: 'text_delta',
    sessionId: 's-bus',
    runId: 'r-bus',
    contentIndex: 0,
    delta: 'Partial answer',
  })
  // Even before the 16ms timer fires, committing sees the flushed delta and cleared step.
  const commit = bus.append({
    sessionId: 's-bus',
    projectId: null,
    runId: 'r-bus',
    payload: {
      type: 'message_committed',
      runId: 'r-bus',
      messageId: 'm-bus',
      message: { role: 'assistant', content: 'Partial answer' },
    },
  })
  const finish = bus.append({
    sessionId: 's-bus',
    projectId: null,
    runId: 'r-bus',
    payload: { type: 'run_finished', runId: 'r-bus', status: 'completed' },
  })

  expect(observedStates).toEqual([
    { seq: start.seq, text: '', rev: 1 },
    { seq: commit.seq, text: '', rev: 3 },
    { seq: finish.seq, text: '', rev: 4 },
  ])
  expect(bus.getLiveState('s-bus')).toEqual({
    durableThroughSeq: finish.seq,
    revision: 4,
    liveTurn: null,
  })

  offEvents()
  bus.dispose()
})

test('LiveTurnProjector preserves waiting_human content, handles approval_resolved close, and cleans up deleted sessions', () => {
  const database = setupDb('s-wait')
  const now = new Date().toISOString()
  database.run(
    `INSERT INTO runs (id, session_id, status, trigger, started_at, updated_at) VALUES (?, ?, 'waiting_human', 'user', ?, ?)`,
    'r-wait',
    's-wait',
    now,
    now,
  )
  const bus = new RuntimeEventBus(database)

  bus.append({
    sessionId: 's-wait',
    projectId: null,
    runId: 'r-wait',
    payload: { type: 'run_started', runId: 'r-wait', trigger: 'user' },
  })
  bus.emitDelta({
    type: 'text_delta',
    sessionId: 's-wait',
    runId: 'r-wait',
    contentIndex: 0,
    delta: 'Before approval',
  })
  bus.emitDelta({
    type: 'toolcall_end',
    sessionId: 's-wait',
    runId: 'r-wait',
    contentIndex: 1,
    toolCall: {
      toolCallId: 'tc-1',
      toolName: 'bash',
      input: { command: 'ls' },
    },
  })
  bus.append({
    sessionId: 's-wait',
    projectId: null,
    runId: 'r-wait',
    payload: {
      type: 'tool_started',
      runId: 'r-wait',
      toolCallId: 'tc-1',
      toolName: 'bash',
      input: { command: 'ls' },
    },
  })
  bus.append({
    sessionId: 's-wait',
    projectId: null,
    runId: 'r-wait',
    payload: {
      type: 'run_finished',
      runId: 'r-wait',
      status: 'waiting_human',
    },
  })

  const parked = bus.getLiveState('s-wait')
  expect(parked.liveTurn).toMatchObject({
    status: 'waiting_human',
    text: 'Before approval',
    thinkingActive: false,
    tools: [{ id: 'tc-1', status: 'pending' }],
  })

  // Closing the run in DB + approval_resolved clears the parked live turn.
  const approval = createApprovalRequest(database, bus, {
    sessionId: 's-wait',
    projectId: null,
    runId: 'r-wait',
    toolCallId: 'tc-1',
    toolName: 'bash',
    summary: 'run ls',
  })
  database.run(`UPDATE runs SET status = 'completed' WHERE id = ?`, 'r-wait')
  bus.append({
    sessionId: 's-wait',
    projectId: null,
    runId: 'r-wait',
    payload: {
      type: 'approval_resolved',
      runId: 'r-wait',
      approvalId: approval.id,
      decision: 'approved',
    },
  })
  expect(bus.getLiveState('s-wait').liveTurn).toBeNull()

  // Deleting the session row resets getLiveState cleanly.
  database.run(`DELETE FROM sessions WHERE id = ?`, 's-wait')
  expect(bus.getLiveState('s-wait')).toEqual({
    durableThroughSeq: 0,
    revision: 0,
    liveTurn: null,
  })
  bus.dispose()
})

test('daemon IPC exposes sessions.getLiveState and sessions.subscribeLiveState (protocol v14)', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'vela-live-ipc-'))
  cleanups.push(() => rmSync(agentDir, { recursive: true, force: true }))
  const daemon = await startDaemonServer({
    agentDir,
    hostEnv: {},
    defaultModel: createFauxModel({ responses: [fauxText('Hello over IPC')] }),
    enableWebhooks: false,
    enableLark: false,
    docs: false,
    registerSignalHandlers: false,
  })
  cleanups.push(() => daemon.close('test-cleanup'))

  const client = await connectRuntime({
    agentDir,
    socketPath: daemon.socketPath,
    autoStart: false,
  })
  cleanups.push(() => client.dispose())

  const session = await client.sessions.create({
    kind: 'chat',
    location: { environment: 'local', cwd: agentDir },
  })
  expect(await client.sessions.getLiveState(session.id)).toEqual({
    durableThroughSeq: 0,
    revision: 0,
    liveTurn: null,
  })

  const patches: LiveTurnPatchEvent[] = []
  const unsub = client.sessions.subscribeLiveState((ev) => patches.push(ev))
  cleanups.push(unsub)

  await client.prompt(session.id, { text: 'say hi' })
  await client.waitForIdle(session.id)
  // Allow final NDJSON push frames to drain to client socket.
  await new Promise((r) => setTimeout(r, 30))

  expect(patches.some((p) => p.patch.kind === 'run_started')).toBe(true)
  expect(
    patches.some(
      (p) =>
        p.patch.kind === 'step_committed' &&
        p.patch.role === 'assistant' &&
        p.patch.stepText.includes('Hello over IPC'),
    ),
  ).toBe(true)
  expect(patches.some((p) => p.patch.kind === 'run_finished')).toBe(true)
  const settled = await client.sessions.getLiveState(session.id)
  expect(settled.liveTurn).toBeNull()
  expect(settled.revision).toBeGreaterThanOrEqual(patches.at(-1)!.revision)
  expect(settled.durableThroughSeq).toBeGreaterThan(0)
})

test('LiveTurnProjector ignores rolled-back DB transactions and preserves baseRevision continuity across waiting_human, steer, and branch_changed', () => {
  const database = setupDb('s-cont')
  const bus = new RuntimeEventBus(database)
  const patches: LiveTurnPatchEvent[] = []
  const off = bus.subscribeLiveState((ev) => patches.push(ev))
  cleanups.push(off)

  try {
    database.transaction(() => {
      bus.append({
        sessionId: 's-cont',
        projectId: null,
        runId: 'r-tx',
        payload: { type: 'run_started', runId: 'r-tx', trigger: 'user' },
      })
      throw new Error('rollback')
    })
  } catch {}
  expect(patches).toHaveLength(0)
  expect(bus.getLiveState('s-cont')).toEqual({
    durableThroughSeq: 0,
    revision: 0,
    liveTurn: null,
  })

  bus.append({
    sessionId: 's-cont',
    projectId: null,
    runId: 'r1',
    payload: { type: 'run_started', runId: 'r1', trigger: 'user' },
  })
  bus.emitDelta({
    type: 'text_delta',
    sessionId: 's-cont',
    runId: 'r1',
    contentIndex: 0,
    delta: 'Part 1 ',
  })
  bus.append({
    sessionId: 's-cont',
    projectId: null,
    runId: 'r1',
    payload: { type: 'run_finished', runId: 'r1', status: 'waiting_human' },
  })
  bus.append({
    sessionId: 's-cont',
    projectId: null,
    runId: 'r1',
    payload: { type: 'run_started', runId: 'r1', trigger: 'approval' },
  })
  bus.append({
    sessionId: 's-cont',
    projectId: null,
    runId: 'r1',
    payload: {
      type: 'message_committed',
      runId: 'r1',
      messageId: 'u-steer',
      message: { role: 'user', content: 'overlapping steer' },
    },
  })
  bus.emitDelta({
    type: 'text_delta',
    sessionId: 's-cont',
    runId: 'r1',
    contentIndex: 1,
    delta: 'Part 2',
  })
  bus.append({
    sessionId: 's-cont',
    projectId: null,
    runId: 'r1',
    payload: {
      type: 'message_committed',
      runId: 'r1',
      messageId: 'a1',
      message: { role: 'assistant', content: 'Part 1 Part 2' },
    },
  })
  // Non-navigation branch_changed preserves live state.
  bus.append({
    sessionId: 's-cont',
    projectId: null,
    runId: 'r1',
    payload: { type: 'branch_changed', navigation: false },
  })
  expect(bus.getLiveState('s-cont').liveTurn?.lastCommittedMessageId).toBe('a1')
  // Navigation branch_changed clears live state and emits reset.
  bus.append({
    sessionId: 's-cont',
    projectId: null,
    payload: { type: 'branch_changed', navigation: true },
  })
  expect(bus.getLiveState('s-cont').liveTurn).toBeNull()
  for (let i = 1; i < patches.length; i++) {
    expect(patches[i]!.baseRevision).toBe(patches[i - 1]!.revision)
  }
  bus.dispose()
})

test('LiveTurnProjector preserves per-session monotonic revision across >256 sessions so clients never drop post-eviction turns', () => {
  const projector = new LiveTurnProjector(undefined, { coalesceMs: 0 })
  const patchesBySession = new Map<string, LiveTurnPatchEvent[]>()
  const off = projector.subscribe((ev) => {
    const list = patchesBySession.get(ev.sessionId) ?? []
    list.push(ev)
    patchesBySession.set(ev.sessionId, list)
  })
  cleanups.push(off)

  const runCompletedTurn = (sid: string, runId: string) => {
    projector.onDurableEvent({
      seq: 1,
      sessionId: sid,
      projectId: null,
      timestamp: '',
      type: 'run_started',
      runId,
      trigger: 'user',
    })
    projector.onDelta({
      type: 'text_delta',
      sessionId: sid,
      runId,
      contentIndex: 0,
      delta: 'hi',
    })
    projector.onDurableEvent({
      seq: 2,
      sessionId: sid,
      projectId: null,
      timestamp: '',
      type: 'run_finished',
      runId,
      status: 'completed',
    })
  }

  runCompletedTurn('s-0', 'r-0')
  const revAfterFirstTurn = projector.getLiveState('s-0').revision
  expect(revAfterFirstTurn).toBe(3)

  for (let i = 1; i <= 256; i++) {
    runCompletedTurn(`s-${i}`, `r-${i}`)
  }

  // Subsequent turn on s-0 must continue monotonically from revAfterFirstTurn rather than resetting to 0.
  runCompletedTurn('s-0', 'r-0-next')
  const s0Patches = patchesBySession.get('s-0') ?? []
  expect(s0Patches[3]?.baseRevision).toBe(revAfterFirstTurn)
  expect(s0Patches[3]?.revision).toBe(revAfterFirstTurn + 1)
  expect(projector.getLiveState('s-0').revision).toBe(revAfterFirstTurn + 3)

  projector.dispose()
})

test('LiveTurnProjector.parseDeltaOutput normalizes { type: "text" | "error-text", value } tool output deltas', () => {
  const projector = new LiveTurnProjector(undefined, { coalesceMs: 0 })
  projector.onDurableEvent({
    seq: 1,
    sessionId: 's-out',
    projectId: null,
    timestamp: '',
    type: 'run_started',
    runId: 'r-out',
    trigger: 'user',
  })
  projector.onDelta({
    type: 'toolcall_end',
    sessionId: 's-out',
    runId: 'r-out',
    contentIndex: 0,
    toolCall: { toolCallId: 'c1', toolName: 'bash', input: { command: 'ls' } },
  })
  projector.onDelta({
    type: 'tool_output_delta',
    sessionId: 's-out',
    runId: 'r-out',
    toolCallId: 'c1',
    toolName: 'bash',
    delta: JSON.stringify({ type: 'text', value: 'stdout text' }),
  })
  expect(projector.getLiveState('s-out').liveTurn?.tools[0]?.output).toBe(
    'stdout text',
  )
  projector.onDelta({
    type: 'tool_output_delta',
    sessionId: 's-out',
    runId: 'r-out',
    toolCallId: 'c1',
    toolName: 'bash',
    delta: JSON.stringify({ type: 'error-text', value: 'stderr text' }),
  })
  expect(projector.getLiveState('s-out').liveTurn?.tools[0]?.output).toBe(
    'stderr text',
  )
  projector.dispose()
})

test('LiveTurnProjector never re-inserts an already-committed tool into step 2 blocks on late tool_started', () => {
  const projector = new LiveTurnProjector(undefined, { coalesceMs: 0 })
  const patches: LiveTurnPatchEvent[] = []
  projector.subscribe((ev) => patches.push(ev))

  projector.onDurableEvent({
    seq: 1,
    sessionId: 's-lark-step',
    projectId: null,
    timestamp: '',
    type: 'run_started',
    runId: 'r-1',
    trigger: 'user',
  })
  projector.onDelta({
    type: 'toolcall_end',
    sessionId: 's-lark-step',
    runId: 'r-1',
    contentIndex: 0,
    toolCall: { toolCallId: 'faux-call-5-1', toolName: 'bash', input: 'ls' },
  })
  projector.onDurableEvent({
    seq: 2,
    sessionId: 's-lark-step',
    projectId: null,
    timestamp: '',
    type: 'message_committed',
    runId: 'r-1',
    messageId: 'm-step-1',
    message: {
      role: 'assistant',
      content: [
        {
          type: 'tool_call',
          toolCallId: 'faux-call-5-1',
          toolName: 'bash',
          input: 'ls',
        },
      ],
    },
  })
  projector.onDurableEvent({
    seq: 3,
    sessionId: 's-lark-step',
    projectId: null,
    timestamp: '',
    type: 'tool_started',
    runId: 'r-1',
    toolCallId: 'faux-call-5-1',
    toolName: 'bash',
    input: 'ls',
  })
  projector.onDurableEvent({
    seq: 4,
    sessionId: 's-lark-step',
    projectId: null,
    timestamp: '',
    type: 'tool_finished',
    runId: 'r-1',
    toolCallId: 'faux-call-5-1',
    toolName: 'bash',
    isError: false,
    result: 'ok',
  })
  projector.onDelta({
    type: 'text_delta',
    sessionId: 's-lark-step',
    runId: 'r-1',
    contentIndex: 0,
    delta: 'Second step answer',
  })
  expect(projector.getLiveState('s-lark-step').liveTurn?.blocks).toEqual([
    { type: 'text', text: 'Second step answer', index: 0 },
  ])
  projector.onDurableEvent({
    seq: 5,
    sessionId: 's-lark-step',
    projectId: null,
    timestamp: '',
    type: 'message_committed',
    runId: 'r-1',
    messageId: 'm-step-2',
    message: { role: 'assistant', content: 'Second step answer' },
  })
  const stepCommits = patches.filter((p) => p.patch.kind === 'step_committed')
  expect(stepCommits).toHaveLength(2)
  expect(stepCommits[0]?.patch).toMatchObject({
    kind: 'step_committed',
    stepBlocks: [{ type: 'tool', id: 'faux-call-5-1', index: 0 }],
  })
  expect(stepCommits[1]?.patch).toMatchObject({
    kind: 'step_committed',
    stepBlocks: [{ type: 'text', text: 'Second step answer', index: 0 }],
  })
  projector.dispose()
})
