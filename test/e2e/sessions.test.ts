import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'
import { entriesToMessages } from '../../packages/vela/src/driver/session/entries.ts'
import { SessionStore } from '../../packages/vela/src/driver/session/index.ts'
import type { RuntimeEvent } from '../../packages/vela/src/runtime/events.ts'
import {
  type FauxRequest,
  fauxHang,
  fauxText,
  fauxToolCall,
} from '../../packages/vela/src/testing/core/index.ts'
import { cleanupTestVelas, createTestVela } from '../support/vela.ts'

afterEach(cleanupTestVelas)

const waitFor = async (check: () => boolean | Promise<boolean>) => {
  while (!(await check())) await Bun.sleep(1)
}

async function openSession(
  t: ReturnType<typeof createTestVela>,
  id: string,
  options?: { cwd?: string; name?: string },
) {
  await t.ready()
  const project = options?.cwd
    ? undefined
    : await t.runtime.projects.getByCwd(t.cwd)
  return t.runtime.sessions.create({
    id,
    projectId: project?.id ?? null,
    name: options?.name ?? null,
    location: {
      environment: 'local',
      cwd: options?.cwd ? join(t.cwd, options.cwd) : t.cwd,
    },
  })
}

async function promptIdle(
  t: ReturnType<typeof createTestVela>,
  id: string,
  text: string,
) {
  await t.runtime.prompt(id, { text })
  await t.runtime.waitForIdle(id)
}

test('two sessions run at the same time with separate history, files, locks and usage', async () => {
  const t = createTestVela({
    responses: [fauxHang('a is thinking'), fauxText('answer for b')],
    allowPendingResponses: true,
  })
  await openSession(t, 'a')
  await openSession(t, 'b')

  await t.runtime.prompt('a', { text: 'ask a' })
  await waitFor(() => t.model.calls.length === 1)
  expect((await t.runtime.sessions.setArchived('a', true)).state).toBe(
    'running',
  )
  expect((await t.runtime.sessions.inspect('a')).isRunning).toBe(true)
  expect((await t.runtime.sessions.inspect('b')).isRunning).toBe(false)

  await promptIdle(t, 'b', 'ask b')
  const bTree = await t.runtime.sessions.tree('b')
  expect(entriesToMessages(bTree.branch).map((m) => m.role)).toEqual([
    'user',
    'assistant',
  ])
  expect(t.model.calls[1]!.lastUserText).toBe('ask b')
  expect(JSON.stringify(t.model.calls[1]!.prompt)).not.toContain('ask a')

  await t.runtime.stop('a')
  await t.runtime.waitForIdle('a')
  expect((await t.runtime.sessions.inspect('a')).isRunning).toBe(false)
  // The partial answer streamed before the abort stays in a's session entries, not in its context (like pi)
  const aTree = await t.runtime.sessions.tree('a')
  expect(entriesToMessages(aTree.branch).map((m) => m.role)).toEqual(['user'])
  expect(aTree.entries.at(-1)).toMatchObject({ stopReason: 'aborted' })
  const resolved = await t.runtime.sessions.listSummaries({
    includeArchived: true,
  })
  expect(resolved.find((s) => s.id === 'a')).toMatchObject({
    archived: true,
    lastMessage: 'ask a',
  })

  const db = openDatabase({ path: join(t.dataDir, 'vela.db'), readonly: true })
  try {
    expect(
      JSON.stringify(
        db.all<{ content_json: string }>(
          'SELECT content_json FROM vela_messages WHERE session_id = ?',
          'b',
        ),
      ),
    ).toContain('answer for b')
    expect(
      JSON.stringify(
        db.all<{ content_json: string }>(
          'SELECT content_json FROM vela_messages WHERE session_id = ?',
          'a',
        ),
      ),
    ).not.toContain('answer for b')
  } finally {
    db.close()
  }
  expect(
    (await t.runtime.sessions.status('b')).usage.outputTokens,
  ).toBeGreaterThan(0)
  expect((await t.runtime.sessions.status('a')).usage.outputTokens).toBe(0)
  expect(t.messages).toEqual([])
})

test('runtime.sessions.create returns the created session and rejects unsafe path segment ids', async () => {
  const t = createTestVela()
  await t.ready()
  expect((await t.runtime.sessions.get('default'))?.id).toBe('default')
  await openSession(t, 'x')
  expect((await t.runtime.sessions.list()).map((s) => s.id).sort()).toEqual([
    'default',
    'x',
  ])
  for (const bad of ['../evil', 'a/b', 'a\\b', '.', '..', '']) {
    await expect(t.runtime.sessions.create({ id: bad })).rejects.toThrow(
      'Invalid sessionId',
    )
  }
})

test('events.subscribe carries sessionId so per-session and global subscribers stay isolated', async () => {
  const t = createTestVela({
    responses: [fauxText('one'), fauxText('two'), fauxText('three')],
  })
  await openSession(t, 'other')
  const mine: RuntimeEvent['type'][] = []
  const all: string[] = []
  const off = t.runtime.events.subscribe((event) => {
    if (event.sessionId === 'default') mine.push(event.type)
  })
  const offAll = t.runtime.events.subscribe((event) => {
    if (event.type === 'run_finished') all.push(event.sessionId)
  })

  await t.run('1')
  await promptIdle(t, 'other', '2')
  off()
  await t.run('3')
  offAll()

  expect(mine.filter((type) => type === 'run_finished')).toHaveLength(1)
  expect(all).toEqual(['default', 'other', 'default'])
  expect(t.eventsIn('other').at(-1)).toMatchObject({
    type: 'run_finished',
    status: 'completed',
  })
})

test('a resumed session declares the deferred tools it loaded before', async () => {
  function deferred(v: { registerTool: (t: unknown) => void }) {
    v.registerTool({
      name: 'deferred_lookup',
      description: 'look something up',
      inputSchema: z.object({ id: z.string() }),
      exposure: 'deferred' as const,
      execute: async ({ id }: { id: string }) => `record ${id}`,
    })
  }
  const first = createTestVela({
    extensions: [deferred as never],
    responses: [
      fauxToolCall('tool_search', { query: 'deferred_lookup' }),
      fauxText('Loaded it'),
    ],
  })
  await first.run('Load the lookup tool')
  await first.cleanup({ keepDir: true })

  // A new process on the same data directory: rules load again, the session resumes
  const second = createTestVela({
    cwd: first.cwd,
    extensions: [deferred as never],
    responses: [
      (req) => {
        expect(req.tools).toContain('deferred_lookup')
        return fauxText('Still there')
      },
    ],
  })
  try {
    await second.ready()
    await second.run('Use the lookup tool')
    expect(second.lastAssistantText()).toBe('Still there')
  } finally {
    await second.cleanup()
    rmSync(first.cwd, { recursive: true, force: true })
  }
})

test('a resumed session declares deferred tools whose tool_search result was offloaded', async () => {
  // The loaded-tool list crosses the 51,200-character cap before its last name.
  const lookups = Array.from({ length: 8 }, (_, index) => ({
    name: `deferred_lookup_${index}`,
    description: `[MCP:fake] look something up ${'x'.repeat(8000)}`,
    inputSchema: z.object({ id: z.string() }),
    exposure: 'deferred' as const,
    execute: async ({ id }: { id: string }) => `record ${id}`,
  }))
  const names = lookups.map((tool) => tool.name)
  function deferred(v: { registerTool: (t: unknown) => void }) {
    for (const tool of lookups) v.registerTool(tool)
  }
  const first = createTestVela({
    extensions: [deferred as never],
    responses: [
      fauxToolCall('tool_search', { query: names.join(','), limit: 8 }),
      fauxText('Loaded them'),
    ],
  })
  await first.run('Load the lookup tools')
  expect(first.model.calls[1]!.tools).toEqual(expect.arrayContaining(names))
  const preview = first.model.calls[1]!.toolResults[0]!
  expect(preview.raw).toMatchObject({ type: 'text' })
  expect(preview.output).toContain('Full output: ')
  expect(preview.output).not.toContain(`- ${names.at(-1)}:`)
  await first.cleanup({ keepDir: true })

  try {
    const second = createTestVela({
      cwd: first.cwd,
      extensions: [deferred as never],
      responses: [
        (req) => {
          expect(req.tools).toEqual(expect.arrayContaining(names))
          return fauxToolCall(names.at(-1)!, { id: 'resumed' })
        },
        fauxText('Still there'),
      ],
    })
    await second.ready()
    await second.run('Use the lookup tools')
    expect(second.lastAssistantText()).toBe('Still there')
    await second.cleanup({ keepDir: true })

    // A new faux provider restarts its call IDs; a later lookup can share the search's SDK ID.
    const third = createTestVela({
      cwd: first.cwd,
      extensions: [deferred as never],
      responses: [
        (req) => {
          expect(req.tools).toEqual(expect.arrayContaining(names))
          return fauxText('Still loaded after another restart')
        },
      ],
    })
    await third.ready()
    await third.run('Keep using the loaded tools')
    await third.cleanup({ keepDir: true })
  } finally {
    rmSync(first.cwd, { recursive: true, force: true })
  }
})

test('tools discovered with tool_search are only active in the session that searched', async () => {
  const t = createTestVela({
    extensions: [
      function deferred(v) {
        v.registerTool({
          name: 'deferred_echo',
          description: 'echo',
          inputSchema: z.object({ text: z.string() }),
          exposure: 'deferred',
          execute: async ({ text }: { text: string }) => text,
        })
      },
    ],
    responses: [
      fauxToolCall('tool_search', { query: 'deferred_echo' }),
      fauxText('Found it'),
      fauxText('Another session'),
    ],
  })

  await t.run('Find deferred_echo')
  expect(t.model.calls[1]!.tools).toContain('deferred_echo')

  await openSession(t, 'other')
  await promptIdle(t, 'other', 'What tools do you have')
  expect(t.model.calls[2]!.tools).not.toContain('deferred_echo')
  expect(t.model.calls[2]!.system).toContain('deferred_echo')
})

test('sessions.delete refuses an active run, then deletes once stopped', async () => {
  const t = createTestVela({
    responses: [fauxHang()],
    allowPendingResponses: true,
  })
  await openSession(t, 'closing')
  await t.runtime.prompt('closing', { text: 'keep thinking' })
  await waitFor(() => t.model.calls.length === 1)

  await expect(t.runtime.sessions.delete('closing')).rejects.toThrow(
    'Cannot delete session closing while a run or background job is actively executing',
  )
  await t.runtime.stop('closing')
  await t.runtime.waitForIdle('closing')
  expect(await t.runtime.sessions.delete('closing')).toBe(true)
  expect((await t.runtime.sessions.list()).map((x) => x.id)).toEqual([
    'default',
  ])
  expect(await t.runtime.sessions.get('closing')).toBeUndefined()
})

test('runtime.dispose() aborts running sessions cleanly', async () => {
  const t = createTestVela({
    responses: [fauxHang()],
    allowPendingResponses: true,
  })
  const running = t.run('keep thinking')
  await waitFor(() => t.model.calls.length === 1)

  await t.runtime.dispose()
  await running
})

test('sessions.reset clears active leaf history after stopping a run', async () => {
  const t = createTestVela({
    responses: [fauxHang(), fauxText('fresh answer')],
    allowPendingResponses: true,
  })
  const running = t.run('keep thinking')
  await waitFor(() => t.model.calls.length === 1)
  await t.runtime.stop(t.sessionId)
  await running
  expect(t.messages[0]).toMatchObject({
    role: 'user',
    content: 'keep thinking',
  })

  await t.runtime.sessions.reset(t.sessionId)
  await t.refreshMessages()
  expect(t.messages).toEqual([])
  await t.run('start over')
  expect(t.lastAssistantText()).toBe('fresh answer')
  expect(JSON.stringify(t.model.calls.at(-1)!.prompt)).not.toContain(
    'keep thinking',
  )
})

test('tool calls from sessions running at the same time are recorded in their own session', async () => {
  const big = (tag: string) => `${tag}\n${'x'.repeat(5000)}`
  // Either session can finish its read before the other makes its first request.
  const reply = ({ lastUserText, toolResults }: FauxRequest) =>
    toolResults.some((result) => result.toolName === 'read')
      ? fauxText('Done reading')
      : fauxToolCall('read', { path: `${lastUserText}.txt` })
  const t = createTestVela({
    files: { 'a.txt': big('AAA'), 'b.txt': big('BBB') },
    responses: [reply, reply, reply, reply],
  })
  await openSession(t, 'a')
  await openSession(t, 'b')

  await Promise.all([promptIdle(t, 'a', 'a'), promptIdle(t, 'b', 'b')])

  const db = openDatabase({ path: join(t.dataDir, 'vela.db'), readonly: true })
  try {
    const recorded = (id: string) =>
      JSON.stringify(
        db.all<{ content_json: string }>(
          'SELECT content_json FROM vela_messages WHERE session_id = ?',
          id,
        ),
      ) +
      JSON.stringify(
        db.all<{ result_json: string | null }>(
          'SELECT result_json FROM vela_tool_calls WHERE session_id = ?',
          id,
        ),
      )
    const inA = recorded('a')
    const inB = recorded('b')
    expect(inA).toContain('AAA')
    expect(inA).not.toContain('BBB')
    expect(inB).toContain('BBB')
    expect(inB).not.toContain('AAA')
  } finally {
    db.close()
  }
})

test('saved sessions are listed newest first with name, size and first message', async () => {
  const t = createTestVela({ responses: [fauxText('one'), fauxText('two')] })
  await openSession(t, 'older')
  await promptIdle(t, 'older', 'Question from the first session')
  await Bun.sleep(5)
  await openSession(t, 'newer')
  await t.runtime.sessions.rename('newer', 'Refactor discussion')
  await promptIdle(t, 'newer', 'Question from the second session')

  const list = await t.runtime.sessions.listSummaries()

  expect(list.map((s) => s.id)).toEqual(['newer', 'older'])
  expect(list[0]).toMatchObject({
    id: 'newer',
    name: 'Refactor discussion',
    messageCount: 2,
    firstMessage: 'Question from the second session',
  })

  // The name is saved with the session and restored on reopen
  await t.cleanup({ keepDir: true })
  const resumed = createTestVela({ cwd: t.cwd })
  try {
    await resumed.ready()
    expect((await resumed.runtime.sessions.get('newer'))?.name).toBe(
      'Refactor discussion',
    )
    expect((await resumed.runtime.sessions.inspect('newer')).name).toBe(
      'Refactor discussion',
    )
  } finally {
    await resumed.cleanup()
    rmSync(t.cwd, { recursive: true, force: true })
  }
})

test('session summaries carry the working directory and channel bindings survive restarts', async () => {
  const t = createTestVela({
    responses: [fauxText('one'), fauxText('two'), fauxText('three')],
  })
  mkdirSync(join(t.cwd, 'first'))
  mkdirSync(join(t.cwd, 'second'))
  await openSession(t, 'first-folder', { cwd: 'first' })
  await promptIdle(t, 'first-folder', 'from the first folder')
  await openSession(t, 'second-folder', { cwd: 'second' })
  await promptIdle(t, 'second-folder', 'from the second folder')
  await openSession(t, 'channel-chat')
  await t.runtime.bindings.upsert({
    channel: 'fake',
    externalId: 'chat-1',
    kind: 'direct',
    sessionId: 'channel-chat',
  })
  await promptIdle(t, 'channel-chat', 'from a chat')

  const list = await t.runtime.sessions.listSummaries()
  const byId = (id: string) => list.find((summary) => summary.id === id)
  expect(byId('first-folder')).toMatchObject({ cwd: join(t.cwd, 'first') })
  expect(byId('second-folder')).toMatchObject({ cwd: join(t.cwd, 'second') })
  expect(byId('channel-chat')).toMatchObject({ cwd: t.cwd })
  expect((await t.runtime.sessions.inspect('channel-chat')).channel).toBe(
    'fake',
  )
  expect(
    (await t.runtime.sessions.inspect('first-folder')).channel,
  ).toBeUndefined()

  await t.cleanup({ keepDir: true })
  const restarted = createTestVela({ cwd: t.cwd })
  try {
    await restarted.ready()
    expect(
      (await restarted.runtime.sessions.inspect('channel-chat')).channel,
    ).toBe('fake')
    expect(await restarted.runtime.bindings.list({ channel: 'fake' })).toEqual([
      expect.objectContaining({
        channel: 'fake',
        externalId: 'chat-1',
        sessionId: 'channel-chat',
      }),
    ])
  } finally {
    await restarted.cleanup()
    rmSync(t.cwd, { recursive: true, force: true })
  }
})

test('archived sessions leave the list, survive a restart and keep their history', async () => {
  const t = createTestVela({ responses: [fauxText('one'), fauxText('two')] })
  await openSession(t, 'keep')
  await promptIdle(t, 'keep', 'keep this one')
  await Bun.sleep(5)
  await openSession(t, 'archived')
  await promptIdle(t, 'archived', 'hide this one')

  await t.runtime.sessions.setArchived('archived', true)

  expect((await t.runtime.sessions.listSummaries()).map((s) => s.id)).toEqual([
    'keep',
  ])
  const withArchived = await t.runtime.sessions.listSummaries({
    includeArchived: true,
  })
  expect(withArchived.map((s) => s.id)).toEqual(['archived', 'keep'])
  expect(withArchived[0]).toMatchObject({ archived: true, messageCount: 2 })

  // A new runtime on the same data directory still sees the flag; the messages are all there
  await t.cleanup({ keepDir: true })
  const restarted = createTestVela({ cwd: t.cwd, sessionId: 'archived' })
  try {
    await restarted.ready()
    expect(
      (await restarted.runtime.sessions.listSummaries()).map((s) => s.id),
    ).toEqual(['keep'])
    expect(restarted.messages.map((m) => m.role)).toEqual(['user', 'assistant'])

    // Unarchiving brings it back
    await restarted.runtime.sessions.setArchived('archived', false)
    expect(
      (await restarted.runtime.sessions.listSummaries()).map((s) => s.id),
    ).toEqual(['archived', 'keep'])
  } finally {
    await restarted.cleanup()
    rmSync(t.cwd, { recursive: true, force: true })
  }
})

test('SessionStore.setArchived retries a write that failed before it resolves', async () => {
  const db = openDatabase({ path: ':memory:' })
  try {
    const t = createTestVela({
      db,
      ephemeralSessions: true,
      sessionId: 's',
      responses: [fauxText('one')],
    })
    await t.run('one')
    const store = new SessionStore('s', db)
    await store.loadSaved()

    db.exec(`
      CREATE TRIGGER fail_archive BEFORE UPDATE OF archived ON sessions
      BEGIN
        SELECT RAISE(ABORT, 'disk full');
      END;
    `)
    await expect(store.setArchived(true)).rejects.toThrow('disk full')
    db.exec('DROP TRIGGER fail_archive;')
    await store.setArchived(true)
    expect(
      (await t.runtime.sessions.listSummaries({ includeArchived: true })).find(
        (summary) => summary.id === 's',
      )?.archived,
    ).toBe(true)
    await t.cleanup()
  } finally {
    db.close()
  }
})

test('runtime.sessions.messages paginates committed session history', async () => {
  const t = createTestVela({
    responses: [fauxText('a1'), fauxText('a2'), fauxText('a3')],
  })
  await t.run('q1')
  await t.run('q2')
  await t.run('q3')

  const page1 = await t.runtime.sessions.messages({
    sessionId: t.sessionId,
    limit: 4,
  })
  expect(page1.messages).toHaveLength(4)
  expect(page1.nextCursor).toBeTruthy()
  const page2 = await t.runtime.sessions.messages({
    sessionId: t.sessionId,
    limit: 4,
    cursor: page1.nextCursor,
  })
  expect(page2.messages).toHaveLength(2)
})
