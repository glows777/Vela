import { afterEach, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openDatabase, SCHEMA_VERSION } from '../../../src/db/index.ts'
import { MIGRATIONS } from '../../../src/db/migrations.ts'
import {
  listGroupSessionIds,
  parseGroupBindingDefaults,
  resolveSessionGroupScope,
} from '../../../src/runtime/group-scope.ts'
import { MemoryStore } from '../../../src/runtime/memory/index.ts'
import { createRuntime } from '../../../src/runtime-sdk.ts'
import { createFauxModel, fauxText } from '../../../src/testing/core/index.ts'
import { createCleanupTracker } from '../../support/runtime-fixtures.ts'

const tracker = createCleanupTracker('vela-v4-migration-')
const makeTempDir = (prefix = 'vela-v4-migration-') => tracker.tempDir(prefix)
afterEach(() => tracker.run())

interface V4Fixture {
  agentDir: string
  dbPath: string
  groupCwd: string
  groupDataDir: string
  legacyProjectCwd: string
}

/**
 * Builds a realistic v0.14.1 Schema v4 SQLite database with:
 * - Active Lark group (`projects` + root/topic `channel_bindings` + hub/topic `sessions` + project timer + group memory + dream `kv_meta`)
 * - Standalone CLI session + `/fork` child + `vela_messages` + legacy FTS5 tables/triggers + `vela_search_visible`
 * - Non-Lark project session with NULL `location_json`, legacy `worktrees`, `subscriptions`, `runs.trigger = 'webhook'`, `blobs`, `usage_records`, `events`, and a dangling `parent_session_id`
 */
function buildRealisticSchemaV4Fixture(): V4Fixture {
  const root = makeTempDir()
  const agentDir = join(root, 'agent')
  const groupCwd = join(root, 'ops-repo')
  const groupDataDir = join(root, 'ops-data')
  const legacyProjectCwd = join(root, 'legacy-cli-repo')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(groupCwd, { recursive: true })
  mkdirSync(groupDataDir, { recursive: true })
  mkdirSync(legacyProjectCwd, { recursive: true })

  // Seed legacy group memory under `<agentDir>/projects/proj_lark_1/memory`
  const legacyMemoryDir = join(agentDir, 'projects', 'proj_lark_1', 'memory')
  const legacyStore = new MemoryStore(legacyMemoryDir)
  legacyStore.save({
    name: 'ops-smoke-rule',
    description: 'Mandatory pre-deploy smoke check for Ops group',
    type: 'project',
    content: 'Ops rule: always run smoke tests before promoting a release.',
  })

  const dbPath = join(agentDir, 'vela.db')
  const raw = new DatabaseSync(dbPath)
  try {
    raw.exec('PRAGMA journal_mode = WAL')
    raw.exec('PRAGMA foreign_keys = ON')

    const v4Db = {
      path: dbPath,
      get schemaVersion() {
        const row = raw.prepare('PRAGMA user_version').get() as
          | { user_version: number }
          | undefined
        return row?.user_version ?? 0
      },
      exec(sql: string) {
        raw.exec(sql)
      },
      run(sql: string, ...params: unknown[]) {
        raw.prepare(sql).run(...(params as never[]))
      },
      get<T>(sql: string, ...params: unknown[]) {
        return raw.prepare(sql).get(...(params as never[])) as T | undefined
      },
      all<T>(sql: string, ...params: unknown[]) {
        return raw.prepare(sql).all(...(params as never[])) as T[]
      },
      transaction<T>(fn: () => T) {
        raw.exec('BEGIN IMMEDIATE')
        try {
          const out = fn()
          raw.exec('COMMIT')
          return out
        } catch (error) {
          raw.exec('ROLLBACK')
          throw error
        }
      },
    }

    for (const migration of MIGRATIONS.filter((m) => m.version <= 4)) {
      migration.migrate(v4Db)
      raw
        .prepare(
          'INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
        )
        .run(migration.version, migration.name, '2026-12-01T00:00:00.000Z')
      raw.exec(`PRAGMA user_version = ${migration.version}`)
    }

    // Add realistic v0.14.1 FTS5 tables & triggers that 005_retire_legacy_core must drop cleanly
    raw.exec(`
      CREATE TABLE vela_search_documents (
        doc_id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        body TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE vela_messages_fts USING fts5(
        body,
        content='vela_search_documents',
        content_rowid='doc_id'
      );
      CREATE TRIGGER vela_search_messages_ai AFTER INSERT ON vela_messages
      BEGIN
        INSERT INTO vela_search_documents (session_id, message_id, body)
        VALUES (NEW.session_id, NEW.id, NEW.content_json);
      END;
      CREATE TRIGGER vela_message_search_au AFTER UPDATE ON sessions
      BEGIN
        SELECT 1;
      END;
    `)

    const now = '2026-12-30T10:00:00.000Z'
    const later = '2026-12-30T10:05:00.000Z'

    // 1. Projects (active Lark group + legacy non-Lark project)
    raw
      .prepare(
        `INSERT INTO projects (
          id, name, cwd, data_dir, hub_session_id, default_driver, default_location_json,
          default_model, default_thinking_level, default_tools_json, config_json,
          archived, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(
        'proj_lark_1',
        'Ops Group',
        groupCwd,
        groupDataDir,
        null,
        'vela',
        JSON.stringify({ environment: 'local', cwd: groupCwd }),
        'anthropic/claude-sonnet-4-6',
        'high',
        JSON.stringify(['read', 'bash', 'memory', 'timers']),
        JSON.stringify({
          topicModel: 'anthropic/claude-haiku-4-5',
          topicThinkingLevel: 'low',
          timezone: 'Asia/Shanghai',
        }),
        now,
        now,
      )

    raw
      .prepare(
        `INSERT INTO projects (
          id, name, cwd, data_dir, hub_session_id, default_driver,
          archived, created_at, updated_at
        ) VALUES (?, ?, ?, NULL, NULL, 'vela', 0, ?, ?)`,
      )
      .run('proj_legacy_1', 'Legacy CLI Repo', legacyProjectCwd, now, now)

    // 2. Legacy worktree
    raw
      .prepare(
        `INSERT INTO worktrees (
          id, project_id, repo_root, environment, path, branch, branch_user_chosen,
          base_ref, status, preserve_branch_on_delete, created_at, updated_at
        ) VALUES ('wt_1', 'proj_legacy_1', ?, 'local', ?, 'feat/old', 0, 'main', 'active', 0, ?, ?)`,
      )
      .run(legacyProjectCwd, join(legacyProjectCwd, '.wt'), now, now)

    // 3. Sessions: Lark hub, 2 Lark topics (with NULL parent_session_id & NULL location_json),
    //    CLI standalone + /fork child, non-Lark project session with worktree_id & NULL location_json,
    //    and a session with a dangling parent_session_id.
    const insertSession = raw.prepare(
      `INSERT INTO sessions (
        id, project_id, kind, driver, name, archived, model, thinking_level,
        location_json, leaf_message_id, discovered_tools_json, parent_session_id,
        worktree_id, state, followup_streak, created_at, updated_at
      ) VALUES (?, ?, ?, 'vela', ?, 0, ?, ?, ?, ?, '[]', ?, ?, 'idle', 0, ?, ?)`,
    )
    insertSession.run(
      'sess_hub_1',
      'proj_lark_1',
      'hub',
      'Ops Hub',
      null,
      null,
      null,
      'm_hub_1',
      null,
      null,
      now,
      now,
    )
    insertSession.run(
      'sess_topic_1',
      'proj_lark_1',
      'topic',
      'Deploy Incident',
      null,
      null,
      null,
      'm_top_1',
      null,
      null,
      now,
      later,
    )
    insertSession.run(
      'sess_topic_2',
      'proj_lark_1',
      'topic',
      'Release Checklist',
      null,
      null,
      null,
      null,
      null,
      null,
      now,
      later,
    )
    insertSession.run(
      'sess_cli_1',
      null,
      'chat',
      'CLI Architecture',
      null,
      null,
      JSON.stringify({ environment: 'local', cwd: legacyProjectCwd }),
      'm_cli_2',
      null,
      null,
      now,
      now,
    )
    insertSession.run(
      'sess_cli_fork',
      null,
      'chat',
      'CLI Architecture (fork)',
      null,
      null,
      JSON.stringify({ environment: 'local', cwd: legacyProjectCwd }),
      'm_fork_2',
      'sess_cli_1',
      null,
      now,
      later,
    )
    insertSession.run(
      'sess_legacy_proj',
      'proj_legacy_1',
      'work',
      'Old Worktree Session',
      null,
      null,
      null,
      null,
      null,
      'wt_1',
      now,
      now,
    )
    // Insert a session with a dangling parent_session_id (possible under legacy FK-off imports)
    raw.exec('PRAGMA foreign_keys = OFF')
    insertSession.run(
      'sess_dangling_parent',
      null,
      'chat',
      'Orphaned Fork',
      null,
      null,
      JSON.stringify({ environment: 'local', cwd: legacyProjectCwd }),
      null,
      'deleted_parent_id',
      null,
      now,
      now,
    )
    raw.exec('PRAGMA foreign_keys = ON')

    raw
      .prepare(
        "UPDATE projects SET hub_session_id = 'sess_hub_1' WHERE id = 'proj_lark_1'",
      )
      .run()

    // 4. Channel bindings: Lark root binding (session_id = NULL, project_id = 'proj_lark_1') + 2 topic bindings
    raw
      .prepare(
        `INSERT INTO channel_bindings (
          id, channel, external_id, thread_id, kind, project_id, session_id,
          enabled, config_json, created_at, updated_at
        ) VALUES (?, 'lark', 'oc_ops_group', ?, 'group', 'proj_lark_1', ?, 1, ?, ?, ?)`,
      )
      .run(
        'cb_root',
        null,
        null,
        JSON.stringify({ name: 'Ops Group' }),
        now,
        now,
      )
    raw
      .prepare(
        `INSERT INTO channel_bindings (
          id, channel, external_id, thread_id, kind, project_id, session_id,
          enabled, config_json, created_at, updated_at
        ) VALUES (?, 'lark', 'oc_ops_group', ?, 'group', 'proj_lark_1', ?, 1, NULL, ?, ?)`,
      )
      .run('cb_topic_1', 'om_thread_1', 'sess_topic_1', now, later)
    raw
      .prepare(
        `INSERT INTO channel_bindings (
          id, channel, external_id, thread_id, kind, project_id, session_id,
          enabled, config_json, created_at, updated_at
        ) VALUES (?, 'lark', 'oc_ops_group', ?, 'group', 'proj_lark_1', ?, 1, NULL, ?, ?)`,
      )
      .run('cb_topic_2', 'om_thread_2', 'sess_topic_2', now, later)

    // 5. Messages for CLI session, CLI /fork branch, Lark hub, and Lark topic
    const insertMsg = raw.prepare(
      `INSERT INTO vela_messages (
        session_id, id, parent_id, seq, kind, role, content_json, created_at
      ) VALUES (?, ?, ?, ?, 'message', ?, ?, ?)`,
    )
    insertMsg.run(
      'sess_cli_1',
      'm_cli_1',
      null,
      1,
      'user',
      JSON.stringify({ role: 'user', content: 'Design the schema migration' }),
      now,
    )
    insertMsg.run(
      'sess_cli_1',
      'm_cli_2',
      'm_cli_1',
      2,
      'assistant',
      JSON.stringify({
        role: 'assistant',
        content: [{ type: 'text', text: 'Plan: migrate v4 to v5 atomically.' }],
      }),
      later,
    )
    insertMsg.run(
      'sess_cli_fork',
      'm_fork_1',
      null,
      1,
      'user',
      JSON.stringify({ role: 'user', content: 'Design the schema migration' }),
      now,
    )
    insertMsg.run(
      'sess_cli_fork',
      'm_fork_2',
      'm_fork_1',
      2,
      'assistant',
      JSON.stringify({
        role: 'assistant',
        content: [{ type: 'text', text: 'Alternative fork exploration.' }],
      }),
      later,
    )
    insertMsg.run(
      'sess_hub_1',
      'm_hub_1',
      null,
      1,
      'user',
      JSON.stringify({ role: 'user', content: 'Daily standup summary' }),
      now,
    )
    insertMsg.run(
      'sess_topic_1',
      'm_top_1',
      null,
      1,
      'user',
      JSON.stringify({ role: 'user', content: 'Investigate deploy spike' }),
      now,
    )

    // 6. Project-scoped routine timer (session_id = NULL, project_id = 'proj_lark_1')
    raw
      .prepare(
        `INSERT INTO timers (
          id, kind, project_id, session_id, channel, creator_id, creator_name,
          message, schedule_json, timezone, enabled, next_fire_at, created_at, updated_at
        ) VALUES (
          'tmr_ops_1', 'routine', 'proj_lark_1', NULL, 'lark', 'ou_1', 'Liam',
          'Post daily ops digest', '{"kind":"cron","cron":"0 9 * * *"}', 'Asia/Shanghai',
          1, '2026-12-31T01:00:00.000Z', ?, ?
        )`,
      )
      .run(now, now)

    // 7. Legacy subscription, webhook run, event (bumping sqlite_sequence), blob, usage_record, dream kv_meta
    raw
      .prepare(
        `INSERT INTO subscriptions (
          id, source, event_key, project_id, session_id, creator_id, creator_name, created_at
        ) VALUES ('sub_1', 'github', 'glows777/Vela', 'proj_lark_1', 'sess_hub_1', 'ou_1', 'Liam', ?)`,
      )
      .run(now)
    raw
      .prepare(
        `INSERT INTO runs (
          id, project_id, session_id, driver, trigger, status, started_at, updated_at
        ) VALUES ('run_webhook_1', 'proj_lark_1', 'sess_hub_1', 'vela', 'webhook', 'completed', ?, ?)`,
      )
      .run(now, now)
    raw
      .prepare(
        `INSERT INTO events (seq, project_id, session_id, run_id, type, payload_json, created_at)
         VALUES (42, 'proj_lark_1', 'sess_hub_1', 'run_webhook_1', 'run_finished', '{"status":"completed"}', ?)`,
      )
      .run(now)
    raw
      .prepare(
        `INSERT INTO blobs (
          id, project_id, session_id, message_id, direction, filename, mime_type,
          size_bytes, sha256, storage_path, created_at
        ) VALUES ('blob_1', 'proj_lark_1', 'sess_hub_1', 'm_hub_1', 'inbound', 'report.txt', 'text/plain', 12, 'abc123', '/tmp/report.txt', ?)`,
      )
      .run(now)
    raw
      .prepare(
        `INSERT INTO usage_records (
          id, project_id, session_id, run_id, kind, model, input_tokens, output_tokens, created_at
        ) VALUES ('usage_1', 'proj_lark_1', 'sess_hub_1', 'run_webhook_1', 'main', 'anthropic/claude-sonnet-4-6', 100, 50, ?)`,
      )
      .run(now)
    raw
      .prepare(
        `INSERT INTO kv_meta (key, value_json, updated_at) VALUES (?, ?, ?)`,
      )
      .run(
        'memory_dream:project:proj_lark_1',
        JSON.stringify({ lastDreamAt: now, logs: [] }),
        now,
      )
    raw
      .prepare(
        `INSERT INTO kv_meta (key, value_json, updated_at) VALUES (?, ?, ?)`,
      )
      .run('project_hub_opt_out:proj_legacy_1', 'true', now)

    raw.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  } finally {
    raw.close()
  }

  return { agentDir, dbPath, groupCwd, groupDataDir, legacyProjectCwd }
}

test('readonly open of a Schema v4 database fails loudly without mutating or creating backups', () => {
  const fixture = buildRealisticSchemaV4Fixture()

  expect(() => openDatabase({ path: fixture.dbPath, readonly: true })).toThrow(
    /schema version 4 \(requires 5\) and cannot be migrated in read-only mode/i,
  )

  const backups = readdirSync(fixture.agentDir).filter((name) =>
    name.includes('.bak-'),
  )
  expect(backups).toEqual([])

  const verify = new DatabaseSync(fixture.dbPath)
  try {
    expect(
      (verify.prepare('PRAGMA user_version').get() as { user_version: number })
        .user_version,
    ).toBe(4)
    expect(
      verify
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'projects'",
        )
        .get(),
    ).toBeDefined()
  } finally {
    verify.close()
  }
})

test('atomic Schema v4 -> v5 migration backs up, passes foreign_key_check, preserves CLI/fork/Lark/timers/memory, and boots live runtime', async () => {
  const fixture = buildRealisticSchemaV4Fixture()

  // Run the real writable migration via openDatabase()
  const db = openDatabase({ path: fixture.dbPath })
  try {
    expect(SCHEMA_VERSION).toBe(5)
    expect(db.schemaVersion).toBe(5)
    expect(db.get<{ foreign_keys: number }>('PRAGMA foreign_keys')).toEqual({
      foreign_keys: 1,
    })
    expect(db.all('PRAGMA foreign_key_check')).toEqual([])

    // 1. Pre-migration backup created with 0600 permissions and intact v4 schema
    const backups = readdirSync(fixture.agentDir).filter(
      (name) => name.includes('.bak-') && name.endsWith('-schema4'),
    )
    expect(backups).toHaveLength(1)
    const backupPath = join(fixture.agentDir, backups[0]!)
    if (process.platform !== 'win32') {
      expect(statSync(backupPath).mode & 0o777).toBe(0o600)
    }
    const backupDb = new DatabaseSync(backupPath, { readOnly: true })
    try {
      expect(
        (
          backupDb.prepare('PRAGMA user_version').get() as {
            user_version: number
          }
        ).user_version,
      ).toBe(4)
      expect(
        backupDb.prepare('SELECT count(*) AS n FROM projects').get(),
      ).toEqual({ n: 2 })
    } finally {
      backupDb.close()
    }

    // 2. Legacy tables and FTS5 triggers are completely removed; vela_search_visible is preserved
    const objects = db.all<{ type: string; name: string }>(
      "SELECT type, name FROM sqlite_master WHERE type IN ('table', 'trigger', 'view')",
    )
    const names = new Set(objects.map((o) => o.name))
    for (const removed of [
      'projects',
      'worktrees',
      'subscriptions',
      'vela_messages_fts',
      'vela_search_documents',
      'vela_search_messages_ai',
      'vela_message_search_au',
    ]) {
      expect(names.has(removed)).toBe(false)
    }
    expect(names.has('vela_search_visible')).toBe(true)

    // 3. Rebuilt tables no longer carry project_id or worktree_id
    for (const table of [
      'sessions',
      'channel_bindings',
      'inbox_events',
      'runs',
      'events',
      'timers',
      'blobs',
      'usage_records',
    ]) {
      const cols = db
        .all<{ name: string }>(`PRAGMA table_info(${table})`)
        .map((c) => c.name)
      expect(cols).not.toContain('project_id')
      expect(cols).not.toContain('worktree_id')
    }

    // 4. Lark root binding backfilled with hub session_id and complete group config defaults
    const rootBinding = db.get<{
      session_id: string | null
      config_json: string | null
    }>(
      "SELECT session_id, config_json FROM channel_bindings WHERE id = 'cb_root'",
    )
    expect(rootBinding?.session_id).toBe('sess_hub_1')
    const defaults = parseGroupBindingDefaults(
      JSON.parse(rootBinding!.config_json!) as Record<string, unknown>,
    )
    expect(defaults).toEqual({
      cwd: fixture.groupCwd,
      dataDir: fixture.groupDataDir,
      defaultModel: 'anthropic/claude-sonnet-4-6',
      defaultThinkingLevel: 'high',
      topicModel: 'anthropic/claude-haiku-4-5',
      topicThinkingLevel: 'low',
      defaultTools: ['read', 'bash', 'memory', 'timers'],
      timezone: 'Asia/Shanghai',
      legacyProjectId: 'proj_lark_1',
    })

    // 5. Topic sessions linked via parent_session_id = hub and inherited location_json
    for (const topicId of ['sess_topic_1', 'sess_topic_2']) {
      const row = db.get<{
        parent_session_id: string | null
        location_json: string | null
      }>(
        'SELECT parent_session_id, location_json FROM sessions WHERE id = ?',
        topicId,
      )
      expect(row?.parent_session_id).toBe('sess_hub_1')
      expect(JSON.parse(row!.location_json!)).toEqual({
        environment: 'local',
        cwd: fixture.groupCwd,
      })
    }

    // 6. Non-Lark legacy project session preserved projects.cwd into location_json; dangling parent cleaned
    const legacyRow = db.get<{ location_json: string | null }>(
      "SELECT location_json FROM sessions WHERE id = 'sess_legacy_proj'",
    )
    expect(JSON.parse(legacyRow!.location_json!)).toEqual({
      environment: 'local',
      cwd: fixture.legacyProjectCwd,
    })
    expect(
      db.get<{ parent_session_id: string | null }>(
        "SELECT parent_session_id FROM sessions WHERE id = 'sess_dangling_parent'",
      )?.parent_session_id,
    ).toBeNull()

    // 7. Webhook trigger mapped to 'session'; timer backfilled to hub; events seq monotonic; blobs & usage kept
    expect(
      db.get<{ trigger: string }>(
        "SELECT trigger FROM runs WHERE id = 'run_webhook_1'",
      )?.trigger,
    ).toBe('session')
    expect(
      db.get<{ session_id: string | null }>(
        "SELECT session_id FROM timers WHERE id = 'tmr_ops_1'",
      )?.session_id,
    ).toBe('sess_hub_1')
    expect(
      db.get<{ id: string }>("SELECT id FROM blobs WHERE id = 'blob_1'"),
    ).toEqual({ id: 'blob_1' })
    expect(
      db.get<{ id: string }>(
        "SELECT id FROM usage_records WHERE id = 'usage_1'",
      ),
    ).toEqual({ id: 'usage_1' })
    db.run(
      "INSERT INTO events (session_id, type, payload_json, created_at) VALUES ('sess_hub_1', 'test_after_v5', '{}', '2026-12-31T00:00:00.000Z')",
    )
    const nextEvent = db.get<{ seq: number }>(
      "SELECT seq FROM events WHERE type = 'test_after_v5'",
    )
    expect(nextEvent!.seq).toBeGreaterThan(42)

    // 8. Dream kv_meta migrated and obsolete project_hub_opt_out keys cleaned
    expect(
      db.get(
        "SELECT key FROM kv_meta WHERE key = 'memory_dream:project:proj_lark_1'",
      ),
    ).toBeUndefined()
    expect(
      db.get(
        "SELECT key FROM kv_meta WHERE key = 'memory_dream:channel:lark:oc_ops_group'",
      ),
    ).toBeDefined()
    expect(
      db.get(
        "SELECT key FROM kv_meta WHERE key = 'project_hub_opt_out:proj_legacy_1'",
      ),
    ).toBeUndefined()

    // 9. `vela_search_visible` returns intact CLI and fork messages
    const visible = db.all<{ session_id: string; id: string }>(
      'SELECT session_id, id FROM vela_search_visible ORDER BY session_id, id',
    )
    expect(visible.map((v) => `${v.session_id}:${v.id}`)).toEqual(
      expect.arrayContaining([
        'sess_cli_1:m_cli_1',
        'sess_cli_1:m_cli_2',
        'sess_cli_fork:m_fork_1',
        'sess_cli_fork:m_fork_2',
        'sess_hub_1:m_hub_1',
        'sess_topic_1:m_top_1',
      ]),
    )
  } finally {
    db.close()
  }

  // 10. Boot a live Runtime against the migrated agentDir and verify CLI history, /fork branchInfo,
  //     migrated routine timer, and seamless Lark group memory migration/injection!
  const model = createFauxModel({
    responses: [fauxText('Ack ops memory')],
  })
  const runtime = createRuntime({
    agentDir: fixture.agentDir,
    defaultModel: model,
    mcp: false,
    hostEnv: {},
  })
  try {
    await runtime.ready()

    const cliMessages = await runtime.sessions.messages({
      sessionId: 'sess_cli_1',
    })
    expect(cliMessages.messages.map((m) => m.text)).toEqual([
      'Design the schema migration',
      'Plan: migrate v4 to v5 atomically.',
    ])

    const forkInfo = await runtime.sessions.branchInfo('sess_cli_fork')
    expect(forkInfo.leafId).toBe('m_fork_2')
    expect(forkInfo.entries).toHaveLength(2)

    const timers = await runtime.timers.list({ sessionId: 'sess_hub_1' })
    expect(timers).toHaveLength(1)
    expect(timers[0]).toMatchObject({
      id: 'tmr_ops_1',
      sessionId: 'sess_hub_1',
      message: 'Post daily ops digest',
      timezone: 'Asia/Shanghai',
    })

    // Prompting the migrated topic session should migrate/load group memory from legacy projects/<id>/memory
    await runtime.prompt('sess_topic_1', { text: 'What is our deploy rule?' })
    await runtime.waitForIdle('sess_topic_1')

    const canonicalMemoryDir = join(
      fixture.agentDir,
      'channels',
      'lark',
      'oc_ops_group',
      'memory',
    )
    expect(existsSync(join(canonicalMemoryDir, 'MEMORY.md'))).toBe(true)
    expect(
      readFileSync(join(canonicalMemoryDir, 'MEMORY.md'), 'utf8'),
    ).toContain('ops-smoke-rule')
    expect(JSON.stringify(model.calls[0]!.prompt)).toContain(
      'Mandatory pre-deploy smoke check for Ops group',
    )
  } finally {
    await runtime.dispose()
  }
})

test('PRAGMA foreign_key_check aborts and rolls back Schema v4 -> v5 migration atomically on corrupt FK rows', () => {
  const fixture = buildRealisticSchemaV4Fixture()

  // Inject an orphaned vela_messages row pointing to a non-existent session
  const raw = new DatabaseSync(fixture.dbPath)
  try {
    raw.exec('PRAGMA foreign_keys = OFF')
    raw
      .prepare(
        `INSERT INTO vela_messages (
          session_id, id, parent_id, seq, kind, role, content_json, created_at
        ) VALUES ('ghost_session', 'm_orphan', NULL, 1, 'message', 'user', '{"role":"user","content":"orphan"}', '2026-12-30T10:00:00.000Z')`,
      )
      .run()
    raw.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  } finally {
    raw.close()
  }

  expect(() => openDatabase({ path: fixture.dbPath })).toThrow(
    /PRAGMA foreign_key_check found 1 violation\(s\): vela_messages/,
  )

  // Verify the failed transaction rolled back completely: DB stays at v4 with projects table intact
  const verify = new DatabaseSync(fixture.dbPath)
  try {
    expect(
      (verify.prepare('PRAGMA user_version').get() as { user_version: number })
        .user_version,
    ).toBe(4)
    expect(verify.prepare('SELECT count(*) AS n FROM projects').get()).toEqual({
      n: 2,
    })
  } finally {
    verify.close()
  }
})

test('preserves transitive group membership for topic forks, migrates non-channel hub memory, and allocates routine sessions for sessionless v4 projects', async () => {
  const fixture = buildRealisticSchemaV4Fixture()
  const localHubCwd = makeTempDir('vela-local-hub-cwd-')
  const sessionlessCwd = makeTempDir('vela-sessionless-cwd-')

  // Seed legacy memory for a non-channel local hub project
  const localHubLegacyMem = join(
    fixture.agentDir,
    'projects',
    'proj_local_hub',
    'memory',
  )
  new MemoryStore(localHubLegacyMem).save({
    name: 'local-hub-rule',
    description: 'Local hub invariant preserved across v4->v5 upgrade',
    type: 'project',
    content: 'Always keep local hub notes intact after v5 upgrade.',
  })

  // Extend the raw Schema v4 fixture with:
  // (a) multi-hop forks of Lark topic `sess_topic_1` (no thread binding of their own)
  // (b) a non-channel local project with a hub session (`proj_local_hub` / `sess_local_hub`)
  // (c) a hubless, sessionless project (`proj_sessionless`) with 2 pending project-scoped routines
  const raw = new DatabaseSync(fixture.dbPath)
  try {
    const now = '2026-12-30T11:00:00.000Z'
    raw
      .prepare(
        `INSERT INTO sessions (
          id, project_id, kind, driver, name, archived, location_json,
          discovered_tools_json, parent_session_id, state, followup_streak, created_at, updated_at
        ) VALUES (?, 'proj_lark_1', 'topic', 'vela', ?, 0, NULL, '[]', ?, 'idle', 0, ?, ?)`,
      )
      .run('sess_topic_fork_1', 'Topic Fork 1', 'sess_topic_1', now, now)
    raw
      .prepare(
        `INSERT INTO sessions (
          id, project_id, kind, driver, name, archived, location_json,
          discovered_tools_json, parent_session_id, state, followup_streak, created_at, updated_at
        ) VALUES (?, 'proj_lark_1', 'topic', 'vela', ?, 0, NULL, '[]', ?, 'idle', 0, ?, ?)`,
      )
      .run('sess_topic_fork_2', 'Topic Fork 2', 'sess_topic_fork_1', now, now)

    raw
      .prepare(
        `INSERT INTO projects (
          id, name, cwd, hub_session_id, default_driver, archived, created_at, updated_at
        ) VALUES ('proj_local_hub', 'Local Hub Project', ?, NULL, 'vela', 0, ?, ?)`,
      )
      .run(localHubCwd, now, now)
    raw
      .prepare(
        `INSERT INTO sessions (
          id, project_id, kind, driver, name, archived, location_json,
          discovered_tools_json, state, followup_streak, created_at, updated_at
        ) VALUES ('sess_local_hub', 'proj_local_hub', 'hub', 'vela', 'Local Hub', 0, ?, '[]', 'idle', 0, ?, ?)`,
      )
      .run(JSON.stringify({ environment: 'local', cwd: localHubCwd }), now, now)
    raw
      .prepare(
        "UPDATE projects SET hub_session_id = 'sess_local_hub' WHERE id = 'proj_local_hub'",
      )
      .run()

    raw
      .prepare(
        `INSERT INTO projects (
          id, name, cwd, hub_session_id, default_driver, default_model, default_thinking_level,
          archived, created_at, updated_at
        ) VALUES ('proj_sessionless', 'Nightly Audits', ?, NULL, 'vela', 'anthropic/claude-sonnet-4-6', 'medium', 0, ?, ?)`,
      )
      .run(sessionlessCwd, now, now)
    for (const [id, msg] of [
      ['tmr_sessionless_1', 'Run nightly audit'],
      ['tmr_sessionless_2', 'Run weekly audit'],
    ] as const) {
      raw
        .prepare(
          `INSERT INTO timers (
            id, kind, project_id, session_id, message, schedule_json, timezone,
            enabled, next_fire_at, created_at, updated_at
          ) VALUES (?, 'routine', 'proj_sessionless', NULL, ?, '{"kind":"cron","cron":"0 3 * * *"}', 'UTC', 1, '2026-12-31T03:00:00.000Z', ?, ?)`,
        )
        .run(id, msg, now, now)
    }
    raw.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  } finally {
    raw.close()
  }

  // Upgrade to Schema v5 and verify DB invariants
  const db = openDatabase({ path: fixture.dbPath })
  let allocatedRoutineSessionId = ''
  try {
    expect(db.all('PRAGMA foreign_key_check')).toEqual([])

    // 1. Transitive fork ancestry resolves back to the Lark hub + root binding defaults
    for (const forkId of ['sess_topic_fork_1', 'sess_topic_fork_2']) {
      const scope = resolveSessionGroupScope(db, forkId)
      expect(scope.inGroup).toBe(true)
      expect(scope.hubSessionId).toBe('sess_hub_1')
      expect(scope.rootBinding?.id).toBe('cb_root')
      expect(scope.defaults.defaultTools).toEqual([
        'read',
        'bash',
        'memory',
        'timers',
      ])
    }
    const groupIds = listGroupSessionIds(db, 'sess_hub_1', true)
    expect(groupIds).toEqual(
      expect.arrayContaining([
        'sess_hub_1',
        'sess_topic_1',
        'sess_topic_2',
        'sess_topic_fork_1',
        'sess_topic_fork_2',
      ]),
    )

    // 2. Non-channel hub recorded legacy_hub_project mapping in kv_meta
    expect(
      db.get<{ value_json: string }>(
        "SELECT value_json FROM kv_meta WHERE key = 'legacy_hub_project:sess_local_hub'",
      )?.value_json,
    ).toBe('"proj_local_hub"')

    // 3. Sessionless project routines share one newly allocated Routines session with project defaults
    const t1 = db.get<{ session_id: string | null }>(
      "SELECT session_id FROM timers WHERE id = 'tmr_sessionless_1'",
    )
    const t2 = db.get<{ session_id: string | null }>(
      "SELECT session_id FROM timers WHERE id = 'tmr_sessionless_2'",
    )
    expect(t1?.session_id).toBeTruthy()
    expect(t2?.session_id).toBe(t1?.session_id)
    allocatedRoutineSessionId = t1!.session_id!
    const routineSess = db.get<{
      kind: string
      name: string | null
      model: string | null
      thinking_level: string | null
      location_json: string | null
    }>(
      'SELECT kind, name, model, thinking_level, location_json FROM sessions WHERE id = ?',
      allocatedRoutineSessionId,
    )
    expect(routineSess).toMatchObject({
      kind: 'work',
      name: 'Nightly Audits Routines',
      model: 'anthropic/claude-sonnet-4-6',
      thinking_level: 'medium',
    })
    expect(JSON.parse(routineSess!.location_json!)).toEqual({
      environment: 'local',
      cwd: sessionlessCwd,
    })
  } finally {
    db.close()
  }

  // Boot live runtime and verify:
  // - nested topic fork sees migrated Lark group memory
  // - non-channel hub transparently migrates & injects `<agentDir>/projects/proj_local_hub/memory`
  // - sessionless project timers remain enabled and addressable on the allocated routine session
  const model = createFauxModel({
    responses: [
      fauxText('Fork sees ops memory'),
      fauxText('Local hub sees memory'),
    ],
  })
  const runtime = createRuntime({
    agentDir: fixture.agentDir,
    defaultModel: model,
    mcp: false,
    hostEnv: {},
  })
  try {
    await runtime.ready()

    await runtime.prompt('sess_topic_fork_2', { text: 'Recall group rule' })
    await runtime.waitForIdle('sess_topic_fork_2')
    expect(JSON.stringify(model.calls[0]!.prompt)).toContain(
      'Mandatory pre-deploy smoke check for Ops group',
    )

    await runtime.prompt('sess_local_hub', { text: 'Recall local hub rule' })
    await runtime.waitForIdle('sess_local_hub')
    const migratedLocalHubMem = join(
      fixture.agentDir,
      'sessions',
      'sess_local_hub',
      'memory',
    )
    expect(existsSync(join(migratedLocalHubMem, 'MEMORY.md'))).toBe(true)
    expect(
      readFileSync(join(migratedLocalHubMem, 'MEMORY.md'), 'utf8'),
    ).toContain('local-hub-rule')
    expect(JSON.stringify(model.calls[1]!.prompt)).toContain(
      'Local hub invariant preserved across v4->v5 upgrade',
    )

    const routineTimers = await runtime.timers.list({
      sessionId: allocatedRoutineSessionId,
      enabledOnly: true,
    })
    expect(routineTimers.map((t) => t.id).sort()).toEqual([
      'tmr_sessionless_1',
      'tmr_sessionless_2',
    ])
  } finally {
    await runtime.dispose()
  }
})
