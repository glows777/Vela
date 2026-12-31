import { randomUUID } from 'node:crypto'
import { migrateMessageSearch } from './message-search-index.ts'
import type { MigrationDatabase } from './migration-database.ts'

function parseJsonObject(raw: string | null): Record<string, unknown> {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ...(parsed as Record<string, unknown>) }
    }
  } catch {}
  return {}
}

function parseStringArray(raw: string | null): string[] | undefined {
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw) as unknown
    if (
      Array.isArray(parsed) &&
      parsed.every((item) => typeof item === 'string')
    ) {
      return [...parsed]
    }
  } catch {}
  return undefined
}

function safeChatDirSegment(externalId: string): string {
  const safe = externalId.replace(/[^A-Za-z0-9._-]/g, '_') || 'chat'
  return safe === '.' || safe === '..' ? 'chat' : safe
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

export function migrateRetireLegacyCore(db: MigrationDatabase): void {
  // 1. Drop legacy FTS5 triggers and shadow/index tables while preserving `vela_search_visible`.
  const legacyTriggers = db.all<{ name: string }>(
    `SELECT name FROM sqlite_master
     WHERE type = 'trigger'
       AND (name LIKE 'vela_search_%' OR name LIKE 'vela_message_search%')`,
  )
  for (const row of legacyTriggers) {
    db.exec(`DROP TRIGGER IF EXISTS ${quoteIdent(row.name)}`)
  }
  const legacySearchTables = db.all<{ name: string }>(
    `SELECT name FROM sqlite_master
     WHERE type = 'table'
       AND name IN ('vela_messages_fts', 'vela_search_documents', 'vela_message_search')`,
  )
  for (const row of legacySearchTables) {
    db.exec(`DROP TABLE IF EXISTS ${quoteIdent(row.name)}`)
  }

  const hasProjects = Boolean(
    db.get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'projects'",
    ),
  )

  if (hasProjects) {
    // 2. Backfill root channel_bindings (session_id + config_json) and topic/work parent_session_id from projects.
    const rootBindings = db.all<{
      id: string
      channel: string
      external_id: string
      project_id: string
      session_id: string | null
      config_json: string | null
      p_cwd: string | null
      p_data_dir: string | null
      p_hub_session_id: string | null
      p_default_location_json: string | null
      p_default_model: string | null
      p_default_thinking_level: string | null
      p_default_tools_json: string | null
      p_config_json: string | null
    }>(
      `SELECT cb.id, cb.channel, cb.external_id, cb.project_id, cb.session_id, cb.config_json,
              p.cwd AS p_cwd,
              p.data_dir AS p_data_dir,
              p.hub_session_id AS p_hub_session_id,
              p.default_location_json AS p_default_location_json,
              p.default_model AS p_default_model,
              p.default_thinking_level AS p_default_thinking_level,
              p.default_tools_json AS p_default_tools_json,
              p.config_json AS p_config_json
       FROM channel_bindings cb
       LEFT JOIN projects p ON p.id = cb.project_id
       WHERE cb.thread_id IS NULL AND cb.project_id IS NOT NULL`,
    )

    const rootByProject = new Map<
      string,
      { channel: string; externalId: string; hubSessionId: string | null }
    >()

    for (const row of rootBindings) {
      let hubSessionId: string | null = null
      if (
        row.session_id &&
        db.get('SELECT 1 FROM sessions WHERE id = ?', row.session_id)
      ) {
        hubSessionId = row.session_id
      } else if (
        row.p_hub_session_id &&
        db.get('SELECT 1 FROM sessions WHERE id = ?', row.p_hub_session_id)
      ) {
        hubSessionId = row.p_hub_session_id
      } else {
        const candidateHub = db.get<{ id: string }>(
          `SELECT id FROM sessions
           WHERE project_id = ? AND kind = 'hub'
           ORDER BY archived ASC, created_at ASC, rowid ASC
           LIMIT 1`,
          row.project_id,
        )
        hubSessionId = candidateHub?.id ?? null
      }

      const cbConfig = parseJsonObject(row.config_json)
      const projConfig = parseJsonObject(row.p_config_json)
      const projLocation = parseJsonObject(row.p_default_location_json)
      const projCwd =
        row.p_cwd ??
        (typeof projLocation.cwd === 'string' ? projLocation.cwd : undefined)
      const projTools = parseStringArray(row.p_default_tools_json)

      if (projCwd) cbConfig.cwd ??= projCwd
      if (row.p_data_dir) cbConfig.dataDir ??= row.p_data_dir
      if (row.p_default_model) {
        cbConfig.defaultModel = row.p_default_model
        cbConfig.model = row.p_default_model
      }
      if (row.p_default_thinking_level) {
        cbConfig.defaultThinkingLevel = row.p_default_thinking_level
        cbConfig.thinkingLevel = row.p_default_thinking_level
      }
      if (projTools !== undefined) {
        cbConfig.defaultTools = projTools
        cbConfig.tools = projTools
      }
      if (typeof projConfig.topicModel === 'string' && projConfig.topicModel) {
        cbConfig.topicModel = projConfig.topicModel
      }
      if (
        typeof projConfig.topicThinkingLevel === 'string' &&
        projConfig.topicThinkingLevel
      ) {
        cbConfig.topicThinkingLevel = projConfig.topicThinkingLevel
      }
      if (typeof projConfig.timezone === 'string' && projConfig.timezone) {
        cbConfig.timezone = projConfig.timezone
        cbConfig.effectiveTimezone = projConfig.timezone
      }
      cbConfig.legacyProjectId ??= row.project_id

      db.run(
        `UPDATE channel_bindings
         SET session_id = ?, config_json = ?
         WHERE id = ?`,
        hubSessionId,
        Object.keys(cbConfig).length > 0 ? JSON.stringify(cbConfig) : null,
        row.id,
      )

      if (!rootByProject.has(row.project_id)) {
        rootByProject.set(row.project_id, {
          channel: row.channel,
          externalId: row.external_id,
          hubSessionId,
        })
      }

      if (hubSessionId) {
        db.run(
          `UPDATE sessions
           SET parent_session_id = ?
           WHERE project_id = ?
             AND id != ?
             AND parent_session_id IS NULL
             AND kind IN ('topic', 'work')`,
          hubSessionId,
          row.project_id,
          hubSessionId,
        )
      }
    }

    // 3. Backfill parent_session_id for any remaining project hub children.
    db.exec(`
      UPDATE sessions
      SET parent_session_id = (
        SELECT p.hub_session_id FROM projects p WHERE p.id = sessions.project_id
      )
      WHERE project_id IS NOT NULL
        AND parent_session_id IS NULL
        AND kind IN ('topic', 'work')
        AND EXISTS (
          SELECT 1 FROM projects p
          WHERE p.id = sessions.project_id
            AND p.hub_session_id IS NOT NULL
            AND p.hub_session_id != sessions.id
            AND EXISTS (SELECT 1 FROM sessions h WHERE h.id = p.hub_session_id)
        );
    `)

    // 4. Preserve projects.cwd / local default_location_json onto sessions.location_json.
    db.exec(`
      UPDATE sessions
      SET location_json = COALESCE(
        location_json,
        (SELECT CASE
           WHEN p.default_location_json IS NOT NULL
                AND json_valid(p.default_location_json)
                AND json_extract(p.default_location_json, '$.environment') = 'local'
             THEN p.default_location_json
           WHEN p.cwd IS NOT NULL
             THEN json_object('environment', 'local', 'cwd', p.cwd)
           ELSE p.default_location_json
         END
         FROM projects p WHERE p.id = sessions.project_id)
      )
      WHERE project_id IS NOT NULL AND location_json IS NULL;
    `)

    // 5. Backfill timers.session_id for project-scoped timers that lacked a direct session_id.
    const migrationNow = new Date().toISOString()
    const allocatedRoutineSessions = new Map<string, string>()
    const projectTimers = db.all<{ id: string; project_id: string }>(
      'SELECT id, project_id FROM timers WHERE session_id IS NULL AND project_id IS NOT NULL',
    )
    for (const timer of projectTimers) {
      const rootInfo = rootByProject.get(timer.project_id)
      let targetSessionId: string | null = rootInfo?.hubSessionId ?? null
      if (!targetSessionId) {
        const projHub = db.get<{ hub_session_id: string | null }>(
          'SELECT hub_session_id FROM projects WHERE id = ?',
          timer.project_id,
        )?.hub_session_id
        if (projHub && db.get('SELECT 1 FROM sessions WHERE id = ?', projHub)) {
          targetSessionId = projHub
        }
      }
      if (!targetSessionId) {
        const routineMeta = db.get<{ value_json: string }>(
          'SELECT value_json FROM kv_meta WHERE key = ?',
          `project_routine_session:${timer.project_id}`,
        )
        const parsed = parseJsonObject(routineMeta?.value_json ?? null)
        if (
          typeof parsed.sessionId === 'string' &&
          db.get('SELECT 1 FROM sessions WHERE id = ?', parsed.sessionId)
        ) {
          targetSessionId = parsed.sessionId
        }
      }
      if (!targetSessionId) {
        const latest = db.get<{ id: string }>(
          `SELECT id FROM sessions
           WHERE project_id = ?
           ORDER BY archived ASC, updated_at DESC, rowid DESC
           LIMIT 1`,
          timer.project_id,
        )
        targetSessionId = latest?.id ?? null
      }
      if (!targetSessionId) {
        let allocated = allocatedRoutineSessions.get(timer.project_id)
        if (!allocated) {
          const proj = db.get<{
            name: string | null
            cwd: string | null
            default_driver: string | null
            default_location_json: string | null
            default_model: string | null
            default_thinking_level: string | null
          }>(
            `SELECT name, cwd, default_driver, default_location_json, default_model, default_thinking_level
             FROM projects WHERE id = ?`,
            timer.project_id,
          )
          const locationJson = (() => {
            if (proj?.default_location_json) {
              const parsed = parseJsonObject(proj.default_location_json)
              if (parsed.environment === 'local') {
                return proj.default_location_json
              }
            }
            if (proj?.cwd) {
              return JSON.stringify({ environment: 'local', cwd: proj.cwd })
            }
            return proj?.default_location_json ?? null
          })()
          allocated = `routine-${randomUUID().slice(0, 12)}`
          db.run(
            `INSERT INTO sessions (
               id, project_id, kind, driver, name, archived, model, thinking_level,
               location_json, discovered_tools_json, state, followup_streak, created_at, updated_at
             ) VALUES (?, ?, 'work', ?, ?, 0, ?, ?, ?, '[]', 'idle', 0, ?, ?)`,
            allocated,
            timer.project_id,
            proj?.default_driver?.trim() || 'vela',
            proj?.name?.trim() ? `${proj.name.trim()} Routines` : 'Routines',
            proj?.default_model ?? null,
            proj?.default_thinking_level ?? null,
            locationJson,
            migrationNow,
            migrationNow,
          )
          allocatedRoutineSessions.set(timer.project_id, allocated)
        }
        targetSessionId = allocated
      }
      if (targetSessionId) {
        db.run(
          'UPDATE timers SET session_id = ? WHERE id = ?',
          targetSessionId,
          timer.id,
        )
      }
    }

    // 6. Preserve legacy project IDs for non-channel hubs so their `<agentDir>/projects/<id>/memory` migrates transparently.
    const nonChannelHubs = db.all<{ id: string; hub_session_id: string }>(
      'SELECT id, hub_session_id FROM projects WHERE hub_session_id IS NOT NULL',
    )
    for (const proj of nonChannelHubs) {
      if (rootByProject.has(proj.id)) continue
      if (db.get('SELECT 1 FROM sessions WHERE id = ?', proj.hub_session_id)) {
        db.run(
          `INSERT OR IGNORE INTO kv_meta (key, value_json, updated_at)
           VALUES (?, ?, ?)`,
          `legacy_hub_project:${proj.hub_session_id}`,
          JSON.stringify(proj.id),
          migrationNow,
        )
      }
    }

    // 7. Migrate project dream kv_meta keys to channel or hub scope.
    const dreamRows = db.all<{
      key: string
      value_json: string
      updated_at: string
    }>(
      "SELECT key, value_json, updated_at FROM kv_meta WHERE key LIKE 'memory_dream:project:%'",
    )
    for (const dream of dreamRows) {
      const projectId = dream.key.slice('memory_dream:project:'.length)
      const rootInfo = rootByProject.get(projectId)
      let nextKey: string | undefined
      if (rootInfo) {
        nextKey = `memory_dream:channel:${rootInfo.channel}:${safeChatDirSegment(rootInfo.externalId)}`
      } else {
        const projHub = db.get<{ hub_session_id: string | null }>(
          'SELECT hub_session_id FROM projects WHERE id = ?',
          projectId,
        )?.hub_session_id
        if (projHub) {
          nextKey = `memory_dream:hub:${projHub}`
        }
      }
      if (nextKey) {
        db.run(
          `INSERT OR IGNORE INTO kv_meta (key, value_json, updated_at)
           VALUES (?, ?, ?)`,
          nextKey,
          dream.value_json,
          dream.updated_at,
        )
      }
      db.run('DELETE FROM kv_meta WHERE key = ?', dream.key)
    }
  }

  // 7. Drop retired tables (`subscriptions`, `worktrees`).
  db.exec(`
    DROP TABLE IF EXISTS subscriptions;
    DROP TABLE IF EXISTS worktrees;
  `)

  // Record sqlite_sequence for `events` before rebuilding so AUTOINCREMENT stays strictly monotonic.
  const hasSqliteSequence = Boolean(
    db.get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'",
    ),
  )
  const oldEventsSeq = hasSqliteSequence
    ? db.get<{ seq: number }>(
        "SELECT seq FROM sqlite_sequence WHERE name = 'events'",
      )?.seq
    : undefined

  // 8. Rebuild tables that carried `project_id` or `worktree_id` columns.
  db.exec(`
    CREATE TABLE sessions_v5 (
      id TEXT PRIMARY KEY NOT NULL,
      kind TEXT NOT NULL DEFAULT 'chat' CHECK (kind IN ('chat', 'hub', 'topic', 'work')),
      driver TEXT NOT NULL DEFAULT 'vela',
      external_session_id TEXT,
      name TEXT,
      archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
      model TEXT,
      thinking_level TEXT,
      location_json TEXT,
      leaf_message_id TEXT,
      discovered_tools_json TEXT,
      parent_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      state TEXT NOT NULL DEFAULT 'idle' CHECK (state IN ('idle', 'running', 'waiting_human', 'stopped')),
      waiting_reason TEXT,
      followup_streak INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO sessions_v5 (
      id, kind, driver, external_session_id, name, archived, model, thinking_level,
      location_json, leaf_message_id, discovered_tools_json, parent_session_id,
      state, waiting_reason, followup_streak, created_at, updated_at
    )
    SELECT
      id, kind, driver, external_session_id, name, archived, model, thinking_level,
      location_json, leaf_message_id, discovered_tools_json,
      CASE WHEN parent_session_id IS NOT NULL AND EXISTS (SELECT 1 FROM sessions p WHERE p.id = sessions.parent_session_id)
           THEN parent_session_id ELSE NULL END,
      state, waiting_reason, followup_streak, created_at, updated_at
    FROM sessions;
    DROP TABLE sessions;
    ALTER TABLE sessions_v5 RENAME TO sessions;
    CREATE INDEX idx_sessions_state ON sessions (state);
    CREATE INDEX idx_sessions_parent ON sessions (parent_session_id) WHERE parent_session_id IS NOT NULL;
    CREATE INDEX idx_sessions_archived_updated ON sessions (archived, updated_at DESC);

    CREATE TABLE channel_bindings_v5 (
      id TEXT PRIMARY KEY NOT NULL,
      channel TEXT NOT NULL,
      external_id TEXT NOT NULL,
      thread_id TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('group', 'direct')),
      session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      config_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO channel_bindings_v5 (
      id, channel, external_id, thread_id, kind, session_id, enabled, config_json, created_at, updated_at
    )
    SELECT
      id, channel, external_id, thread_id, kind,
      CASE WHEN session_id IS NOT NULL AND EXISTS (SELECT 1 FROM sessions s WHERE s.id = channel_bindings.session_id)
           THEN session_id ELSE NULL END,
      enabled, config_json, created_at, updated_at
    FROM channel_bindings;
    DROP TABLE channel_bindings;
    ALTER TABLE channel_bindings_v5 RENAME TO channel_bindings;
    CREATE UNIQUE INDEX idx_channel_bindings_root
      ON channel_bindings (channel, external_id) WHERE thread_id IS NULL;
    CREATE UNIQUE INDEX idx_channel_bindings_thread
      ON channel_bindings (channel, external_id, thread_id) WHERE thread_id IS NOT NULL;
    CREATE INDEX idx_channel_bindings_session ON channel_bindings (session_id);

    CREATE TABLE inbox_events_v5 (
      id TEXT PRIMARY KEY NOT NULL,
      session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
      source TEXT NOT NULL,
      dedupe_key TEXT,
      wake INTEGER NOT NULL DEFAULT 1 CHECK (wake IN (0, 1)),
      passive INTEGER NOT NULL DEFAULT 0 CHECK (passive IN (0, 1)),
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'done', 'dropped')),
      payload_json TEXT NOT NULL,
      run_id TEXT,
      created_at TEXT NOT NULL,
      processed_at TEXT
    );
    INSERT INTO inbox_events_v5 (
      id, session_id, source, dedupe_key, wake, passive, status, payload_json, run_id, created_at, processed_at
    )
    SELECT
      id, session_id, source, dedupe_key, wake, passive, status, payload_json, run_id, created_at, processed_at
    FROM inbox_events
    WHERE session_id IS NULL OR EXISTS (SELECT 1 FROM sessions s WHERE s.id = inbox_events.session_id);
    DROP TABLE inbox_events;
    ALTER TABLE inbox_events_v5 RENAME TO inbox_events;
    CREATE UNIQUE INDEX idx_inbox_source_dedupe
      ON inbox_events (source, dedupe_key) WHERE dedupe_key IS NOT NULL;
    CREATE INDEX idx_inbox_session_status ON inbox_events (session_id, status, created_at);
    CREATE INDEX idx_inbox_status_created ON inbox_events (status, created_at);

    CREATE TABLE runs_v5 (
      id TEXT PRIMARY KEY NOT NULL,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      driver TEXT NOT NULL DEFAULT 'vela',
      trigger TEXT NOT NULL CHECK (trigger IN ('user', 'channel', 'timer', 'approval', 'job', 'handoff', 'session')),
      status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'waiting_human', 'completed', 'stopped', 'failed', 'interrupted')),
      model TEXT,
      owner_token TEXT,
      error TEXT,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      updated_at TEXT NOT NULL
    );
    INSERT INTO runs_v5 (
      id, session_id, driver, trigger, status, model, owner_token, error,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
      cost_usd, started_at, finished_at, updated_at
    )
    SELECT
      id, session_id, driver,
      CASE WHEN trigger = 'webhook' THEN 'session' ELSE trigger END,
      status, model, owner_token, error,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
      cost_usd, started_at, finished_at, updated_at
    FROM runs
    WHERE EXISTS (SELECT 1 FROM sessions s WHERE s.id = runs.session_id);
    DROP TABLE runs;
    ALTER TABLE runs_v5 RENAME TO runs;
    CREATE INDEX idx_runs_session_status ON runs (session_id, status);
    CREATE INDEX idx_runs_status ON runs (status);

    CREATE TABLE events_v5 (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      run_id TEXT,
      type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    INSERT INTO events_v5 (seq, session_id, run_id, type, payload_json, created_at)
    SELECT seq, session_id, run_id, type, payload_json, created_at
    FROM events
    WHERE EXISTS (SELECT 1 FROM sessions s WHERE s.id = events.session_id);
    DROP TABLE events;
    ALTER TABLE events_v5 RENAME TO events;
    CREATE INDEX idx_events_session_seq ON events (session_id, seq);

    CREATE TABLE timers_v5 (
      id TEXT PRIMARY KEY NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('routine', 'followup')),
      session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
      channel TEXT,
      creator_id TEXT,
      creator_name TEXT,
      message TEXT NOT NULL,
      schedule_json TEXT NOT NULL,
      timezone TEXT,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      next_fire_at TEXT,
      last_fired_at TEXT,
      schedule_updated_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO timers_v5 (
      id, kind, session_id, channel, creator_id, creator_name, message,
      schedule_json, timezone, enabled, next_fire_at, last_fired_at,
      schedule_updated_at, created_at, updated_at
    )
    SELECT
      id, kind,
      CASE WHEN session_id IS NOT NULL AND EXISTS (SELECT 1 FROM sessions s WHERE s.id = timers.session_id)
           THEN session_id ELSE NULL END,
      channel, creator_id, creator_name, message,
      schedule_json, timezone, enabled, next_fire_at, last_fired_at,
      schedule_updated_at, created_at, updated_at
    FROM timers;
    DROP TABLE timers;
    ALTER TABLE timers_v5 RENAME TO timers;
    CREATE INDEX idx_timers_due ON timers (enabled, next_fire_at);
    CREATE INDEX idx_timers_session ON timers (session_id);

    CREATE TABLE blobs_v5 (
      id TEXT PRIMARY KEY NOT NULL,
      session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      message_id TEXT,
      direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
      filename TEXT NOT NULL,
      mime_type TEXT,
      size_bytes INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      storage_path TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    INSERT INTO blobs_v5 (
      id, session_id, message_id, direction, filename, mime_type,
      size_bytes, sha256, storage_path, created_at
    )
    SELECT
      id,
      CASE WHEN session_id IS NOT NULL AND EXISTS (SELECT 1 FROM sessions s WHERE s.id = blobs.session_id)
           THEN session_id ELSE NULL END,
      message_id, direction, filename, mime_type,
      size_bytes, sha256, storage_path, created_at
    FROM blobs;
    DROP TABLE blobs;
    ALTER TABLE blobs_v5 RENAME TO blobs;
    CREATE INDEX idx_blobs_session ON blobs (session_id, created_at);
    CREATE INDEX idx_blobs_sha256 ON blobs (sha256);

    CREATE TABLE usage_records_v5 (
      id TEXT PRIMARY KEY NOT NULL,
      session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      run_id TEXT,
      message_id TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('main', 'summary', 'dream')),
      model TEXT NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL,
      duration_ms INTEGER,
      raw_json TEXT,
      created_at TEXT NOT NULL
    );
    INSERT INTO usage_records_v5 (
      id, session_id, run_id, message_id, kind, model,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
      cost_usd, duration_ms, raw_json, created_at
    )
    SELECT
      id,
      CASE WHEN session_id IS NOT NULL AND EXISTS (SELECT 1 FROM sessions s WHERE s.id = usage_records.session_id)
           THEN session_id ELSE NULL END,
      run_id, message_id, kind, model,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
      cost_usd, duration_ms, raw_json, created_at
    FROM usage_records;
    DROP TABLE usage_records;
    ALTER TABLE usage_records_v5 RENAME TO usage_records;
    CREATE INDEX idx_usage_session ON usage_records (session_id, created_at);

    DROP TABLE IF EXISTS projects;
    DELETE FROM kv_meta
    WHERE key LIKE 'project_hub_opt_out:%'
       OR key LIKE 'project_routine_session:%';
  `)

  if (typeof oldEventsSeq === 'number') {
    const seqTableExists = Boolean(
      db.get<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'",
      ),
    )
    if (seqTableExists) {
      const currentSeq = db.get<{ seq: number }>(
        "SELECT seq FROM sqlite_sequence WHERE name = 'events'",
      )
      if (!currentSeq) {
        db.run(
          "INSERT INTO sqlite_sequence (name, seq) VALUES ('events', ?)",
          oldEventsSeq,
        )
      } else if (currentSeq.seq < oldEventsSeq) {
        db.run(
          "UPDATE sqlite_sequence SET seq = ? WHERE name = 'events'",
          oldEventsSeq,
        )
      }
    }
  }

  // 9. Guarantee `vela_search_visible` exists and verify zero foreign-key violations before commit.
  if (
    !db.get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'view' AND name = 'vela_search_visible'",
    )
  ) {
    migrateMessageSearch(db)
  }

  const fkViolations = db.all<{
    table: string
    rowid: number
    parent: string
    fkid: number
  }>('PRAGMA foreign_key_check')
  if (fkViolations.length > 0) {
    const sample = fkViolations
      .slice(0, 5)
      .map((v) => `${v.table}(rowid=${v.rowid})->${v.parent}`)
      .join(', ')
    throw new Error(
      `Schema v5 migration aborted: PRAGMA foreign_key_check found ${fkViolations.length} violation(s): ${sample}`,
    )
  }
}
