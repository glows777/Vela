import { expect, test } from 'bun:test'
import {
  canArchiveStandaloneSession,
  findPinnedHomeWorkspace,
  groupStandaloneSessions,
  initialProjectPanelChoices,
  isQuickChatNavCurrent,
  normalizeWorkspacePath,
  projectThreadCounts,
  resolveActiveStopSession,
  resolveProjectPanelOpen,
  resolveStandaloneTargetCwd,
  workspaceDisplayName,
} from '../src/renderer/frame/workspace-groups.ts'
import { initialSnapshot } from '../src/renderer/store-state.ts'
import type { Project, Session } from '../src/shared/bridge.ts'

function makeSession(id: string, overrides: Partial<Session> = {}): Session {
  return {
    channel: 'local',
    sessionId: id,
    chatId: null,
    chatKind: 'quick',
    projectId: null,
    task: id,
    state: 'done',
    requester: { id: 'local-user', name: 'You' },
    updatedAt: '2026-12-07T10:00:00.000Z',
    ...overrides,
  }
}

test('normalizeWorkspacePath and workspaceDisplayName trim trailing slashes cleanly', () => {
  expect(normalizeWorkspacePath('/Users/liam/code/vela///')).toBe(
    '/Users/liam/code/vela',
  )
  expect(normalizeWorkspacePath('/')).toBe('/')
  expect(workspaceDisplayName('/Users/liam/code/vela/')).toBe('vela')
  expect(workspaceDisplayName('/')).toBe('/')
})

test('groupStandaloneSessions shows added local folders, home quick chats and remote workspaces', () => {
  const home = '/Users/liam'
  const sessions: Session[] = [
    makeSession('s-home', {
      location: { environment: 'local', cwd: '/Users/liam' },
      updatedAt: '2026-12-07T09:00:00.000Z',
    }),
    makeSession('s-unlocated', {
      updatedAt: '2026-12-07T10:00:00.000Z',
    }),
    makeSession('s-alpha-old', {
      location: { environment: 'local', cwd: '/Users/liam/code/alpha' },
      updatedAt: '2026-12-07T08:00:00.000Z',
    }),
    makeSession('s-alpha-new', {
      location: { environment: 'local', cwd: '/Users/liam/code/alpha/' },
      updatedAt: '2026-12-07T11:00:00.000Z',
    }),
    makeSession('s-beta', {
      location: { environment: 'local', cwd: '/Users/liam/code/beta' },
      updatedAt: '2026-12-07T12:00:00.000Z',
    }),
    makeSession('s-docker', {
      location: { environment: 'docker', cwd: '/workspace' },
    }),
    makeSession('s-project', {
      chatId: 'proj-1',
      chatKind: 'direct',
      projectId: 'proj-1',
      location: { environment: 'local', cwd: '/Users/liam/code/alpha' },
    }),
  ]

  const grouped = groupStandaloneSessions(
    sessions,
    ['/Users/liam/code/empty-pinned', '/Users/liam/code/alpha'],
    home,
  )

  expect(grouped.workspaces.map((ws) => ws.name)).toEqual([
    'empty-pinned',
    'alpha',
    'workspace',
  ])
  expect(grouped.workspaces[0]).toMatchObject({
    cwd: '/Users/liam/code/empty-pinned',
    pinned: true,
    sessions: [],
  })
  expect(grouped.workspaces[1]?.sessions.map((s) => s.sessionId)).toEqual([
    's-alpha-new',
    's-alpha-old',
  ])
  expect(grouped.workspaces[2]).toMatchObject({
    cwd: '/workspace',
    sessions: [expect.objectContaining({ sessionId: 's-docker' })],
    pinned: false,
  })
  expect(grouped.quickChats.map((s) => s.sessionId)).toEqual([
    's-unlocated',
    's-home',
  ])
})

test('groupStandaloneSessions excludes archived standalone sessions even when selected (#945)', () => {
  const sessions: Session[] = [
    makeSession('q-active', { updatedAt: '2026-12-07T10:00:00.000Z' }),
    makeSession('q-archived', {
      archived: true,
      updatedAt: '2026-12-07T11:00:00.000Z',
    }),
    makeSession('ws-active', {
      location: { environment: 'local', cwd: '/Users/tester/code/alpha' },
      updatedAt: '2026-12-07T10:00:00.000Z',
    }),
    makeSession('ws-archived', {
      archived: true,
      location: { environment: 'local', cwd: '/Users/tester/code/alpha' },
      updatedAt: '2026-12-07T11:00:00.000Z',
    }),
  ]

  const grouped = groupStandaloneSessions(
    sessions,
    ['/Users/tester/code/alpha'],
    '/Users/tester',
    undefined,
    'q-archived',
  )
  expect(grouped.quickChats.map((s) => s.sessionId)).toEqual(['q-active'])
  expect(grouped.workspaces[0]?.sessions.map((s) => s.sessionId)).toEqual([
    'ws-active',
  ])

  expect(canArchiveStandaloneSession(makeSession('ok'))).toBe(true)
  expect(
    canArchiveStandaloneSession(makeSession('arch', { archived: true })),
  ).toBe(false)
  expect(canArchiveStandaloneSession(makeSession('hub', { isHub: true }))).toBe(
    false,
  )
  expect(
    canArchiveStandaloneSession(makeSession('thread', { projectId: 'p1' })),
  ).toBe(false)
  expect(
    canArchiveStandaloneSession(
      makeSession('lark', { channel: 'lark', chatId: 'oc_1' }),
    ),
  ).toBe(false)
})

test('resolveStandaloneTargetCwd routes Quick chat to pinned home workspace when homeDir is pinned', () => {
  const home = '/Users/liam'
  expect(
    findPinnedHomeWorkspace(['/Users/liam/code/alpha', `${home}/`], home),
  ).toBe(`${home}/`)
  expect(
    findPinnedHomeWorkspace(['/Users/liam/code/alpha'], home),
  ).toBeUndefined()

  expect(
    resolveStandaloneTargetCwd(undefined, ['/Users/liam/code/alpha'], home),
  ).toBeUndefined()
  expect(
    resolveStandaloneTargetCwd(
      undefined,
      ['/Users/liam/code/alpha', home],
      home,
    ),
  ).toBe(home)
  expect(
    resolveStandaloneTargetCwd(
      '/Users/liam/code/alpha',
      ['/Users/liam/code/alpha', home],
      home,
    ),
  ).toBe('/Users/liam/code/alpha')
  expect(
    resolveStandaloneTargetCwd(
      undefined,
      ['/Users/liam/code/alpha', home],
      home,
      true,
    ),
  ).toBeUndefined()

  const homeSession = makeSession('s-home', {
    location: { environment: 'local', cwd: home },
  })
  const groupedWithHomePinned = groupStandaloneSessions(
    [homeSession],
    [home],
    home,
  )
  expect(groupedWithHomePinned.workspaces[0]?.sessions).toEqual([homeSession])
  expect(groupedWithHomePinned.quickChats).toEqual([])
})

test('isQuickChatNavCurrent only marks Quick chat current when no workspace folder or session is open (#699, #921)', () => {
  expect(isQuickChatNavCurrent('quick', undefined)).toBe(true)
  expect(isQuickChatNavCurrent('quick', '')).toBe(true)
  expect(isQuickChatNavCurrent('quick', undefined, 's-1')).toBe(false)
  expect(isQuickChatNavCurrent('quick', '/Users/dev/code/alpha')).toBe(false)
  expect(isQuickChatNavCurrent('home', undefined)).toBe(false)
})

test('projectThreadCounts and resolveProjectPanelOpen collapse 0-thread projects by default (#920)', () => {
  const project: Project = {
    id: 'p1',
    channel: 'local',
    name: 'Alpha',
    cwd: '/Users/liam/code/alpha',
    hubSessionId: 'hub-1',
  }
  const hub = makeSession('hub-1', {
    chatKind: 'direct',
    projectId: 'p1',
    chatId: 'p1',
    isHub: true,
  })
  const active = makeSession('t1', {
    chatKind: 'direct',
    projectId: 'p1',
    chatId: 'p1',
  })
  const archived = makeSession('t2', {
    chatKind: 'direct',
    projectId: 'p1',
    chatId: 'p1',
    archived: true,
  })
  expect(
    projectThreadCounts(
      { ...initialSnapshot, sessions: { 'hub-1': hub } },
      project,
    ),
  ).toEqual({ total: 0, active: 0 })
  expect(
    projectThreadCounts(
      {
        ...initialSnapshot,
        sessions: { 'hub-1': hub, t1: active, t2: archived },
      },
      project,
    ),
  ).toEqual({ total: 2, active: 1 })
  expect(resolveProjectPanelOpen('p1', { open: true }, undefined, 0)).toBe(
    false,
  )
  expect(resolveProjectPanelOpen('p1', { open: true }, undefined, 1)).toBe(true)
  expect(resolveProjectPanelOpen('p1', { open: false }, { p1: true }, 0)).toBe(
    true,
  )
  expect(resolveProjectPanelOpen('p1', { open: true }, { p1: false }, 2)).toBe(
    false,
  )
  // A stored choice for another project never leaks onto this project.
  expect(resolveProjectPanelOpen('p2', { open: false }, { p1: false }, 1)).toBe(
    true,
  )
  expect(resolveProjectPanelOpen('p2', { open: true }, { p1: true }, 0)).toBe(
    false,
  )
})

test("resolveProjectPanelOpen keeps each project's drawer choice independent and initializes only the resumed project (#934)", () => {
  // Per-project map: reopening Alpha preserves hide, reopening EmptyProj preserves its
  // manual open, and toggling one project leaves the other untouched.
  const choices = { p1: false, p2: true }
  expect(resolveProjectPanelOpen('p1', { open: true }, choices, 2)).toBe(false)
  expect(resolveProjectPanelOpen('p2', { open: true }, choices, 0)).toBe(true)
  expect(resolveProjectPanelOpen('p3', { open: true }, choices, 0)).toBe(false)
  expect(resolveProjectPanelOpen('p3', { open: true }, choices, 3)).toBe(true)
  const updated = { ...choices, p3: true }
  expect(resolveProjectPanelOpen('p1', { open: true }, updated, 2)).toBe(false)
  expect(resolveProjectPanelOpen('p2', { open: true }, updated, 0)).toBe(true)
  expect(resolveProjectPanelOpen('p3', { open: true }, updated, 0)).toBe(true)

  expect(
    initialProjectPanelChoices({
      view: { name: 'project', projectId: 'p1' },
      panel: { open: false, sessionId: 't1' },
    }),
  ).toEqual({ p1: false })
  expect(
    initialProjectPanelChoices({
      view: { name: 'settings' },
      panel: { open: false },
    }),
  ).toEqual({})
  expect(initialProjectPanelChoices(undefined)).toEqual({})
})

test('resolveActiveStopSession prefers running/queued active session with runId and rejects cross-project ids (#912)', () => {
  const project: Project = {
    id: 'p1',
    channel: 'local',
    name: 'Alpha',
    cwd: '/Users/liam/code/alpha',
    hubSessionId: 'hub-1',
  }
  const hub = makeSession('hub-1', {
    chatKind: 'direct',
    projectId: 'p1',
    chatId: 'p1',
    isHub: true,
    state: 'queued',
    runId: 'run-hub',
  })
  const foreign = makeSession('other-1', {
    chatKind: 'direct',
    projectId: 'p2',
    chatId: 'p2',
    state: 'running',
    runId: 'run-other',
  })
  const waitingQuick = makeSession('q-wait', {
    state: 'waiting',
    waitingRunId: 'run-w',
  })
  const snapshot = {
    ...initialSnapshot,
    sessions: {
      [hub.sessionId]: hub,
      [foreign.sessionId]: foreign,
      [waitingQuick.sessionId]: waitingQuick,
    },
  }
  expect(
    resolveActiveStopSession({
      snapshot,
      viewName: 'project',
      project,
      panelOpen: true,
      panelSessionId: 'other-1',
      inspectorOpen: false,
    })?.sessionId,
  ).toBe('hub-1')
  expect(
    resolveActiveStopSession({
      snapshot,
      viewName: 'quick',
      activeStandalone: waitingQuick,
      panelOpen: false,
      inspectorOpen: false,
    }),
  ).toBeUndefined()
  expect(
    resolveActiveStopSession({
      snapshot,
      viewName: 'home',
      panelOpen: false,
      inspectorOpen: false,
    }),
  ).toBeUndefined()
})
