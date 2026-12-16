import { expect, mock, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RuntimeEvent, SessionRecord, VelaRuntime } from '@glows777/vela'
import {
  probeLocalProjectChecks,
  renameDesktopSession,
  toDesktopSession,
} from '../src/main/runtime-bridge.ts'
import {
  fetchDesktopMessages,
  hasBackgroundNotePrefix,
  lookupPersistedMessageMeta,
  toDesktopMessage,
} from '../src/main/runtime-history.ts'
import {
  evictSessionEventHistory,
  fetchLastRunSummary,
  listAllSessionFailureMessages,
  observeSessionHistoryEvent,
} from '../src/main/runtime-session-history.ts'
import { mapStreamRuntimeEvent } from '../src/main/runtime-stream.ts'

function baseEvent(seq: number, sessionId: string) {
  return {
    seq,
    sessionId,
    projectId: 'proj-1',
    timestamp: new Date(Date.UTC(2026, 10, 29, 8, 0, seq)).toISOString(),
  }
}

function makeRuntimeForHistory(
  events: RuntimeEvent[],
  session: SessionRecord,
): VelaRuntime {
  const listEvents: VelaRuntime['events']['list'] = async ({
    afterSeq = 0,
    limit = 200,
    types,
    order = 'asc',
  } = {}) => {
    const typeSet = types ? new Set(types) : undefined
    const filtered = events.filter(
      (event) => event.seq > afterSeq && (!typeSet || typeSet.has(event.type)),
    )
    const ordered = order === 'desc' ? [...filtered].reverse() : filtered
    return ordered.slice(0, limit)
  }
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
    events: { list: listEvents },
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

test('run summaries and failure messages share a paginated scan and read only new events afterward', async () => {
  const { id, createdAt } = sampleSession
  const events: RuntimeEvent[] = Array.from({ length: 199 }, (_, i) => ({
    ...baseEvent(i + 1, id),
    type: 'notify',
    level: 'info',
    message: 'Earlier notification',
  }))
  events.push(
    {
      ...baseEvent(200, id),
      type: 'message_committed',
      runId: 'run-one',
      messageId: 'm-one',
      message: { role: 'user', content: 'First request' },
    },
    {
      ...baseEvent(201, id),
      type: 'run_finished',
      runId: 'run-one',
      status: 'failed',
      error: 'Connection lost',
      errorHint: 'Try again',
    },
  )
  const runtime = makeRuntimeForHistory(events, sampleSession)
  const list = mock(runtime.events.list)
  runtime.events.list = list
  const [summary, messages] = await Promise.all([
    fetchLastRunSummary(runtime, sampleSession),
    listAllSessionFailureMessages(runtime, id, createdAt),
  ])
  expect(summary.failure).toMatchObject({
    runId: 'run-one',
    retryText: 'First request',
    replyId: 'failed-run-one',
  })
  expect(messages.map((message) => [message.id, message.text])).toEqual([
    ['failed-run-one', 'Task failed: Connection lost\n\nTry again'],
  ])
  expect(
    list.mock.calls.map(([options]) => ({
      afterSeq: options?.afterSeq,
      order: options?.order,
      types: options?.types,
    })),
  ).toEqual([
    {
      afterSeq: undefined,
      order: 'desc',
      types: [
        'run_started',
        'run_finished',
        'approval_resolved',
        'session_reset',
        'branch_changed',
      ],
    },
    {
      afterSeq: undefined,
      order: undefined,
      types: ['run_finished', 'session_reset', 'branch_changed'],
    },
    {
      afterSeq: undefined,
      order: undefined,
      types: ['message_committed'],
    },
  ])

  events.push(
    { ...baseEvent(202, id), type: 'session_reset' },
    {
      ...baseEvent(203, id),
      type: 'run_finished',
      runId: 'run-two',
      status: 'interrupted',
      error: 'Process exited',
    },
  )
  list.mockClear()
  const [nextMessages, nextSummary] = await Promise.all([
    listAllSessionFailureMessages(runtime, id, createdAt),
    fetchLastRunSummary(runtime, sampleSession),
  ])
  expect(nextSummary.failure?.runId).toBe('run-two')
  expect(nextMessages.map(({ id }) => id)).toEqual(['failed-run-two'])
  expect(
    list.mock.calls.map(([options]) => ({
      afterSeq: options?.afterSeq,
      order: options?.order,
      types: options?.types,
    })),
  ).toEqual([
    {
      afterSeq: 200,
      order: undefined,
      types: ['run_finished', 'session_reset', 'branch_changed'],
    },
    {
      afterSeq: undefined,
      order: 'desc',
      types: [
        'run_started',
        'run_finished',
        'approval_resolved',
        'session_reset',
        'branch_changed',
      ],
    },
    {
      afterSeq: 201,
      order: undefined,
      types: ['run_finished', 'session_reset', 'branch_changed'],
    },
    {
      afterSeq: 202,
      order: undefined,
      types: ['message_committed'],
    },
  ])
})

test('evicting session events clears both the run summary and failure messages', async () => {
  const { id, createdAt } = sampleSession
  const events: RuntimeEvent[] = [
    {
      ...baseEvent(1, id),
      type: 'run_finished',
      runId: 'deleted-run',
      status: 'failed',
      error: 'Old error',
    },
  ]
  const runtime = makeRuntimeForHistory(events, sampleSession)
  expect((await fetchLastRunSummary(runtime, sampleSession)).status).toBe(
    'failed',
  )
  expect(
    await listAllSessionFailureMessages(runtime, id, createdAt),
  ).toHaveLength(1)

  events.length = 0
  evictSessionEventHistory(runtime, id)
  const list = mock(runtime.events.list)
  runtime.events.list = list
  const [summary, messages] = await Promise.all([
    fetchLastRunSummary(runtime, sampleSession),
    listAllSessionFailureMessages(runtime, id, createdAt),
  ])
  expect(summary).toEqual({})
  expect(messages).toEqual([])
  expect(
    list.mock.calls.map(([options]) => ({
      afterSeq: options?.afterSeq,
      order: options?.order,
      types: options?.types,
    })),
  ).toEqual([
    {
      afterSeq: undefined,
      order: 'desc',
      types: [
        'run_started',
        'run_finished',
        'approval_resolved',
        'session_reset',
        'branch_changed',
      ],
    },
    {
      afterSeq: undefined,
      order: undefined,
      types: ['run_finished', 'session_reset', 'branch_changed'],
    },
  ])
})

test('same-millisecond session recreation discards the old history for both readers', async () => {
  const { id, createdAt } = sampleSession
  const events: RuntimeEvent[] = [
    {
      ...baseEvent(1, id),
      type: 'run_finished',
      runId: 'old-run',
      status: 'failed',
      error: 'Old error',
    },
  ]
  const runtime = makeRuntimeForHistory(events, sampleSession)
  expect((await fetchLastRunSummary(runtime, sampleSession)).status).toBe(
    'failed',
  )

  events.splice(0, events.length, {
    ...baseEvent(4, id),
    type: 'run_finished',
    runId: 'new-run',
    status: 'failed',
    error: 'New error',
  })
  const [messages, summary] = await Promise.all([
    listAllSessionFailureMessages(runtime, id, createdAt),
    fetchLastRunSummary(runtime, sampleSession),
  ])
  expect(messages.map(({ id }) => id)).toEqual(['failed-new-run'])
  expect(summary.failure?.replyId).toBe('failed-new-run')
})

test('a read finishing after eviction cannot repopulate the session history', async () => {
  const { id, createdAt } = sampleSession
  const events: RuntimeEvent[] = [
    {
      ...baseEvent(1, id),
      type: 'run_finished',
      runId: 'old-run',
      status: 'failed',
      error: 'Old error',
    },
  ]
  const runtime = makeRuntimeForHistory(events, sampleSession)
  const list = runtime.events.list
  const firstPage = Promise.withResolvers<void>()
  runtime.events.list = mock(async (options) => {
    const snapshot = await list(options)
    if (snapshot[0]?.seq === 1) await firstPage.promise
    return snapshot
  })

  const oldSummary = fetchLastRunSummary(runtime, sampleSession)
  const oldMessages = listAllSessionFailureMessages(runtime, id, createdAt)
  evictSessionEventHistory(runtime, id)
  events.splice(0, events.length, {
    ...baseEvent(2, id),
    type: 'run_finished',
    runId: 'new-run',
    status: 'completed',
  })
  expect(await fetchLastRunSummary(runtime, sampleSession)).toEqual({
    status: 'completed',
  })
  firstPage.resolve()
  expect(await oldSummary).toEqual({})
  expect(await oldMessages).toEqual([])
  expect(await fetchLastRunSummary(runtime, sampleSession)).toEqual({
    status: 'completed',
  })
  expect(await listAllSessionFailureMessages(runtime, id, createdAt)).toEqual(
    [],
  )
})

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
  const summary = await fetchLastRunSummary(runtime, sampleSession, {
    active: false,
  })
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
    sampleSession,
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
    sampleSession,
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
    sampleSession,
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
  expect(larkFailed.lastFailure?.retryText).toBeUndefined()

  const larkWithRetry = toDesktopSession(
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
        retryText: 'should not leak to lark',
      },
    },
  )
  expect(larkWithRetry.lastFailure?.retryText).toBeUndefined()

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

test('a failure after resuming an approval still offers the initiating request', async () => {
  const { id } = sampleSession
  const events: RuntimeEvent[] = [
    {
      ...baseEvent(1, id),
      type: 'message_committed',
      runId: 'paused-run',
      messageId: 'm-original',
      message: { role: 'user', content: 'Check the staging folder' },
    },
    {
      ...baseEvent(2, id),
      type: 'run_finished',
      runId: 'paused-run',
      status: 'waiting_human',
    },
  ]
  const runtime = makeRuntimeForHistory(events, sampleSession)
  expect(await fetchLastRunSummary(runtime, sampleSession)).toEqual({
    status: 'waiting_human',
  })

  events.push(
    {
      ...baseEvent(3, id),
      type: 'run_started',
      runId: 'paused-run',
      trigger: 'approval',
    },
    {
      ...baseEvent(4, id),
      type: 'message_committed',
      runId: 'paused-run',
      messageId: 'm-steer',
      message: { role: 'user', content: 'Only check the latest changes' },
    },
    {
      ...baseEvent(5, id),
      type: 'run_finished',
      runId: 'paused-run',
      status: 'failed',
      error: 'Unavailable',
    },
  )
  expect(
    (await fetchLastRunSummary(runtime, sampleSession)).failure?.retryText,
  ).toBe('Check the staging folder')
})

test('fetchLastRunSummary omits retryText for image or synthetic inputs', async () => {
  const imageAndSteerEvents: RuntimeEvent[] = [
    { ...baseEvent(1, 'sess-img'), type: 'run_started', runId: 'run-img' },
    {
      ...baseEvent(2, 'sess-img'),
      type: 'message_committed',
      runId: 'run-img',
      messageId: 'm-img',
      message: {
        role: 'user',
        content: [
          { type: 'image', data: 'abc', mimeType: 'image/png' },
          { type: 'text', text: 'check screenshot' },
        ],
      },
    },
    {
      ...baseEvent(3, 'sess-img'),
      type: 'message_committed',
      runId: 'run-img',
      messageId: 'm-steer',
      message: { role: 'user', content: 'later steer text' },
    },
    {
      ...baseEvent(4, 'sess-img'),
      type: 'run_finished',
      runId: 'run-img',
      status: 'failed',
      error: 'failed',
    },
  ]
  const imgSummary = await fetchLastRunSummary(
    makeRuntimeForHistory(imageAndSteerEvents, {
      ...sampleSession,
      id: 'sess-img',
    }),
    { ...sampleSession, id: 'sess-img' },
    { active: false },
  )
  expect(imgSummary.failure?.retryText).toBeUndefined()

  const routineEvents: RuntimeEvent[] = [
    { ...baseEvent(1, 'sess-rot'), type: 'run_started', runId: 'run-rot' },
    {
      ...baseEvent(2, 'sess-rot'),
      type: 'message_committed',
      runId: 'run-rot',
      messageId: 'm-rot',
      message: {
        role: 'user',
        content: '[Scheduled routine] Run nightly audit',
      },
    },
    {
      ...baseEvent(3, 'sess-rot'),
      type: 'run_finished',
      runId: 'run-rot',
      status: 'failed',
      error: 'failed',
    },
  ]
  const rotSummary = await fetchLastRunSummary(
    makeRuntimeForHistory(routineEvents, {
      ...sampleSession,
      id: 'sess-rot',
    }),
    { ...sampleSession, id: 'sess-rot' },
    { active: false },
  )
  expect(rotSummary.failure?.retryText).toBeUndefined()
})

test('a history read catches up when a live failure arrives after the page snapshot', async () => {
  const { id, createdAt } = sampleSession
  const events: RuntimeEvent[] = [
    {
      ...baseEvent(1, id),
      type: 'run_finished',
      runId: 'old-run',
      status: 'completed',
    },
  ]
  const runtime = makeRuntimeForHistory(events, sampleSession)
  const list = runtime.events.list
  const pageGate = Promise.withResolvers<void>()
  runtime.events.list = async (options) => {
    const snapshot = await list(options)
    if (options?.afterSeq === undefined) await pageGate.promise
    return snapshot
  }
  const summaryRead = fetchLastRunSummary(runtime, sampleSession, {
    active: false,
  })
  const messagesRead = listAllSessionFailureMessages(runtime, id, createdAt)
  const liveFailure = {
    ...baseEvent(3, id),
    type: 'run_finished',
    runId: 'live-run',
    status: 'failed',
    error: 'Live failure',
  } as const
  events.push(
    {
      ...baseEvent(2, id),
      type: 'message_committed',
      runId: 'live-run',
      messageId: 'm-live',
      message: { role: 'user', content: 'Live prompt' },
    },
    liveFailure,
  )
  observeSessionHistoryEvent(runtime, liveFailure)
  pageGate.resolve()

  expect((await summaryRead).failure).toMatchObject({
    replyId: 'failed-live-run',
    retryText: 'Live prompt',
  })
  expect((await messagesRead).map(({ id }) => id)).toEqual(['failed-live-run'])
})

test('failed image generation keeps the provider error live and in history', () => {
  const output = 'Image quota exceeded'
  const name = 'imageGeneration'
  const live = mapStreamRuntimeEvent({
    ...baseEvent(1, 'session'),
    type: 'tool_finished',
    runId: 'run',
    toolCallId: 'call',
    toolName: name,
    isError: true,
    result: output,
  })
  const row = toDesktopMessage({
    id: 'reply',
    sessionId: 'session',
    runId: 'run',
    kind: 'message',
    role: 'assistant',
    text: '',
    createdAt: '2026-12-16T00:00:00Z',
    details: {
      nativePart: { final: true },
      tools: [{ id: 'call', name, status: 'failed', output }],
    },
  })
  for (const tool of [live, row?.tools?.[0]]) {
    expect(tool).toMatchObject({ isError: true, output })
    expect(tool).not.toHaveProperty('resultBlocks')
  }
})

test('an image-only assistant row retains its ordered image without exposing bytes', () => {
  const base64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const row = toDesktopMessage({
    id: 'assistant-image',
    sessionId: 'sess-1',
    runId: 'run',
    kind: 'message',
    role: 'assistant',
    text: '',
    createdAt: '2026-12-16T00:00:00Z',
    content: [{ type: 'file', mediaType: 'image/png', data: base64 }],
  })
  expect(row?.blocks?.map((block) => block.type)).toEqual(['image'])
  expect(JSON.stringify(row)).not.toContain(base64)
})

test('toDesktopMessage and fetchDesktopMessages preserve thinking and fold tool_result outputs cleanly', async () => {
  const mapped = toDesktopMessage({
    id: 'm-think',
    sessionId: 'sess-1',
    runId: 'run-1',
    kind: 'message',
    role: 'assistant',
    text: '',
    content: [
      { type: 'thinking', text: 'Inspecting workspace...' },
      {
        type: 'tool_call',
        toolCallId: 'tc-ls',
        toolName: 'ls',
        input: { directory: '.' },
      },
    ],
    createdAt: '2026-11-29T08:00:01.000Z',
  })
  expect(mapped).toBeDefined()
  expect(mapped?.thinking).toBe('Inspecting workspace...')
  expect(mapped?.tools).toEqual([
    {
      id: 'tc-ls',
      name: 'ls',
      input: { directory: '.' },
      status: 'pending',
    },
  ])

  // A channel receipt names the persisted assistant message the row was delivered as.
  expect(
    toDesktopMessage({
      id: 'm-delivered',
      sessionId: 'sess-1',
      runId: 'run-1',
      kind: 'message',
      role: 'assistant',
      text: 'Delivered answer',
      content: 'Delivered answer',
      delivery: { messageId: 'persisted-assistant-1' },
      createdAt: '2026-11-29T08:00:04.000Z',
    }),
  ).toMatchObject({
    sourceMessageId: 'persisted-assistant-1',
    sourceRunId: 'run-1',
  })

  const runtime = {
    sessions: {
      get: async () => sampleSession,
      messages: async () => ({
        messages: [
          {
            id: 'm-asst',
            sessionId: 'sess-1',
            runId: 'run-1',
            seq: 1,
            kind: 'message',
            role: 'assistant',
            text: 'Running check.',
            content: [
              { type: 'thinking', text: 'Need to inspect result.' },
              { type: 'text', text: 'Running check.' },
              {
                type: 'tool_call',
                toolCallId: 'tc-1',
                toolName: 'bash',
                input: { command: 'echo ok' },
              },
            ],
            createdAt: '2026-11-29T08:00:01.000Z',
          },
          {
            id: 'm-tool',
            sessionId: 'sess-1',
            runId: 'run-1',
            seq: 2,
            kind: 'message',
            role: 'tool',
            text: '',
            content: [
              {
                type: 'tool_result',
                toolCallId: 'tc-1',
                output: { type: 'text', value: 'ok\n' },
                isError: false,
              },
            ],
            createdAt: '2026-11-29T08:00:02.000Z',
          },
        ],
        nextCursor: undefined,
      }),
    },
    bindings: { list: async () => [] },
    channels: { list: async () => [] },
    projects: {
      get: async () => ({
        id: 'proj-1',
        name: 'Proj',
        cwd: '/tmp/proj',
        hubSessionId: null,
        archived: false,
        createdAt: sampleSession.createdAt,
        updatedAt: sampleSession.updatedAt,
      }),
    },
    events: { list: async () => [] },
  } as unknown as VelaRuntime

  const page = await fetchDesktopMessages(
    runtime,
    { sessionId: 'sess-1', limit: 50 },
    new Map(),
  )
  expect(page.messages).toHaveLength(1)
  expect(page.messages[0]?.thinking).toBe('Need to inspect result.')
  expect(page.messages[0]?.tools?.[0]).toEqual({
    id: 'tc-1',
    name: 'bash',
    input: { command: 'echo ok' },
    output: 'ok\n',
    status: 'done',
  })

  // Unexecuted tool_call without matching tool_result stays pending rather than done.
  expect(
    toDesktopMessage({
      id: 'm-pending',
      sessionId: 'sess-1',
      runId: 'r-p',
      kind: 'assistant',
      role: 'assistant',
      text: '',
      content: [
        {
          type: 'tool_call',
          toolCallId: 'tc-pending',
          toolName: 'bash',
          input: { command: 'echo wait' },
        },
      ],
      createdAt: '2026-11-29T08:00:03.000Z',
    })?.tools?.[0]?.status,
  ).toBe('pending')
  // Unknown / failing Lark channel status must fail closed instead of leaking Lark history.
  await expect(
    fetchDesktopMessages(
      {
        sessions: {
          get: async () => sampleSession,
          messages: async () => ({ messages: [], nextCursor: undefined }),
        },
        bindings: {
          list: async () => [
            {
              id: 'b1',
              channel: 'lark',
              kind: 'group',
              externalId: 'oc_1',
              threadId: null,
              projectId: 'proj-1',
              sessionId: 'sess-1',
              enabled: true,
              config: null,
              createdAt: sampleSession.createdAt,
              updatedAt: sampleSession.updatedAt,
            },
          ],
        },
        channels: {
          list: async () => {
            throw new Error('channel status unavailable')
          },
        },
        settings: {
          get: async () => {
            throw new Error('settings unavailable')
          },
        },
        projects: { get: async () => null },
        events: { list: async () => [] },
      } as unknown as VelaRuntime,
      { sessionId: 'sess-1', limit: 50 },
      new Map(),
    ),
  ).rejects.toThrow(/Unknown or disabled Lark chat/)
})

/** A history runtime whose `sessions.messages` cuts pages at `pageSize` rows, ignoring larger limits. */
function makePagedHistoryRuntime(
  rows: Array<Record<string, unknown> & { seq: number }>,
  options: { source: 'local' | 'lark'; pageSize: number },
): VelaRuntime {
  const { source, pageSize } = options
  return {
    sessions: {
      get: async () => sampleSession,
      messages: async ({
        cursor,
        limit = 100,
      }: {
        cursor?: string
        limit?: number
      } = {}) => {
        const after = cursor === undefined ? -1 : Number(cursor)
        const pageRows = rows
          .filter((row) => row.seq > after)
          .slice(0, Math.min(limit, pageSize))
        const last = pageRows.at(-1)
        const more = last !== undefined && rows.some((r) => r.seq > last.seq)
        return {
          messages: pageRows as never,
          ...(more ? { nextCursor: String(last.seq) } : {}),
        }
      },
    },
    bindings: {
      list: async () =>
        source === 'lark'
          ? [
              {
                id: 'b1',
                channel: 'lark',
                kind: 'group',
                externalId: 'oc_1',
                threadId: null,
                projectId: 'proj-1',
                sessionId: 'sess-1',
                enabled: true,
                config: null,
                createdAt: sampleSession.createdAt,
                updatedAt: sampleSession.updatedAt,
              },
            ]
          : [],
    },
    settings: { get: async () => ({ lark: { enabled: true } }) },
    channels: { list: async () => [] },
    projects: {
      get: async () => ({
        id: 'proj-1',
        name: 'Proj',
        cwd: '/tmp/proj',
        hubSessionId: null,
        archived: false,
        createdAt: sampleSession.createdAt,
        updatedAt: sampleSession.updatedAt,
      }),
    },
    events: { list: async () => [] },
  } as unknown as VelaRuntime
}

const splitToolRows = [
  {
    id: 'm-asst',
    sessionId: 'sess-1',
    runId: 'run-1',
    seq: 1,
    kind: 'message',
    role: 'assistant',
    text: '',
    content: [
      { type: 'thinking', text: 'Running the check.' },
      {
        type: 'tool_call',
        toolCallId: 'tc-1',
        toolName: 'bash',
        input: { command: 'echo ok' },
      },
    ],
    createdAt: '2026-11-29T08:00:01.000Z',
  },
  {
    id: 'm-tool',
    sessionId: 'sess-1',
    runId: 'run-1',
    seq: 2,
    kind: 'message',
    role: 'tool',
    text: '',
    content: [
      {
        type: 'tool_result',
        toolCallId: 'tc-1',
        output: { type: 'text', value: 'ok\n' },
        isError: false,
      },
    ],
    createdAt: '2026-11-29T08:00:02.000Z',
  },
]

for (const source of ['local', 'lark'] as const) {
  test(`fetchDesktopMessages folds a ${source} tool_result that lands on the next history page`, async () => {
    const runtime = makePagedHistoryRuntime(splitToolRows, {
      source,
      pageSize: 1,
    })
    const page = await fetchDesktopMessages(
      runtime,
      { sessionId: 'sess-1', limit: 1 },
      new Map(),
    )
    expect(page.messages).toHaveLength(1)
    expect(page.messages[0]?.tools?.[0]).toEqual({
      id: 'tc-1',
      name: 'bash',
      input: { command: 'echo ok' },
      output: 'ok\n',
      status: 'done',
    })
  })

  test(`fetchDesktopMessages preserves a ${source} image result across a history page boundary`, async () => {
    const data =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const rows = [
      splitToolRows[0]!,
      {
        ...splitToolRows[1]!,
        content: [
          {
            type: 'tool_result',
            toolCallId: 'tc-1',
            output: {
              type: 'content',
              value: [
                { type: 'text', text: 'before' },
                { type: 'image', data, mimeType: 'image/png' },
                { type: 'text', text: 'after' },
              ],
            },
          },
        ],
      },
    ]
    const page = await fetchDesktopMessages(
      makePagedHistoryRuntime(rows, { source, pageSize: 1 }),
      { sessionId: 'sess-1', limit: 1 },
      new Map(),
    )
    expect(page.messages[0]?.tools?.[0]?.resultBlocks).toMatchObject([
      { type: 'text', text: 'before' },
      {
        type: 'image',
        image: {
          width: 1,
          height: 1,
          ref: {
            kind: 'message',
            messageId: 'm-tool',
            part: 0,
            callId: 'tc-1',
            item: 1,
          },
        },
      },
      { type: 'text', text: 'after' },
    ])
    expect(JSON.stringify(page)).not.toContain(data)
  })

  test(`fetchDesktopMessages leaves a ${source} tool_call pending when no result row follows`, async () => {
    const runtime = makePagedHistoryRuntime(splitToolRows.slice(0, 1), {
      source,
      pageSize: 1,
    })
    const page = await fetchDesktopMessages(
      runtime,
      { sessionId: 'sess-1', limit: 1 },
      new Map(),
    )
    expect(page.messages[0]?.tools?.[0]?.status).toBe('pending')
  })
}

test('probeLocalProjectChecks detects directory, nested/worktree git repo, and AGENTS.md', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vela-checks-'))
  try {
    const plainFile = join(dir, 'not-a-dir.txt')
    writeFileSync(plainFile, 'hello')
    expect(probeLocalProjectChecks(plainFile)).toEqual({
      folderExists: false,
      hasGit: false,
      hasAgentsMd: false,
    })

    expect(probeLocalProjectChecks(dir)).toEqual({
      folderExists: true,
      hasGit: false,
      hasAgentsMd: false,
    })
    mkdirSync(join(dir, '.git'))
    writeFileSync(join(dir, 'AGENTS.md'), '# Guide\n')
    const nested = join(dir, 'apps', 'desktop')
    mkdirSync(nested, { recursive: true })
    expect(probeLocalProjectChecks(nested)).toEqual({
      folderExists: true,
      hasGit: true,
      hasAgentsMd: true,
    })

    const wt = join(dir, 'wt')
    const gitTarget = join(dir, 'real-gitdir')
    mkdirSync(wt)
    mkdirSync(gitTarget)
    writeFileSync(join(wt, '.git'), `gitdir: ${gitTarget}\n`)
    expect(probeLocalProjectChecks(wt)).toEqual({
      folderExists: true,
      hasGit: true,
      hasAgentsMd: false,
    })
    writeFileSync(join(wt, 'AGENTS.md'), '# Worktree guide\n')
    expect(probeLocalProjectChecks(wt)).toEqual({
      folderExists: true,
      hasGit: true,
      hasAgentsMd: true,
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('toDesktopMessage uses details.dreamHumanText provenance and preserves literal [Background note] paragraphs', async () => {
  const cleanPrompt = 'Call bash with printf VELA_APPROVAL_684'
  const mergedText = [
    '[Background note] Session "t1" finished: COLOR-CONFIRMED',
    '[Background note] Session "t1" finished: PANEL-OK',
    cleanPrompt,
  ].join('\n\n')
  expect(hasBackgroundNotePrefix(mergedText)).toBe(true)
  expect(hasBackgroundNotePrefix(cleanPrompt)).toBe(false)

  // Provenance-free multi-paragraph literal prompt is preserved verbatim (Codex P2 #4834485032).
  const literalMulti =
    '[Background note] What does this prefix mean?\n\nPlease explain it.'
  expect(hasBackgroundNotePrefix(literalMulti)).toBe(true)
  const withoutProvenance = toDesktopMessage({
    id: 'm-literal-multi',
    sessionId: 'hub-1',
    runId: 'run-2',
    kind: 'message',
    role: 'user',
    text: literalMulti,
    content: literalMulti,
    createdAt: '2026-12-08T00:00:01.000Z',
  })
  expect(withoutProvenance?.text).toBe(literalMulti)

  // Even when preceded by internal notes, details.dreamHumanText restores both literal paragraphs.
  const mergedWithLiteral = [
    '[Background note] Session "t1" finished: ok',
    literalMulti,
  ].join('\n\n')
  const withLiteralProvenance = toDesktopMessage({
    id: 'm-hist-literal',
    sessionId: 'hub-1',
    runId: 'run-3',
    kind: 'message',
    role: 'user',
    text: mergedWithLiteral,
    content: mergedWithLiteral,
    details: { dreamHumanText: literalMulti },
    createdAt: '2026-12-08T00:00:02.000Z',
  })
  expect(withLiteralProvenance?.text).toBe(literalMulti)

  // Live message_committed lookup resolves persisted details.dreamHumanText beyond 20 pages (>2,000 rows).
  const mockRuntime = {
    sessions: {
      messages: async ({ cursor }: { cursor?: string }) => {
        const pageNum = cursor ? Number(cursor.replace('page-', '')) : 1
        if (pageNum < 22) {
          return {
            messages: Array.from({ length: 100 }, (_, i) => ({
              id: `m-old-${pageNum}-${i}`,
              sessionId: 'hub-1',
              runId: 'run-old',
              seq: (pageNum - 1) * 100 + i + 1,
              kind: 'message',
              role: 'assistant' as const,
              text: 'old',
              content: 'old',
              createdAt: '2026-12-08T00:00:00.000Z',
            })),
            nextCursor: `page-${pageNum + 1}`,
          }
        }
        return {
          messages: [
            {
              id: 'm-live',
              sessionId: 'hub-1',
              runId: 'run-1',
              seq: 2101,
              kind: 'message',
              role: 'user' as const,
              text: mergedText,
              content: mergedText,
              details: { dreamHumanText: cleanPrompt },
              clientMessageIds: ['cid-1'],
              createdAt: '2026-12-08T00:00:00.000Z',
            },
          ],
        }
      },
    },
  } as unknown as Parameters<typeof lookupPersistedMessageMeta>[0]

  const meta = await lookupPersistedMessageMeta(mockRuntime, 'hub-1', 'm-live')
  expect(meta).toEqual({
    details: { dreamHumanText: cleanPrompt },
    clientMessageIds: ['cid-1'],
  })
  const liveMapped = toDesktopMessage({
    id: 'm-live',
    sessionId: 'hub-1',
    runId: 'run-1',
    kind: 'message',
    role: 'user',
    text: mergedText,
    content: mergedText,
    ...meta,
    createdAt: '2026-12-08T00:00:00.000Z',
  })
  expect(liveMapped?.text).toBe(cleanPrompt)
  expect(liveMapped?.clientMessageId).toBe('cid-1')

  // Storage/transport failures propagate with context instead of silently dropping provenance.
  const failingRuntime = {
    sessions: {
      messages: async () => {
        throw new Error('daemon socket closed')
      },
    },
  } as unknown as Parameters<typeof lookupPersistedMessageMeta>[0]
  await expect(
    lookupPersistedMessageMeta(failingRuntime, 'hub-1', 'm-live'),
  ).rejects.toThrow(
    /Failed to read persisted message metadata.*daemon socket closed/,
  )
})
