import { INITIAL_SCHEMA_SQL, SCHEMA_VERSION } from './schema.ts'

export interface MigrationDatabase {
  readonly path: string
  readonly schemaVersion: number
  exec(sql: string): void
  run(
    sql: string,
    ...params: (string | number | bigint | Uint8Array | null)[]
  ): unknown
  get<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    ...params: (string | number | bigint | Uint8Array | null)[]
  ): T | undefined
  transaction<T>(fn: () => T, mode?: 'IMMEDIATE' | 'DEFERRED'): T
}

interface Migration {
  version: number
  name: string
  migrate(db: MigrationDatabase): void
}

const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: '001_initial',
    migrate: (db) => {
      db.exec(INITIAL_SCHEMA_SQL)
    },
  },
  {
    version: 2,
    name: '002_worktrees',
    migrate(db) {
      db.exec(`
        CREATE TABLE worktrees (
          id TEXT PRIMARY KEY NOT NULL,
          project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
          repo_root TEXT NOT NULL,
          environment TEXT NOT NULL,
          path TEXT NOT NULL,
          branch TEXT NOT NULL,
          branch_user_chosen INTEGER NOT NULL DEFAULT 0 CHECK (branch_user_chosen IN (0, 1)),
          base_ref TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('active', 'archived', 'removing')),
          preserve_branch_on_delete INTEGER NOT NULL DEFAULT 0 CHECK (preserve_branch_on_delete IN (0, 1)),
          linked_pr_url TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          archived_at TEXT,
          meta_json TEXT,
          UNIQUE (environment, path)
        );
        CREATE UNIQUE INDEX idx_worktrees_active_branch ON worktrees (environment, repo_root, branch)
          WHERE status = 'active';
        ALTER TABLE sessions ADD COLUMN worktree_id TEXT REFERENCES worktrees(id) ON DELETE SET NULL;
        CREATE INDEX idx_sessions_worktree ON sessions (worktree_id) WHERE worktree_id IS NOT NULL;
      `)
    },
  },
  {
    version: 3,
    name: '003_cli_workspace_sessions',
    migrate(db) {
      db.exec(`
        CREATE TEMP TABLE legacy_cli_projects AS
          SELECT id, cwd FROM projects p
          WHERE json_type(config_json, '$.cliImplicit') = 'true'
            AND hub_session_id IS NULL
            AND NOT EXISTS (SELECT 1 FROM channel_bindings b WHERE b.project_id = p.id
              OR b.session_id IN (SELECT id FROM sessions WHERE project_id = p.id));
      `)
      for (const table of [
        'inbox_events',
        'runs',
        'events',
        'timers',
        'subscriptions',
        'blobs',
        'usage_records',
      ]) {
        db.exec(`UPDATE ${table} SET project_id = NULL
          WHERE project_id IN (SELECT id FROM legacy_cli_projects)
            AND EXISTS (SELECT 1 FROM sessions s WHERE s.id = ${table}.session_id AND s.project_id = ${table}.project_id)`)
      }
      db.exec(`
        UPDATE sessions SET
          location_json = COALESCE(location_json, (SELECT json_object('environment', 'local', 'cwd', cwd)
            FROM legacy_cli_projects WHERE id = sessions.project_id AND cwd IS NOT NULL)),
          project_id = NULL, kind = 'chat'
          WHERE project_id IN (SELECT id FROM legacy_cli_projects);
        UPDATE projects SET archived = 1 WHERE id IN (SELECT id FROM legacy_cli_projects);
        DROP TABLE legacy_cli_projects;
      `)
    },
  },
]

export function applyMigrations(
  db: MigrationDatabase,
  options: { readonly?: boolean; minimumReadVersion?: number } = {},
): void {
  const current = db.schemaVersion
  if (current > SCHEMA_VERSION) {
    throw new Error(
      `Database "${db.path}" has schema version ${current}, which is newer than supported version ${SCHEMA_VERSION}`,
    )
  }
  const pending = MIGRATIONS.filter((migration) => migration.version > current)
  if (pending.length === 0) return

  if (options.readonly) {
    if (
      options.minimumReadVersion !== undefined &&
      current >= options.minimumReadVersion
    )
      return
    throw new Error(
      `Database "${db.path}" is at schema version ${current} (requires ${SCHEMA_VERSION}) and cannot be migrated in read-only mode`,
    )
  }

  for (const migration of pending) {
    db.transaction(() => {
      const liveVersion = db.schemaVersion
      if (liveVersion > SCHEMA_VERSION) {
        throw new Error(
          `Database "${db.path}" has schema version ${liveVersion}, which is newer than supported version ${SCHEMA_VERSION}`,
        )
      }
      if (liveVersion >= migration.version) return
      migration.migrate(db)
      db.run(
        'INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
        migration.version,
        migration.name,
        new Date().toISOString(),
      )
      db.exec(`PRAGMA user_version = ${migration.version}`)
    }, 'IMMEDIATE')
  }
}
