import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  ChannelBinding,
  ProjectRecord,
  RuntimeEvent,
  SessionRecord,
  VelaRuntime,
} from '@glows777/vela'
import { createReconnectableEventCatchUp } from '../src/main/event-catchup.ts'
import { createSessionOwnershipCache } from '../src/main/ownership-cache.ts'
import { normalizeWorkspacePathKey } from '../src/main/preferences.ts'
import {
  renameDesktopSession,
  setDesktopSessionArchived,
} from '../src/main/runtime-bridge.ts'
import {
  fetchDesktopTraySnapshot,
  listDesktopProjects,
  listDesktopSessions,
} from '../src/main/runtime-listing.ts'
import { runDesktopSessionCommand } from '../src/main/runtime-session-actions.ts'
import {
  evictSessionEventHistory,
  fetchActiveToolFinishes,
  fetchLastRunSummary,
  listAllSessionFailureMessages,
  observeSessionHistoryEvent,
} from '../src/main/runtime-session-history.ts'
import { createSessionStreamDispatcher } from '../src/main/runtime-stream-dispatcher.ts'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeSession(
  id: string,
  overrides: Partial<SessionRecord> = {},
): SessionRecord {
  return {
    id,
    projectId: 'proj-1',
    kind: 'work',
    name: `Session ${id}`,
    state: 'idle',
    waitingReason: null,
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-16T00:00:00.000Z',
    hasStoredEntries: false,
    leafMessageId: null,
    externalSessionId: null,
    ...overrides,
  } as SessionRecord
}

function makeProject(id = 'proj-1'): ProjectRecord {
  return {
    id,
    name: 'Project',
    cwd: '/tmp/project',
    hubSessionId: null,
    archived: false,
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-16T00:00:00.000Z',
  } as ProjectRecord
}

function makeLarkBinding(sessionId: string): ChannelBinding {
  return {
    id: `bind-${sessionId}`,
    channel: 'lark',
    kind: 'group',
    externalId: 'oc_1',
    threadId: null,
    projectId: 'proj-lark',
    sessionId,
    enabled: true,
    config: null,
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-16T00:00:00.000Z',
  } as ChannelBinding
}

function makeEvent(seq: number, sessionId: string) {
  return {
    seq,
    sessionId,
    projectId: 'proj-1',
    timestamp: new Date(Date.UTC(2026, 11, 16, 0, 0, seq % 60)).toISOString(),
  }
}

function createEventListMock(events: RuntimeEvent[]) {
  return mock(
    async ({
      sessionId,
      afterSeq = 0,
      limit = 200,
      types,
      order = 'asc',
    }: Parameters<VelaRuntime['events']['list']>[0] = {}) => {
      const typeSet = types ? new Set(types) : undefined
      const filtered = events.filter(
        (event) =>
          (sessionId === undefined || event.sessionId === sessionId) &&
          event.seq > afterSeq &&
          (!typeSet || typeSet.has(event.type)),
      )
      const ordered = order === 'desc' ? [...filtered].reverse() : filtered
      return ordered.slice(0, limit)
    },
  )
}

describe('tray-host non-blocking startup and debounce/single-flight (#943)', () => {
  test('starts immediately with idle snapshot, coalesces bursts, and cancels timers on disconnect/dispose', async () => {
    const fixture = new URL('./fixtures/tray-host.ts', import.meta.url).pathname
    const result = await Bun.$`${process.execPath} ${fixture}`.json()
    expect(result).toEqual({
      afterStartUpdates: 1,
      initialStatus: 'idle',
      initialFetchCount: 1,
      initialThroughSeq: 42,
      afterInitialResolve: { status: 'running', runningCount: 1 },
      duringDebounceFetchCount: 1,
      afterDebounceFetchCount: 2,
      rightAfterInFlight: 2,
      afterTrailingFetchCount: 3,
      afterTrailingResolve: { status: 'running', runningCount: 3 },
      larkSavedCount: 1,
      timersBeforeDisconnect: 1,
      timersAfterDisconnect: 0,
      afterDisconnectUpdate: {
        status: 'error',
        runningCount: 0,
        disconnected: true,
      },
      rt2UsedNewRuntime: true,
      afterRt2Resolve: { status: 'running', runningCount: 5 },
      publishedErrors: ['tray_refresh_failed'],
      afterRecoveryResolve: { status: 'running', runningCount: 6 },
      afterDisposeUpdate: { status: 'running', runningCount: 6 },
      timersAfterDispose: 0,
      finalFetchCount: 9,
      disposedTrays: 1,
      unrefUsed: true,
    })
  })
})

describe('event-catchup liveSeq and single-RPC probeTailSeq (#943)', () => {
  test('probes tail with one desc limit:1 RPC and exposes liveSeq only while live and current', async () => {
    const catchUp = createReconnectableEventCatchUp({ retryDelayMs: 5 })
    expect(catchUp.liveSeq()).toBeUndefined()

    const baselineGate = Promise.withResolvers<RuntimeEvent[]>()
    let live1!: (event: RuntimeEvent) => void
    const calls1: Array<Parameters<VelaRuntime['events']['list']>[0]> = []
    let current = true
    const rt1 = {
      events: {
        subscribe: (fn: (event: RuntimeEvent) => void) => {
          live1 = fn
          return () => {}
        },
        list: async (opts: Parameters<VelaRuntime['events']['list']>[0]) => {
          calls1.push(opts)
          return baselineGate.promise
        },
      },
    } as unknown as VelaRuntime

    const unsub1 = catchUp.bind(
      rt1,
      () => {},
      () => current,
    )
    expect(catchUp.liveSeq()).toBeUndefined()
    expect(calls1).toEqual([{ order: 'desc', limit: 1 }])

    baselineGate.resolve([
      {
        ...makeEvent(126_000, 's-1'),
        type: 'run_finished',
        runId: 'r-1',
        status: 'completed',
      },
    ])
    await catchUp.drain()
    expect(catchUp.liveSeq()).toBe(126_000)

    live1({
      ...makeEvent(126_001, 's-1'),
      type: 'notify',
      level: 'info',
      message: 'ok',
    })
    await catchUp.drain()
    expect(catchUp.liveSeq()).toBe(126_001)

    current = false
    expect(catchUp.liveSeq()).toBeUndefined()
    current = true
    expect(catchUp.liveSeq()).toBe(126_001)

    unsub1()
    expect(catchUp.liveSeq()).toBeUndefined()

    // Reconnect enters sync mode: liveSeq stays undefined until sync finishes.
    const syncGate = Promise.withResolvers<RuntimeEvent[]>()
    const rt2 = {
      events: {
        subscribe: () => () => {},
        list: async () => syncGate.promise,
      },
    } as unknown as VelaRuntime
    const unsub2 = catchUp.bind(
      rt2,
      () => {},
      () => true,
    )
    expect(catchUp.liveSeq()).toBeUndefined()
    syncGate.resolve([
      {
        ...makeEvent(126_002, 's-1'),
        type: 'notify',
        level: 'info',
        message: 'replayed',
      },
    ])
    await catchUp.drain()
    expect(catchUp.liveSeq()).toBe(126_002)
    unsub2()
  })
})

describe('throughSeq fast path and filtered event queries (#943)', () => {
  test('skips events.list RPCs for 100 idle/blank sessions while live and refreshes only changed sessions', async () => {
    const sessions = Array.from({ length: 100 }, (_, i) =>
      makeSession(`s-${i}`),
    )
    const events: RuntimeEvent[] = Array.from({ length: 50 }, (_, i) => ({
      ...makeEvent(i + 1, `s-${i}`),
      type: 'run_finished',
      runId: `r-${i}`,
      status: 'completed',
    }))
    const listMock = createEventListMock(events)
    let liveListener!: (event: RuntimeEvent) => void
    const rt = {
      settings: { get: async () => ({ lark: { enabled: false } }) },
      channels: { list: async () => [] },
      bindings: { list: async () => [] },
      projects: {
        list: async () => [makeProject()],
        get: async () => makeProject(),
      },
      sessions: {
        list: async () => sessions,
        get: async (id: string) => sessions.find((s) => s.id === id) ?? null,
        status: async () => ({ activeRunId: null, waitingReason: null }),
        rename: async (id: string, name: string | null) => ({
          ...sessions.find((s) => s.id === id)!,
          name: name ?? undefined,
          updatedAt: '2026-12-16T00:05:00.000Z',
        }),
        setArchived: async (id: string, archived: boolean) => ({
          ...sessions.find((s) => s.id === id)!,
          archived,
        }),
      },
      events: {
        list: listMock,
        subscribe: (fn: (event: RuntimeEvent) => void) => {
          liveListener = fn
          return () => {}
        },
      },
    } as unknown as VelaRuntime

    const catchUp = createReconnectableEventCatchUp()
    events.push({
      ...makeEvent(10_000, 'other-session'),
      type: 'notify',
      level: 'info',
      message: 'tail',
    })
    const unsub = catchUp.bind(
      rt,
      (event) => {
        observeSessionHistoryEvent(rt, event)
        if (event.type === 'session_reset') {
          evictSessionEventHistory(rt, event.sessionId)
        }
      },
      () => true,
    )
    try {
      await catchUp.drain()
      expect(catchUp.liveSeq()).toBe(10_000)
      listMock.mockClear()

      // First live hydration scans each of the 100 sessions once.
      const initial = await listDesktopSessions(
        rt,
        'local',
        undefined,
        [],
        catchUp.liveSeq(),
      )
      expect(initial).toHaveLength(100)
      expect(listMock).toHaveBeenCalledTimes(100)
      listMock.mockClear()

      // Second listing + tray snapshot hit cache with 0 RPCs (including 50 blank sessions).
      await listDesktopSessions(rt, 'local', undefined, [], catchUp.liveSeq())
      await fetchDesktopTraySnapshot(rt, [], catchUp.liveSeq())
      expect(listMock).toHaveBeenCalledTimes(0)

      // Archiving without changing updatedAt reuses cached summary via throughSeq.
      await setDesktopSessionArchived(
        rt,
        { sessionId: 's-1', archived: true },
        catchUp.liveSeq(),
      )
      expect(listMock).toHaveBeenCalledTimes(0)

      // Renaming with a new updatedAt refreshes only that 1 session.
      await renameDesktopSession(
        rt,
        { sessionId: 's-1', name: 'Renamed' },
        catchUp.liveSeq(),
      )
      expect(listMock).toHaveBeenCalledTimes(1)
      expect(listMock.mock.calls[0]?.[0]?.sessionId).toBe('s-1')
      listMock.mockClear()
      // Restore cached updatedAt on s-1 before checking subsequent list.
      await fetchLastRunSummary(rt, sessions[1]!, {
        throughSeq: catchUp.liveSeq(),
      })
      listMock.mockClear()

      // Emitting a live event for 1 session refreshes only that session.
      const evt: RuntimeEvent = {
        ...makeEvent(10_001, 's-75'),
        type: 'run_finished',
        runId: 'r-75',
        status: 'completed',
      }
      events.push(evt)
      liveListener(evt)
      await catchUp.drain()
      await listDesktopSessions(rt, 'local', undefined, [], catchUp.liveSeq())
      expect(listMock).toHaveBeenCalledTimes(1)
      expect(listMock.mock.calls[0]?.[0]?.sessionId).toBe('s-75')
      listMock.mockClear()

      // Non-summary event advances global watermark without refreshing idle sessions.
      const notifyEvt: RuntimeEvent = {
        ...makeEvent(10_002, 's-2'),
        type: 'notify',
        level: 'info',
        message: 'hi',
      }
      events.push(notifyEvt)
      liveListener(notifyEvt)
      await catchUp.drain()
      await listDesktopSessions(rt, 'local', undefined, [], catchUp.liveSeq())
      expect(listMock).toHaveBeenCalledTimes(0)

      // session_reset evicts only the reset session.
      const resetEvt: RuntimeEvent = {
        ...makeEvent(10_003, 's-3'),
        type: 'session_reset',
      }
      events.push(resetEvt)
      liveListener(resetEvt)
      await catchUp.drain()
      await listDesktopSessions(rt, 'local', undefined, [], catchUp.liveSeq())
      expect(listMock).toHaveBeenCalledTimes(1)
      expect(listMock.mock.calls[0]?.[0]?.sessionId).toBe('s-3')
      listMock.mockClear()

      // Unobserved throughSeq jump refreshes instead of returning stale cache.
      await fetchLastRunSummary(rt, sessions[0]!, { throughSeq: 10_050 })
      expect(listMock).toHaveBeenCalledTimes(1)
    } finally {
      unsub()
    }
  })

  test('fetchLastRunSummary filters types, steps past noisy events, reuses retryText, coalesces concurrent reads, and rolls back errors', async () => {
    const session = makeSession('s-clean')
    const events: RuntimeEvent[] = [
      { ...makeEvent(1, 's-clean'), type: 'run_started', runId: 'r1' },
      ...Array.from({ length: 15 }, (_, i) => ({
        ...makeEvent(i + 2, 's-clean'),
        type: 'tool_started' as const,
        runId: 'r1',
        toolCallId: `tc-${i}`,
        toolName: 'bash',
        input: {},
      })),
      {
        ...makeEvent(18, 's-clean'),
        type: 'message_committed',
        runId: 'r1',
        messageId: 'm1',
        message: { role: 'user', content: 'hello' },
      },
      {
        ...makeEvent(19, 's-clean'),
        type: 'run_finished',
        runId: 'r1',
        status: 'completed',
      },
      ...Array.from({ length: 12 }, (_, i) =>
        i % 2 === 0
          ? {
              ...makeEvent(20 + i, 's-clean'),
              type: 'branch_changed' as const,
              navigation: false,
            }
          : {
              ...makeEvent(20 + i, 's-clean'),
              type: 'approval_resolved' as const,
              approvalId: `a-${i}`,
              runId: 'r1',
              decision: 'approved' as const,
            },
      ),
    ]
    const listMock = createEventListMock(events)
    const rt = { events: { list: listMock } } as unknown as VelaRuntime

    // Pre-live read (throughSeq omitted) does not arm fast path; steps from limit 10 to 20.
    const summary = await fetchLastRunSummary(rt, session)
    expect(summary).toEqual({ status: 'completed' })
    expect(listMock.mock.calls.map(([o]) => [o?.order, o?.limit])).toEqual([
      ['desc', 10],
      ['desc', 20],
    ])
    for (const [opts] of listMock.mock.calls) {
      expect(opts?.types).not.toContain('tool_started')
      expect(opts?.types).not.toContain('tool_finished')
      expect(opts?.types).not.toContain('message_committed')
    }
    listMock.mockClear()

    // First live read still refreshes once because pre-live read had no throughSeq.
    await fetchLastRunSummary(rt, session, { throughSeq: 50 })
    expect(listMock).toHaveBeenCalledTimes(2)
    listMock.mockClear()

    // Concurrent identical calls coalesce onto one refresh.
    const [a, b] = await Promise.all([
      fetchLastRunSummary(rt, session),
      fetchLastRunSummary(rt, session),
    ])
    expect(a).toEqual({ status: 'completed' })
    expect(b).toEqual({ status: 'completed' })
    expect(listMock).toHaveBeenCalledTimes(2)
    listMock.mockClear()

    const [f1, f2] = await Promise.all([
      listAllSessionFailureMessages(rt, session.id, session.createdAt),
      listAllSessionFailureMessages(rt, session.id, session.createdAt),
    ])
    expect(f1).toEqual([])
    expect(f2).toEqual([])
    expect(listMock).toHaveBeenCalledTimes(1)
    expect(listMock.mock.calls[0]?.[0]?.types).toEqual([
      'run_finished',
      'session_reset',
      'branch_changed',
    ])

    // Failed summary reuses retryText when re-read without a new run_finished seq.
    const failSession = makeSession('s-fail')
    events.push(
      {
        ...makeEvent(40, 's-fail'),
        type: 'message_committed',
        runId: 'rf',
        messageId: 'mf',
        message: { role: 'user', content: 'retry me' },
      },
      {
        ...makeEvent(41, 's-fail'),
        type: 'run_finished',
        runId: 'rf',
        status: 'failed',
        error: 'boom',
      },
    )
    listMock.mockClear()
    const failed1 = await fetchLastRunSummary(rt, failSession)
    expect(failed1.failure?.retryText).toBe('retry me')
    expect(
      listMock.mock.calls.filter(([o]) =>
        o?.types?.includes('message_committed'),
      ),
    ).toHaveLength(1)
    listMock.mockClear()
    const failed2 = await fetchLastRunSummary(rt, failSession)
    expect(failed2.failure?.retryText).toBe('retry me')
    expect(
      listMock.mock.calls.filter(([o]) =>
        o?.types?.includes('message_committed'),
      ),
    ).toHaveLength(0)

    // fetchActiveToolFinishes queries tool-relevant types and excludes tool_started.
    events.push(
      { ...makeEvent(50, 's-tool'), type: 'run_started', runId: 'rt-1' },
      {
        ...makeEvent(51, 's-tool'),
        type: 'tool_finished',
        runId: 'rt-1',
        toolCallId: 'tc-ok',
        toolName: 'bash',
        isError: false,
        result: 'ok',
      },
    )
    listMock.mockClear()
    const finishes = await fetchActiveToolFinishes(
      rt,
      makeSession('s-tool'),
      'rt-1',
    )
    expect(finishes?.has('tc-ok')).toBe(true)
    expect(listMock.mock.calls[0]?.[0]?.types).not.toContain('tool_started')

    // RPC failure does not poison throughSeq cache or leave failure cursor ahead of data.
    let shouldFail = true
    const flakyRt = {
      events: {
        list: mock(async () => {
          if (shouldFail) throw new Error('temporary error')
          return [
            {
              ...makeEvent(1, 's-flaky'),
              type: 'run_finished',
              runId: 'r-ok',
              status: 'completed',
            },
          ] as RuntimeEvent[]
        }),
      },
    } as unknown as VelaRuntime
    const flakySession = makeSession('s-flaky')
    expect(
      await fetchLastRunSummary(flakyRt, flakySession, { throughSeq: 10 }),
    ).toEqual({})
    shouldFail = false
    expect(
      await fetchLastRunSummary(flakyRt, flakySession, { throughSeq: 10 }),
    ).toEqual({ status: 'completed' })

    // Page-2 failure in listAllSessionFailureMessages rolls back firstSeq/afterSeq with data.
    const pagedEvents: RuntimeEvent[] = Array.from({ length: 201 }, (_, i) => ({
      ...makeEvent(i + 1, 's-paged'),
      type: 'run_finished',
      runId: `rp-${i + 1}`,
      status: 'failed',
      error: `err-${i + 1}`,
    }))
    const pagedList = createEventListMock(pagedEvents)
    let failPage2 = true
    const pagedRt = {
      events: {
        list: mock(
          async (opts: Parameters<VelaRuntime['events']['list']>[0]) => {
            if (failPage2 && opts?.afterSeq === 200)
              throw new Error('page 2 failed')
            return pagedList(opts)
          },
        ),
      },
    } as unknown as VelaRuntime
    const pagedSession = makeSession('s-paged')
    expect(
      await listAllSessionFailureMessages(
        pagedRt,
        pagedSession.id,
        pagedSession.createdAt,
      ),
    ).toEqual([])
    failPage2 = false
    expect(
      await listAllSessionFailureMessages(
        pagedRt,
        pagedSession.id,
        pagedSession.createdAt,
      ),
    ).toHaveLength(201)
  })

  test('runDesktopSessionCommand reads baselineSeq with a single desc limit:1 RPC', async () => {
    const events: RuntimeEvent[] = [
      {
        ...makeEvent(50, 's-cmd'),
        type: 'notify',
        level: 'info',
        message: 'old',
      },
      {
        ...makeEvent(99, 's-cmd'),
        type: 'notify',
        level: 'info',
        message: 'prev',
      },
    ]
    const listMock = createEventListMock(events)
    const rt = {
      sessions: {
        get: async () => makeSession('s-cmd'),
        runCommand: async () => {
          events.push({
            ...makeEvent(100, 's-cmd'),
            type: 'notify',
            level: 'info',
            message: 'fresh notice',
          })
          return { handled: true }
        },
      },
      bindings: { list: async () => [] },
      projects: { get: async () => makeProject() },
      events: {
        list: listMock,
        subscribe: () => () => {},
      },
    } as unknown as VelaRuntime

    const res = await runDesktopSessionCommand(rt, 's-cmd', '/status')
    expect(res).toEqual({ handled: true, notices: ['fresh notice'] })
    expect(listMock.mock.calls[0]?.[0]).toEqual({
      sessionId: 's-cmd',
      order: 'desc',
      limit: 1,
    })
    expect(listMock.mock.calls[1]?.[0]).toEqual({
      sessionId: 's-cmd',
      afterSeq: 99,
    })
  })
})

describe('stream ownership cache (#943)', () => {
  test('caches local/lark resolutions across 20 delta batches, deduplicates lark check, and invalidates immediately', async () => {
    let clock = 1_000
    const cache = createSessionOwnershipCache({
      ttlMs: 750,
      maxEntries: 2,
      now: () => clock,
    })
    let larkEnabled = true
    let failGet = false
    let failLark = false
    const sessionsById = new Map<string, SessionRecord>([
      ['loc-1', makeSession('loc-1')],
      ['lark-1', makeSession('lark-1', { projectId: 'proj-lark' })],
      ['loc-2', makeSession('loc-2')],
    ])
    const getSession = mock(async (id: string) => {
      if (failGet) throw new Error('rpc failed')
      return sessionsById.get(id) ?? null
    })
    const getSettings = mock(async () => {
      if (failLark) throw new Error('settings failed')
      return { lark: { enabled: larkEnabled } }
    })
    const listChannels = mock(async () => {
      if (failLark) throw new Error('channels failed')
      return []
    })
    const rt = {
      sessions: { get: getSession },
      bindings: { list: async () => [makeLarkBinding('lark-1')] },
      projects: {
        list: async () => [makeProject('proj-1'), makeProject('proj-lark')],
      },
      settings: { get: getSettings },
      channels: { list: listChannels },
    } as unknown as VelaRuntime

    const published: unknown[] = []
    const resolvers = cache.forRuntime(rt, () => ['/pinned'])
    const dispatcher = createSessionStreamDispatcher({
      isActive: () => true,
      ...resolvers,
      publish: (ev) => published.push(ev),
    })
    try {
      for (let i = 0; i < 20; i++) {
        dispatcher.enqueueDelta({
          type: 'text_delta',
          sessionId: 'loc-1',
          runId: 'r1',
          contentIndex: 0,
          delta: `x${i}`,
          seq: i + 1,
        })
        await dispatcher.settle('loc-1')
      }
      expect(getSession).toHaveBeenCalledTimes(1)
      expect(getSettings).toHaveBeenCalledTimes(0)
      expect(published).toHaveLength(20)

      getSession.mockClear()
      published.length = 0
      for (let i = 0; i < 20; i++) {
        dispatcher.enqueueDelta({
          type: 'text_delta',
          sessionId: 'lark-1',
          runId: 'r2',
          contentIndex: 0,
          delta: `y${i}`,
          seq: i + 1,
        })
        await dispatcher.settle('lark-1')
      }
      expect(getSession).toHaveBeenCalledTimes(1)
      expect(getSettings).toHaveBeenCalledTimes(1)
      expect(published).toHaveLength(20)

      // Unchanged pinnedWorkspaces preserves cache; changed pinnedWorkspaces clears it.
      getSession.mockClear()
      cache.syncPinned(['/pinned'], ['/pinned'])
      expect(await resolvers.resolveChannel('loc-1')).toBe('local')
      expect(getSession).toHaveBeenCalledTimes(0)
      cache.syncPinned(['/pinned'], ['/pinned', '/other'])
      expect(await resolvers.resolveChannel('loc-1')).toBe('local')
      expect(getSession).toHaveBeenCalledTimes(1)

      // afterRequest invalidates on saveLark / setSessionArchived / updateProject / removeProject / deleteSession.
      getSettings.mockClear()
      larkEnabled = false
      cache.afterRequest({ method: 'saveLark', input: { enabled: false } }, {})
      expect(await resolvers.isLarkAuthorized('lark-1')).toBe(false)
      expect(getSettings).toHaveBeenCalledTimes(1)

      larkEnabled = true
      cache.afterRequest({ method: 'saveLark', input: { enabled: true } }, {})
      await resolvers.resolveChannel('loc-1')
      getSession.mockClear()
      cache.afterRequest(
        {
          method: 'setSessionArchived',
          input: { sessionId: 'loc-1', archived: true },
        },
        {},
      )
      await resolvers.resolveChannel('loc-1')
      expect(getSession).toHaveBeenCalledTimes(1)

      getSession.mockClear()
      cache.afterRequest(
        { method: 'deleteSession', input: { sessionId: 'loc-1' } },
        true,
      )
      await resolvers.resolveChannel('loc-1')
      expect(getSession).toHaveBeenCalledTimes(1)

      getSession.mockClear()
      cache.afterRequest(
        { method: 'updateProject', projectId: 'proj-1', patch: {} },
        {},
      )
      await resolvers.resolveChannel('loc-1')
      expect(getSession).toHaveBeenCalledTimes(1)

      getSession.mockClear()
      cache.onRuntimeEvent({
        ...makeEvent(1, 'hub'),
        type: 'thread_updated',
        threadSessionId: 'loc-1',
        reason: 'archived',
      })
      await resolvers.resolveChannel('loc-1')
      expect(getSession).toHaveBeenCalledTimes(1)

      getSession.mockClear()
      cache.onRuntimeEvent({
        ...makeEvent(2, 'loc-1'),
        type: 'session_reset',
      })
      await resolvers.resolveChannel('loc-1')
      expect(getSession).toHaveBeenCalledTimes(1)

      // Rejected lookups are not cached.
      cache.clear()
      failGet = true
      await expect(resolvers.resolveChannel('loc-1')).rejects.toThrow(
        'rpc failed',
      )
      failGet = false
      expect(await resolvers.resolveChannel('loc-1')).toBe('local')

      failLark = true
      expect(await resolvers.isLarkAuthorized('lark-1')).toBe(false)
      failLark = false
      expect(await resolvers.isLarkAuthorized('lark-1')).toBe(true)

      // TTL expiry and LRU eviction (maxEntries = 2).
      cache.clear()
      getSession.mockClear()
      await resolvers.resolveChannel('loc-1')
      await resolvers.resolveChannel('lark-1')
      await resolvers.resolveChannel('loc-1') // touch loc-1 -> lark-1 becomes oldest
      await resolvers.resolveChannel('loc-2') // evicts lark-1
      expect(getSession).toHaveBeenCalledTimes(3)
      await resolvers.resolveChannel('loc-1')
      expect(getSession).toHaveBeenCalledTimes(3)
      await resolvers.resolveChannel('lark-1')
      expect(getSession).toHaveBeenCalledTimes(4)

      clock += 750
      await resolvers.resolveChannel('loc-2')
      expect(getSession).toHaveBeenCalledTimes(5)
    } finally {
      dispatcher.dispose()
    }

    // Invalidation while a lookup is in flight prevents writing a stale entry.
    const gate = Promise.withResolvers<SessionRecord | null>()
    let slow = true
    const rtSlow = {
      sessions: {
        get: mock(async () =>
          slow ? gate.promise : makeSession('s-race', { archived: true }),
        ),
      },
      bindings: { list: async () => [] },
      projects: { list: async () => [makeProject()] },
      settings: { get: async () => ({ lark: { enabled: false } }) },
      channels: { list: async () => [] },
    } as unknown as VelaRuntime
    const raceResolvers = cache.forRuntime(rtSlow, () => [])
    const staleRead = raceResolvers.resolveChannel('s-race')
    slow = false
    cache.invalidate('s-race')
    gate.resolve(makeSession('s-race'))
    await staleRead
    expect(await raceResolvers.resolveChannel('s-race')).toBeUndefined()
  })

  test('does not extend Lark authorization TTL past larkEnabledCache expiry on a newer session', async () => {
    let clock = 0
    let larkEnabled = true
    const cache = createSessionOwnershipCache({
      ttlMs: 750,
      maxEntries: 16,
      now: () => clock,
    })
    const getSettings = mock(async () => ({ lark: { enabled: larkEnabled } }))
    const rt = {
      sessions: {
        get: async (id: string) => makeSession(id, { projectId: 'proj-lark' }),
      },
      bindings: {
        list: async () => [
          makeLarkBinding('lark-1'),
          makeLarkBinding('lark-2'),
        ],
      },
      projects: { list: async () => [makeProject('proj-lark')] },
      settings: { get: getSettings },
      channels: { list: async () => [] },
    } as unknown as VelaRuntime
    const resolvers = cache.forRuntime(rt, () => [])

    // t=0: lark-1 populates larkEnabledCache (expires at 750).
    expect(await resolvers.isLarkAuthorized('lark-1')).toBe(true)
    expect(getSettings).toHaveBeenCalledTimes(1)

    // t=700: external CLI disables Lark without clear(); lark-2 caches channel until 1450.
    clock = 700
    larkEnabled = false
    expect(await resolvers.resolveChannel('lark-2')).toBe('lark')
    expect(await resolvers.isLarkAuthorized('lark-2')).toBe(true)
    expect(getSettings).toHaveBeenCalledTimes(1)

    // t=751: larkEnabledCache has expired; lark-2 must re-check and fail closed.
    clock = 751
    expect(await resolvers.isLarkAuthorized('lark-2')).toBe(false)
    expect(getSettings).toHaveBeenCalledTimes(2)
  })
})

describe('normalizeWorkspacePathKey TTL cache (#943)', () => {
  test('caches existing directories within TTL, expires after 5s, bounds size, and never caches missing paths or files', () => {
    const root = mkdtempSync(join(tmpdir(), 'vela-path-cache-'))
    tempDirs.push(root)
    const dirA = join(root, 'a')
    const dirB = join(root, 'b')
    mkdirSync(dirA)
    mkdirSync(dirB)
    const realA = realpathSync(dirA)
    const realB = realpathSync(dirB)

    let now = Date.now()
    const nowSpy = spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const link = join(root, 'link')
      symlinkSync(dirA, link)
      expect(normalizeWorkspacePathKey(link)).toBe(realA)

      // Repoint symlink within 5s TTL -> cache hit returns realA.
      unlinkSync(link)
      symlinkSync(dirB, link)
      now += 4_999
      expect(normalizeWorkspacePathKey(link)).toBe(realA)

      // Past 5s TTL -> refreshes to realB.
      now += 1
      expect(normalizeWorkspacePathKey(link)).toBe(realB)

      // Missing path is never cached.
      const missing = join(root, 'missing-link')
      expect(normalizeWorkspacePathKey(missing)).toBe(missing)
      symlinkSync(dirA, missing)
      expect(normalizeWorkspacePathKey(missing)).toBe(realA)

      // Regular file is never cached.
      const filePath = join(root, 'plain-file')
      writeFileSync(filePath, 'hi')
      expect(normalizeWorkspacePathKey(filePath)).toBe(filePath)
      unlinkSync(filePath)
      symlinkSync(dirA, filePath)
      expect(normalizeWorkspacePathKey(filePath)).toBe(realA)

      // Bounded at 256 entries: inserting 256 other dirs evicts `link`.
      unlinkSync(link)
      symlinkSync(dirA, link)
      for (let i = 0; i < 256; i++) {
        const sub = join(root, `d-${i}`)
        mkdirSync(sub)
        normalizeWorkspacePathKey(sub)
      }
      expect(normalizeWorkspacePathKey(link)).toBe(realA)
    } finally {
      nowSpy.mockRestore()
    }
  })
})

describe('runtime-listing RPC batching and deduplication', () => {
  test('reuses projects in listDesktopProjects, batches worktrees, skips status for idle/stopped, and shares LarkContext in tray snapshot', async () => {
    const calls: Record<string, number> = {}
    const bump = (k: string) => {
      calls[k] = (calls[k] ?? 0) + 1
    }
    const sessions: SessionRecord[] = [
      makeSession('idle-wt-1', {
        projectId: null,
        worktreeId: 'wt-1',
        state: 'idle',
      }),
      makeSession('stopped-wt-2', {
        projectId: null,
        worktreeId: 'wt-2',
        state: 'stopped',
      }),
      makeSession('running-proj', {
        projectId: 'proj-1',
        state: 'running',
      }),
      makeSession('waiting-proj', {
        projectId: 'proj-1',
        state: 'waiting_human',
      }),
      makeSession('lark-active', {
        projectId: 'proj-lark',
        state: 'running',
      }),
    ]
    const statusIds: string[] = []
    const rt = {
      settings: {
        get: async () => {
          bump('settings.get')
          return { lark: { enabled: true } }
        },
      },
      channels: {
        list: async () => {
          bump('channels.list')
          return [{ name: 'lark', enabled: true, connected: true }]
        },
        chats: async () => {
          bump('channels.chats')
          return [{ chatId: 'oc_1', name: 'Ops' }]
        },
      },
      bindings: {
        list: async () => {
          bump('bindings.list')
          return [makeLarkBinding('lark-active')]
        },
      },
      projects: {
        list: async () => {
          bump('projects.list')
          return [makeProject('proj-1'), makeProject('proj-lark')]
        },
      },
      worktrees: {
        list: async () => {
          bump('worktrees.list')
          return [
            { id: 'wt-1', workspaceCwd: '/tmp/wt-1', repoRoot: '/tmp/repo' },
            { id: 'wt-2', workspaceCwd: '/tmp/wt-2', repoRoot: '/tmp/repo' },
          ]
        },
        get: async () => {
          bump('worktrees.get')
          return undefined
        },
      },
      approvals: {
        list: async () => [],
      },
      sessions: {
        list: async () => {
          bump('sessions.list')
          return sessions
        },
        status: async (id: string) => {
          bump('sessions.status')
          statusIds.push(id)
          return { activeRunId: id.includes('running') ? 'run-1' : null }
        },
        activity: async () => [],
      },
      events: {
        list: async () => [],
      },
    } as unknown as VelaRuntime

    // 1. listDesktopProjects calls projects.list once (reuses LarkContext projectsById).
    const projects = await listDesktopProjects(rt)
    expect(projects.length).toBe(2)
    expect(calls['projects.list']).toBe(1)

    // 2. listDesktopSessions batches worktrees.list once and skips sessions.status for idle/stopped.
    for (const k of Object.keys(calls)) delete calls[k]
    statusIds.length = 0
    const local = await listDesktopSessions(rt, 'local')
    expect(local.length).toBe(4)
    expect(calls['worktrees.list']).toBe(1)
    expect(calls['worktrees.get']).toBeUndefined()
    expect(statusIds.sort()).toEqual(['running-proj', 'waiting-proj'])

    // 3. fetchDesktopTraySnapshot shares one LarkContext & settings.get across local + lark.
    for (const k of Object.keys(calls)) delete calls[k]
    const tray = await fetchDesktopTraySnapshot(rt)
    expect(tray.larkConnected).toBe(true)
    expect(calls['settings.get']).toBe(1)
    expect(calls['bindings.list']).toBe(1)
    expect(calls['projects.list']).toBe(1)
  })
})
