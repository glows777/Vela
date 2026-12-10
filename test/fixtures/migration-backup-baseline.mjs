import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

// Run the unmodified #769 migrator from its separately checked out commit.
const baseline = resolve(process.argv[2], 'packages/vela/src/db')
const { INITIAL_SCHEMA_SQL, SCHEMA_VERSION } = await import(
  pathToFileURL(join(baseline, 'schema.ts')).href
)
assert.equal(SCHEMA_VERSION, 3)
const { openDatabase } = await import(
  pathToFileURL(join(baseline, 'sqlite.ts')).href
)
const dir = mkdtempSync(join(tmpdir(), 'vela-v3-backup-'))
const path = join(dir, 'vela.db')
const source = new DatabaseSync(path)
try {
  console.log({
    platform: process.platform,
    arch: process.arch,
    bun: process.versions.bun,
    node: process.version,
    sqlite: source.prepare('SELECT sqlite_version() AS v').get().v,
  })
  source.exec('PRAGMA journal_mode=WAL')
  source.exec(INITIAL_SCHEMA_SQL)
  source.exec(
    "PRAGMA user_version=1; PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO sessions(id,created_at,updated_at) VALUES('wal-tail','before','before')",
  )
  const migrated = openDatabase({ path })
  try {
    assert.equal(migrated.schemaVersion, 3)
  } finally {
    migrated.close()
  }
  const backups = readdirSync(dir).filter((s) => s.includes('.bak-'))
  assert.equal(backups.length, 1)
  const saved = join(dir, backups[0])
  assert.equal(statSync(saved).mode & 0o777, 0o600)
  const backup = new DatabaseSync(saved, { readOnly: true })
  try {
    assert.equal(backup.prepare('PRAGMA user_version').get().user_version, 1)
    assert.equal(backup.prepare('SELECT id FROM sessions').get().id, 'wal-tail')
    assert.equal(
      backup.prepare('PRAGMA integrity_check').get().integrity_check,
      'ok',
    )
  } finally {
    backup.close()
  }
  console.log(
    'Original #769 migrator reached v3 and recovered the committed WAL tail from its private backup.',
  )
} finally {
  source.close()
  rmSync(dir, { recursive: true, force: true })
}
