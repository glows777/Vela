import { expect, test } from 'bun:test'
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
  DesktopRunSummaryTracker,
  fetchDesktopMessages,
  fetchLastRunSummary,
  type LastRunSummary,
  toDesktopMessage,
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

  // Mid-run attach sees a late steering commit without seeing `run_started`: must force replay.
  tracker.onEvent({
    ...baseEvent(6, 'sess-3'),
    type: 'message_committed',
    runId: 'run-mid',
    messageId: 'm-steer',
    message: { role: 'user', content: 'only the staging folder' },
  })
  tracker.onEvent({
    ...baseEvent(7, 'sess-3'),
    type: 'run_finished',
    runId: 'run-mid',
    status: 'failed',
    error: 'boom',
  })
  expect(tracker.cache.has('sess-3')).toBe(false)
})

test('fetchLastRunSummary omits retryText for image or synthetic inputs and guards slow history reads against live failures', async () => {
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
    new Map<string, LastRunSummary>(),
    'sess-img',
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
    new Map<string, LastRunSummary>(),
    'sess-rot',
    { active: false },
  )
  expect(rotSummary.failure?.retryText).toBeUndefined()

  // Generation guard prevents stale history read from overwriting live failure cache.
  const tracker = new DesktopRunSummaryTracker()
  let releaseRead!: () => void
  const slowRuntime = {
    events: {
      list: () =>
        new Promise<RuntimeEvent[]>((resolve) => {
          releaseRead = () =>
            resolve([
              {
                ...baseEvent(1, 'sess-race'),
                type: 'run_started',
                runId: 'r0',
              },
              {
                ...baseEvent(2, 'sess-race'),
                type: 'run_finished',
                runId: 'r0',
                status: 'done',
              },
            ])
        }),
    },
  } as unknown as VelaRuntime
  const pendingRead = fetchLastRunSummary(
    slowRuntime,
    tracker.cache,
    'sess-race',
    { active: false, generations: tracker.generations },
  )
  tracker.onEvent({
    ...baseEvent(3, 'sess-race'),
    type: 'run_started',
    runId: 'r1',
  })
  tracker.onEvent({
    ...baseEvent(4, 'sess-race'),
    type: 'message_committed',
    runId: 'r1',
    messageId: 'm-r1',
    message: { role: 'user', content: 'live prompt' },
  })
  tracker.onEvent({
    ...baseEvent(5, 'sess-race'),
    type: 'run_finished',
    runId: 'r1',
    status: 'failed',
    error: 'live boom',
  })
  releaseRead()
  const readResult = await pendingRead
  expect(tracker.cache.get('sess-race')?.status).toBe('failed')
  expect(readResult.status).toBe('failed')
  expect(readResult.failure?.retryText).toBe('live prompt')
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
