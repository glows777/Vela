import { afterEach, expect, spyOn, test } from 'bun:test'
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDisconnectError } from '../src/main/disconnect-error.ts'
import { loadPreferences, savePreferences } from '../src/main/preferences.ts'
import {
  formatApprovalAge,
  formatClock,
  formatShortTime,
  isKeyError,
  isSessionRunning,
  needsYou,
  shortHomePath,
  stoppableRunId,
} from '../src/renderer/format.ts'
import {
  clearLarkCursors,
  readLarkGroupHistory,
} from '../src/renderer/store-history.ts'
import {
  applyChannelEventState,
  initialSnapshot,
  reconcileFailures,
  reconcileLocalMessages,
  submitLocalFlow,
} from '../src/renderer/store-state.ts'
import {
  localRoutineInstant,
  nextOccurrence,
  routineLocalTime,
  routineTimezone,
} from '../src/shared/routine-time.ts'

const dirs: string[] = []
afterEach(() => {
  delete process.env.VELA_DESKTOP_PREFERENCES_PATH
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('desktop preferences persist edits and ignore invalid or corrupt values', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vela-prefs-'))
  dirs.push(dir)
  expect(loadPreferences(dir)).toEqual({
    stopDaemonOnQuit: false,
    theme: 'system',
    chatTextSize: 'default',
  })

  const saved = savePreferences(
    { stopDaemonOnQuit: true, theme: 'dark', chatTextSize: 'xl' },
    dir,
  )
  expect(saved).toEqual({
    stopDaemonOnQuit: true,
    theme: 'dark',
    chatTextSize: 'xl',
  })
  expect(loadPreferences(dir)).toEqual(saved)

  const hc = savePreferences({ theme: 'high-contrast', zoomLevel: 1.5 }, dir)
  expect(hc).toEqual({ ...saved, theme: 'high-contrast', zoomLevel: 1.5 })
  expect(loadPreferences(dir)).toEqual(hc)

  const resetZoom = savePreferences({ zoomLevel: 0 }, dir)
  expect(resetZoom).toEqual({ ...saved, theme: 'high-contrast' })
  expect(loadPreferences(dir)).toEqual(resetZoom)

  writeFileSync(
    join(dir, 'desktop-preferences.json'),
    JSON.stringify({
      stopDaemonOnQuit: true,
      theme: 'sepia',
      chatTextSize: '20px',
      zoomLevel: 'big',
    }),
  )
  expect(loadPreferences(dir)).toEqual({
    stopDaemonOnQuit: true,
    theme: 'system',
    chatTextSize: 'default',
  })

  writeFileSync(join(dir, 'desktop-preferences.json'), '{not-json')
  expect(loadPreferences(dir)).toEqual({
    stopDaemonOnQuit: false,
    theme: 'system',
    chatTextSize: 'default',
  })
})

test('corrupt or non-object desktop preferences are backed up safely instead of overwritten (#941)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vela-prefs-corrupt-'))
  dirs.push(dir)
  const filePath = join(dir, 'desktop-preferences.json')
  const errorSpy = spyOn(console, 'error').mockImplementation(() => {})
  try {
    // ENOENT must not create a backup or log an error.
    loadPreferences(dir)
    expect(readdirSync(dir)).toEqual([])
    expect(errorSpy).not.toHaveBeenCalled()

    // Corrupt JSON is moved to a .corrupt.* backup; subsequent windowBounds save preserves it.
    writeFileSync(filePath, '{broken-json', 'utf8')
    expect(loadPreferences(dir)).toEqual({
      stopDaemonOnQuit: false,
      theme: 'system',
      chatTextSize: 'default',
    })
    savePreferences(
      { windowBounds: { x: 10, y: 20, width: 900, height: 700 } },
      dir,
    )
    const backups = readdirSync(dir)
      .filter((name) => name.startsWith('desktop-preferences.json.corrupt.'))
      .sort()
    expect(backups).toHaveLength(1)
    expect(readFileSync(join(dir, backups[0]!), 'utf8')).toBe('{broken-json')
    expect(loadPreferences(dir).windowBounds).toEqual({
      x: 10,
      y: 20,
      width: 900,
      height: 700,
    })

    // Non-plain-object JSON values (array, null, primitive) also trigger collision-safe backups.
    for (const raw of ['[]', 'null', '"text"', '42']) {
      writeFileSync(filePath, raw, 'utf8')
      expect(loadPreferences(dir)).toEqual({
        stopDaemonOnQuit: false,
        theme: 'system',
        chatTextSize: 'default',
      })
    }
    const allBackups = readdirSync(dir).filter((name) =>
      name.startsWith('desktop-preferences.json.corrupt.'),
    )
    expect(allBackups).toHaveLength(5)
    expect(
      allBackups.map((name) => readFileSync(join(dir, name), 'utf8')).sort(),
    ).toEqual(['"text"', '42', '[]', 'null', '{broken-json'])
    expect(errorSpy.mock.calls.length).toBeGreaterThanOrEqual(5)

    // When backup cannot rename the corrupt file (read-only parent dir), savePreferences throws
    // loudly instead of overwriting it.
    if (process.getuid?.() !== 0) {
      const roDir = mkdtempSync(join(tmpdir(), 'vela-prefs-ro-'))
      dirs.push(roDir)
      const roFile = join(roDir, 'desktop-preferences.json')
      writeFileSync(roFile, '{keep-me', 'utf8')
      chmodSync(roDir, 0o500)
      try {
        expect(() => savePreferences({ theme: 'dark' }, roDir)).toThrow(
          /could not be backed up/i,
        )
        expect(readFileSync(roFile, 'utf8')).toBe('{keep-me')
      } finally {
        chmodSync(roDir, 0o700)
      }
    }
  } finally {
    errorSpy.mockRestore()
  }
})

test('routine-time resolves IANA timezones, wall clock instants, and next occurrence', () => {
  expect(routineTimezone('UTC')).toBe('UTC')
  expect(() => routineTimezone('+08:00')).toThrow()

  const utc = localRoutineInstant('2026-11-28T09:30', 'Asia/Shanghai')
  expect(utc).toBe('2026-11-28T01:30:00.000Z')
  expect(routineLocalTime(Date.parse(utc), 'Asia/Shanghai')).toBe(
    '2026-11-28 09:30',
  )

  const after = Date.parse('2026-11-28T00:00:00.000Z')
  const next = nextOccurrence({ time: '09:30' }, after, 'Asia/Shanghai')
  expect(next).toBe(Date.parse('2026-11-28T01:30:00.000Z'))
})

test('submitLocalFlow rejects disconnected preflight errors and preserves mid-flight transport uncertainty', async () => {
  let snapshot = {
    ...initialSnapshot,
    messages: {} as typeof initialSnapshot.messages,
  }
  const publish = (patch: Partial<typeof snapshot>) => {
    snapshot = { ...snapshot, ...patch }
  }
  const mergeMessages = (
    sid: string,
    incoming: (typeof initialSnapshot.messages)[string],
  ) => {
    snapshot = {
      ...snapshot,
      messages: {
        ...snapshot.messages,
        [sid]: [...(snapshot.messages[sid] ?? []), ...incoming],
      },
    }
  }

  let preflightUnknown = false
  let preflightError = ''
  const preflightOutcome = await submitLocalFlow({
    projectId: null,
    sessionId: 's-preflight',
    text: 'draft stays',
    getSnapshot: () => snapshot,
    publish,
    mergeMessages,
    onUnknown: () => {
      preflightUnknown = true
    },
    submit: async () => {
      throw new Error(
        'Background service disconnected and is reconnecting. Please try again.',
      )
    },
    report: (err) => {
      preflightError = err
    },
    formatError: (e) => (e instanceof Error ? e.message : String(e)),
  })
  expect(preflightOutcome).toBe('rejected')
  expect(preflightUnknown).toBe(false)
  expect(preflightError).toContain('reconnecting')
  expect(snapshot.messages['s-preflight']).toEqual([])

  let midflightUnknown = false
  const midflightOutcome = await submitLocalFlow({
    projectId: null,
    sessionId: 's-midflight',
    text: 'may have landed',
    getSnapshot: () => snapshot,
    publish,
    mergeMessages,
    onUnknown: () => {
      midflightUnknown = true
    },
    submit: async () => {
      throw new Error('Disconnected from Vela daemon')
    },
    report: () => {},
    formatError: (e) => (e instanceof Error ? e.message : String(e)),
  })
  expect(midflightOutcome).toBe('unknown')
  expect(midflightUnknown).toBe(true)
  expect(snapshot.messages['s-midflight']).toHaveLength(1)
  expect(snapshot.messages['s-midflight']?.[0]?.text).toBe('may have landed')
})

test('isDisconnectError distinguishes socket disconnects from bare ENOENT errors', () => {
  const enoent = Object.assign(new Error('ENOENT: missing project file'), {
    code: 'ENOENT',
  })
  expect(isDisconnectError(enoent)).toBe(false)

  for (const code of [
    'VELA_DAEMON_DISCONNECTED',
    'ECONNRESET',
    'EPIPE',
    'ECONNREFUSED',
    'ERR_IPC_CHANNEL_CLOSED',
  ]) {
    const err = Object.assign(new Error(`failed ${code}`), { code })
    expect(isDisconnectError(err)).toBe(true)
  }
  expect(isDisconnectError(new Error('Daemon runtime client is closed'))).toBe(
    true,
  )
  expect(
    isDisconnectError(new Error('Daemon client connection is closed')),
  ).toBe(true)
  expect(
    isDisconnectError(new Error('Daemon runtime client has been disposed')),
  ).toBe(true)
})

test('readLarkGroupHistory rebuilds cursor on overlapping refresh after clearLarkCursors so Load earlier continues working', async () => {
  clearLarkCursors()
  const cursorsRequested: Array<string | undefined> = []
  let shown: import('../src/shared/bridge.ts').Message[] = []
  let hasEarlier: boolean | undefined

  const makePage = (cursor?: string) => {
    cursorsRequested.push(cursor)
    if (!cursor) {
      return Promise.resolve({
        messages: [
          {
            id: 'm2',
            sessionId: 'grp-s1',
            role: 'user' as const,
            senderName: 'Alice',
            text: 'latest',
            createdAt: '2026-11-28T00:02:00.000Z',
          },
        ],
        nextCursor: 'cursor-page-2',
      })
    }
    return Promise.resolve({
      messages: [
        {
          id: 'm1',
          sessionId: 'grp-s1',
          role: 'user' as const,
          senderName: 'Alice',
          text: 'older',
          createdAt: '2026-11-28T00:01:00.000Z',
        },
      ],
      nextCursor: undefined,
    })
  }

  const project = {
    id: 'oc_reset_1',
    name: 'Lark Group',
    channel: 'lark' as const,
    sessionId: 'grp-s1',
  }

  await readLarkGroupHistory({
    project,
    shown: () => shown,
    onPage: (_sid, msgs, earlier) => {
      shown = msgs
      if (earlier !== undefined) hasEarlier = earlier
    },
    fetchMessages: ({ cursor }) => makePage(cursor),
  })
  expect(hasEarlier).toBe(true)

  clearLarkCursors()
  await readLarkGroupHistory({
    project,
    shown: () => shown,
    onPage: (_sid, msgs, earlier) => {
      shown = msgs
      if (earlier !== undefined) hasEarlier = earlier
    },
    fetchMessages: ({ cursor }) => makePage(cursor),
  })
  expect(hasEarlier).toBe(true)

  await readLarkGroupHistory({
    project,
    older: true,
    shown: () => shown,
    onPage: (_sid, msgs, earlier) => {
      shown = msgs
      if (earlier !== undefined) hasEarlier = earlier
    },
    fetchMessages: ({ cursor }) => makePage(cursor),
  })
  expect(cursorsRequested).toEqual([undefined, undefined, 'cursor-page-2'])
  expect(shown.map((m) => m.id)).toEqual(['m1', 'm2'])
  expect(hasEarlier).toBe(false)
})

test('reconcileLocalMessages preserves live commits during empty/tie reads and retires matching uncertain optimistic rows', () => {
  const liveReply = {
    id: 'm-live',
    sessionId: 's1',
    role: 'assistant' as const,
    text: 'live reply',
    createdAt: '2026-11-28T00:01:00.000Z',
  }
  expect(reconcileLocalMessages([liveReply], [], new Set(['m-live']))).toEqual([
    liveReply,
  ])

  const olderUser = {
    id: 'm-user-1',
    sessionId: 's1',
    role: 'user' as const,
    text: 'hello',
    createdAt: '2026-11-28T00:01:00.000Z',
  }
  const uncertainPending = {
    id: 'pending:cid-uncertain',
    sessionId: 's1',
    clientMessageId: 'cid-uncertain',
    role: 'user' as const,
    text: 'lost ack prompt',
    createdAt: '2026-11-28T00:01:00.000Z',
  }
  const persistedCopy = {
    id: 'm-user-2',
    sessionId: 's1',
    role: 'user' as const,
    text: 'lost ack prompt',
    createdAt: '2026-11-28T00:01:00.500Z',
  }
  const reconciled = reconcileLocalMessages(
    [uncertainPending, liveReply],
    [olderUser, persistedCopy],
    new Set(['m-live']),
  )
  expect(reconciled.map((m) => m.id)).toEqual([
    'm-user-1',
    'm-live',
    'm-user-2',
  ])
})

test('a persisted clientMessageIds batch retires every optimistic row without text matching', () => {
  const pendingOne = {
    id: 'pending:batch-1',
    sessionId: 's1',
    clientMessageId: 'batch-1',
    role: 'user' as const,
    text: 'first',
    createdAt: '2026-11-28T00:01:00.000Z',
  }
  const pendingTwo = {
    id: 'pending:batch-2',
    sessionId: 's1',
    clientMessageId: 'batch-2',
    role: 'user' as const,
    text: 'second',
    createdAt: '2026-11-28T00:01:00.100Z',
  }
  const committed = {
    id: 'm-batch',
    sessionId: 's1',
    role: 'user' as const,
    text: 'first\n\nsecond',
    clientMessageId: 'batch-1',
    clientMessageIds: ['batch-1', 'batch-2'],
    createdAt: '2026-11-28T00:01:01.000Z',
  }
  const reconciled = reconcileLocalMessages(
    [pendingOne, pendingTwo],
    [committed],
  )
  expect(reconciled).toEqual([committed])
})

test('applyChannelEventState resets local and Lark cursors cleanly and refreshes visible views', async () => {
  let snapshot: typeof initialSnapshot = {
    ...initialSnapshot,
    connections: { local: { connected: false, error: 'Daemon offline' } },
    error: 'Daemon offline',
    sessions: {
      'loc-1': {
        sessionId: 'loc-1',
        projectId: 'proj-1',
        channel: 'local',
        name: 'Local',
        running: false,
        isHub: false,
        topic: false,
        createdAt: '2026-11-28T00:00:00.000Z',
        updatedAt: '2026-11-28T00:00:00.000Z',
      },
    },
  }
  const publish = (change: Partial<typeof snapshot>) => {
    snapshot = { ...snapshot, ...change }
  }
  let invalidated = 0
  let clearedCursors = 0
  let refreshed = 0
  const loadedLocal: string[] = []
  const loadedTopics: string[] = []
  const loadedGroups: string[] = []

  const common = {
    getSnapshot: () => snapshot,
    publish,
    invalidateAllLocalHistory: () => {
      invalidated += 1
    },
    clearLarkCursors: () => {
      clearedCursors += 1
    },
    refresh: async () => {
      refreshed += 1
    },
    loadLocal: async (place: string, sessionId: string) => {
      loadedLocal.push(`${place}:${sessionId}`)
    },
    loadGroupPage: async (project: { id: string }) => {
      loadedGroups.push(project.id)
      return undefined
    },
    loadTopicMessages: async (sessionId: string) => {
      loadedTopics.push(sessionId)
      return undefined
    },
    fetchLarkSessions: async () => [],
    mergeSessions: () => {},
    pageError: () => () => {},
    isCurrentGroup: () => true,
    isCurrentTopic: () => true,
  }

  applyChannelEventState({
    ...common,
    channel: 'local',
    value: { type: 'channel_status', connected: true, reset: true },
    visibleLocal: { place: 'session:loc-1', sessionId: 'loc-1' },
  })
  await new Promise((r) => setTimeout(r, 10))
  expect(snapshot.connections.local).toEqual({ connected: true })
  expect(snapshot.error).toBe('')
  expect(invalidated).toBe(1)
  expect(clearedCursors).toBe(1)
  expect(refreshed).toBe(1)
  expect(loadedLocal).toEqual(['session:loc-1:loc-1'])

  applyChannelEventState({
    ...common,
    channel: 'lark',
    value: {
      type: 'channel_history_changed',
      chatId: 'oc_1',
      sessionId: 'topic-1',
    },
    visibleTopic: {
      projectId: 'oc_1',
      session: {
        sessionId: 'topic-1',
        projectId: 'oc_1',
        channel: 'lark',
        name: 'Topic 1',
        running: false,
        isHub: false,
        topic: true,
        createdAt: '2026-11-28T00:00:00.000Z',
        updatedAt: '2026-11-28T00:00:00.000Z',
      },
      report: () => {},
    },
  })
  expect(loadedTopics).toEqual(['topic-1'])
})

test('Round 2 regressions: reconcileLocalMessages drops stale branch tail and readLarkGroupHistory preserves exhausted hasEarlier', async () => {
  clearLarkCursors()
  const rootMsg = {
    id: 'm-root',
    sessionId: 's-branch',
    role: 'user' as const,
    text: 'root',
    createdAt: '2026-11-28T00:00:00.000Z',
  }
  const abandonedBranchMsg = {
    id: 'm-old-branch',
    sessionId: 's-branch',
    role: 'assistant' as const,
    text: 'abandoned future reply',
    createdAt: '2026-11-28T00:02:00.000Z',
  }
  expect(
    reconcileLocalMessages([rootMsg, abandonedBranchMsg], [rootMsg]),
  ).toEqual([rootMsg])

  const project = {
    id: 'oc_exhausted',
    channel: 'lark' as const,
    name: 'Exhausted Group',
    sessionId: 'lark-exhausted',
    canCreateTopics: true,
    isOwner: true,
  }
  const pageMsg = {
    id: 'm-last-1',
    sessionId: 'lark-exhausted',
    role: 'assistant' as const,
    text: 'only page',
    createdAt: '2026-11-28T00:01:00.000Z',
  }
  let shown: (typeof pageMsg)[] = []
  let hasEarlier: boolean | undefined = true
  await readLarkGroupHistory({
    project,
    shown: () => shown,
    onPage: (_sid, msgs, earlier) => {
      shown = msgs
      if (earlier !== undefined) hasEarlier = earlier
    },
    fetchMessages: async () => ({ messages: [pageMsg], nextCursor: undefined }),
  })
  expect(hasEarlier).toBe(false)

  await readLarkGroupHistory({
    project,
    shown: () => shown,
    onPage: (_sid, msgs, earlier) => {
      shown = msgs
      if (earlier !== undefined) hasEarlier = earlier
    },
    fetchMessages: async () => ({ messages: [pageMsg], nextCursor: 'c-1' }),
  })
  expect(hasEarlier).toBe(false)
})

test('format helpers shorten home paths, format compact timestamps, and classify key errors', () => {
  expect(shortHomePath('/Users/alice/code/vela', '/Users/alice')).toBe(
    '~/code/vela',
  )
  expect(shortHomePath('/Users/Shared/code/vela', '/Users/alice')).toBe(
    '/Users/Shared/code/vela',
  )
  expect(shortHomePath('/Users/bob/code/vela', '/Users/alice')).toBe(
    '/Users/bob/code/vela',
  )
  expect(shortHomePath('/Users/alice/code/vela')).toBe('/Users/alice/code/vela')
  expect(shortHomePath('/home/alice/code/vela', '/home/alice')).toBe(
    '~/code/vela',
  )
  expect(shortHomePath('/var/folders/tmp/vela', '/Users/alice')).toBe(
    '/var/folders/tmp/vela',
  )

  const now = new Date(2026, 10, 29, 15, 0, 0).getTime()
  const sameDay = new Date(2026, 10, 29, 9, 5, 0).toISOString()
  const earlierDay = new Date(2026, 10, 20, 9, 5, 0).toISOString()
  expect(formatClock(sameDay)).toBe('09:05')
  expect(formatShortTime(sameDay, now)).toBe('09:05')
  expect(formatShortTime(earlierDay, now)).toBe('Nov 20')
  expect(formatShortTime('not-a-date', now)).toBe('')

  expect(isKeyError('invalid api key')).toBe(true)
  expect(isKeyError('HTTP 401 Unauthorized')).toBe(true)
  expect(
    isKeyError('HTTP 403 subscription_sharing_user_not_eligible', 'provider'),
  ).toBe(false)
  expect(isKeyError('HTTP 403 Forbidden')).toBe(false)
  expect(isKeyError('Provider rejected token', 'auth')).toBe(true)
  expect(isKeyError('Request timed out', 'failed')).toBe(false)
  expect(isKeyError('Request timed out')).toBe(false)

  // Reconnect reconciliation clears superseded live failures and unhides old replyId.
  const reconciled = reconcileFailures(
    [
      {
        channel: 'local',
        sessionId: 's1',
        chatId: 'p1',
        chatKind: 'direct',
        projectId: 'p1',
        task: 'Task',
        state: 'stopped',
        requester: { id: 'local-user', name: 'You' },
        updatedAt: '2026-11-29T08:05:00.000Z',
        lastFailure: {
          runId: 'run-b',
          message: 'error B',
          replyId: 'failed-run-b',
          retryText: 'prompt B',
        },
      },
    ],
    {
      s1: {
        runId: 'run-a',
        message: 'error A',
        replyId: 'failed-run-a',
      },
    },
    { 'failed-run-a': true },
  )
  expect(reconciled).toEqual({ failures: {}, hidden: {} })
})

test('needsYou includes Lark group root sessions waiting for input and skips archived sessions', () => {
  const snapshot = {
    ...initialSnapshot,
    sessions: {
      'lark-root': {
        channel: 'lark' as const,
        sessionId: 'lark-root',
        chatId: 'oc_1',
        chatKind: 'group' as const,
        projectId: 'oc_1',
        task: 'Group main check',
        state: 'waiting' as const,
        requester: { id: 'u1', name: 'Alice' },
        updatedAt: '2026-12-07T10:00:00.000Z',
        isRoot: true,
      },
      'lark-archived': {
        channel: 'lark' as const,
        sessionId: 'lark-archived',
        chatId: 'oc_1',
        chatKind: 'topic' as const,
        projectId: 'oc_1',
        task: 'Archived topic',
        state: 'waiting' as const,
        archived: true,
        requester: { id: 'u1', name: 'Alice' },
        updatedAt: '2026-12-07T11:00:00.000Z',
      },
    },
  }
  expect(needsYou(snapshot).map((s) => s.sessionId)).toEqual(['lark-root'])
})

test('applyChannelEventState reloads every visible local session after channel_status reset', async () => {
  const loaded: Array<{ place: string; sessionId: string }> = []
  let snap = {
    ...initialSnapshot,
    sessions: {
      hub: {
        channel: 'local' as const,
        sessionId: 'hub',
        chatId: 'proj-1',
        chatKind: 'direct' as const,
        projectId: 'proj-1',
        task: 'Main',
        state: 'done' as const,
        requester: { id: 'local-user', name: 'You' },
        updatedAt: '2026-12-07T10:00:00.000Z',
      },
      thread: {
        channel: 'local' as const,
        sessionId: 'thread',
        chatId: 'proj-1',
        chatKind: 'direct' as const,
        projectId: 'proj-1',
        task: 'Thread 1',
        state: 'done' as const,
        requester: { id: 'local-user', name: 'You' },
        updatedAt: '2026-12-07T10:01:00.000Z',
      },
    },
  }

  applyChannelEventState({
    channel: 'local',
    value: { type: 'channel_status', connected: true, reset: true },
    getSnapshot: () => snap,
    publish: (patch) => {
      snap = { ...snap, ...patch }
    },
    invalidateAllLocalHistory: () => {},
    clearLarkCursors: () => {},
    refresh: async () => {},
    visibleLocal: [
      { place: 'project:proj-1', sessionId: 'hub' },
      { place: 'project:proj-1', sessionId: 'thread' },
      { place: 'project:proj-1', sessionId: 'missing' },
    ],
    loadLocal: async (place, sessionId) => {
      loaded.push({ place, sessionId })
    },
    loadGroupPage: async () => undefined,
    loadTopicMessages: async () => undefined,
    fetchLarkSessions: async () => [],
    mergeSessions: () => {},
    pageError: () => () => {},
    isCurrentGroup: () => false,
    isCurrentTopic: () => false,
  })

  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(loaded).toEqual([
    { place: 'project:proj-1', sessionId: 'hub' },
    { place: 'project:proj-1', sessionId: 'thread' },
  ])
})

test('formatApprovalAge renders clock, Yesterday, and relative days for stale requests (#912)', () => {
  const now = new Date(2026, 11, 12, 15, 0, 0).getTime()
  const today = new Date(2026, 11, 12, 11, 34, 0).toISOString()
  const yesterday = new Date(2026, 11, 11, 9, 0, 0).toISOString()
  const fiveDaysAgo = new Date(2026, 11, 7, 10, 0, 0).toISOString()
  expect(formatApprovalAge(today, now)).toBe(formatClock(today))
  expect(formatApprovalAge(yesterday, now)).toBe('Yesterday')
  expect(formatApprovalAge(fiveDaysAgo, now)).toBe('Dec 7 · 5d ago')
  expect(formatApprovalAge('not-a-date', now)).toBe('')
})

test('isSessionRunning and stoppableRunId cover running, queued, and waiting runs (#912)', () => {
  expect(isSessionRunning({ state: 'running' })).toBe(true)
  expect(isSessionRunning({ state: 'queued' })).toBe(true)
  expect(isSessionRunning({ state: 'waiting' })).toBe(false)
  expect(stoppableRunId({ state: 'running', runId: 'r1' })).toBe('r1')
  expect(stoppableRunId({ state: 'queued', runId: 'rq' })).toBe('rq')
  expect(stoppableRunId({ state: 'queued' })).toBeUndefined()
  expect(stoppableRunId({ state: 'waiting', waitingRunId: 'rw' })).toBe('rw')
  expect(stoppableRunId({ state: 'done', runId: 'stale' })).toBeUndefined()
})
