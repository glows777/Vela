import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from '@glows777/vela'
import { createFauxModel, fauxText } from '@glows777/vela/testing'
import {
  ensureLocalProjectHub,
  openLocalDesktopProject,
  setDesktopSessionArchived,
  submitDesktopMessage,
} from '../src/main/runtime-bridge.ts'
import { mapThreadUpdatedEvent } from '../src/main/runtime-events.ts'
import { listDesktopSessions } from '../src/main/runtime-listing.ts'
import { handleBranchRequest } from '../src/main/session-branching.ts'
import { groupThreads, recentSessions } from '../src/renderer/format.ts'
import { shouldShowSessionStatusChip } from '../src/renderer/session/progress.ts'
import { initialSnapshot } from '../src/renderer/store-state.ts'
import type { Session } from '../src/shared/bridge.ts'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeThread(
  overrides: Partial<Session> & { sessionId: string },
): Session {
  return {
    channel: 'local',
    chatId: 'proj-1',
    chatKind: 'direct',
    projectId: 'proj-1',
    task: 'Thread',
    state: 'done',
    requester: { id: 'local-user', name: 'You' },
    updatedAt: '2026-12-07T00:00:00.000Z',
    ...overrides,
  }
}

test('blank local Threads stay out of review until they have a conversation', () => {
  const empty = makeThread({ sessionId: 'blank', blank: true })
  const finished = makeThread({ sessionId: 'finished', blank: false })
  expect(groupThreads([empty, finished]).activeGroups).toEqual([
    { label: 'Ready for review', sessions: [finished] },
    { label: 'Not started', sessions: [empty] },
  ])
})

test('groupThreads orders active groups Waiting -> Working -> Ready and separates resolved', () => {
  const threads: Session[] = [
    makeThread({
      sessionId: 'done-1',
      task: 'Reviewed work',
      state: 'done',
      updatedAt: '2026-12-07T00:01:00.000Z',
    }),
    makeThread({
      sessionId: 'run-1',
      task: 'Active work',
      state: 'running',
      updatedAt: '2026-12-07T00:02:00.000Z',
    }),
    makeThread({
      sessionId: 'wait-1',
      task: 'Blocked approval',
      state: 'waiting',
      waitingReason: 'Approve write?',
      updatedAt: '2026-12-07T00:03:00.000Z',
    }),
    makeThread({
      sessionId: 'arch-1',
      task: 'Old resolved',
      state: 'done',
      archived: true,
      updatedAt: '2026-12-07T00:04:00.000Z',
    }),
  ]

  const grouped = groupThreads(threads)
  expect(grouped.activeCount).toBe(3)
  expect(grouped.activeGroups.map((group) => group.label)).toEqual([
    'Waiting on you',
    'Working',
    'Ready for review',
  ])
  expect(
    grouped.activeGroups.map((group) => group.sessions[0]?.sessionId),
  ).toEqual(['wait-1', 'run-1', 'done-1'])
  expect(grouped.resolved.map((session) => session.sessionId)).toEqual([
    'arch-1',
  ])
})

test('openLocalDesktopProject creates a hub by default and ensureLocalProjectHub upgrades legacy hubless projects', async () => {
  const dir = tempDir('vela-threads-drawer-')
  const projDir = tempDir('vela-threads-proj-')
  const legacyDir = tempDir('vela-threads-legacy-')
  const rt = await createRuntime({
    agentDir: dir,
    defaultModel: createFauxModel(),
  })
  cleanups.push(() => rt.dispose())
  await rt.ready()

  const fresh = await openLocalDesktopProject(rt, { cwd: projDir })
  expect(fresh.hubSessionId).toBeDefined()
  const hubSession = await rt.sessions.get(fresh.hubSessionId!)
  expect(hubSession?.kind).toBe('hub')

  const legacy = await rt.projects.create({
    name: 'Legacy',
    cwd: legacyDir,
    defaultModel: 'openai/gpt-5',
    defaultThinkingLevel: 'high',
  })
  const staleHubId = legacy.hubSessionId!
  await rt.sessions.delete(staleHubId)
  expect(await rt.sessions.get(staleHubId)).toBeUndefined()

  const upgraded = await ensureLocalProjectHub(rt, { projectId: legacy.id })
  expect(upgraded).toMatchObject({
    hubSessionId: staleHubId,
    defaultModel: 'openai/gpt-5',
    defaultThinkingLevel: 'high',
  })
  const upgradedHub = await rt.sessions.get(upgraded!.hubSessionId!)
  expect(upgradedHub?.kind).toBe('hub')

  const optedOutDir = tempDir('vela-threads-optout-')
  const optedOut = await rt.projects.create({
    name: 'OptOut',
    cwd: optedOutDir,
    hubSessionId: false,
  })
  expect(optedOut.hubSessionId).toBeNull()
  const unchanged = await ensureLocalProjectHub(rt, { projectId: optedOut.id })
  expect(unchanged?.hubSessionId).toBeUndefined()
})

test('setDesktopSessionArchived resolves and reopens child threads while protecting Main session hub', async () => {
  const dir = tempDir('vela-threads-archive-')
  const projDir = tempDir('vela-threads-archive-proj-')
  const rt = await createRuntime({
    agentDir: dir,
    defaultModel: createFauxModel(),
  })
  cleanups.push(() => rt.dispose())
  await rt.ready()

  const proj = await openLocalDesktopProject(rt, { cwd: projDir })
  const thread = await rt.sessions.create({
    projectId: proj.id,
    kind: 'work',
    name: 'Child thread',
  })

  await expect(
    setDesktopSessionArchived(rt, {
      sessionId: proj.hubSessionId!,
      archived: true,
    }),
  ).rejects.toThrow(/Cannot archive a project Main session/i)

  const resolved = await setDesktopSessionArchived(rt, {
    sessionId: thread.id,
    archived: true,
  })
  expect(resolved?.archived).toBe(true)

  const reopened = await setDesktopSessionArchived(rt, {
    sessionId: thread.id,
    archived: false,
  })
  expect(reopened?.archived).toBeUndefined()
})

test('resolving an edit restores the original thread history through the Desktop bridge', async () => {
  const dir = tempDir('vela-threads-edit-')
  const rt = createRuntime({
    agentDir: dir,
    mcp: false,
    defaultModel: createFauxModel({ responses: [fauxText('Original reply')] }),
  })
  cleanups.push(() => rt.dispose())
  await rt.ready()
  const project = await openLocalDesktopProject(rt, { cwd: dir })
  const { id: sessionId } = await rt.sessions.create({
    projectId: project.id,
    kind: 'work',
  })
  await rt.prompt(sessionId, { text: 'Original question' })
  await rt.waitForIdle(sessionId)
  const original = await rt.sessions.branchInfo(sessionId)
  const question = original.entries.find(
    (entry) => entry.text === 'Original question',
  )!
  const oldLeaf = original.leafId!

  await handleBranchRequest(rt, {
    method: 'branchAction',
    sessionId,
    action: {
      kind: 'navigate',
      entryId: question.id,
      exact: false,
      expectedLeafId: oldLeaf,
    },
  })
  const editedLeaf = (await rt.sessions.branchInfo(sessionId)).leafId
  expect(editedLeaf).not.toBe(oldLeaf)
  await handleBranchRequest(rt, {
    method: 'branchAction',
    sessionId,
    action: {
      kind: 'navigate',
      entryId: oldLeaf,
      exact: true,
      expectedLeafId: editedLeaf,
    },
  })
  await setDesktopSessionArchived(rt, { sessionId, archived: true })
  await setDesktopSessionArchived(rt, { sessionId, archived: false })
  const reopened = await rt.sessions.branchInfo(sessionId)
  expect(reopened.leafId).toBe(oldLeaf)
  expect(
    reopened.entries.filter((entry) => entry.active).map((entry) => entry.text),
  ).toEqual(['Original question', 'Original reply'])
})

test('mapThreadUpdatedEvent maps live thread updates and deletions', () => {
  const session = makeThread({ sessionId: 'thread-9', task: 'Worker 9' })
  const updated = mapThreadUpdatedEvent(
    {
      seq: 42,
      type: 'thread_updated',
      projectId: 'proj-1',
      hubSessionId: 'hub-1',
      threadSessionId: 'thread-9',
      reason: 'renamed',
      timestamp: '2026-12-07T00:05:00.000Z',
    },
    'proj-1',
    session,
  )
  expect(updated).toMatchObject({
    type: 'local',
    value: {
      type: 'session',
      projectId: 'proj-1',
      sessionId: 'thread-9',
      data: session,
    },
  })

  const deleted = mapThreadUpdatedEvent(
    {
      seq: 43,
      type: 'thread_updated',
      projectId: 'proj-1',
      hubSessionId: 'hub-1',
      threadSessionId: 'thread-9',
      reason: 'deleted',
      timestamp: '2026-12-07T00:06:00.000Z',
    },
    'proj-1',
  )
  expect(deleted).toMatchObject({
    type: 'local',
    value: {
      type: 'session_deleted',
      projectId: 'proj-1',
      sessionId: 'thread-9',
      data: { sessionId: 'thread-9' },
    },
  })
})

test('recentSessions skips empty new Main sessions but keeps active unnamed Main sessions across restarts', async () => {
  const dir = tempDir('vela-hub-recent-')
  const projDir = tempDir('vela-hub-recent-proj-')
  const rt = await createRuntime({
    agentDir: dir,
    defaultModel: createFauxModel(),
  })
  cleanups.push(() => rt.dispose())
  await rt.ready()

  const proj = await openLocalDesktopProject(rt, { cwd: projDir })
  const beforeSessions = await listDesktopSessions(rt, 'local', proj.id)
  const unusedHub = beforeSessions.find(
    (s) => s.sessionId === proj.hubSessionId,
  )
  expect(unusedHub?.isHub).toBe(true)
  expect(unusedHub?.hasActivity).toBeUndefined()
  expect(
    recentSessions({
      ...initialSnapshot,
      sessions: { [unusedHub!.sessionId]: unusedHub! },
    }),
  ).toEqual([])

  const receipt = await submitDesktopMessage(rt, false, undefined, {
    method: 'submit',
    channel: 'local',
    message: {
      projectId: proj.id,
      sessionId: proj.hubSessionId,
      text: 'Hello coordinator',
    },
  })
  expect(receipt.sessionId).toBe(proj.hubSessionId)
  await rt.waitForIdle(proj.hubSessionId!)

  const afterSessions = await listDesktopSessions(rt, 'local', proj.id)
  const activeHub = afterSessions.find((s) => s.sessionId === proj.hubSessionId)
  expect(activeHub?.task).toBe('')
  expect(activeHub?.hasActivity).toBe(true)
  expect(
    recentSessions({
      ...initialSnapshot,
      sessions: { [activeHub!.sessionId]: activeHub! },
      messages: {},
    }).map((s) => s.sessionId),
  ).toEqual([proj.hubSessionId!])
})

test('shouldShowSessionStatusChip hides Done chip on unused ready-card Main session and restores it after activity (#702)', () => {
  expect(
    shouldShowSessionStatusChip({
      state: 'done',
      hasActivity: false,
      hasMessages: false,
      hasActiveFailure: false,
      hasStream: false,
      hasAfterMessages: false,
      hasEmptyState: true,
    }),
  ).toBe(false)

  expect(
    shouldShowSessionStatusChip({
      state: 'done',
      hasActivity: true,
      hasMessages: false,
      hasActiveFailure: false,
      hasStream: false,
      hasAfterMessages: false,
      hasEmptyState: true,
    }),
  ).toBe(true)

  expect(
    shouldShowSessionStatusChip({
      state: 'done',
      hasActivity: false,
      hasMessages: true,
      hasActiveFailure: false,
      hasStream: false,
      hasAfterMessages: false,
      hasEmptyState: true,
    }),
  ).toBe(true)

  expect(
    shouldShowSessionStatusChip({
      state: 'running',
      hasActivity: false,
      hasMessages: false,
      hasActiveFailure: false,
      hasStream: false,
      hasAfterMessages: false,
      hasEmptyState: true,
    }),
  ).toBe(true)
})
