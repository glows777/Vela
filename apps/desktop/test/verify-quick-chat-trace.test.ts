import { expect, spyOn, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { quickChatFauxTraceFile } from '../scripts/verify-quick-chat-faux.ts'
import { withQuickChatQuestionTrace } from '../scripts/verify-quick-chat-trace.ts'
import type { Event, PendingApproval, Session } from '../src/shared/bridge.ts'

const time = '2026-12-16T00:00:00.000Z'
const approval: PendingApproval = {
  id: 'approval-1',
  sessionId: 'quick-1',
  runId: 'run-1',
  kind: 'question',
  toolName: 'wait_for_input',
  summary: 'Choose a database',
  createdAt: time,
}
const waiting: Session = {
  channel: 'local',
  sessionId: approval.sessionId,
  chatId: null,
  chatKind: 'quick',
  projectId: null,
  task: 'Check database choice',
  state: 'waiting',
  requester: { id: 'user', name: 'User' },
  updatedAt: time,
  pendingApproval: approval,
}

async function captureFailure(options: {
  frames?: Event[]
  register?: () => Promise<void>
  sessions?: () => Promise<Session[]>
  approvals?: () => Promise<PendingApproval[]>
  faux?: string
}) {
  const dir = await mkdtemp(join(tmpdir(), 'qc-trace-'))
  const logError = spyOn(console, 'error').mockImplementation(() => {})
  try {
    if (options.faux !== undefined)
      await Bun.write(join(dir, quickChatFauxTraceFile), options.faux)
    let listener: ((event: Event) => void) | undefined
    let firstEvaluation = true
    const renderer = {
      vela: {
        onEvent(callback: (event: Event) => void) {
          listener = callback
        },
        sessions: options.sessions ?? (async () => [waiting]),
        listApprovals: options.approvals ?? (async () => [approval]),
      },
    }
    const document = {
      querySelector: () => null,
      querySelectorAll: () => [],
    }
    const page = {
      async evaluate<T>(read: () => T | Promise<T>): Promise<T> {
        if (firstEvaluation) {
          firstEvaluation = false
          await options.register?.()
        }
        // Evaluate the actual browser callback in the renderer stand-in.
        return new Function('window', 'document', `return (${read})()`)(
          renderer,
          document,
        )
      },
    }
    const original = new Error('Original card assertion failed')
    await expect(
      withQuickChatQuestionTrace(
        page,
        { data: dir, evidence: dir, prompt: waiting.task },
        async () => {
          for (const frame of options.frames ?? []) listener?.(frame)
          throw original
        },
      ),
    ).rejects.toBe(original)
    return JSON.parse(
      await Bun.file(join(dir, 'quick-chat-question.json')).text(),
    )
  } finally {
    logError.mockRestore()
    await rm(dir, { recursive: true })
  }
}

test('Quick Chat traces the session frames consumed by the Local renderer', async () => {
  const outer: Event = {
    type: 'session',
    channel: 'local',
    value: { session: waiting },
  }
  const consumed = {
    version: 1,
    type: 'session',
    id: 'evt-41',
    time,
    sessionId: waiting.sessionId,
    runId: approval.runId,
    data: waiting,
  } as const
  const delivered = await captureFailure({
    frames: [outer, { type: 'local', channel: 'local', value: consumed }],
  })
  const dropped = await captureFailure({ frames: [outer] })
  expect(delivered.renderer.sessionUpdates).toEqual([consumed])
  expect(dropped.renderer.sessionUpdates).toEqual([])
  expect(dropped.desktop).toEqual(delivered.desktop)
})

test('Quick Chat retains the session snapshot if listing approvals times out', async () => {
  const approvals = Promise.withResolvers<PendingApproval[]>()
  try {
    const trace = await captureFailure({ approvals: () => approvals.promise })
    expect(trace.desktop).toEqual({
      sessions: [waiting],
      pendingApprovals: {
        error: 'Error: Quick Chat approval snapshot timed out',
      },
    })
  } finally {
    approvals.resolve([])
  }
})

test('Quick Chat retains the approval snapshot if listing sessions rejects', async () => {
  const trace = await captureFailure({
    sessions: async () => {
      throw new Error('Session listing disconnected')
    },
  })
  expect(trace.desktop).toEqual({
    sessions: { error: 'Error: Session listing disconnected' },
    pendingApprovals: [approval],
  })
})

test('Quick Chat preserves the assertion and snapshots if its subscription rejects', async () => {
  const trace = await captureFailure({
    register: async () => {
      throw new Error('Execution context destroyed')
    },
  })
  expect(trace.subscription).toEqual({
    error: 'Error: Execution context destroyed',
  })
  expect(trace.desktop).toEqual({
    sessions: [waiting],
    pendingApprovals: [approval],
  })
})

test('Quick Chat proceeds to the assertion when subscription registration stalls', async () => {
  const registration = Promise.withResolvers<void>()
  try {
    const trace = await captureFailure({ register: () => registration.promise })
    expect(trace.subscription).toEqual({
      error: 'Error: Quick Chat session subscription timed out',
    })
    expect(trace.desktop.sessions).toEqual([waiting])
  } finally {
    registration.resolve()
  }
})

test('Quick Chat retains complete faux records when an append is truncated', async () => {
  const records = [
    { type: 'request', sessionId: waiting.sessionId, waitForInput: true },
    { type: 'response', sessionId: waiting.sessionId, fauxRequest: '19' },
  ]
  const trace = await captureFailure({
    faux: `${records.map((record) => JSON.stringify(record)).join('\n')}\n{"sessionId":`,
  })
  expect(trace.faux).toEqual({
    records,
    errors: [{ line: 3, error: expect.stringContaining('SyntaxError') }],
  })
})
