import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { entryEnvironment } from '../shared/environment.ts'
import { migrateMessageSearch } from './message-search-index.ts'
import type { MigrationDatabase } from './migration-database.ts'
import { migrateRetireLegacyCore } from './migration-v5.ts'
import { INITIAL_SCHEMA_SQL, SCHEMA_VERSION } from './schema.ts'

interface Migration {
  version: number
  name: string
  /** Runs `PRAGMA foreign_keys = OFF` outside the transaction and restores `ON` in `finally`. */
  disableForeignKeys?: boolean
  migrate(db: MigrationDatabase): void
}

export const MIGRATIONS: readonly Migration[] = [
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
  { version: 4, name: '004_message_search', migrate: migrateMessageSearch },
  {
    version: 5,
    name: '005_retire_legacy_core',
    disableForeignKeys: true,
    migrate: migrateRetireLegacyCore,
  },
]

function supportedSchemaVersion(db: MigrationDatabase): number {
  const version = db.schemaVersion
  if (version > SCHEMA_VERSION) {
    throw new Error(
      `Database "${db.path}" has schema version ${version}, which is newer than supported version ${SCHEMA_VERSION}. Use the Vela build that upgraded it, or run "npm install -g @glows777/vela@latest" once a release supports schema ${version}. Returning to this older Vela requires restoring a pre-upgrade backup.`,
    )
  }
  return version
}

/** Called with the migration's IMMEDIATE lock held so no writer can change the snapshot. */
function backUpBeforeMigration(path: string, version: number): void {
  const releaseDb = join(homedir(), '.vela', 'vela.db')
  if (
    existsSync(releaseDb) &&
    realpathSync(path) === realpathSync(releaseDb) &&
    (entryEnvironment
      ? entryEnvironment.name !== 'Vela'
      : existsSync(new URL('../../src/db/migrations.ts', import.meta.url)))
  ) {
    throw new Error(
      `This Vela source checkout would migrate the default database "${path}" from schema ${version} to ${SCHEMA_VERSION}. Older releases may no longer open it. Set VELA_DIR to a separate development directory or use a compatible published CLI to upgrade this database.`,
    )
  }
  const backup = `${path}.bak-${Date.now()}-${randomUUID()}-schema${version}`
  try {
    // Some SQLite builds require a fresh output path. mkdtemp keeps it private until publication.
    const stagingDir = mkdtempSync(join(dirname(path), '.vela-bak-'))
    try {
      const temp = join(stagingDir, 'backup.db')
      // VACUUM INTO needs its own connection outside the write transaction and includes committed WAL frames.
      const reader = new DatabaseSync(path, { readOnly: true })
      try {
        reader.exec('PRAGMA busy_timeout = 5000')
        reader.prepare('VACUUM INTO ?').run(temp)
      } finally {
        reader.close()
      }
      chmodSync(temp, 0o600)
      renameSync(temp, backup)
    } finally {
      rmSync(stagingDir, { recursive: true, force: true })
    }
  } catch (error) {
    throw new Error(
      `Cannot back up "${path}" to "${backup}" before migrating schema ${version}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
}

export function applyMigrations(
  db: MigrationDatabase,
  options: { readonly?: boolean; minimumReadVersion?: number } = {},
): void {
  const current = supportedSchemaVersion(db)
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

  const disableForeignKeys = pending.some(
    (migration) => migration.disableForeignKeys,
  )
  if (disableForeignKeys) {
    db.exec('PRAGMA foreign_keys = OFF')
  }
  try {
    db.transaction(() => {
      const liveVersion = supportedSchemaVersion(db)
      const remaining = MIGRATIONS.filter(
        (migration) => migration.version > liveVersion,
      )
      if (remaining.length === 0) return
      if (
        db.path !== ':memory:' &&
        (liveVersion > 0 || db.get('SELECT 1 FROM sqlite_schema LIMIT 1'))
      ) {
        backUpBeforeMigration(db.path, liveVersion)
      }
      for (const migration of remaining) {
        migration.migrate(db)
        db.run(
          'INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
          migration.version,
          migration.name,
          new Date().toISOString(),
        )
        db.exec(`PRAGMA user_version = ${migration.version}`)
      }
    }, 'IMMEDIATE')
  } finally {
    if (disableForeignKeys) {
      db.exec('PRAGMA foreign_keys = ON')
    }
  }
}
