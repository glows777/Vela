import { afterEach, expect, test } from 'bun:test'
import { existsSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { VelaExtension } from '@glows777/vela/extension-api'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'
import type {
  ModelMessage,
  SessionEntry,
  SessionMessageEntry,
  SessionTreeNode,
} from '../../packages/vela/src/driver/index.ts'
import { entriesToMessages } from '../../packages/vela/src/driver/session/entries.ts'
import {
  fauxError,
  fauxHang,
  fauxSummary,
  fauxText,
  fauxToolCall,
} from '../../packages/vela/src/testing/core/index.ts'
import { cleanupTestVelas, createTestVela } from '../support/vela.ts'

afterEach(cleanupTestVelas)

/** The message entry whose content is `text`. */
const entryOf = (entries: SessionEntry[], text: string) => {
  const found = entries.find(
    (entry): entry is SessionMessageEntry =>
      entry.type === 'message' &&
      JSON.stringify(entry.message.content).includes(text),
  )
  if (!found) throw new Error(`no entry with ${text}`)
  return found
}

/** The tree node of an entry. */
const nodeOf = (
  roots: SessionTreeNode[],
  id: string,
): SessionTreeNode | undefined => {
  const stack = [...roots]
  while (stack.length) {
    const node = stack.pop()!
    if (node.entry.id === id) return node
    stack.push(...node.children)
  }
}

const texts = (messages: readonly { content: unknown }[]) =>
  messages.map((m) =>
    typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
  )

/**
 * The conversation the last stream request carried. The system prompt is left out:
 * it embeds the session's absolute temp path (`/tmp/vela-test-<random>`), which must
 * neither satisfy nor break an assertion about what the model saw.
 */
const lastStream = (t: ReturnType<typeof createTestVela>) =>
  JSON.stringify(
    t.model.calls
      .filter((c) => c.kind === 'stream')
      .at(-1)!
      .prompt.filter((m) => m.role !== 'system'),
  )

/** Two rounds: q1 → a1, q2 → a2. */
async function twoRounds(
  extra: Parameters<typeof createTestVela>[0] = {},
): Promise<ReturnType<typeof createTestVela>> {
  const t = createTestVela({
    ...extra,
    responses: [fauxText('a1'), fauxText('a2'), ...(extra.responses ?? [])],
  })
  await t.run('q1')
  await t.run('q2')
  return t
}

test('moving to a user message puts its text back; sending it again starts a new branch the model sees alone (like pi)', async () => {
  const t = await twoRounds({ responses: [fauxText('a2b')] })
  const initialTree = await t.runtime.sessions.tree(t.sessionId)
  const q2 = entryOf(initialTree.entries, 'q2')

  const result = await t.runtime.sessions.navigateTree(t.sessionId, q2.id)
  await t.refreshMessages()

  expect(result).toMatchObject({ editorText: 'q2', cancelled: false })
  const afterNav = await t.runtime.sessions.tree(t.sessionId)
  expect(afterNav.leafId).toBe(q2.parentId)
  expect(texts(t.messages)).toEqual(['q1', '[{"type":"text","text":"a1"}]'])

  await t.run('q2b')
  expect(lastStream(t)).toContain('q2b')
  expect(lastStream(t)).not.toContain('"q2"')
  expect(lastStream(t)).not.toContain('a2"')
  // Both branches stay in the DB; q2 and q2b share a parent
  const finalTree = await t.runtime.sessions.tree(t.sessionId)
  expect(entryOf(finalTree.entries, 'q2b').parentId).toBe(q2.parentId)
  const db = openDatabase({ path: join(t.dataDir, 'vela.db'), readonly: true })
  try {
    const allMsgs = db
      .all<{ content_json: string }>(
        "SELECT content_json FROM vela_messages WHERE session_id = 'default'",
      )
      .map((row) => row.content_json)
      .join('\n')
    expect(allMsgs).toContain('"q2"')
    expect(allMsgs).toContain('q2b')
  } finally {
    db.close()
  }
  // The tree has one root and branches below a1
  expect(finalTree.tree).toHaveLength(1)
  let node: SessionTreeNode = finalTree.tree[0]!
  while (node.children.length === 1) node = node.children[0]!
  expect(node.entry.id).toBe(q2.parentId as string)
  expect(node.children).toHaveLength(2)
})

test('moving to an assistant message continues after it, and reopening comes back to the branch written last', async () => {
  const t = await twoRounds({ responses: [fauxText('a3')] })
  const a1 = entryOf((await t.runtime.sessions.tree(t.sessionId)).entries, 'a1')

  const result = await t.runtime.sessions.navigateTree(t.sessionId, a1.id)
  expect(result.cancelled).toBe(false)
  expect(result.editorText).toBeUndefined()
  expect((await t.runtime.sessions.tree(t.sessionId)).leafId).toBe(a1.id)
  await t.run('q3')
  expect(lastStream(t)).not.toContain('q2')

  await t.cleanup({ keepDir: true })
  const reopened = createTestVela({ cwd: t.cwd })
  try {
    await reopened.ready()
    expect(texts(reopened.messages)).toEqual([
      'q1',
      '[{"type":"text","text":"a1"}]',
      'q3',
      '[{"type":"text","text":"a3"}]',
    ])
    // The other branch is still in the session
    expect(
      JSON.stringify(
        (await reopened.runtime.sessions.tree(reopened.sessionId)).entries,
      ),
    ).toContain('"q2"')
  } finally {
    await reopened.cleanup()
    rmSync(t.cwd, { recursive: true, force: true })
  }
})

test('summarizing the branch left attaches a branch_summary the next request sees', async () => {
  const t = await twoRounds({
    responses: [fauxText('a2b')],
    generate: [fauxSummary()],
  })
  const q2 = entryOf((await t.runtime.sessions.tree(t.sessionId)).entries, 'q2')

  await t.runtime.sessions.navigateTree(t.sessionId, q2.id, {
    summarize: true,
    focus: 'keep q2',
  })

  const afterTree = await t.runtime.sessions.tree(t.sessionId)
  const summary = afterTree.entries.find((e) => e.type === 'branch_summary')
  expect(summary).toMatchObject({ parentId: q2.parentId })
  expect(afterTree.leafId).toBe(summary!.id)
  // Like pi, the summary covers the old branch below the target: a2 (q2 itself goes back to the editor)
  const generate = t.model.calls.find((c) => c.kind === 'generate')!
  expect(generate.lastUserText).toContain('<conversation>')
  expect(JSON.stringify(generate.prompt)).toContain('[0] assistant\\na2')
  expect(generate.lastUserText).toContain('keep q2')
  await t.run('q2b')
  expect(lastStream(t)).toContain('Summary of the conversation branch you left')
})

test('labels can be set on entries, shown in the tree and cleared', async () => {
  const t = await twoRounds()
  const q1 = entryOf((await t.runtime.sessions.tree(t.sessionId)).entries, 'q1')

  await t.runtime.sessions.setLabel(t.sessionId, q1.id, 'start')
  expect(
    nodeOf((await t.runtime.sessions.tree(t.sessionId)).tree, q1.id),
  ).toMatchObject({ label: 'start' })
  await t.runtime.sessions.setLabel(t.sessionId, q1.id, '')
  expect(
    nodeOf((await t.runtime.sessions.tree(t.sessionId)).tree, q1.id)!.label,
  ).toBeUndefined()
  await expect(
    t.runtime.sessions.setLabel(t.sessionId, 'nope', 'x'),
  ).rejects.toThrow('not in the session')
  // Labels are not sent to the model
  await t.refreshMessages()
  expect(t.messages).toHaveLength(4)
})

test('a compaction on one branch does not apply on a branch that leaves before it', async () => {
  const t = createTestVela({
    responses: [
      ...Array.from({ length: 4 }, (_, i) => fauxText(`Answer ${i}`)),
      fauxText('other'),
    ],
    generate: [fauxSummary()],
  })
  for (let i = 0; i < 4; i++) await t.run(`Question ${i}`)
  const compacted = await t.runtime.sessions.compact(t.sessionId)
  expect(compacted?.summary ?? '').not.toBe('')

  const answer0 = entryOf(
    (await t.runtime.sessions.tree(t.sessionId)).entries,
    'Answer 0',
  )
  const nav = await t.runtime.sessions.navigateTree(t.sessionId, answer0.id)
  await t.refreshMessages()

  expect(nav.branch.some((e) => e.type === 'compaction')).toBe(false)
  expect(texts(t.messages)).toEqual([
    'Question 0',
    '[{"type":"text","text":"Answer 0"}]',
  ])
  await t.run('Question 1b')
  expect(lastStream(t)).not.toContain('Summary of the earlier conversation')
})

test('fork copies the branch before a user message into a new session; the original stays as it was', async () => {
  const t = createTestVela({
    files: { 'a.txt': 'hello' },
    responses: [
      fauxToolCall('read', { path: 'a.txt' }),
      fauxText('a1'),
      fauxText('a2'),
      fauxText('forked answer'),
    ],
  })
  await t.run('q1')
  await t.run('q2')
  const q2 = entryOf((await t.runtime.sessions.tree(t.sessionId)).entries, 'q2')

  const result = await t.runtime.sessions.fork(t.sessionId, q2.id, {
    sessionId: 'forked',
  })

  expect(result.cancelled).toBe(false)
  expect(result.selectedText).toBe('q2')
  expect(result.sessionId).toBe('forked')
  const forkedRecord = await t.runtime.sessions.get('forked')
  expect(forkedRecord?.parentSessionId).toBe('default')
  const forkedTree = await t.runtime.sessions.tree('forked')
  expect(entriesToMessages(forkedTree.branch).map((m) => m.role)).toEqual([
    'user',
    'assistant',
    'tool',
    'assistant',
  ])
  const db = openDatabase({
    path: join(t.dataDir, 'vela.db'),
    readonly: true,
  })
  try {
    const forkSession = db.get<{
      id: string
      parent_session_id: string | null
    }>('SELECT id, parent_session_id FROM sessions WHERE id = ?', 'forked')
    expect(forkSession).toMatchObject({
      id: 'forked',
      parent_session_id: 'default',
    })
    const forkMsgs = db
      .all<{ content_json: string }>(
        'SELECT content_json FROM vela_messages WHERE session_id = ?',
        'forked',
      )
      .map((row) => row.content_json)
      .join('\n')
    expect(forkMsgs).toContain('a.txt')
  } finally {
    db.close()
  }
  // The original is untouched and both keep working
  expect(t.messages).toHaveLength(6)
  await t.runtime.prompt('forked', { text: 'q2 again' })
  await t.runtime.waitForIdle('forked')
  expect(lastStream(t)).not.toContain('"q2"')
  await t.refreshMessages()
  expect(t.messages).toHaveLength(6)
})

test('forking from the first message starts an empty session that records its parent', async () => {
  const t = await twoRounds({ responses: [fauxText('fresh')] })
  const q1 = entryOf((await t.runtime.sessions.tree(t.sessionId)).entries, 'q1')

  const { sessionId, selectedText } = await t.runtime.sessions.fork(
    t.sessionId,
    q1.id,
    { sessionId: 'fresh' },
  )
  expect(sessionId).toBe('fresh')
  expect(selectedText).toBe('q1')
  expect((await t.runtime.sessions.tree('fresh')).branch).toEqual([])
  await t.runtime.prompt('fresh', { text: 'new start' })
  await t.runtime.waitForIdle('fresh')
  const db = openDatabase({ path: join(t.dataDir, 'vela.db'), readonly: true })
  try {
    const forkSession = db.get<{ parent_session_id: string | null }>(
      'SELECT parent_session_id FROM sessions WHERE id = ?',
      'fresh',
    )
    expect(forkSession?.parent_session_id).toBe('default')
  } finally {
    db.close()
  }
})

test('clone copies the current branch; fork rejects ids in use and non-user entries for `before`', async () => {
  const t = await twoRounds()
  const a1 = entryOf((await t.runtime.sessions.tree(t.sessionId)).entries, 'a1')
  await t.runtime.sessions.navigateTree(t.sessionId, a1.id)
  await t.refreshMessages()

  const { sessionId } = await t.runtime.sessions.clone(t.sessionId, {
    sessionId: 'copy',
  })
  expect(sessionId).toBe('copy')
  const copyTree = await t.runtime.sessions.tree('copy')
  expect(texts(entriesToMessages(copyTree.branch))).toEqual(texts(t.messages))
  expect(JSON.stringify(copyTree.entries)).not.toContain('"q2"')

  await expect(t.runtime.sessions.fork(t.sessionId, a1.id)).rejects.toThrow(
    'not a user message',
  )
  await expect(
    t.runtime.sessions.clone(t.sessionId, { sessionId: 'copy' }),
  ).rejects.toThrow('already has saved history')
})

test('export writes the current branch as JSONL and as HTML with session content escaped', async () => {
  const t = createTestVela({
    responses: [fauxText('<script>alert(1)</script>'), fauxText('a2')],
  })
  await t.run('q1')
  await t.run('q2')
  const q2 = entryOf((await t.runtime.sessions.tree(t.sessionId)).entries, 'q2')
  await t.runtime.sessions.navigateTree(t.sessionId, q2.id)

  const jsonl = await t.runtime.sessions.export(
    t.sessionId,
    'jsonl',
    'out/branch.jsonl',
    t.cwd,
  )
  const lines = (await Bun.file(jsonl).text())
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
  expect(lines[0]).toMatchObject({ type: 'session', id: 'default' })
  expect(JSON.stringify(lines)).not.toContain('"q2"')
  expect(lines[1].parentId).toBeNull()

  const html = await Bun.file(
    await t.runtime.sessions.export(
      t.sessionId,
      'html',
      'out/branch.html',
      t.cwd,
    ),
  ).text()
  expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
  expect(html).not.toContain('<script>')
  expect(html).toContain('q1')
})

test('with automatic compaction off nothing compacts on its own and an overflow is reported as is; /compact still works', async () => {
  const overflow = '400 prompt is too long: 213462 tokens > 200000 maximum'
  const t = createTestVela({
    autoCompaction: false,
    limits: { summaryThreshold: 1 },
    responses: [
      ...Array.from({ length: 4 }, (_, i) => fauxText(`Answer ${i}`)),
      fauxError(overflow),
    ],
    generate: [fauxSummary()],
  })
  for (let i = 0; i < 4; i++) await t.run(`Question ${i}`)
  expect(t.eventsOf('compaction_started')).toEqual([])

  await expect(t.run('Question 4')).rejects.toThrow('prompt is too long')
  expect(t.eventsOf('compaction_started')).toEqual([])

  await t.runtime.sessions.compact(t.sessionId)
  expect(t.eventsOf('compaction_finished')).toEqual([
    expect.objectContaining({ reason: 'manual' }),
  ])
})

test('autoCompaction comes from createRuntime options and defaults to true', async () => {
  const enabled = createTestVela({
    limits: { summaryThreshold: 10 },
    responses: [
      ...Array.from({ length: 4 }, (_, i) =>
        fauxText(`Answer ${i}`, { usage: { input: 60_000 } }),
      ),
    ],
    generate: [fauxSummary()],
  })
  for (let i = 0; i < 4; i++) await enabled.run(`Question ${i}`)
  expect(enabled.eventsOf('compaction_finished').length).toBeGreaterThan(0)

  const disabled = createTestVela({
    autoCompaction: false,
    limits: { summaryThreshold: 10 },
    responses: [
      ...Array.from({ length: 4 }, (_, i) =>
        fauxText(`Answer ${i}`, { usage: { input: 60_000 } }),
      ),
    ],
  })
  for (let i = 0; i < 4; i++) await disabled.run(`Question ${i}`)
  expect(disabled.eventsOf('compaction_started')).toEqual([])
})

test('extensions can cancel tree moves and forks, supply the branch summary, and hear session_tree', async () => {
  const seen: unknown[] = []
  let cancelTree = true
  const watcher: VelaExtension = (vela) => {
    vela.on('session_before_tree', (event) => {
      seen.push(event.preparation)
      if (cancelTree) return { cancel: true }
      return { summary: { summary: 'from the extension' }, label: 'tried' }
    })
    vela.on('session_tree', (event) => {
      seen.push(event)
    })
    vela.on('session_before_fork', () => ({ cancel: true }))
  }
  const t = await twoRounds({ extensions: [watcher] })
  const initialTree = await t.runtime.sessions.tree(t.sessionId)
  const q2 = entryOf(initialTree.entries, 'q2')
  const leaf = initialTree.leafId

  expect(
    await t.runtime.sessions.navigateTree(t.sessionId, q2.id, {
      summarize: true,
    }),
  ).toMatchObject({ cancelled: true })
  expect((await t.runtime.sessions.tree(t.sessionId)).leafId).toBe(leaf)
  expect(seen[0]).toMatchObject({
    targetId: q2.id,
    oldLeafId: leaf,
    // Like pi: the deepest entry on both the old branch and the target's
    commonAncestorId: q2.id,
    userWantsSummary: true,
  })

  cancelTree = false
  await t.runtime.sessions.navigateTree(t.sessionId, q2.id, {
    summarize: true,
  })
  const afterTree = await t.runtime.sessions.tree(t.sessionId)
  const summary = afterTree.entries.find((e) => e.type === 'branch_summary')
  expect(summary).toMatchObject({ summary: 'from the extension' })
  // The extension's label went on the summary entry
  expect(nodeOf(afterTree.tree, summary!.id)).toMatchObject({
    label: 'tried',
  })
  expect(seen.at(-1)).toMatchObject({
    type: 'session_tree',
    oldLeafId: leaf,
    fromExtension: true,
    summaryEntry: { id: summary!.id },
  })
  // No summary request went to the model
  expect(t.model.calls.some((c) => c.kind === 'generate')).toBe(false)

  expect(await t.runtime.sessions.fork(t.sessionId, q2.id)).toEqual({
    cancelled: true,
  })
})

test('navigateTree and fork refuse while a task runs', async () => {
  const t = await twoRounds({
    responses: [fauxHang()],
    allowPendingResponses: true,
  })
  const q1 = entryOf((await t.runtime.sessions.tree(t.sessionId)).entries, 'q1')

  const running = t.run('slow')
  while (t.model.calls.length < 3) await Bun.sleep(1)

  await expect(
    t.runtime.sessions.navigateTree(t.sessionId, q1.id),
  ).rejects.toThrow('is running')
  await expect(t.runtime.sessions.fork(t.sessionId, q1.id)).rejects.toThrow(
    'is running',
  )

  await t.runtime.stop(t.sessionId)
  await running
  await expect(
    t.runtime.sessions.navigateTree(t.sessionId, 'missing'),
  ).rejects.toThrow('not in the session')
})

test('a `!` command after moving in the tree joins the current branch, and reopening keeps it there', async () => {
  const t = await twoRounds()
  const a1 = entryOf((await t.runtime.sessions.tree(t.sessionId)).entries, 'a1')
  await t.runtime.sessions.navigateTree(t.sessionId, a1.id)

  await t.runtime.sessions.execBash(t.sessionId, 'echo here')
  const { branch } = await t.runtime.sessions.tree(t.sessionId)
  expect(branch.at(-1)).toMatchObject({
    type: 'bash_execution',
    command: 'echo here',
    parentId: a1.id,
  })
  expect(texts(entriesToMessages(branch)).at(-1)).toStartWith('Ran `echo here`')

  await t.cleanup({ keepDir: true })
  const reopened = createTestVela({ cwd: t.cwd })
  try {
    await reopened.ready()
    const reopenedTree = await reopened.runtime.sessions.tree(
      reopened.sessionId,
    )
    expect(texts(entriesToMessages(reopenedTree.branch))).toEqual([
      'q1',
      '[{"type":"text","text":"a1"}]',
      'Ran `echo here`\n```\nhere\n```',
    ])
  } finally {
    await reopened.cleanup()
    rmSync(t.cwd, { recursive: true, force: true })
  }
})

test('a fork serializes concurrent tree mutations on the same session', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const order: string[] = []
  const slowFork: VelaExtension = (vela) => {
    vela.on('session_before_fork', async () => {
      order.push('fork_start')
      await gate
      order.push('fork_end')
    })
    vela.on('session_tree', () => {
      order.push('tree_done')
    })
  }
  const t = await twoRounds({ extensions: [slowFork] })
  const entries = (await t.runtime.sessions.tree(t.sessionId)).entries
  const q2 = entryOf(entries, 'q2')
  const a1 = entryOf(entries, 'a1')

  const forking = t.runtime.sessions.fork(t.sessionId, q2.id, {
    sessionId: 'locked',
  })
  while (order.length === 0) await Bun.sleep(1)
  const navigating = t.runtime.sessions.navigateTree(t.sessionId, a1.id)
  await Bun.sleep(15)
  expect(order).toEqual(['fork_start'])
  release()
  const [forkRes] = await Promise.all([forking, navigating])
  expect(order).toEqual(['fork_start', 'fork_end', 'tree_done'])
  expect(forkRes.sessionId).toBe('locked')
  expect(
    texts(entriesToMessages((await t.runtime.sessions.tree('locked')).branch)),
  ).toEqual(['q1', '[{"type":"text","text":"a1"}]'])
})

const ZEROS = '0\n'.repeat(2100)

function fileNames(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
}

function storedToolPath(messages: readonly ModelMessage[]): string {
  for (const message of messages) {
    if (message.role !== 'tool') continue
    for (const part of message.content) {
      if (part.type !== 'tool_result') continue
      if (part.output.type === 'text') {
        const path = part.output.value.match(/Full output: (.+)\]/)?.[1]
        if (path) return path
      }
    }
  }
  throw new Error('no stored tool result')
}

function latestToolText(messages: readonly ModelMessage[]): string {
  for (const message of [...messages].reverse()) {
    if (message.role !== 'tool') continue
    for (const part of message.content) {
      if (part.type !== 'tool_result') continue
      const { output } = part
      if (output.type === 'text' || output.type === 'error-text')
        return output.value
      return JSON.stringify(output)
    }
  }
  throw new Error('no tool result')
}

test('a clone of an in-memory session still reads a long tool result after the source is deleted', async () => {
  let inherited = ''
  const db = openDatabase({ path: ':memory:' })
  try {
    const t = createTestVela({
      db,
      ephemeralSessions: true,
      responses: [
        fauxToolCall('bash', { command: "printf '0\\n%.0s' {1..2100}" }),
        fauxText('saved'),
        () => fauxToolCall('read', { path: inherited, offset: 101 }),
        fauxText('read'),
      ],
    })
    await t.run('print zeros')
    const sourcePath = storedToolPath(t.messages)
    expect(await Bun.file(sourcePath).text()).toBe(ZEROS)

    const { sessionId: copyId } = await t.runtime.sessions.clone(t.sessionId, {
      sessionId: 'copy',
    })
    expect(copyId).toBe('copy')
    const copyMessages = entriesToMessages(
      (await t.runtime.sessions.tree('copy')).branch,
    )
    inherited = storedToolPath(copyMessages)
    expect(inherited).not.toBe(sourcePath)
    const copyCall = db.get<{ spill_path: string | null }>(
      'SELECT spill_path FROM vela_tool_calls WHERE session_id = ? LIMIT 1',
      'copy',
    )

    await t.runtime.sessions.delete(t.sessionId)
    rmSync(sourcePath, { force: true })

    expect(await Bun.file(sourcePath).exists()).toBe(false)
    expect(copyCall?.spill_path).toBe(inherited)
    expect(await Bun.file(inherited).text()).toBe(ZEROS)
    await t.runtime.prompt('copy', { text: 'read the saved output' })
    await t.runtime.waitForIdle('copy')
    const afterCopyMessages = entriesToMessages(
      (await t.runtime.sessions.tree('copy')).branch,
    )
    expect(latestToolText(afterCopyMessages)).toBe(ZEROS.slice(200))
    expect(
      fileNames(t.dataDir).filter(
        (name) => name === 'tool-history.jsonl' || name === 'requests.jsonl',
      ),
    ).toEqual([])
    await t.cleanup()
  } finally {
    db.close()
  }
})

test('selecting the leaf when it is a user message still moves before it; clone needs a conversation', async () => {
  const t = await twoRounds({
    responses: [fauxHang()],
    allowPendingResponses: true,
  })
  await t.runtime.sessions.create({
    id: 'empty',
    location: { environment: 'local', cwd: t.cwd },
  })
  await expect(
    t.runtime.sessions.clone('empty', { sessionId: 'empty-copy' }),
  ).rejects.toThrow('Nothing to clone yet')

  const running = t.run('q3')
  while (t.model.calls.length < 3) await Bun.sleep(1)
  await t.runtime.stop(t.sessionId)
  await running

  const treeBefore = await t.runtime.sessions.tree(t.sessionId)
  const q3 = entryOf(treeBefore.entries, 'q3')
  const result = await t.runtime.sessions.navigateTree(t.sessionId, q3.id)
  await t.refreshMessages()
  expect(result).toMatchObject({ editorText: 'q3', cancelled: false })
  expect(texts(t.messages)).not.toContain('q3')
})
