import { expect, test } from 'bun:test'
import {
  attachmentDrafts,
  composerDraft,
  discardComposerDraft,
  hasTransientDrafts,
  seedComposerDraft,
} from '../src/renderer/components/composer-drafts.ts'
import { unusedSession } from '../src/renderer/format.ts'
import { groupStandaloneSessions } from '../src/renderer/frame/workspace-groups.ts'
import {
  bulkCleanupSkipReason,
  dotCount,
  formatBulkSummary,
  historyRows,
  localDay,
  partitionBulkSelection,
  shiftDay,
  startMonth,
} from '../src/renderer/history/model.ts'
import {
  branchEditFor,
  clearSessionBranchDrafts,
  discardBranchEdit,
  startBranchEdit,
} from '../src/renderer/session/branch-drafts.ts'
import type { ComposerAttachment, Session } from '../src/shared/bridge.ts'

const now = new Date(2026, 0, 2, 11)
function session(id: string, fields: Partial<Session> = {}): Session {
  return {
    sessionId: id,
    channel: 'local',
    source: 'Desktop',
    chatId: null,
    chatKind: 'quick',
    projectId: null,
    workspaceCwd: '/folder',
    task: '',
    state: 'done',
    updatedAt: now.toISOString(),
    requester: { id: 'me', name: 'You' },
    ...fields,
  }
}

test('workspace history hides idle empty sessions while preserving drafts, current, named and active sessions', () => {
  const sessions = ['empty', 'draft', 'current', 'named', 'active'].map((id) =>
    session(id, {
      blank: true,
      task: id === 'named' ? 'Keep' : '',
      state: id === 'active' ? 'running' : 'done',
    }),
  )
  seedComposerDraft('session:draft', 'not sent')
  try {
    const { workspaces } = groupStandaloneSessions(
      sessions,
      ['/folder'],
      undefined,
      {},
      'current',
    )
    expect(workspaces[0]?.sessions.map((s) => s.sessionId)).toEqual([
      'draft',
      'current',
      'named',
      'active',
    ])
  } finally {
    discardComposerDraft('session:draft')
  }
})

test('only a truly unused session can skip confirmation', async () => {
  const row = session('empty', { blank: true })
  const key = 'session:empty'
  expect(unusedSession(row)).toBe(true)
  expect(unusedSession({ ...row, hasActivity: true })).toBe(false)
  expect(unusedSession({ ...row, blank: undefined })).toBe(false)
  try {
    attachmentDrafts.set(key, [
      { id: 'a', name: 'notes.txt', size: 12, isImage: false },
    ])
    expect(unusedSession(row)).toBe(false)
    discardComposerDraft(key)
    const gate = Promise.withResolvers<{ text: string; leaf: null }>()
    const edit = startBranchEdit(row.sessionId, 'first', () => gate.promise)
    expect(unusedSession(row)).toBe(false)
    gate.resolve({ text: '', leaf: null })
    await edit
    expect(unusedSession(row)).toBe(false)
  } finally {
    discardComposerDraft(key)
    clearSessionBranchDrafts(row.sessionId)
  }
  expect(unusedSession(row)).toBe(true)
})

test('deleting a draft or discarding an edit invalidates pending reads and late rejections', async () => {
  const key = 'session:empty'
  const id = 'empty'
  const row = session(id, { blank: true })
  const read = Promise.withResolvers<ComposerAttachment[]>()
  const file = {
    id: 'a',
    name: 'image.png',
    size: 1,
    isImage: true,
    dataBase64: 'YQ==',
  }
  const slot = {
    id: file.id,
    name: file.name,
    image: true,
    read: () => read.promise,
  }
  let attempts = 0
  const send = async () => {
    attempts++
    return true
  }
  try {
    const draft = composerDraft(key)
    draft.add([slot])
    draft.submit('', send, () => true)
    expect(unusedSession(row)).toBe(false)
    expect(hasTransientDrafts()).toBe(true)
    discardComposerDraft(key)
    await startBranchEdit(id, 'old', async () => ({ text: 'edit', leaf: null }))
    const edit = composerDraft(branchEditFor(id)!.key)
    edit.add([{ ...slot }])
    edit.submit(edit.text, send, () => true)
    discardBranchEdit(id)
    const current = composerDraft(key)
    current.write('replacement')
    read.resolve([file])
    await read.promise
    expect(attempts).toBe(0)
    expect(current.files).toEqual([])
    expect(current.text).toBe('replacement')
    const receipt = Promise.withResolvers<boolean>()
    current.submit(
      current.text,
      () => receipt.promise,
      () => false,
    )
    discardComposerDraft(key)
    receipt.resolve(false)
    await receipt.promise
    expect(hasTransientDrafts()).toBe(false)
    expect(unusedSession(row)).toBe(true)
  } finally {
    discardComposerDraft(key)
    clearSessionBranchDrafts(id)
  }
})

test('dates use local days across year boundaries and count conversations once per day and per period', () => {
  expect([0, 1, 3, 4, 9, 10, 100].map(dotCount)).toEqual([0, 1, 1, 2, 2, 3, 3])
  const sessions = [session('a'), session('b', { source: 'CLI' })]
  const hit = (id: string, offset: number) => ({
    sessionId: id,
    createdAt: shiftDay(now, offset).toISOString(),
    messageId: id + offset,
    preview: 'Message',
  })
  const hits = [
    hit('a', 0),
    hit('a', 0),
    hit('a', -2),
    hit('b', -2),
    hit('outside', 0),
  ]
  const date = localDay(shiftDay(now, -2))
  const result = historyRows(
    sessions,
    hits,
    '',
    'All sources',
    'calendar',
    startMonth(now),
    date,
    now,
  )
  expect(result.days.get(localDay(now))?.size).toBe(1)
  expect(result.days.get(date)?.size).toBe(2)
  expect(result.rows.map((s) => s.hit?.messageId)).toEqual(['a-2', 'b-2'])
  expect(result.count('month')).toBe(1)
  expect(result.count('7d')).toBe(2)
  const cli = historyRows(
    sessions,
    hits,
    '',
    'CLI',
    'calendar',
    startMonth(now),
    '7d',
    now,
  )
  expect(cli.rows.map((row) => row.session.sessionId)).toEqual(['b'])
  expect(cli.days.has(localDay(now))).toBe(false)
  expect(cli.count(date)).toBe(1)
})

test('bulk cleanup guards skip active, waiting, worktree, and non-standalone sessions and format summaries (#945)', () => {
  const idle = session('idle', { state: 'done' })
  const stopped = session('stopped', { state: 'stopped' })
  const running = session('running', { state: 'running' })
  const queued = session('queued', { state: 'queued' })
  const waiting = session('waiting', { state: 'waiting' })
  const worktree = session('worktree', { worktreeId: 'wt-1' })
  const hub = session('hub', { isHub: true })
  const thread = session('thread', { projectId: 'p1', chatKind: 'direct' })
  const lark = session('lark', { channel: 'lark', chatId: 'oc_1' })

  expect(bulkCleanupSkipReason(idle)).toBeUndefined()
  expect(bulkCleanupSkipReason(stopped)).toBeUndefined()
  expect(bulkCleanupSkipReason(running)).toContain('Active')
  expect(bulkCleanupSkipReason(queued)).toContain('Active')
  expect(bulkCleanupSkipReason(waiting)).toContain('waiting')
  expect(bulkCleanupSkipReason(worktree)).toContain('Worktree')
  expect(bulkCleanupSkipReason(hub)).toContain('standalone')
  expect(bulkCleanupSkipReason(thread)).toContain('standalone')
  expect(bulkCleanupSkipReason(lark)).toContain('standalone')

  const map = new Map(
    [idle, stopped, running, queued, waiting, worktree].map((s) => [
      s.sessionId,
      s,
    ]),
  )
  const plan = partitionBulkSelection(
    new Set(['idle', 'running', 'missing']),
    map,
    new Set(['running', 'queued', 'worktree']),
  )
  expect(plan.eligible.map((s) => s.sessionId)).toEqual(['idle'])
  expect([...plan.skippedIds].sort()).toEqual(['queued', 'running', 'worktree'])

  expect(
    formatBulkSummary({
      kind: 'archive',
      succeeded: 10,
      skipped: 4,
      failed: 0,
    }),
  ).toBe('Archived 10 sessions. Skipped 4 active or worktree sessions.')
  expect(
    formatBulkSummary({
      kind: 'delete',
      succeeded: 1,
      skipped: 1,
      failed: 2,
      firstError: 'Disk full.',
    }),
  ).toBe(
    'Deleted 1 session. Skipped 1 active or worktree session. Failed to delete 2 sessions (Disk full).',
  )
  expect(
    formatBulkSummary({
      kind: 'archive',
      succeeded: 0,
      skipped: 0,
      failed: 0,
    }),
  ).toBe('No sessions archived.')
})
