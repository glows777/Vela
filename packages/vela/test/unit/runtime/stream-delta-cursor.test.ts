import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase, type VelaDatabase } from '../../../src/db/index.ts'
import { createApprovalRequest } from '../../../src/runtime/approvals.ts'
import type { AgentDriver } from '../../../src/runtime/driver.ts'
import { RuntimeEventBus } from '../../../src/runtime/event-bus.ts'
import type { StreamDeltaEvent } from '../../../src/runtime/events.ts'
import { createRuntime } from '../../../src/runtime-sdk.ts'
import {
  createFauxModel,
  fauxText,
  fauxToolCall,
} from '../../../src/testing/index.ts'

let db: VelaDatabase | undefined
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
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

test('StreamDeltaEvent carries a per-session monotonic cursor aligned with LiveTurnProjector', () => {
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
  expect(bus.getLiveState(sessionId).liveTurn).toMatchObject({
    text: 'Hello world',
    thinking: 'thinking',
  })

  // A commit clears the active step projection, while the session delta cursor keeps going up.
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
  expect(bus.getLiveState(sessionId).liveTurn).toMatchObject({
    lastCommittedMessageId: 'm1',
    text: '',
    thinking: '',
    blocks: [],
    tools: [],
  })
  const next = bus.emitDelta({
    type: 'text_delta',
    sessionId,
    runId: 'r1',
    contentIndex: 0,
    delta: 'Second step',
  })
  expect(next.seq).toBe(4)
  expect(bus.getLiveState(sessionId).liveTurn).toMatchObject({
    status: 'streaming',
    text: 'Second step',
  })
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
  expect(first.seq).toBe(1)
  expect(bus.getLiveState(sessionId).liveTurn?.text).toBe('First answer')

  bus.emitDelta({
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
      result: 'done',
    },
  })
  expect(bus.getLiveState(sessionId).liveTurn).toMatchObject({
    text: 'First answer',
    tools: [{ id: 'call', status: 'done', output: 'progress', result: 'done' }],
  })
  bus.emitDelta({
    ...scope,
    type: 'text_delta',
    contentIndex: 2,
    delta: 'Later answer',
  })
  expect(bus.getLiveState(sessionId).liveTurn?.blocks).toMatchObject([
    { type: 'text', text: 'First answer', index: 0 },
    { type: 'tool', id: 'call', index: 1 },
    { type: 'text', text: 'Later answer', index: 2 },
  ])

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
  expect(bus.getLiveState(sessionId).liveTurn?.text).toBe(
    'First answerLater answer',
  )
  bus.append({ ...scope, payload: { ...commit, runId } })
  expect(bus.getLiveState(sessionId).liveTurn).toMatchObject({
    lastCommittedMessageId: 'assistant',
    text: '',
    blocks: [],
    tools: [],
  })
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
  expect(bus.getLiveState(sessionId).liveTurn).toMatchObject({
    status: 'streaming',
    text: '',
    blocks: [],
    tools: [],
  })
  const retry = bus.emitDelta({ ...stream, delta: 'new attempt' })
  expect(retry.seq).toBe(first.seq + 1)
  bus.append({
    ...scope,
    payload: { type: 'run_finished', runId, status: 'stopped' },
  })
  expect(bus.getLiveState(sessionId).liveTurn).toBeNull()
  const next = bus.emitDelta({ ...stream, runId: 'r2', delta: 'new turn' })
  expect(next.seq).toBe(retry.seq + 1)
  expect(bus.getLiveState(sessionId).liveTurn?.text).toBe('new turn')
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
  expect(bus.getLiveState(sessionId).liveTurn?.text).toBe(
    'old instance still old',
  )

  // A restarted daemon builds a new bus over the same vela.db: the delta cursor is process-local,
  // so it restarts at 1 and a reconnecting client discards old sequence state.
  const restarted = new RuntimeEventBus(db!)
  expect(restarted.getLiveState(sessionId).liveTurn).toBeNull()
  const first = restarted.emitDelta({
    type: 'text_delta',
    sessionId,
    runId: 'r-new',
    contentIndex: 0,
    delta: 'new instance',
  })
  expect(first.seq).toBe(1)
})

test('waiting_human retains reply/tool projection without reasoning_state and clears on terminal, replacement, and deletion (#931)', () => {
  const { bus, sessionId } = busAndSession()
  const now = new Date().toISOString()
  const runId = 'r-wait'
  const scope = { sessionId, projectId: null, runId }
  db!.run(
    `INSERT INTO runs (id, session_id, driver, trigger, status, started_at, updated_at)
     VALUES (?, ?, 'codex', 'user', 'waiting_human', ?, ?)`,
    runId,
    sessionId,
    now,
    now,
  )

  const seed = () => {
    bus.emitDelta({
      ...scope,
      type: 'text_delta',
      contentIndex: 0,
      delta: 'Before approval',
    })
    bus.emitDelta({
      ...scope,
      type: 'toolcall_end',
      contentIndex: 1,
      toolCall: { toolCallId: 'c1', toolName: 'commandExecution', input: 'ls' },
    })
    bus.emitDelta({ ...scope, type: 'reasoning_state', active: true })
  }

  seed()
  bus.append({
    ...scope,
    payload: { type: 'run_finished', runId, status: 'waiting_human' },
  })
  expect(bus.getLiveState(sessionId).liveTurn).toMatchObject({
    status: 'waiting_human',
    text: 'Before approval',
    thinkingActive: false,
    tools: [{ id: 'c1', name: 'commandExecution' }],
  })

  // User echo (e.g. "Allow once"), pending native approval_resolved, and same-run resume keep frames.
  bus.append({
    ...scope,
    payload: {
      type: 'message_committed',
      runId,
      messageId: 'u-allow',
      message: { role: 'user', content: 'Allow once' },
    },
  })
  bus.append({
    ...scope,
    payload: {
      type: 'approval_resolved',
      runId,
      approvalId: 'apr-1',
      decision: 'approved',
      optionId: 'accept',
    },
  })
  bus.append({
    ...scope,
    payload: {
      type: 'run_started',
      runId,
      trigger: 'approval',
      inboxEventIds: [],
    },
  })
  expect(bus.getLiveState(sessionId).liveTurn).toMatchObject({
    text: 'Before approval',
    tools: [{ id: 'c1' }],
  })

  // Every terminal run_finished status clears retained projection.
  for (const status of [
    'completed',
    'stopped',
    'failed',
    'interrupted',
  ] as const) {
    bus.clearDeltas(sessionId)
    seed()
    bus.append({ ...scope, payload: { type: 'run_finished', runId, status } })
    expect(bus.getLiveState(sessionId).liveTurn).toBeNull()
  }

  // reasoning_state-only run paused on waiting_human leaves thinkingActive false.
  bus.emitDelta({ ...scope, type: 'reasoning_state', active: true })
  bus.append({
    ...scope,
    payload: { type: 'run_finished', runId, status: 'waiting_human' },
  })
  expect(bus.getLiveState(sessionId).liveTurn?.thinkingActive ?? false).toBe(
    false,
  )

  // Replacement run, session_reset, branch navigation, and deleted child thread all clear.
  seed()
  bus.append({
    sessionId,
    projectId: null,
    runId: 'r-next',
    payload: {
      type: 'run_started',
      runId: 'r-next',
      trigger: 'user',
      inboxEventIds: [],
    },
  })
  expect(bus.getLiveState(sessionId).liveTurn).toMatchObject({
    status: 'streaming',
    text: '',
    blocks: [],
    tools: [],
  })

  seed()
  bus.append({ ...scope, payload: { type: 'session_reset' } })
  expect(bus.getLiveState(sessionId).liveTurn).toBeNull()

  seed()
  bus.append({
    ...scope,
    payload: { type: 'branch_changed', navigation: true },
  })
  expect(bus.getLiveState(sessionId).liveTurn).toBeNull()

  // Deleting the session clears live state on read.
  seed()
  db!.run(`DELETE FROM sessions WHERE id = ?`, sessionId)
  expect(bus.getLiveState(sessionId).liveTurn).toBeNull()

  // approval_resolved when the DB run is already terminal (built-in wait_for_input) clears.
  const wfiSid = 's-wfi-done'
  const wfiRun = 'r-wfi-done'
  db!.run(
    `INSERT INTO sessions (id, kind, created_at, updated_at) VALUES (?, 'chat', ?, ?)`,
    wfiSid,
    now,
    now,
  )
  db!.run(
    `INSERT INTO runs (id, session_id, driver, trigger, status, started_at, updated_at)
     VALUES (?, ?, 'vela', 'user', 'completed', ?, ?)`,
    wfiRun,
    wfiSid,
    now,
    now,
  )
  bus.emitDelta({
    type: 'text_delta',
    sessionId: wfiSid,
    runId: wfiRun,
    contentIndex: 0,
    delta: 'stale built-in delta',
  })
  bus.append({
    sessionId: wfiSid,
    projectId: null,
    runId: wfiRun,
    payload: {
      type: 'approval_resolved',
      runId: wfiRun,
      approvalId: 'apr-2',
      decision: 'approved',
    },
  })
  expect(bus.getLiveState(wfiSid).liveTurn).toBeNull()
})

test('runtime retains buffered deltas while waiting_human and clears on stop, deny-to-complete, fail, reset, and delete (#931)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vela-931-rt-'))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const workspace = join(root, 'ws')
  const { mkdirSync } = await import('node:fs')
  mkdirSync(workspace, { recursive: true })

  let nextMode: 'complete' | 'fail' | 'interrupted' | 'deny-continue' =
    'complete'
  const rtDb = openDatabase({ path: join(root, 'vela.db') })
  cleanups.push(() => rtDb.close())
  const approvalBus = new RuntimeEventBus(rtDb)
  const rt = createRuntime({
    db: rtDb,
    agentDir: join(root, 'agent'),
    defaultModel: createFauxModel({
      responses: [
        fauxToolCall('wait_for_input', { question: 'Pick one?' }),
        fauxText('Done after wait_for_input.'),
        fauxToolCall('bash', { command: 'echo hi' }),
        fauxText('Done after bash.'),
      ],
    }),
    toolApprovalCheck: async (toolName) =>
      toolName === 'bash'
        ? { requireApproval: true, summary: 'Run echo' }
        : { requireApproval: false },
    mcp: false,
    trustOverride: () => true,
  })
  cleanups.push(() => rt.dispose())

  const fakeNative: AgentDriver = {
    name: 'codex',
    capabilities: {
      recovery: 'turn',
      executionEnv: 'self',
      steer: true,
      approval: true,
    },
    async runTurn(req) {
      const approvalInput = req.inputs.find(
        (i) => i.source === 'approval' && i.payload.runId === req.runId,
      )
      if (!approvalInput) {
        req.onEvent({
          type: 'message_committed',
          runId: req.runId,
          messageId: `u-${req.runId}`,
          message: { role: 'user', content: 'inspect' },
        })
        req.onDelta({
          type: 'text_delta',
          sessionId: req.sessionId,
          runId: req.runId,
          contentIndex: 0,
          delta: 'First answer',
        })
        req.onDelta({
          type: 'toolcall_end',
          sessionId: req.sessionId,
          runId: req.runId,
          contentIndex: 1,
          toolCall: {
            toolCallId: 'c1',
            toolName: 'commandExecution',
            input: 'ls',
          },
        })
        req.onEvent({
          type: 'tool_started',
          runId: req.runId,
          toolCallId: 'c1',
          toolName: 'commandExecution',
          input: 'ls',
        })
        req.onEvent({
          type: 'tool_finished',
          runId: req.runId,
          toolCallId: 'c1',
          toolName: 'commandExecution',
          isError: false,
          result: 'ok',
        })
        req.onDelta({
          type: 'text_delta',
          sessionId: req.sessionId,
          runId: req.runId,
          contentIndex: 2,
          delta: 'Second answer',
        })
        createApprovalRequest(rtDb, approvalBus, {
          sessionId: req.sessionId,
          projectId: req.projectId,
          runId: req.runId,
          toolName: 'wait_for_input',
          summary: 'Allow Codex to run rm -rf build-cache?',
          input: {
            native: {
              kind: 'permission',
              request: { method: 'item/commandExecution/requestApproval' },
              fields: [
                {
                  key: 'option',
                  question: 'Allow Codex to run rm -rf build-cache?',
                  type: 'string',
                  required: true,
                  options: [
                    { id: 'accept', label: 'Allow once' },
                    { id: 'decline', label: 'Deny' },
                  ],
                },
              ],
              index: 0,
              group: `g-${req.runId}`,
              answers: {},
            },
            question: 'Allow Codex to run rm -rf build-cache?',
            options: [
              { id: 'accept', label: 'Allow once' },
              { id: 'decline', label: 'Deny' },
            ],
          },
        })
        return { status: 'waiting_human' }
      }
      if (nextMode === 'fail') {
        return { status: 'failed', error: 'boom' }
      }
      if (nextMode === 'interrupted') {
        return { status: 'interrupted', error: 'timed out' }
      }
      // During resume (including after Deny), earlier live projection remains intact until final commit.
      expect(
        (await rt.sessions.getLiveState(req.sessionId)).liveTurn,
      ).toMatchObject({
        text: 'First answerSecond answer',
        tools: [{ id: 'c1', status: 'done', result: 'ok' }],
      })
      req.onDelta({
        type: 'text_delta',
        sessionId: req.sessionId,
        runId: req.runId,
        contentIndex: 3,
        delta: nextMode === 'deny-continue' ? 'Denied reply' : 'Fourth answer',
      })
      req.onEvent({
        type: 'message_committed',
        runId: req.runId,
        messageId: `m-${req.runId}`,
        message: { role: 'assistant', content: 'Final reply' },
      })
      return { status: 'completed', replyText: 'Final reply' }
    },
  }
  rt.registerDriver(fakeNative)
  await rt.ready()

  const s = await rt.sessions.create({
    kind: 'work',
    driver: 'codex',
    location: { environment: 'local', cwd: workspace },
  })

  // 1. Pause -> live projection survives worker finally -> Deny & continue -> completes & clears.
  nextMode = 'deny-continue'
  await rt.prompt(s.id, { text: 'inspect' })
  await rt.waitForIdle(s.id)
  expect((await rt.sessions.get(s.id))?.state).toBe('waiting_human')
  expect((await rt.sessions.getLiveState(s.id)).liveTurn).toMatchObject({
    status: 'waiting_human',
    text: 'First answerSecond answer',
    tools: [{ id: 'c1', status: 'done', result: 'ok' }],
  })
  const [apr1] = await rt.approvals.list(s.id)
  await rt.approvals.resolve({
    approvalId: apr1!.id,
    decision: 'approved',
    optionId: 'decline',
  })
  await rt.waitForIdle(s.id)
  expect((await rt.sessions.getLiveState(s.id)).liveTurn).toBeNull()

  // 1b. Pause -> Allow once & continue -> completes & clears.
  nextMode = 'complete'
  await rt.prompt(s.id, { text: 'inspect 1b' })
  await rt.waitForIdle(s.id)
  const [apr1b] = await rt.approvals.list(s.id)
  await rt.approvals.resolve({
    approvalId: apr1b!.id,
    decision: 'approved',
    optionId: 'accept',
  })
  await rt.waitForIdle(s.id)
  expect((await rt.sessions.getLiveState(s.id)).liveTurn).toBeNull()

  // 2. Pause -> stop clears live projection.
  await rt.prompt(s.id, { text: 'inspect 2' })
  await rt.waitForIdle(s.id)
  expect((await rt.sessions.getLiveState(s.id)).liveTurn?.blocks.length).toBe(3)
  await rt.stop(s.id, 'cancelled')
  expect((await rt.sessions.getLiveState(s.id)).liveTurn).toBeNull()

  // 3. Pause -> approve -> fail clears live projection.
  nextMode = 'fail'
  await rt.prompt(s.id, { text: 'inspect 3' })
  await rt.waitForIdle(s.id)
  expect((await rt.sessions.getLiveState(s.id)).liveTurn?.blocks.length).toBe(3)
  const [apr3] = await rt.approvals.list(s.id)
  await rt.approvals.resolve({
    approvalId: apr3!.id,
    decision: 'approved',
    optionId: 'accept',
  })
  await rt.waitForIdle(s.id)
  expect((await rt.sessions.getLiveState(s.id)).liveTurn).toBeNull()

  // 3b. Pause -> approve -> interrupted (timeout) clears live projection.
  nextMode = 'interrupted'
  await rt.prompt(s.id, { text: 'inspect 3b' })
  await rt.waitForIdle(s.id)
  expect((await rt.sessions.getLiveState(s.id)).liveTurn?.blocks.length).toBe(3)
  const [apr3b] = await rt.approvals.list(s.id)
  await rt.approvals.resolve({
    approvalId: apr3b!.id,
    decision: 'approved',
    optionId: 'accept',
  })
  await rt.waitForIdle(s.id)
  expect((await rt.sessions.getLiveState(s.id)).liveTurn).toBeNull()

  // 3c. Pause -> reset clears live projection.
  nextMode = 'complete'
  await rt.prompt(s.id, { text: 'inspect 3c' })
  await rt.waitForIdle(s.id)
  expect((await rt.sessions.getLiveState(s.id)).liveTurn?.blocks.length).toBe(3)
  await rt.sessions.reset(s.id)
  expect((await rt.sessions.getLiveState(s.id)).liveTurn).toBeNull()

  // 4. Pause -> delete clears live projection on read.
  await rt.prompt(s.id, { text: 'inspect 4' })
  await rt.waitForIdle(s.id)
  expect((await rt.sessions.getLiveState(s.id)).liveTurn?.blocks.length).toBe(3)
  await rt.sessions.delete(s.id)
  expect((await rt.sessions.getLiveState(s.id)).liveTurn).toBeNull()

  // 5. Built-in Vela wait_for_input and tool_approval commit before pause so liveTurn is empty.
  const project = await rt.projects.create({
    name: 'BuiltInWaitProj',
    cwd: workspace,
    hubSessionId: false,
  })
  const builtIn = await rt.sessions.create({
    projectId: project.id,
    kind: 'work',
    driver: 'vela',
    location: { environment: 'local', cwd: workspace },
  })
  await rt.prompt(builtIn.id, { text: 'ask me' })
  await rt.waitForIdle(builtIn.id)
  expect((await rt.sessions.get(builtIn.id))?.state).toBe('waiting_human')
  expect((await rt.sessions.getLiveState(builtIn.id)).liveTurn).toBeNull()
  const [wfiApr] = await rt.approvals.list(builtIn.id)
  await rt.approvals.resolve({
    approvalId: wfiApr!.id,
    decision: 'approved',
    reason: 'A',
  })
  await rt.waitForIdle(builtIn.id)

  await rt.prompt(builtIn.id, { text: 'run echo' })
  await rt.waitForIdle(builtIn.id)
  expect((await rt.sessions.get(builtIn.id))?.state).toBe('waiting_human')
  expect((await rt.sessions.getLiveState(builtIn.id)).liveTurn).toBeNull()
})
