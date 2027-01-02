import { afterEach, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { tempDir } from '../../../../../test/support/vela.ts'
import {
  openDatabase,
  SCHEMA_VERSION,
  type VelaDatabase,
} from '../../../src/db/index.ts'
import { INITIAL_SCHEMA_SQL } from '../../../src/db/schema.ts'
import { queryBranchRows } from '../../../src/driver/session/db-store.ts'

const cleanup: {
  dir?: { cleanup(): void }
  db?: VelaDatabase
  child?: Bun.Subprocess
  reader?: { close(): Promise<void> }
}[] = []

afterEach(async () => {
  const items = cleanup.splice(0)
  const children = items
    .map((item) => item.child)
    .filter((child): child is Bun.Subprocess => child !== undefined)
  const steps: Array<() => void | Promise<void>> = []
  if (children.length > 0) steps.push(() => reapChildren(children))
  for (const item of items) {
    if (item.reader) {
      const reader = item.reader
      steps.push(() => reader.close())
    }
  }
  for (const item of items) {
    if (item.db) {
      const db = item.db
      steps.push(() => db.close())
    }
  }
  for (const item of items) {
    if (item.dir) {
      const dir = item.dir
      steps.push(() => dir.cleanup())
    }
  }
  await runCleanups(steps)
})

function openTempDb(name = 'vela.db') {
  const dir = tempDir('vela-s1c-db-')
  const dbPath = join(dir.path, 'nested', name)
  const db = openDatabase({ path: dbPath })
  cleanup.push({ dir, db })
  return { dir: dir.path, dbPath, db }
}

const EXPECTED_TABLES = [
  'approvals',
  'background_jobs',
  'blobs',
  'channel_bindings',
  'events',
  'inbox_events',
  'kv_meta',
  'oauth_registrations',
  'outbox',
  'runs',
  'schema_migrations',
  'sessions',
  'timers',
  'trusted_paths',
  'usage_records',
  'vela_messages',
  'vela_tool_calls',
]

test('openDatabase initializes WAL, pragmas, 0700/0600 permissions without mutating existing parent dir, and all runtime tables', () => {
  const parentDir = tempDir('vela-s1c-existing-')
  cleanup.push({ dir: parentDir })
  if (process.platform !== 'win32') {
    chmodSync(parentDir.path, 0o755)
  }
  const directPath = join(parentDir.path, 'direct.db')
  const directDb = openDatabase({ path: directPath })
  cleanup.push({ db: directDb })
  if (process.platform !== 'win32') {
    expect(statSync(parentDir.path).mode & 0o777).toBe(0o755)
    expect(statSync(directPath).mode & 0o777).toBe(0o600)
  }
  directDb.close()

  const { dir, dbPath, db } = openTempDb()
  expect(db.open).toBe(true)
  expect(db.schemaVersion).toBe(SCHEMA_VERSION)

  expect(
    db
      .get<{ journal_mode: string }>('PRAGMA journal_mode')
      ?.journal_mode.toLowerCase(),
  ).toBe('wal')
  expect(
    db.get<{ synchronous: number }>('PRAGMA synchronous')?.synchronous,
  ).toBe(1)
  expect(db.get<{ timeout: number }>('PRAGMA busy_timeout')?.timeout).toBe(5000)
  expect(
    db.get<{ foreign_keys: number }>('PRAGMA foreign_keys')?.foreign_keys,
  ).toBe(1)

  if (process.platform !== 'win32') {
    expect(statSync(join(dir, 'nested')).mode & 0o777).toBe(0o700)
    expect(statSync(dbPath).mode & 0o777).toBe(0o600)
    if (existsSync(`${dbPath}-wal`)) {
      expect(statSync(`${dbPath}-wal`).mode & 0o777).toBe(0o600)
    }
    if (existsSync(`${dbPath}-shm`)) {
      expect(statSync(`${dbPath}-shm`).mode & 0o777).toBe(0o600)
    }
  }

  const tables = db
    .all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .map((row) => row.name)
  expect(tables).toEqual(EXPECTED_TABLES)

  const migrations = db.all<{ version: number; name: string }>(
    'SELECT version, name FROM schema_migrations',
  )
  expect(migrations).toEqual([
    { version: 1, name: '001_initial' },
    { version: 2, name: '002_worktrees' },
    { version: 3, name: '003_cli_workspace_sessions' },
    { version: 4, name: '004_message_search' },
    { version: 5, name: '005_retire_legacy_core' },
  ])
  expect(Object.getPrototypeOf(migrations[0])).toBe(Object.prototype)

  db.close()
  expect(db.open).toBe(false)
  expect(() => db.get('SELECT 1')).toThrow('already closed')
})

test('openDatabase supports :memory:, idempotent re-open, readonly guards, and rejects newer schemas', () => {
  const mem = openDatabase({ path: ':memory:' })
  cleanup.push({ db: mem })
  expect(mem.schemaVersion).toBe(SCHEMA_VERSION)
  expect(
    mem.get<{ foreign_keys: number }>('PRAGMA foreign_keys')?.foreign_keys,
  ).toBe(1)

  const { dbPath, db } = openTempDb()
  db.run(
    "INSERT INTO kv_meta (key, value_json, updated_at) VALUES ('k', '1', '2026-11-24T00:00:00Z')",
  )
  db.close()

  const reopened = openDatabase({ path: dbPath })
  cleanup.push({ db: reopened })
  expect(reopened.schemaVersion).toBe(SCHEMA_VERSION)
  expect(
    reopened.get<{ value_json: string }>(
      "SELECT value_json FROM kv_meta WHERE key = 'k'",
    )?.value_json,
  ).toBe('1')
  reopened.close()

  const ro = openDatabase({ path: dbPath, readonly: true })
  cleanup.push({ db: ro })
  expect(
    ro.transaction(
      () =>
        ro.get<{ value_json: string }>(
          "SELECT value_json FROM kv_meta WHERE key = 'k'",
        )?.value_json,
    ),
  ).toBe('1')
  expect(() => ro.transaction(() => {}, 'IMMEDIATE')).toThrow('read-only')
  ro.close()

  const dir = tempDir('vela-s1c-ro-')
  cleanup.push({ dir })
  const unmigratedPath = join(dir.path, 'empty.db')
  const rawEmpty = new DatabaseSync(unmigratedPath)
  rawEmpty.close()
  expect(() => openDatabase({ path: unmigratedPath, readonly: true })).toThrow(
    'cannot be migrated in read-only mode',
  )

  const futurePath = join(dir.path, 'future.db')
  const rawFuture = new DatabaseSync(futurePath)
  rawFuture.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 5}`)
  rawFuture.close()
  expect(() => openDatabase({ path: futurePath })).toThrow(
    'newer than supported version',
  )
})

test('nested SAVEPOINT transactions isolate inner rollback, revert outer rollback, and reject async callbacks', async () => {
  const { db } = openTempDb()
  const now = '2026-11-24T00:00:00Z'

  db.transaction(() => {
    db.run(
      'INSERT INTO kv_meta (key, value_json, updated_at) VALUES (?, ?, ?)',
      'outer',
      '"ok"',
      now,
    )
    expect(() =>
      db.transaction(() => {
        db.run(
          'INSERT INTO kv_meta (key, value_json, updated_at) VALUES (?, ?, ?)',
          'inner_fail',
          '"nope"',
          now,
        )
        throw new Error('boom-inner')
      }),
    ).toThrow('boom-inner')

    expect(() =>
      db.transaction((async () => {
        await Promise.resolve()
        db.run(
          'INSERT INTO kv_meta (key, value_json, updated_at) VALUES (?, ?, ?)',
          'inner_async',
          '"nope"',
          now,
        )
      }) as unknown as () => void),
    ).toThrow('synchronous')

    db.transaction(() => {
      db.run(
        'INSERT INTO kv_meta (key, value_json, updated_at) VALUES (?, ?, ?)',
        'inner_ok',
        '"yes"',
        now,
      )
    })
  })

  await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 10))
  expect(
    db
      .all<{ key: string }>('SELECT key FROM kv_meta ORDER BY key')
      .map((r) => r.key),
  ).toEqual(['inner_ok', 'outer'])

  expect(() =>
    db.transaction((async () => {
      await Promise.resolve()
      db.run(
        'INSERT INTO kv_meta (key, value_json, updated_at) VALUES (?, ?, ?)',
        'outer_async',
        '"nope"',
        now,
      )
    }) as unknown as () => void),
  ).toThrow('synchronous')
  await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 10))
  expect(
    db.get<{ key: string }>(
      "SELECT key FROM kv_meta WHERE key = 'outer_async'",
    ),
  ).toBeUndefined()

  expect(() =>
    db.transaction(() => {
      db.run(
        'INSERT INTO kv_meta (key, value_json, updated_at) VALUES (?, ?, ?)',
        'outer_fail',
        '"nope"',
        now,
      )
      throw new Error('boom-outer')
    }),
  ).toThrow('boom-outer')
  expect(
    db.get<{ key: string }>("SELECT key FROM kv_meta WHERE key = 'outer_fail'"),
  ).toBeUndefined()
})

test('enforces NOT NULL primary keys, partial unique indexes, and CASCADE / SET NULL foreign keys', () => {
  const { db } = openTempDb()
  const now = '2026-11-24T00:00:00Z'

  expect(() =>
    db.run(
      "INSERT INTO sessions (id, kind, created_at, updated_at) VALUES (NULL, 'chat', ?, ?)",
      now,
      now,
    ),
  ).toThrow()

  db.transaction(() => {
    db.run(
      "INSERT INTO sessions (id, kind, created_at, updated_at) VALUES ('s_hub', 'hub', ?, ?)",
      now,
      now,
    )
    db.run(
      "INSERT INTO sessions (id, parent_session_id, kind, created_at, updated_at) VALUES ('s1', 's_hub', 'work', ?, ?)",
      now,
      now,
    )
  })
  db.run(
    "INSERT INTO runs (id, session_id, trigger, status, started_at, updated_at) VALUES ('r1', 's1', 'user', 'running', ?, ?)",
    now,
    now,
  )
  db.run(
    "INSERT INTO usage_records (id, session_id, kind, model, created_at) VALUES ('u1', 's1', 'main', 'deepseek-flash', ?)",
    now,
  )

  // Multiple NULL dedupe_keys allowed; duplicate non-null rejected
  db.run(
    "INSERT INTO inbox_events (id, session_id, source, dedupe_key, payload_json, created_at) VALUES ('i1', 's1', 'user', NULL, '{}', ?)",
    now,
  )
  db.run(
    "INSERT INTO inbox_events (id, session_id, source, dedupe_key, payload_json, created_at) VALUES ('i2', 's1', 'user', NULL, '{}', ?)",
    now,
  )
  db.run(
    "INSERT INTO inbox_events (id, session_id, source, dedupe_key, payload_json, created_at) VALUES ('i3', 's1', 'lark', 'msg_1', '{}', ?)",
    now,
  )
  expect(() =>
    db.run(
      "INSERT INTO inbox_events (id, session_id, source, dedupe_key, payload_json, created_at) VALUES ('i4', 's1', 'lark', 'msg_1', '{}', ?)",
      now,
    ),
  ).toThrow()

  db.run(
    "INSERT INTO channel_bindings (id, channel, external_id, kind, session_id, created_at, updated_at) VALUES ('b1', 'lark', 'oc_1', 'group', 's_hub', ?, ?)",
    now,
    now,
  )
  expect(() =>
    db.run(
      "INSERT INTO channel_bindings (id, channel, external_id, kind, session_id, created_at, updated_at) VALUES ('b2', 'lark', 'oc_1', 'group', 's_hub', ?, ?)",
      now,
      now,
    ),
  ).toThrow()
  // Multiple topic bindings under the same group chat coexist while duplicate thread_ids fail
  db.run(
    "INSERT INTO channel_bindings (id, channel, external_id, thread_id, kind, session_id, created_at, updated_at) VALUES ('b_t1', 'lark', 'oc_1', 'om_thread_1', 'group', 's1', ?, ?)",
    now,
    now,
  )
  db.run(
    "INSERT INTO channel_bindings (id, channel, external_id, thread_id, kind, session_id, created_at, updated_at) VALUES ('b_t2', 'lark', 'oc_1', 'om_thread_2', 'group', 's1', ?, ?)",
    now,
    now,
  )
  expect(() =>
    db.run(
      "INSERT INTO channel_bindings (id, channel, external_id, thread_id, kind, session_id, created_at, updated_at) VALUES ('b_t1_dup', 'lark', 'oc_1', 'om_thread_1', 'group', 's1', ?, ?)",
      now,
      now,
    ),
  ).toThrow()

  db.run(
    "INSERT INTO vela_tool_calls (id, session_id, run_id, assistant_message_id, tool_call_id, call_index, tool_name, input_json, status, created_at, updated_at) VALUES ('tc1', 's1', 'r1', 'm1', 'call_1', 0, 'read', '{}', 'pending', ?, ?)",
    now,
    now,
  )
  expect(() =>
    db.run(
      "INSERT INTO vela_tool_calls (id, session_id, run_id, assistant_message_id, tool_call_id, call_index, tool_name, input_json, status, created_at, updated_at) VALUES ('tc2', 's1', 'r1', 'm1', 'call_1', 1, 'read', '{}', 'pending', ?, ?)",
      now,
      now,
    ),
  ).toThrow()

  // Deleting hub session nulls channel_bindings.session_id and child parent_session_id
  db.run("DELETE FROM sessions WHERE id = 's_hub'")
  expect(
    db.get<{ session_id: string | null }>(
      "SELECT session_id FROM channel_bindings WHERE id = 'b1'",
    )?.session_id,
  ).toBeNull()
  expect(
    db.get<{ parent_session_id: string | null }>(
      "SELECT parent_session_id FROM sessions WHERE id = 's1'",
    )?.parent_session_id,
  ).toBeNull()

  // Deleting work session cascades runs/inbox/tool_calls and nulls usage_records.session_id
  db.run("DELETE FROM sessions WHERE id = 's1'")
  expect(db.get<{ n: number }>('SELECT count(*) AS n FROM runs')?.n).toBe(0)
  expect(
    db.get<{ n: number }>('SELECT count(*) AS n FROM inbox_events')?.n,
  ).toBe(0)
  expect(
    db.get<{ n: number }>('SELECT count(*) AS n FROM vela_tool_calls')?.n,
  ).toBe(0)
  expect(
    db.get<{ session_id: string | null }>(
      "SELECT session_id FROM usage_records WHERE id = 'u1'",
    ),
  ).toEqual({ session_id: null })
})

test('composite (session_id, id) allows identical 8-char IDs across sessions and recursive CTE reconstructs compacted branch without prefix or siblings', () => {
  const { db } = openTempDb()
  const now = '2026-11-24T00:00:00Z'
  for (const sid of ['s1', 's2']) {
    db.run(
      "INSERT INTO sessions (id, kind, created_at, updated_at) VALUES (?, 'chat', ?, ?)",
      sid,
      now,
      now,
    )
  }

  const rows: [string, string, string | null, number, string, string | null][] =
    [
      ['s1', 'a1b2c3d4', null, 1, 'message', null], // pre-compaction prefix (excluded)
      ['s1', 'b2c3d4e5', 'a1b2c3d4', 2, 'message', null], // first_kept_id
      ['s1', 'sib00001', 'b2c3d4e5', 3, 'message', null], // sibling branch (excluded)
      ['s1', 'c3d4e5f6', 'b2c3d4e5', 4, 'compaction', 'b2c3d4e5'],
      ['s1', 'd4e5f607', 'c3d4e5f6', 5, 'message', null],
      ['s2', 'a1b2c3d4', null, 1, 'message', null],
    ]
  for (const [sid, id, parentId, seq, kind, firstKept] of rows) {
    db.run(
      `INSERT INTO vela_messages (session_id, id, parent_id, seq, kind, role, content_json, first_kept_id, created_at)
       VALUES (?, ?, ?, ?, ?, 'user', ?, ?, ?)`,
      sid,
      id,
      parentId,
      seq,
      kind,
      JSON.stringify({ role: 'user', content: `${sid}:${id}` }),
      firstKept,
      now,
    )
  }

  // Reconstruct active branch starting at compaction's kept boundary (plus the compaction node itself)
  const effectiveContext = db.all<{ id: string; kind: string }>(
    `WITH RECURSIVE branch(id, parent_id, seq, kind, first_kept_id) AS (
       SELECT id, parent_id, seq, kind, first_kept_id FROM vela_messages WHERE session_id = 's1' AND id = 'd4e5f607'
       UNION ALL
       SELECT m.id, m.parent_id, m.seq, m.kind, m.first_kept_id
       FROM vela_messages m
       JOIN branch b ON m.session_id = 's1' AND m.id = b.parent_id
     ),
     latest_compaction AS (
       SELECT b.seq AS cmp_seq, fk.seq AS kept_seq
       FROM branch b
       JOIN branch fk ON fk.id = b.first_kept_id
       WHERE b.kind = 'compaction'
       ORDER BY b.seq DESC
       LIMIT 1
     )
     SELECT b.id, b.kind
     FROM branch b, latest_compaction c
     WHERE b.seq >= c.kept_seq
     ORDER BY b.seq ASC`,
  )
  expect(effectiveContext.map((r) => r.id)).toEqual([
    'b2c3d4e5',
    'c3d4e5f6',
    'd4e5f607',
  ])
})

test('Node.js and Bun independently initialize WAL DBs, cross-reopen each other, and handle concurrent writers', () => {
  const dir = tempDir('vela-s1c-node-parity-')
  cleanup.push({ dir })
  const nodeDbPath = join(dir.path, 'node.db')
  const bunDbPath = join(dir.path, 'bun.db')
  const dbModule = join(import.meta.dir, '../../../src/db/index.ts')
  mkdirSync(dir.path, { recursive: true })

  const probe = (dbPath: string, tag: string) => `
    import { openDatabase } from ${JSON.stringify(dbModule)};
    const db = openDatabase({ path: ${JSON.stringify(dbPath)} });
    const now = '2026-11-24T00:00:00Z';
    db.transaction(() => {
      db.run("INSERT OR IGNORE INTO sessions (id, name, kind, created_at, updated_at) VALUES (?, ?, 'chat', ?, ?)", ${JSON.stringify(tag)}, ${JSON.stringify(tag)}, now, now);
    });
    const mode = db.get('PRAGMA journal_mode')?.journal_mode;
    const sync = db.get('PRAGMA synchronous')?.synchronous;
    const timeout = db.get('PRAGMA busy_timeout')?.timeout;
    const fk = db.get('PRAGMA foreign_keys')?.foreign_keys;
    const tables = db.all("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")[0].n;
    const version = db.schemaVersion;
    db.close();
    console.log(JSON.stringify({ mode, sync, timeout, fk, tables, version }));
  `

  const nodeInit = spawnSync(
    'node',
    ['--input-type=module', '-e', probe(nodeDbPath, 'from-node')],
    {
      encoding: 'utf8',
    },
  )
  expect(nodeInit.status).toBe(0)
  const bunInit = spawnSync('bun', ['--eval', probe(bunDbPath, 'from-bun')], {
    encoding: 'utf8',
  })
  expect(bunInit.status).toBe(0)

  const expected = {
    mode: 'wal',
    sync: 1,
    timeout: 5000,
    fk: 1,
    tables: EXPECTED_TABLES.length,
    version: SCHEMA_VERSION,
  }
  expect(JSON.parse(nodeInit.stdout.trim())).toEqual(expected)
  expect(JSON.parse(bunInit.stdout.trim())).toEqual(expected)

  // Cross-reopen Node DB in Bun and Bun DB in Node
  const bunReadsNode = openDatabase({ path: nodeDbPath })
  cleanup.push({ db: bunReadsNode })
  expect(
    bunReadsNode.get<{ id: string }>(
      "SELECT id FROM sessions WHERE id = 'from-node'",
    )?.id,
  ).toBe('from-node')
  bunReadsNode.close()

  const nodeReadsBun = spawnSync(
    'node',
    [
      '--input-type=module',
      '-e',
      `import { openDatabase } from ${JSON.stringify(dbModule)}; const db = openDatabase({ path: ${JSON.stringify(bunDbPath)} }); console.log(db.get("SELECT id FROM sessions WHERE id = 'from-bun'")?.id); db.close();`,
    ],
    { encoding: 'utf8' },
  )
  expect(nodeReadsBun.status).toBe(0)
  expect(nodeReadsBun.stdout.trim()).toBe('from-bun')

  // Two connections concurrently writing with busy_timeout succeed without SQLITE_BUSY
  const c1 = openDatabase({ path: nodeDbPath })
  const c2 = openDatabase({ path: nodeDbPath })
  cleanup.push({ db: c1 }, { db: c2 })
  c1.transaction(() => {
    c1.run(
      "INSERT INTO kv_meta (key, value_json, updated_at) VALUES ('c1', '1', '2026-11-24T00:00:00Z')",
    )
  })
  c2.transaction(() => {
    c2.run(
      "INSERT INTO kv_meta (key, value_json, updated_at) VALUES ('c2', '2', '2026-11-24T00:00:00Z')",
    )
  })
  expect(
    c1
      .all<{ key: string }>(
        "SELECT key FROM kv_meta WHERE key IN ('c1', 'c2') ORDER BY key",
      )
      .map((r) => r.key),
  ).toEqual(['c1', 'c2'])
})

test('tolerates concurrent absent-path database creation (EEXIST)', async () => {
  const dir = tempDir('vela-s1c-race-')
  cleanup.push({ dir })
  const dbPath = join(dir.path, 'sub', 'race.db')
  const opened = await Promise.all([
    Promise.resolve().then(() => openDatabase({ path: dbPath })),
    Promise.resolve().then(() => openDatabase({ path: dbPath })),
  ])
  for (const db of opened) cleanup.push({ db })
  expect(opened[0].schemaVersion).toBe(SCHEMA_VERSION)
  expect(opened[1].schemaVersion).toBe(SCHEMA_VERSION)
})

test('s1c audit schema fixes: oauth_registrations, ON DELETE SET NULL, run triggers, tool_calls key, status indexes, migration tx re-check', async () => {
  const { applyMigrations } = await import('../../../src/db/migrations.ts')
  const { db } = openTempDb('audit-schema.db')

  // oauth_registrations exists and accepts CRUD
  db.run(
    "INSERT INTO oauth_registrations (provider, client_id, host_id, subject, updated_at) VALUES ('openai-chatgpt', 'cid-1', 'host-1', 'sub-1', '2026-11-24T00:00:00Z')",
  )
  expect(
    db.get<{ client_id: string }>(
      "SELECT client_id FROM oauth_registrations WHERE provider = 'openai-chatgpt'",
    ),
  ).toEqual({ client_id: 'cid-1' })

  // Status-leading indexes exist
  const indexes = db
    .all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_inbox_status_created', 'idx_runs_status', 'idx_bg_jobs_status', 'idx_vela_tool_calls_active_status')",
    )
    .map((r) => r.name)
  expect(indexes.sort()).toEqual([
    'idx_bg_jobs_status',
    'idx_inbox_status_created',
    'idx_runs_status',
    'idx_vela_tool_calls_active_status',
  ])

  // channel_bindings.session_id uses ON DELETE SET NULL
  db.run(
    "INSERT INTO sessions (id, kind, state, created_at, updated_at) VALUES ('sess-bind', 'chat', 'idle', '2026-11-24T00:00:00Z', '2026-11-24T00:00:00Z')",
  )
  db.run(
    "INSERT INTO channel_bindings (id, channel, kind, external_id, session_id, enabled, created_at, updated_at) VALUES ('lark:chat1', 'lark', 'group', 'chat1', 'sess-bind', 1, '2026-11-24T00:00:00Z', '2026-11-24T00:00:00Z')",
  )
  db.run("DELETE FROM sessions WHERE id = 'sess-bind'")
  expect(
    db.get<{ session_id: string | null }>(
      "SELECT session_id FROM channel_bindings WHERE id = 'lark:chat1'",
    ),
  ).toEqual({ session_id: null })

  // runs.trigger accepts handoff & session, rejects unknown values
  db.run(
    "INSERT INTO sessions (id, kind, state, created_at, updated_at) VALUES ('sess-run', 'chat', 'idle', '2026-11-24T00:00:00Z', '2026-11-24T00:00:00Z')",
  )
  db.run(
    "INSERT INTO runs (id, session_id, trigger, status, started_at, updated_at) VALUES ('run-h', 'sess-run', 'handoff', 'queued', '2026-11-24T00:00:00Z', '2026-11-24T00:00:00Z')",
  )
  db.run(
    "INSERT INTO runs (id, session_id, trigger, status, started_at, updated_at) VALUES ('run-s', 'sess-run', 'session', 'queued', '2026-11-24T00:00:00Z', '2026-11-24T00:00:00Z')",
  )
  expect(() =>
    db.run(
      "INSERT INTO runs (id, session_id, trigger, status, started_at, updated_at) VALUES ('run-bad', 'sess-run', 'invalid_trigger', 'queued', '2026-11-24T00:00:00Z', '2026-11-24T00:00:00Z')",
    ),
  ).toThrow()

  // vela_tool_calls unique index is (session_id, assistant_message_id, tool_call_id)
  db.run(
    "INSERT INTO vela_messages (session_id, id, seq, kind, role, content_json, created_at) VALUES ('sess-run', 'm1', 1, 'message', 'assistant', '{}', '2026-11-24T00:00:00Z'), ('sess-run', 'm2', 2, 'message', 'assistant', '{}', '2026-11-24T00:00:00Z')",
  )
  db.run(
    "INSERT INTO vela_tool_calls (id, run_id, session_id, assistant_message_id, tool_call_id, call_index, tool_name, input_json, status, created_at, updated_at) VALUES ('tc1', 'run-h', 'sess-run', 'm1', 'call-dup', 0, 'bash', '{}', 'running', '2026-11-24T00:00:00Z', '2026-11-24T00:00:00Z')",
  )
  db.run(
    "INSERT INTO vela_tool_calls (id, run_id, session_id, assistant_message_id, tool_call_id, call_index, tool_name, input_json, status, created_at, updated_at) VALUES ('tc2', 'run-h', 'sess-run', 'm2', 'call-dup', 0, 'bash', '{}', 'running', '2026-11-24T00:00:00Z', '2026-11-24T00:00:00Z')",
  )
  expect(() =>
    db.run(
      "INSERT INTO vela_tool_calls (id, run_id, session_id, assistant_message_id, tool_call_id, call_index, tool_name, input_json, status, created_at, updated_at) VALUES ('tc3', 'run-s', 'sess-run', 'm1', 'call-dup', 0, 'bash', '{}', 'running', '2026-11-24T00:00:00Z', '2026-11-24T00:00:00Z')",
    ),
  ).toThrow()

  // applyMigrations re-checks schemaVersion inside transaction
  expect(() => applyMigrations(db)).not.toThrow()
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 5}`)
  expect(() => applyMigrations(db)).toThrow(/newer/i)
})

test('fresh database includes s2b columns (owner_token, tool_call_row_id, choice_json, location_json)', () => {
  const { db } = openTempDb('v1-s2b-columns.db')
  expect(db.schemaVersion).toBe(SCHEMA_VERSION)
  expect(INITIAL_SCHEMA_SQL).toContain('owner_token')
  const now = '2026-11-24T00:00:00Z'
  db.run(
    "INSERT INTO sessions (id, kind, state, created_at, updated_at) VALUES ('v1-s', 'chat', 'idle', ?, ?)",
    now,
    now,
  )
  db.run(
    "INSERT INTO runs (id, session_id, driver, trigger, status, owner_token, started_at, updated_at) VALUES ('v1-r', 'v1-s', 'vela', 'user', 'completed', 'tok-1', ?, ?)",
    now,
    now,
  )
  db.run(
    "INSERT INTO vela_messages (session_id, id, seq, kind, role, content_json, choice_json, location_json, created_at) VALUES ('v1-s', 'm-v1', 1, 'message', 'user', '{}', '{\"model\":\"openai/gpt-5\"}', '{\"environment\":\"local\",\"cwd\":\"/tmp\"}', ?)",
    now,
  )
  db.run(
    "INSERT INTO vela_tool_calls (id, run_id, session_id, assistant_message_id, tool_call_id, call_index, tool_name, input_json, status, created_at, updated_at) VALUES ('tc-v1', 'v1-r', 'v1-s', 'm-v1', 'c1', 0, 'bash', '{}', 'awaiting_approval', ?, ?)",
    now,
    now,
  )
  db.run(
    "INSERT INTO approvals (id, session_id, run_id, tool_call_row_id, tool_call_id, tool_name, summary, status, created_at) VALUES ('ap-v1', 'v1-s', 'v1-r', 'tc-v1', 'c1', 'bash', 'ok', 'pending', ?)",
    now,
  )
  expect(
    db.get<{ tool_call_row_id: string | null }>(
      "SELECT tool_call_row_id FROM approvals WHERE id = 'ap-v1'",
    ),
  ).toEqual({ tool_call_row_id: 'tc-v1' })
})

test('openDatabase repairs legacy v1 channel_bindings UNIQUE(channel, external_id) to partial indexes', () => {
  const dir = tempDir('vela-v1-repair-')
  const dbPath = join(dir.path, 'legacy-v1.db')
  const raw = new DatabaseSync(dbPath)
  const now = '2026-11-24T00:00:00Z'
  raw.exec(`
    PRAGMA user_version = 1;
    CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
    INSERT INTO schema_migrations (version, name, applied_at) VALUES (1, '001_initial', '${now}');
    ${INITIAL_SCHEMA_SQL}
    DROP TABLE channel_bindings;
    CREATE TABLE channel_bindings (
      id TEXT PRIMARY KEY NOT NULL,
      channel TEXT NOT NULL,
      external_id TEXT NOT NULL,
      thread_id TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('group', 'direct')),
      project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
      session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      config_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (channel, external_id)
    );
    INSERT INTO channel_bindings (id, channel, external_id, thread_id, kind, enabled, created_at, updated_at)
    VALUES ('root-1', 'lark', 'oc_chat', NULL, 'group', 1, '${now}', '${now}');
  `)
  raw.close()

  const db = openDatabase({ path: dbPath })
  cleanup.push({ dir, db })
  expect(db.schemaVersion).toBe(SCHEMA_VERSION)
  expect(() =>
    db.run(
      "INSERT INTO channel_bindings (id, channel, external_id, thread_id, kind, enabled, created_at, updated_at) VALUES ('topic-1', 'lark', 'oc_chat', 'omt_1', 'group', 1, ?, ?)",
      now,
      now,
    ),
  ).not.toThrow()
  expect(() =>
    db.run(
      "INSERT INTO channel_bindings (id, channel, external_id, thread_id, kind, enabled, created_at, updated_at) VALUES ('topic-dup', 'lark', 'oc_chat', 'omt_1', 'group', 1, ?, ?)",
      now,
      now,
    ),
  ).toThrow()
})

test('readonly open succeeds on a cleanly checkpointed WAL database without -wal/-shm sidecars', () => {
  const { dbPath, db } = openTempDb('checkpointed-wal.db')
  const now = '2026-11-27T00:00:00Z'
  db.run(
    "INSERT INTO kv_meta (key, value_json, updated_at) VALUES ('wal_ro', '\"ok\"', ?)",
    now,
  )
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  db.close()

  for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) {
    if (existsSync(sidecar)) unlinkSync(sidecar)
  }

  const ro = openDatabase({ path: dbPath, readonly: true })
  cleanup.push({ db: ro })
  expect(
    ro.get<{ value_json: string }>(
      "SELECT value_json FROM kv_meta WHERE key = 'wal_ro'",
    )?.value_json,
  ).toBe('"ok"')
  expect(() => ro.transaction(() => {}, 'IMMEDIATE')).toThrow('read-only')
  expect(() =>
    ro.run(
      "INSERT INTO kv_meta (key, value_json, updated_at) VALUES ('ro_write', '1', ?)",
      now,
    ),
  ).toThrow(/read-only|readonly/i)
})

test('VelaDatabase statement cache survives DDL via exec() and queryBranchRows terminates on parent cycles', () => {
  const { db } = openTempDb('stmt-cache-and-cycle.db')
  const now = '2026-12-18T00:00:00Z'

  // Repeated queries reuse cached prepared statements cleanly, and exec() DDL invalidates cache.
  db.exec('CREATE TABLE stmt_cache_probe (id INTEGER PRIMARY KEY, val TEXT)')
  db.run('INSERT INTO stmt_cache_probe (id, val) VALUES (?, ?)', 1, 'a')
  expect(
    db.get<{ val: string }>('SELECT val FROM stmt_cache_probe WHERE id = ?', 1),
  ).toEqual({ val: 'a' })
  db.exec('ALTER TABLE stmt_cache_probe ADD COLUMN extra TEXT DEFAULT "ok"')
  expect(
    db.get<{ id: number; val: string; extra: string }>(
      'SELECT * FROM stmt_cache_probe WHERE id = ?',
      1,
    ),
  ).toEqual({ id: 1, val: 'a', extra: 'ok' })

  // queryBranchRows terminates cleanly even on malformed cyclic parent_id links.
  db.run(
    "INSERT INTO sessions (id, kind, state, created_at, updated_at) VALUES ('sess-cyc', 'chat', 'idle', ?, ?)",
    now,
    now,
  )
  db.run(
    `INSERT INTO vela_messages (session_id, id, parent_id, seq, kind, role, content_json, created_at)
     VALUES ('sess-cyc', 'm1', 'm2', 1, 'message', 'user', '{"role":"user","content":"a"}', ?),
            ('sess-cyc', 'm2', 'm1', 2, 'message', 'assistant', '{"role":"assistant","content":"b"}', ?)`,
    now,
    now,
  )
  const rows = queryBranchRows(db, 'sess-cyc', 'm2')
  expect(rows.map((r) => r.id)).toEqual(['m1', 'm2'])
})

function withDeadline<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Timed out after ${timeoutMs}ms: ${label}`)),
        timeoutMs,
      )
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

function createLineReader(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const queued: string[] = []
  let eof = false

  const nextLine = async (
    timeoutMs: number,
    label: string,
  ): Promise<string> => {
    const deadline = Date.now() + timeoutMs
    while (queued.length === 0) {
      if (eof) throw new Error(`Stream closed before receiving ${label}`)
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`)
      }
      const chunk = await withDeadline(reader.read(), remaining, label)
      if (chunk.done) {
        eof = true
        buffer += decoder.decode()
        if (buffer.length > 0) {
          queued.push(buffer.replace(/\r$/, ''))
          buffer = ''
        }
        continue
      }
      buffer += decoder.decode(chunk.value, { stream: true })
      for (;;) {
        const nl = buffer.indexOf('\n')
        if (nl === -1) break
        queued.push(buffer.slice(0, nl).replace(/\r$/, ''))
        buffer = buffer.slice(nl + 1)
      }
    }
    return queued.shift()!
  }

  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    try {
      await withDeadline(reader.cancel(), 5_000, 'stdout reader cancel')
    } finally {
      reader.releaseLock()
    }
  }

  return { nextLine, close }
}

async function runCleanups(
  steps: ReadonlyArray<() => void | Promise<void>>,
): Promise<void> {
  const errors: unknown[] = []
  for (const step of steps) {
    try {
      await step()
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) {
    throw new AggregateError(errors, `${errors.length} test cleanup error(s)`)
  }
}

async function reapChildren(
  children: readonly Bun.Subprocess[],
): Promise<void> {
  for (const child of children) {
    if (child.exitCode === null) {
      try {
        child.kill('SIGKILL')
      } catch {}
    }
  }
  await Promise.all(
    children.map((child) =>
      withDeadline(child.exited, 5_000, 'child process reap'),
    ),
  )
}

test('cross-process write-lock contention serializes via PRAGMA busy_timeout without SQLITE_BUSY', async () => {
  const dir = tempDir('vela-mp-lock-')
  cleanup.push({ dir })
  const dbPath = join(dir.path, 'contention.db')
  const dbModule = join(import.meta.dir, '../../../src/db/index.ts')
  const initDb = openDatabase({ path: dbPath })
  cleanup.push({ db: initDb })
  initDb.close()

  const children: Bun.Subprocess[] = []
  const readers: Array<{ close(): Promise<void> }> = []
  let verifyDb: VelaDatabase | undefined

  const scriptA = `
      import { openDatabase } from ${JSON.stringify(dbModule)};
      const db = openDatabase({ path: ${JSON.stringify(dbPath)} });
      const now = '2026-11-24T00:00:00Z';
      db.exec('BEGIN IMMEDIATE');
      db.run("INSERT INTO kv_meta (key, value_json, updated_at) VALUES ('proc_a', '1', ?)", now);
      console.log('LOCKED');
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('proc A release timeout')), 15000);
        process.stdin.once('data', () => { clearTimeout(timer); resolve(undefined); });
        process.stdin.once('end', () => { clearTimeout(timer); resolve(undefined); });
        process.stdin.resume();
      });
      db.exec('COMMIT');
      db.close();
      console.log('COMMITTED');
    `

  const scriptB = `
      import { openDatabase } from ${JSON.stringify(dbModule)};
      const db = openDatabase({ path: ${JSON.stringify(dbPath)} });
      const now = '2026-11-24T00:00:00Z';
      const started = Date.now();
      console.log('READY');
      db.transaction(() => {
        db.run("INSERT INTO kv_meta (key, value_json, updated_at) VALUES ('proc_b', '2', ?)", now);
      });
      const elapsedMs = Date.now() - started;
      db.close();
      console.log(JSON.stringify({ elapsedMs }));
    `

  try {
    const procA = Bun.spawn([process.execPath, '--eval', scriptA], {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    children.push(procA)
    cleanup.push({ child: procA })
    const readerA = createLineReader(procA.stdout)
    readers.push(readerA)
    cleanup.push({ reader: readerA })
    expect(await readerA.nextLine(10_000, 'proc A LOCKED')).toBe('LOCKED')

    const procB = Bun.spawn([process.execPath, '--eval', scriptB], {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    children.push(procB)
    cleanup.push({ child: procB })
    const readerB = createLineReader(procB.stdout)
    readers.push(readerB)
    cleanup.push({ reader: readerB })
    expect(await readerB.nextLine(10_000, 'proc B READY')).toBe('READY')

    // Hold Process A's write lock long enough for Process B to block on busy_timeout.
    const holdMs = 150
    await new Promise((resolve) => setTimeout(resolve, holdMs))
    expect(procB.exitCode).toBeNull()

    procA.stdin.write('go\n')
    procA.stdin.end()

    const [commitLine, bResultLine, codeA, codeB, errA, errB] =
      await withDeadline(
        Promise.all([
          readerA.nextLine(10_000, 'proc A COMMITTED'),
          readerB.nextLine(10_000, 'proc B result'),
          procA.exited,
          procB.exited,
          new Response(procA.stderr).text(),
          new Response(procB.stderr).text(),
        ]),
        12_000,
        'cross-process lock contention completion',
      )

    expect(errA).toBe('')
    expect(errB).toBe('')
    expect(codeA).toBe(0)
    expect(codeB).toBe(0)
    expect(commitLine).toBe('COMMITTED')
    const { elapsedMs } = JSON.parse(bResultLine) as { elapsedMs: number }
    expect(elapsedMs).toBeGreaterThanOrEqual(holdMs - 50)

    verifyDb = openDatabase({ path: dbPath })
    cleanup.push({ db: verifyDb })
    expect(
      verifyDb.all<{ key: string; value_json: string }>(
        "SELECT key, value_json FROM kv_meta WHERE key IN ('proc_a', 'proc_b') ORDER BY key",
      ),
    ).toEqual([
      { key: 'proc_a', value_json: '1' },
      { key: 'proc_b', value_json: '2' },
    ])
  } finally {
    await runCleanups([
      () => reapChildren(children),
      ...readers.map((r) => () => r.close()),
      () => verifyDb?.close(),
      () => dir.cleanup(),
    ])
  }
}, 30_000)

test('simultaneous multi-process first-open on absent SQLite path succeeds in WAL mode without EEXIST or SQLITE_BUSY', async () => {
  const dir = tempDir('vela-mp-first-open-')
  cleanup.push({ dir })
  const dbPath = join(dir.path, 'fresh', 'simultaneous.db')
  const dbModule = join(import.meta.dir, '../../../src/db/index.ts')
  const workerCount = 4

  const children: Bun.Subprocess<'pipe', 'pipe', 'pipe'>[] = []
  const readers: Array<ReturnType<typeof createLineReader>> = []
  let verifyDb: VelaDatabase | undefined

  const makeWorkerScript = (index: number) => `
      import { openDatabase, SCHEMA_VERSION } from ${JSON.stringify(dbModule)};
      console.log('READY');
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('barrier timeout')), 15000);
        process.stdin.once('data', () => { clearTimeout(timer); resolve(undefined); });
        process.stdin.once('end', () => { clearTimeout(timer); resolve(undefined); });
        process.stdin.resume();
      });
      const db = openDatabase({ path: ${JSON.stringify(dbPath)} });
      const mode = db.get('PRAGMA journal_mode')?.journal_mode?.toLowerCase();
      const version = db.schemaVersion;
      const now = '2026-11-24T00:00:00Z';
      db.transaction(() => {
        db.run(
          'INSERT INTO kv_meta (key, value_json, updated_at) VALUES (?, ?, ?)',
          ${JSON.stringify(`worker_${index}`)},
          ${JSON.stringify(String(index))},
          now,
        );
      });
      db.close();
      console.log(JSON.stringify({ worker: ${index}, mode, version, expectedVersion: SCHEMA_VERSION }));
    `

  try {
    for (let i = 0; i < workerCount; i++) {
      const child = Bun.spawn(
        [process.execPath, '--eval', makeWorkerScript(i)],
        {
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: 'pipe',
        },
      )
      children.push(child)
      cleanup.push({ child })
      const reader = createLineReader(child.stdout)
      readers.push(reader)
      cleanup.push({ reader })
    }

    // Wait until every worker has imported modules and reached the barrier.
    const readySignals = await withDeadline(
      Promise.all(
        readers.map((r, i) => r.nextLine(10_000, `worker ${i} READY`)),
      ),
      12_000,
      'simultaneous first-open barrier ready',
    )
    expect(readySignals).toEqual(Array(workerCount).fill('READY'))

    // Release all workers simultaneously.
    for (const child of children) {
      child.stdin.write('go\n')
      child.stdin.end()
    }

    const results = await withDeadline(
      Promise.all(
        children.map(async (child, i) => {
          const [line, code, stderr] = await Promise.all([
            readers[i]!.nextLine(15_000, `worker ${i} result`),
            child.exited,
            new Response(child.stderr).text(),
          ])
          return { line, code, stderr }
        }),
      ),
      20_000,
      'simultaneous first-open workers completion',
    )

    for (let i = 0; i < workerCount; i++) {
      expect(results[i]!.stderr).toBe('')
      expect(results[i]!.code).toBe(0)
      expect(JSON.parse(results[i]!.line)).toEqual({
        worker: i,
        mode: 'wal',
        version: SCHEMA_VERSION,
        expectedVersion: SCHEMA_VERSION,
      })
    }

    verifyDb = openDatabase({ path: dbPath })
    cleanup.push({ db: verifyDb })
    expect(
      verifyDb
        .get<{ journal_mode: string }>('PRAGMA journal_mode')
        ?.journal_mode.toLowerCase(),
    ).toBe('wal')
    expect(
      verifyDb.get<{ integrity_check: string }>('PRAGMA integrity_check')
        ?.integrity_check,
    ).toBe('ok')
    expect(
      verifyDb
        .all<{ key: string }>(
          "SELECT key FROM kv_meta WHERE key LIKE 'worker_%' ORDER BY key",
        )
        .map((r) => r.key),
    ).toEqual(Array.from({ length: workerCount }, (_, i) => `worker_${i}`))
  } finally {
    await runCleanups([
      () => reapChildren(children),
      ...readers.map((r) => () => r.close()),
      () => verifyDb?.close(),
      () => dir.cleanup(),
    ])
  }
}, 30_000)
