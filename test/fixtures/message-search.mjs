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
import { searchSessionMessages } from '../../packages/vela/src/runtime/message-search.ts'
import { listRuntimeSessionMessages } from '../../packages/vela/src/runtime/messages.ts'

const dir = mkdtempSync(join(tmpdir(), 'vela-search-v3-'))
const path = join(dir, 'vela.db')
const backups = () =>
  readdirSync(dir).filter((name) => name.endsWith('-schema3'))
const bunNative = !!process.versions.bun
const BunDatabase = bunNative ? (await import('bun:sqlite')).Database : null
function fixtureDatabase(path) {
  if (!BunDatabase) return new VelaDatabase(new DatabaseSync(path), path)
  const connection = new BunDatabase(path, { create: true })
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
    path,
  )
}
const db = fixtureDatabase(path)
const engine = bunNative
  ? `bun:sqlite ${process.versions.bun}`
  : `node:sqlite ${process.versions.node}`
console.log(
  `${process.platform}/${process.arch} ${engine} SQLite ${db.get('SELECT sqlite_version() AS v').v}`,
)
const search = (query, options = {}) =>
  searchSessionMessages(db, { query, ...options })
const ids = (query, options) =>
  search(query, options).map((row) => row.messageId)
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
function installSchema3(db) {
  for (const migration of MIGRATIONS.filter((m) => m.version <= 3)) {
    db.transaction(() => {
      migration.migrate(db)
      db.run(
        'INSERT INTO schema_migrations VALUES(?,?,?)',
        migration.version,
        migration.name,
        'before',
      )
      db.exec(`PRAGMA user_version=${migration.version}`)
    })
  }
}

// Run the search migration on the same SQLite engine even when its independent
// on-disk backup step fails. Either failure must still fail this fixture.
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
  assert.equal(memory.schemaVersion, 4)
  for (const query of ['甲乙丙', '乙']) {
    assert.deepEqual(
      searchSessionMessages(memory, { query }).map((row) => row.messageId),
      ['root'],
    )
  }
  console.log(
    'In-memory v3 to v4 migration, trigram backfill and short CJK search passed',
  )
} catch (error) {
  console.error('In-memory v3 to v4 search migration failed', error)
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
    "INSERT INTO sessions(id,name,project_id,leaf_message_id,created_at,updated_at) VALUES('s','Thread','p','bash','t','t'),('other',NULL,NULL,'root','t','t')",
  )
  db.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)')
  add(
    'root',
    null,
    1,
    'message',
    'user',
    user(header + '\n\n甲乙丙 % _ \\ "quote"'),
    { inboxEventIds: ['input'] },
  )
  add('abandoned', 'root', 2, 'message', 'user', user('old edit'))
  add('reply', 'root', 3, 'message', 'assistant', {
    role: 'assistant',
    content: [
      { type: 'thinking', text: 'secretReasoning' },
      { type: 'tool_call', input: { path: 'secretArgs' } },
      { type: 'text', text: 'Public reply' },
    ],
  })
  add('summary', 'reply', 4, 'branch_summary', 'user', {
    summary: 'Branch recap',
  })
  add('bash', 'summary', 5, 'bash_execution', 'user', {
    command: 'git status',
    output: 'secretOutput',
  })
  add(
    'root',
    null,
    1,
    'message',
    'user',
    user('甲乙丙 other'),
    undefined,
    'other',
  )
  // Force a mid-migration failure after the view is created. SQLite must roll back
  // every v4 object and keep the WAL-inclusive v3 backup independently readable.
  db.exec('CREATE TABLE vela_search_documents(blocker TEXT)')
  assert.throws(
    () => applyMigrations(db),
    /table vela_search_documents already exists/,
  )
  assert.equal(db.schemaVersion, 3)
  assert.equal(
    db.get("SELECT name FROM sqlite_schema WHERE name='vela_search_visible'"),
    undefined,
  )
  assert(statSync(`${path}-wal`).size > 32)
  assert.equal(backups().length, 1)
  const [backup] = backups()
  assert(backup && (statSync(join(dir, backup)).mode & 0o777) === 0o600)
  const saved = new DatabaseSync(join(dir, backup), { readOnly: true })
  try {
    assert.equal(saved.prepare('PRAGMA user_version').get().user_version, 3)
    assert.equal(
      saved.prepare('PRAGMA integrity_check').get().integrity_check,
      'ok',
    )
    assert.equal(
      saved.prepare('SELECT count(*) AS n FROM vela_messages').get().n,
      6,
    )
  } finally {
    saved.close()
  }
  db.exec('DROP TABLE vela_search_documents')
  const prepare = DatabaseSync.prototype.prepare
  let backupTimeout
  DatabaseSync.prototype.prepare = function (sql) {
    if (sql.startsWith('VACUUM INTO'))
      backupTimeout = prepare.call(this, 'PRAGMA busy_timeout').get().timeout
    return prepare.call(this, sql)
  }
  try {
    applyMigrations(db)
  } finally {
    DatabaseSync.prototype.prepare = prepare
  }
  assert.equal(backupTimeout, 5000)
  assert.equal(db.schemaVersion, 4)
  for (const term of ['甲', '甲乙', '甲乙丙', '%', '_', '\\', '"quote"'])
    assert.deepEqual(ids(term, { projectId: 'p' }), ['root'])
  assert.equal(search('甲乙', { limit: 1 }).length, 1)
  assert.equal(search('甲乙', { sessionIds: ['s'] })[0].sessionId, 's')
  assert.equal(search('甲乙').length, 2)
  for (const term of [
    'old edit',
    'privateId',
    'secretReasoning',
    'secretArgs',
    'secretOutput',
  ])
    assert.deepEqual(ids(term), [])
  assert.deepEqual(ids('Branch recap'), ['summary'])
  assert.deepEqual(ids('git status'), ['bash'])
  const window = (anchor) =>
    listRuntimeSessionMessages(db, {
      sessionId: 's',
      aroundMessageId: anchor,
      limit: 3,
    })
  assert.deepEqual(
    window('root').messages.map((m) => m.id),
    ['root', 'reply', 'summary'],
  )
  assert.equal(window('root').nextCursor, '4')
  assert.deepEqual(
    window('summary').messages.map((m) => m.id),
    ['reply', 'summary', 'bash'],
  )
  assert.throws(() => window('abandoned'), /no longer/)
  assert.throws(
    () =>
      listRuntimeSessionMessages(db, {
        sessionId: 'other',
        aroundMessageId: 'reply',
      }),
    /no longer/,
  )
  assert.equal(search('  ').length, 0)
  assert.throws(() => search('reply', { limit: 0 }), /positive integer/)
  assert.deepEqual(ids('public', { sessionIds: [] }), [])
  assert.throws(
    () =>
      db.transaction(() => {
        db.run("UPDATE sessions SET leaf_message_id='abandoned' WHERE id='s'")
        assert.deepEqual(ids('old edit'), ['abandoned'])
        throw Error('rollback the branch change')
      }),
    /rollback the branch change/,
  )
  assert.deepEqual(ids('old edit'), [])
  assert.deepEqual(ids('Public reply'), ['reply'])
  assert.throws(
    () =>
      listRuntimeSessionMessages(db, {
        sessionId: 's',
        aroundMessageId: 'root',
        recent: true,
      }),
    /cannot be combined/,
  )
  db.run("UPDATE sessions SET leaf_message_id='abandoned' WHERE id='s'")
  assert.deepEqual(ids('old edit'), ['abandoned'])
  assert.deepEqual(ids('Public reply'), [])
  db.run(
    "UPDATE sessions SET leaf_message_id='bash',archived=1,name='Resolved' WHERE id='s'",
  )
  assert.deepEqual(ids('Public reply'), [])
  const hit = search('Public reply', { includeArchived: true })[0]
  assert.deepEqual(hit, {
    sessionId: 's',
    projectId: 'p',
    sessionTitle: 'Resolved',
    archived: true,
    messageId: 'reply',
    seq: 3,
    role: 'assistant',
    snippet: 'Public reply',
    createdAt: 't',
  })
  db.run("UPDATE sessions SET project_id=NULL,archived=0 WHERE id='s'")
  assert.deepEqual(ids('Public reply', { projectId: 'p' }), [])
  assert.deepEqual(ids('Public reply'), ['reply'])
  db.transaction(() => {
    add('new', 'bash', 6, 'message', 'user', user('human-only'), {
      managedWorktreeModelText: 'secretNew',
    })
    db.run("UPDATE sessions SET leaf_message_id='new' WHERE id='s'")
  })
  assert.deepEqual(ids('human-only'), ['new'])
  assert.deepEqual(ids('secretNew'), [])
  db.run(
    "UPDATE vela_messages SET content_json=?,details_json=? WHERE session_id='s' AND id='new'",
    JSON.stringify(user(header + '\n\nwritten literally')),
    JSON.stringify({
      inboxEventIds: ['i'],
      dreamHumanText: header + '\n\nwritten literally',
    }),
  )
  assert.deepEqual(ids('privateId'), ['new'])
  db.run(
    "UPDATE vela_messages SET content_json=?,details_json=? WHERE session_id='s' AND id='new'",
    JSON.stringify(user('user text\n\n[Background note] hidden fact')),
    JSON.stringify({ dreamHumanText: 'user text' }),
  )
  assert.deepEqual(ids('user text'), ['new'])
  assert.deepEqual(ids('hidden fact'), [])
  const bounded = 'a😀' + 'x'.repeat(44) + 'needle' + 'x'.repeat(69) + '😀z'
  db.run(
    "UPDATE vela_messages SET content_json=? WHERE session_id='s' AND id='new'",
    JSON.stringify(user(bounded)),
  )
  const snippet = search('needle')[0].snippet
  assert(snippet.isWellFormed())
  assert(
    snippet.startsWith('…') &&
      snippet.endsWith('…') &&
      snippet.includes('needle'),
  )
  db.run("UPDATE sessions SET leaf_message_id=NULL WHERE id='s'")
  assert.deepEqual(ids('privateId'), [])
  db.run("DELETE FROM sessions WHERE id='other'")
  assert.deepEqual(ids('甲乙'), [])
  // Restore the clean snapshot from the successful retry into its own directory,
  // just as an operator restoring the old schema would do after stopping Vela.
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
    assert.equal(restored.get('SELECT count(*) AS n FROM vela_messages').n, 6)
    applyMigrations(restored)
    assert.equal(restored.schemaVersion, 4)
    assert.deepEqual(
      searchSessionMessages(restored, { query: 'Public reply' }).map(
        (hit) => hit.messageId,
      ),
      ['reply'],
    )
  } finally {
    restored.close()
  }
  const reopened = openDatabase({ path })
  reopened.close()
  assert.equal(backups().length, 2)
  console.log(
    `${engine} SQLite ${db.get('SELECT sqlite_version() AS v').v}: v3 WAL backup (0600), failed migration/retry, isolated v3 restore and upgrade, trigram, short literals, branch and window assertions passed`,
  )
} finally {
  db.close()
  rmSync(dir, { recursive: true, force: true })
}
