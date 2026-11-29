import { expect, test } from 'bun:test'
import type { RuntimeEvent, SessionRecord, VelaRuntime } from '@glows777/vela'
import {
  renameDesktopSession,
  toDesktopSession,
} from '../src/main/runtime-bridge.ts'
import {
  DesktopRunSummaryTracker,
  fetchLastRunSummary,
  type LastRunSummary,
} from '../src/main/runtime-history.ts'

function baseEvent(seq: number, sessionId: string) {
  return {
    seq,
    sessionId,
    timestamp: `2026-11-29T08:00:0${seq}.000Z`,
  }
}

function makeRuntimeForHistory(
  events: RuntimeEvent[],
  session: SessionRecord,
): VelaRuntime {
  return {
    sessions: {
      get: async (id: string) => (id === session.id ? session : null),
      rename: async (id: string, name: string | null) => ({
        ...session,
        id,
        name: name ?? undefined,
      }),
      status: async () => ({
        state: session.state,
        activeRunId: null,
        waitingReason: null,
      }),
    },
    bindings: {
      list: async () => [],
    },
    projects: {
      get: async (id: string) => ({
        id,
        name: 'Proj',
        cwd: '/tmp/proj',
        hubSessionId: null,
        archived: false,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
      }),
    },
    events: {
      list: async ({ afterSeq }: { afterSeq?: number } = {}) =>
        events.filter((e) =>
          afterSeq === undefined ? true : e.seq > afterSeq,
        ),
    },
  } as unknown as VelaRuntime
}

const sampleSession: SessionRecord = {
  id: 'sess-1',
  projectId: 'proj-1',
  kind: 'work',
  name: 'Original task',
  state: 'idle',
  waitingReason: null,
  createdAt: '2026-11-29T08:00:00.000Z',
  updatedAt: '2026-11-29T08:00:05.000Z',
}

test('fetchLastRunSummary binds retryText strictly to failed run, ignores memory prompts, and honors session_reset', async () => {
  const events: RuntimeEvent[] = [
    { ...baseEvent(1, 'sess-1'), type: 'run_started', runId: 'run-ok' },
    {
      ...baseEvent(2, 'sess-1'),
      type: 'message_committed',
      runId: 'run-ok',
      messageId: 'm-ok-user',
      message: { role: 'user', content: 'earlier succeeded prompt' },
    },
    {
      ...baseEvent(3, 'sess-1'),
      type: 'run_finished',
      runId: 'run-ok',
      status: 'done',
    },
    { ...baseEvent(4, 'sess-1'), type: 'run_started', runId: 'run-fail' },
    {
      ...baseEvent(5, 'sess-1'),
      type: 'message_committed',
      runId: 'run-fail',
      messageId: 'm-mem',
      customType: 'memory',
      display: false,
      message: { role: 'user', content: 'internal memory block' },
    },
    {
      ...baseEvent(6, 'sess-1'),
      type: 'message_committed',
      runId: 'run-fail',
      messageId: 'm-fail-user',
      message: { role: 'user', content: 'failed turn prompt' },
    },
    {
      ...baseEvent(7, 'sess-1'),
      type: 'run_finished',
      runId: 'run-fail',
      status: 'failed',
      error: '401 Unauthorized',
      errorKind: 'auth',
      errorHint: 'Check your API key',
    },
  ]

  const runtime = makeRuntimeForHistory(events, sampleSession)
  const summary = await fetchLastRunSummary(
    runtime,
    new Map<string, LastRunSummary>(),
    'sess-1',
    { active: false },
  )
  expect(summary).toEqual({
    status: 'failed',
    failure: {
      runId: 'run-fail',
      message: '401 Unauthorized',
      errorKind: 'auth',
      errorHint: 'Check your API key',
      replyId: 'failed-run-fail',
      retryText: 'failed turn prompt',
    },
  })

  // Failed run without its own user prompt does not borrow the earlier succeeded turn's prompt.
  const noPromptEvents = events.filter((e) => e.seq !== 6)
  const noPromptSummary = await fetchLastRunSummary(
    makeRuntimeForHistory(noPromptEvents, sampleSession),
    new Map<string, LastRunSummary>(),
    'sess-1',
    { active: false },
  )
  expect(noPromptSummary.failure?.retryText).toBeUndefined()

  // session_reset clears prior failure and status.
  const resetEvents: RuntimeEvent[] = [
    ...events,
    { ...baseEvent(8, 'sess-1'), type: 'session_reset' },
  ]
  const resetSummary = await fetchLastRunSummary(
    makeRuntimeForHistory(resetEvents, sampleSession),
    new Map<string, LastRunSummary>(),
    'sess-1',
    { active: false },
  )
  expect(resetSummary).toEqual({})
})

test('orphaned running status maps to stopped and renameDesktopSession preserves stopped failure state', async () => {
  const orphanEvents: RuntimeEvent[] = [
    { ...baseEvent(1, 'sess-1'), type: 'run_started', runId: 'run-orphan' },
  ]
  const orphanSummary = await fetchLastRunSummary(
    makeRuntimeForHistory(orphanEvents, sampleSession),
    new Map<string, LastRunSummary>(),
    'sess-1',
    { active: false },
  )
  expect(orphanSummary).toEqual({ status: 'interrupted' })

  const larkFailed = toDesktopSession(
    sampleSession,
    {
      channel: 'lark',
      chatId: 'oc_1',
      chatKind: 'group',
      projectId: 'proj-1',
      topic: { rootId: 'om_root', threadId: 'omt_1' },
    },
    undefined,
    undefined,
    {
      status: 'failed',
      failure: {
        runId: 'run-lark',
        message: 'provider timeout',
        errorKind: 'network',
        replyId: 'failed-run-lark',
      },
    },
  )
  expect(larkFailed.state).toBe('stopped')
  expect(larkFailed.lastFailure?.runId).toBe('run-lark')

  const failedEvents: RuntimeEvent[] = [
    { ...baseEvent(1, 'sess-1'), type: 'run_started', runId: 'run-fail' },
    {
      ...baseEvent(2, 'sess-1'),
      type: 'message_committed',
      runId: 'run-fail',
      messageId: 'm-u',
      message: { role: 'user', content: 'run tests' },
    },
    {
      ...baseEvent(3, 'sess-1'),
      type: 'run_finished',
      runId: 'run-fail',
      status: 'failed',
      error: 'API error',
      errorKind: 'provider',
    },
  ]
  const renamed = await renameDesktopSession(
    makeRuntimeForHistory(failedEvents, sampleSession),
    { sessionId: 'sess-1', name: 'Renamed task' },
  )
  expect(renamed?.task).toBe('Renamed task')
  expect(renamed?.state).toBe('stopped')
  expect(renamed?.lastFailure).toEqual({
    runId: 'run-fail',
    message: 'API error',
    errorKind: 'provider',
    replyId: 'failed-run-fail',
    retryText: 'run tests',
  })
})

test('DesktopRunSummaryTracker invalidates mid-run failure cache when user prompt was unseen', () => {
  const tracker = new DesktopRunSummaryTracker()
  tracker.onEvent({
    ...baseEvent(1, 'sess-1'),
    type: 'run_started',
    runId: 'run-1',
  })
  tracker.onEvent({
    ...baseEvent(2, 'sess-1'),
    type: 'run_finished',
    runId: 'run-1',
    status: 'failed',
    error: 'boom',
    errorKind: 'provider',
  })
  expect(tracker.cache.has('sess-1')).toBe(false)

  tracker.onEvent({
    ...baseEvent(3, 'sess-2'),
    type: 'run_started',
    runId: 'run-2',
  })
  tracker.onEvent({
    ...baseEvent(4, 'sess-2'),
    type: 'message_committed',
    runId: 'run-2',
    messageId: 'm-2',
    message: { role: 'user', content: 'retry me' },
  })
  tracker.onEvent({
    ...baseEvent(5, 'sess-2'),
    type: 'run_finished',
    runId: 'run-2',
    status: 'failed',
    error: 'invalid api key',
    errorKind: 'auth',
  })
  expect(tracker.cache.get('sess-2')).toEqual({
    status: 'failed',
    failure: {
      runId: 'run-2',
      message: 'invalid api key',
      errorKind: 'auth',
      replyId: 'failed-run-2',
      retryText: 'retry me',
    },
  })
})
