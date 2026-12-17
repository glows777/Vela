import { expect, test } from 'bun:test'
import { needsYou, recentSessions } from '../src/renderer/format.ts'
import {
  initialProjectPanelChoices,
  projectThreadCounts,
  resolveActiveStopSession,
  resolveProjectPanelOpen,
} from '../src/renderer/frame/project-panel.ts'
import { initialSnapshot } from '../src/renderer/store-state.ts'
import type { Project, Session } from '../src/shared/bridge.ts'

function makeSession(id: string, overrides: Partial<Session> = {}): Session {
  return {
    channel: 'local',
    sessionId: id,
    chatId: null,
    chatKind: 'direct',
    projectId: null,
    task: id,
    state: 'done',
    requester: { id: 'owner', name: 'You' },
    updatedAt: '2026-12-09T00:00:00Z',
    ...overrides,
  }
}

test('projectThreadCounts and resolveProjectPanelOpen collapse 0-thread projects by default (#920)', () => {
  const localProject: Project = {
    channel: 'local',
    id: 'proj-empty',
    name: 'Empty',
    cwd: '/fixture/empty',
    hubSessionId: 'hub-1',
  }
  const withThreads: Project = {
    channel: 'local',
    id: 'proj-busy',
    name: 'Busy',
    cwd: '/fixture/busy',
    hubSessionId: 'hub-2',
  }
  const snap = {
    ...initialSnapshot,
    projects: [localProject, withThreads],
    sessions: {
      'hub-1': makeSession('hub-1', {
        projectId: 'proj-empty',
        isHub: true,
      }),
      'hub-2': makeSession('hub-2', {
        projectId: 'proj-busy',
        isHub: true,
      }),
      'thread-1': makeSession('thread-1', {
        projectId: 'proj-busy',
      }),
      'thread-archived': makeSession('thread-archived', {
        projectId: 'proj-busy',
        archived: true,
      }),
    },
  }

  expect(projectThreadCounts(snap, localProject)).toEqual({
    total: 0,
    active: 0,
  })
  expect(projectThreadCounts(snap, withThreads)).toEqual({
    total: 2,
    active: 1,
  })

  expect(resolveProjectPanelOpen('proj-empty', { open: true }, {}, 0)).toBe(
    false,
  )
  expect(
    resolveProjectPanelOpen(
      'proj-empty',
      { open: true, sessionId: 'thread-new' },
      {},
      0,
    ),
  ).toBe(true)
  expect(
    resolveProjectPanelOpen(
      'proj-empty',
      { open: true },
      { 'proj-empty': true },
      0,
    ),
  ).toBe(true)
  expect(resolveProjectPanelOpen('proj-busy', { open: true }, {}, 2)).toBe(true)
  expect(
    resolveProjectPanelOpen(
      'proj-busy',
      { open: true },
      { 'proj-busy': false },
      2,
    ),
  ).toBe(false)
  expect(
    resolveProjectPanelOpen('proj-busy', { open: true }, {}, 2, true),
  ).toBe(false)
})

test("resolveProjectPanelOpen keeps each project's drawer choice independent and initializes only the resumed project (#934)", () => {
  expect(
    resolveProjectPanelOpen(
      'proj-a',
      { open: false },
      { 'proj-a': false, 'proj-b': true },
      2,
    ),
  ).toBe(false)
  expect(
    resolveProjectPanelOpen(
      'proj-b',
      { open: false },
      { 'proj-a': false, 'proj-b': true },
      0,
    ),
  ).toBe(true)
  expect(
    initialProjectPanelChoices({
      view: { name: 'project', projectId: 'proj-a' },
      panel: { open: false },
    }),
  ).toEqual({ 'proj-a': false })
  expect(
    initialProjectPanelChoices({
      view: { name: 'home' },
      panel: { open: false },
    }),
  ).toEqual({})
  expect(initialProjectPanelChoices(undefined)).toEqual({})
})

test('resolveActiveStopSession prefers running/queued active session with runId and rejects cross-project ids (#912)', () => {
  const project: Project = {
    channel: 'local',
    id: 'proj-1',
    name: 'Alpha',
    cwd: '/fixture/alpha',
    hubSessionId: 'hub-1',
  }
  const hubRunning = makeSession('hub-1', {
    projectId: 'proj-1',
    isHub: true,
    state: 'running',
    runId: 'run-hub',
  })
  const threadQueued = makeSession('thread-1', {
    projectId: 'proj-1',
    state: 'queued',
    runId: 'run-thread',
  })
  const otherProjectThread = makeSession('thread-other', {
    projectId: 'proj-2',
    state: 'running',
    runId: 'run-other',
  })
  const snap = {
    ...initialSnapshot,
    projects: [project],
    sessions: {
      'hub-1': hubRunning,
      'thread-1': threadQueued,
      'thread-other': otherProjectThread,
    },
  }

  expect(
    resolveActiveStopSession({
      snapshot: snap,
      project,
      panelOpen: true,
      panelSessionId: 'thread-1',
      inspectorOpen: false,
    })?.sessionId,
  ).toBe('thread-1')

  expect(
    resolveActiveStopSession({
      snapshot: snap,
      project,
      panelOpen: true,
      panelSessionId: 'thread-other',
      inspectorOpen: false,
    })?.sessionId,
  ).toBe('hub-1')

  expect(
    resolveActiveStopSession({
      snapshot: snap,
      project,
      panelOpen: false,
      panelSessionId: 'thread-1',
      inspectorOpen: false,
    })?.sessionId,
  ).toBe('hub-1')
})

test('needsYou and recentSessions exclude standalone quick sessions to prevent ghost badges', () => {
  const project: Project = {
    channel: 'local',
    id: 'proj-1',
    name: 'Alpha',
    cwd: '/fixture/alpha',
    hubSessionId: 'hub-1',
  }
  const snap = {
    ...initialSnapshot,
    projects: [project],
    sessions: {
      'quick-waiting': makeSession('quick-waiting', {
        chatKind: 'quick',
        projectId: null,
        state: 'waiting',
      }),
      'standalone-waiting': makeSession('standalone-waiting', {
        chatKind: 'direct',
        projectId: null,
        state: 'waiting',
      }),
      'standalone-recent': makeSession('standalone-recent', {
        chatKind: 'quick',
        projectId: null,
        state: 'done',
        hasActivity: true,
      }),
      'proj-waiting': makeSession('proj-waiting', {
        chatKind: 'direct',
        projectId: 'proj-1',
        state: 'waiting',
      }),
      'proj-recent': makeSession('proj-recent', {
        chatKind: 'direct',
        projectId: 'proj-1',
        state: 'done',
        hasActivity: true,
      }),
    },
  }

  expect(needsYou(snap).map((s) => s.sessionId)).toEqual(['proj-waiting'])
  expect(recentSessions(snap).map((s) => s.sessionId)).toEqual(['proj-recent'])
})
