import assert from 'node:assert/strict'
import {
  copyFileSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  applyMigrations,
  MIGRATIONS,
} from '../../packages/vela/src/db/migrations.ts'
import {
  openDatabase,
  VelaDatabase,
} from '../../packages/vela/src/db/sqlite.ts'
import { listRuntimeSessionMessages } from '../../packages/vela/src/runtime/messages.ts'

const dir = mkdtempSync(join(tmpdir(), 'vela-search-v3-'))
const path = join(dir, 'vela.db')
const backups = () =>
  readdirSync(dir).filter((name) => name.endsWith('-schema3'))
const bunNative = !!process.versions.bun
const BunDatabase = bunNative ? (await import('bun:sqlite')).Database : null
function fixtureDatabase(dbPath) {
  if (!BunDatabase) return new VelaDatabase(new DatabaseSync(dbPath), dbPath)
  const connection = new BunDatabase(dbPath, { create: true })
  // bun:sqlite returns null on a SELECT miss; node:sqlite returns undefined.
  return new VelaDatabase(
    {
      close: () => connection.close(),
      exec: (sql) => connection.exec(sql),
      prepare(sql) {
        const stmt = connection.prepare(sql)
        return {
          get: (...args) => stmt.get(...args) ?? undefined,
          all: (...args) => stmt.all(...args),
          run: (...args) => stmt.run(...args),
        }
      },
    },
    dbPath,
  )
}
const db = fixtureDatabase(path)
const engine = bunNative
  ? `bun:sqlite ${process.versions.bun}`
  : `node:sqlite ${process.versions.node}`
console.log(
  `${process.platform}/${process.arch} ${engine} SQLite ${db.get('SELECT sqlite_version() AS v').v}`,
)

const add = (id, parent, seq, kind, role, content, details, session = 's') =>
  db.run(
    'INSERT INTO vela_messages(session_id,id,parent_id,seq,kind,role,content_json,details_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
    session,
    id,
    parent,
    seq,
    kind,
    role,
    JSON.stringify(content),
    details ? JSON.stringify(details) : null,
    't',
  )
const user = (content) => ({ role: 'user', content })
const header =
  '[Managed worktree] ' +
  JSON.stringify({
    worktreeId: 'privateId',
    cwd: '/private/path',
    branch: 'internalBranch',
    status: 'active',
  })

function installSchema3(targetDb) {
  for (const migration of MIGRATIONS.filter((m) => m.version <= 3)) {
    targetDb.transaction(() => {
      migration.migrate(targetDb)
      targetDb.run(
        'INSERT INTO schema_migrations VALUES(?,?,?)',
        migration.version,
        migration.name,
        'before',
      )
      targetDb.exec(`PRAGMA user_version=${migration.version}`)
    })
  }
}

// Verify in-memory v3 -> v5 migration creates and preserves vela_search_visible across both SQLite engines.
const memory = fixtureDatabase(':memory:')
try {
  memory.exec('PRAGMA foreign_keys=ON')
  installSchema3(memory)
  memory.exec(
    "INSERT INTO sessions(id,leaf_message_id,created_at,updated_at) VALUES('s','root','t','t')",
  )
  memory.run(
    "INSERT INTO vela_messages(session_id,id,seq,kind,role,content_json,created_at) VALUES('s','root',1,'message','user',?,'t')",
    JSON.stringify(user('甲乙丙')),
  )
  memory.exec("UPDATE vela_messages SET details_json='legacy metadata'")
  applyMigrations(memory)
  assert.equal(memory.schemaVersion, 5)
  assert.deepEqual(
    memory.all("SELECT id, text FROM vela_search_visible WHERE session_id='s'"),
    [{ id: 'root', text: '甲乙丙' }],
  )
  console.log('In-memory v3 to v5 migration and vela_search_visible passed')
} catch (error) {
  console.error('In-memory v3 to v5 migration failed', error)
  process.exitCode = 1
} finally {
  memory.close()
}

try {
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON')
  installSchema3(db)
  db.exec(
    "INSERT INTO projects(id,name,created_at,updated_at) VALUES('p','Project','t','t')",
  )
  db.exec(
    "INSERT INTO sessions(id,name,project_id,leaf_message_id,created_at,updated_at) VALUES('s','Thread','p','bash','t','t')",
  )
  db.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)')
  add(
    'root',
    null,
    1,
    'message',
    'user',
    user(`${header}\n\n甲乙丙 % _ \\ "quote"`),
    { inboxEventIds: ['input'] },
  )
  add('reply', 'root', 2, 'message', 'assistant', {
    role: 'assistant',
    content: [
      { type: 'thinking', text: 'secretThought' },
      { type: 'text', text: 'Public reply' },
    ],
  })
  add('bash', 'reply', 3, 'bash_execution', null, {
    command: 'echo visibleCmd',
    output: 'secretToolOut',
  })

  // Confirm failed v4 migration rolls back cleanly after creating a 0600 backup, then retries cleanly.
  db.exec('CREATE TABLE vela_search_visible (x INTEGER)')
  assert.throws(() => applyMigrations(db))
  assert.equal(db.schemaVersion, 3)
  assert.equal(backups().length, 1)
  const backup = backups()[0]
  assert.equal(statSync(join(dir, backup)).mode & 0o777, 0o600)
  db.exec('DROP TABLE vela_search_visible')

  applyMigrations(db)
  assert.equal(db.schemaVersion, 5)
  const visible = db.all(
    "SELECT id, text FROM vela_search_visible WHERE session_id='s' ORDER BY id",
  )
  assert.deepEqual(visible, [
    { id: 'bash', text: 'echo visibleCmd' },
    { id: 'reply', text: 'Public reply' },
    { id: 'root', text: '甲乙丙 % _ \\ "quote"' },
  ])

  const window = listRuntimeSessionMessages(db, {
    sessionId: 's',
    aroundMessageId: 'reply',
    limit: 3,
  })
  assert.deepEqual(
    window.messages.map((m) => m.id),
    ['root', 'reply', 'bash'],
  )
  assert.equal(window.messages[0].text, '甲乙丙 % _ \\ "quote"')

  // Restore the clean snapshot from the successful retry into its own directory.
  assert.equal(backups().length, 2)
  const retryBackup = backups().find((name) => name !== backup)
  assert.equal(statSync(join(dir, retryBackup)).mode & 0o777, 0o600)
  assert.deepEqual(
    readdirSync(dir).filter((name) => name.startsWith('.vela-bak-')),
    [],
  )
  const restoredPath = join(mkdtempSync(join(dir, 'restore-')), 'vela.db')
  copyFileSync(join(dir, retryBackup), restoredPath)
  const restored = fixtureDatabase(restoredPath)
  try {
    assert.equal(restored.schemaVersion, 3)
    assert.equal(restored.get('PRAGMA integrity_check').integrity_check, 'ok')
    assert.equal(
      restored.get("SELECT leaf_message_id FROM sessions WHERE id='s'")
        .leaf_message_id,
      'bash',
    )
    applyMigrations(restored)
    assert.equal(restored.schemaVersion, 5)
    assert.equal(
      restored.get(
        "SELECT text FROM vela_search_visible WHERE session_id='s' AND id='reply'",
      ).text,
      'Public reply',
    )
  } finally {
    restored.close()
  }
  const reopened = openDatabase({ path })
  reopened.close()
  assert.equal(backups().length, 2)
  console.log(
    `${engine} SQLite ${db.get('SELECT sqlite_version() AS v').v}: v3 WAL backup (0600), failed migration/retry, isolated v3 restore and vela_search_visible assertions passed`,
  )
} finally {
  db.close()
  rmSync(dir, { recursive: true, force: true })
}
