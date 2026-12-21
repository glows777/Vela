import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  connectRuntime,
  DAEMON_PROTOCOL_VERSION,
  startDaemonServer,
} from '../../../src/daemon/index.ts'
import { openDatabase, type VelaDatabase } from '../../../src/db/index.ts'
import { listRuntimeOrChannelMessages } from '../../../src/runtime/channel-control.ts'
import type { ChannelAdapter } from '../../../src/runtime/channels.ts'
import {
  ChannelBindingStore,
  SessionStoreControl,
} from '../../../src/runtime/domain.ts'
import {
  type ListEventsOptions,
  RuntimeEventBus,
} from '../../../src/runtime/event-bus.ts'
import { listRuntimeSessionMessages } from '../../../src/runtime/messages.ts'
import { createRuntime } from '../../../src/runtime-sdk.ts'
import type { VelaRuntime } from '../../../src/runtime-sdk-types.ts'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const task of cleanups.splice(0).reverse()) {
    await task()
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function insertMessage(
  db: VelaDatabase,
  input: {
    sessionId: string
    id: string
    parentId: string | null
    seq: number
    role?: 'user' | 'assistant' | null
    kind?: 'message' | 'custom'
    text?: string
  },
): void {
  const kind = input.kind ?? 'message'
  const content =
    kind === 'message'
      ? { content: input.text ?? input.id }
      : { customType: 'meta', data: { ok: true } }
  db.run(
    `INSERT INTO vela_messages (
       session_id, id, parent_id, seq, run_id, kind, role, content_json,
       include_in_context, created_at
     ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, 1, ?)`,
    input.sessionId,
    input.id,
    input.parentId,
    input.seq,
    kind,
    kind === 'message' ? (input.role ?? 'user') : null,
    JSON.stringify(content),
    new Date().toISOString(),
  )
}

function seedFixture(db: VelaDatabase, sessionId: string): void {
  const now = new Date().toISOString()
  db.run(
    `INSERT INTO sessions (id, kind, created_at, updated_at) VALUES (?, 'chat', ?, ?)`,
    sessionId,
    now,
    now,
  )
  // Active branch (5 visible messages): m1(1) -> m2(2) -> m4(5) -> m5(7) -> m6(8)
  // Plus off-branch rows (off-a(3), off-b(4)) and hidden kind='custom' row (hidden(6)).
  insertMessage(db, { sessionId, id: 'm1', parentId: null, seq: 1 })
  insertMessage(db, {
    sessionId,
    id: 'm2',
    parentId: 'm1',
    seq: 2,
    role: 'assistant',
  })
  insertMessage(db, { sessionId, id: 'off-a', parentId: 'm2', seq: 3 })
  insertMessage(db, {
    sessionId,
    id: 'off-b',
    parentId: 'off-a',
    seq: 4,
    role: 'assistant',
  })
  insertMessage(db, { sessionId, id: 'm4', parentId: 'm2', seq: 5 })
  insertMessage(db, {
    sessionId,
    id: 'hidden',
    parentId: 'm4',
    seq: 6,
    kind: 'custom',
  })
  insertMessage(db, {
    sessionId,
    id: 'm5',
    parentId: 'hidden',
    seq: 7,
    role: 'assistant',
  })
  insertMessage(db, { sessionId, id: 'm6', parentId: 'm5', seq: 8 })
  db.run(
    'UPDATE sessions SET leaf_message_id = ? WHERE id = ?',
    'm6',
    sessionId,
  )

  // Durable events including malformed payload_json on excluded types to prove
  // SQL filtering runs before JSON.parse and vela_messages lookups.
  const bus = new RuntimeEventBus(db)
  bus.append({
    sessionId,
    projectId: null,
    payload: { type: 'run_started', runId: 'r1', trigger: 'user' },
  })
  db.run(
    `INSERT INTO events (session_id, project_id, run_id, type, payload_json, created_at)
     VALUES (?, NULL, 'r1', 'tool_finished', '{not-valid-json', ?)`,
    sessionId,
    now,
  )
  bus.append({
    sessionId,
    projectId: null,
    payload: { type: 'run_finished', runId: 'r1', status: 'completed' },
  })
  db.run(
    `INSERT INTO events (session_id, project_id, run_id, type, payload_json, created_at)
     VALUES (?, NULL, 'r2', 'message_committed', '{also-invalid', ?)`,
    sessionId,
    now,
  )
  bus.append({
    sessionId,
    projectId: null,
    payload: { type: 'run_finished', runId: 'r2', status: 'failed' },
  })
}

async function assertRuntimeQueries(
  rt: VelaRuntime,
  sessionId: string,
): Promise<void> {
  const page1 = await rt.sessions.messages({
    sessionId,
    recent: true,
    limit: 2,
  })
  expect(page1.messages.map((m) => m.id)).toEqual(['m5', 'm6'])
  expect(page1.prevCursor).toBe('7')
  expect(page1.nextCursor).toBeUndefined()

  const page2 = await rt.sessions.messages({
    sessionId,
    before: page1.prevCursor,
    limit: 2,
  })
  expect(page2.messages.map((m) => m.id)).toEqual(['m2', 'm4'])
  expect(page2.prevCursor).toBe('2')

  const page3 = await rt.sessions.messages({
    sessionId,
    before: page2.prevCursor,
    limit: 2,
  })
  expect(page3.messages.map((m) => m.id)).toEqual(['m1'])
  expect('prevCursor' in page3).toBe(false)

  const beforeZero = await rt.sessions.messages({
    sessionId,
    before: '0',
    limit: 2,
  })
  expect(beforeZero).toEqual({ messages: [] })

  // Invalid combinations and malformed `before` cursors fail loudly.
  for (const invalid of [
    { sessionId, before: '7', cursor: '1' },
    { sessionId, before: '7', cursor: 'db:1' },
    { sessionId, before: '7', cursor: 'persisted-window:1' },
    { sessionId, before: '7', recent: true },
    { sessionId, before: '7', recent: false },
    { sessionId, before: '7', aroundMessageId: 'm4' },
  ]) {
    await expect(rt.sessions.messages(invalid)).rejects.toThrow(
      /cannot be combined/,
    )
  }
  for (const badBefore of [
    '',
    'abc',
    '-1',
    '1.5',
    'db:7',
    ' 7 ',
    '9007199254740993',
    7 as unknown as string,
    null as unknown as string,
  ]) {
    await expect(
      rt.sessions.messages({ sessionId, before: badBefore }),
    ).rejects.toThrow(/Invalid messages before/)
  }

  // Unfiltered events.list hits the malformed row; filtered queries skip it.
  await expect(rt.events.list({ sessionId })).rejects.toThrow()

  const latestFinished = await rt.events.list({
    sessionId,
    types: ['run_finished'],
    order: 'desc',
    limit: 1,
  })
  expect(latestFinished).toHaveLength(1)
  expect(latestFinished[0]).toMatchObject({
    type: 'run_finished',
    runId: 'r2',
    status: 'failed',
  })

  const ascLifecycle = await rt.events.list({
    sessionId,
    types: ['run_started', 'run_finished', 'run_finished'],
  })
  expect(ascLifecycle.map((e) => `${e.seq}:${e.type}`)).toEqual([
    '1:run_started',
    '3:run_finished',
    '5:run_finished',
  ])

  const descAfter = await rt.events.list({
    sessionId,
    types: ['run_started', 'run_finished'],
    afterSeq: 1,
    order: 'desc',
  })
  expect(descAfter.map((e) => e.seq)).toEqual([5, 3])

  expect(await rt.events.list({ sessionId, types: [] })).toEqual([])

  const badEventOpts: ListEventsOptions[] = [
    { sessionId, order: 'ASC' as 'asc' },
    { sessionId, order: 'invalid' as 'asc' },
    { sessionId, order: null as unknown as 'asc' },
    { sessionId, types: [], order: 'invalid' as 'asc' },
    { sessionId, types: [], limit: 0 },
    { sessionId, types: 'run_finished' as unknown as [] },
    { sessionId, types: null as unknown as [] },
    { sessionId, types: [''] as unknown as ListEventsOptions['types'] },
    { sessionId, types: ['   '] as unknown as ListEventsOptions['types'] },
    {
      sessionId,
      types: ['run_finished', 123] as unknown as ListEventsOptions['types'],
    },
    {
      sessionId,
      types: ['run_finished', null] as unknown as ListEventsOptions['types'],
    },
  ]
  for (const badOpts of badEventOpts) {
    await expect(rt.events.list(badOpts)).rejects.toThrow(/Invalid events/)
  }
}

test('listRuntimeSessionMessages handles exact page multiples, empty sessions, and channel bypass', async () => {
  const db = openDatabase({ path: ':memory:' })
  cleanups.push(() => db.close())
  const now = new Date().toISOString()

  db.run(
    `INSERT INTO sessions (id, kind, created_at, updated_at) VALUES ('s-even', 'chat', ?, ?)`,
    now,
    now,
  )
  for (let i = 1; i <= 4; i++) {
    insertMessage(db, {
      sessionId: 's-even',
      id: `e${i}`,
      parentId: i === 1 ? null : `e${i - 1}`,
      seq: i,
    })
  }
  db.run(`UPDATE sessions SET leaf_message_id = 'e4' WHERE id = 's-even'`)
  const tail = listRuntimeSessionMessages(db, {
    sessionId: 's-even',
    recent: true,
    limit: 2,
  })
  expect(tail.messages.map((m) => m.id)).toEqual(['e3', 'e4'])
  expect(tail.prevCursor).toBe('3')
  const head = listRuntimeSessionMessages(db, {
    sessionId: 's-even',
    before: tail.prevCursor,
    limit: 2,
  })
  expect(head.messages.map((m) => m.id)).toEqual(['e1', 'e2'])
  expect('prevCursor' in head).toBe(false)

  // Empty/reset session (null leaf_message_id) still validates `before`.
  db.run(
    `INSERT INTO sessions (id, kind, created_at, updated_at) VALUES ('s-empty', 'chat', ?, ?)`,
    now,
    now,
  )
  expect(
    listRuntimeSessionMessages(db, { sessionId: 's-empty', before: '10' }),
  ).toEqual({ messages: [] })
  expect(() =>
    listRuntimeSessionMessages(db, { sessionId: 's-empty', before: 'bad' }),
  ).toThrow(/Invalid messages before/)

  // Channel-bound session bypasses adapter.listMessages when `before` is passed.
  const bindings = new ChannelBindingStore(db)
  const sessions = new SessionStoreControl(db)
  bindings.upsert({
    channel: 'lark',
    externalId: 'chat-1',
    kind: 'direct',
    sessionId: 's-even',
    enabled: true,
  })
  let adapterCalls = 0
  const adapter: ChannelAdapter = {
    name: 'lark',
    start: async () => {},
    stop: async () => {},
    deliver: async () => {
      throw new Error('channel adapter must not deliver in this test')
    },
    listMessages: async () => {
      adapterCalls++
      throw new Error('channel adapter must not be queried for before')
    },
  }
  const page = await listRuntimeOrChannelMessages(
    db,
    sessions,
    bindings,
    new Map([['lark', adapter]]),
    { sessionId: 's-even', before: '4', limit: 2 },
  )
  expect(adapterCalls).toBe(0)
  expect(page.messages.map((m) => m.id)).toEqual(['e2', 'e3'])
  expect(page.prevCursor).toBe('2')

  // Sparse arrays in RuntimeEventBus.list are rejected loudly.
  const bus = new RuntimeEventBus(db)
  const sparse = new Array(1) as 'run_finished'[]
  expect(() => bus.list({ sessionId: 's-even', types: sparse })).toThrow(
    /Invalid events types/,
  )
})

test('backward message pagination and filtered/ordered event queries work locally and over daemon IPC (protocol v14)', async () => {
  expect(DAEMON_PROTOCOL_VERSION).toBe(14)

  const agentDir = makeTempDir('vhq-rt-')
  const sessionId = 's-hq'
  const seedDb = openDatabase({ path: join(agentDir, 'vela.db') })
  try {
    seedFixture(seedDb, sessionId)
  } finally {
    seedDb.close()
  }

  const local = await createRuntime({
    agentDir,
    hostEnv: {},
    mcp: false,
    docs: false,
  })
  try {
    await assertRuntimeQueries(local, sessionId)
  } finally {
    await local.dispose()
  }

  const daemon = await startDaemonServer({
    agentDir,
    hostEnv: {},
    enableWebhooks: false,
    enableLark: false,
    docs: false,
    registerSignalHandlers: false,
  })
  cleanups.push(() => daemon.close('test-cleanup'))
  expect(daemon.hello.protocolVersion).toBe(14)

  // Handshake rejects protocol 13 client against protocol 14 daemon.
  await expect(
    connectRuntime({
      agentDir,
      socketPath: daemon.socketPath,
      autoStart: false,
      protocolVersion: 13,
    }),
  ).rejects.toThrow('expected 13, got 14')

  const client = await connectRuntime({
    agentDir,
    socketPath: daemon.socketPath,
    autoStart: false,
  })
  cleanups.push(() => client.dispose())
  await assertRuntimeQueries(client, sessionId)

  // Handshake rejects protocol 13 daemon against default protocol 14 client.
  const oldDir = makeTempDir('vhq-old-')
  const oldDaemon = await startDaemonServer({
    agentDir: oldDir,
    hostEnv: {},
    protocolVersion: 13,
    enableWebhooks: false,
    enableLark: false,
    docs: false,
    registerSignalHandlers: false,
  })
  cleanups.push(() => oldDaemon.close('test-cleanup'))
  await expect(
    connectRuntime({
      agentDir: oldDir,
      socketPath: oldDaemon.socketPath,
      autoStart: false,
    }),
  ).rejects.toThrow('expected 14, got 13')
})
