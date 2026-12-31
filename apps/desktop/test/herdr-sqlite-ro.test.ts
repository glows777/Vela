import { afterEach, describe, expect, it } from 'bun:test'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  withReadonlySqliteFile,
  withReadonlyVelaDb,
} from '../src/main/herdr/sqlite-ro.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function seedSqliteDb(
  dbPath: string,
  opts?: { keepWalOpen?: boolean },
): DatabaseSync | undefined {
  const db = new DatabaseSync(dbPath)
  db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL)')
  db.prepare('INSERT INTO items (id, label) VALUES (?, ?)').run(1, 'alpha')
  if (opts?.keepWalOpen) {
    db.exec('PRAGMA journal_mode = WAL')
    db.prepare('INSERT INTO items (id, label) VALUES (?, ?)').run(
      2,
      'wal-uncheckpointed',
    )
    return db
  }
  db.close()
  return undefined
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('withReadonlySqliteFile & withReadonlyVelaDb', () => {
  it('returns undefined for missing files without creating database or sidecars', () => {
    const dir = makeTempDir('vela-sqlite-ro-missing-')
    const dbPath = join(dir, 'absent.sqlite')
    const result = withReadonlySqliteFile(dbPath, () => 'should-not-run')
    expect(result).toBeUndefined()
    expect(existsSync(dbPath)).toBe(false)
    expect(existsSync(`${dbPath}-wal`)).toBe(false)
    expect(existsSync(`${dbPath}-shm`)).toBe(false)
  })

  it('reads cleanly closed WAL databases via immutableWhenNoWal without recreating -wal/-shm sidecars', () => {
    const dir = makeTempDir('vela-sqlite-ro-immutable-')
    const dbPath = join(dir, 'clean.sqlite')
    const writer = seedSqliteDb(dbPath, { keepWalOpen: true })!
    writer.close()
    expect(existsSync(`${dbPath}-wal`)).toBe(false)
    expect(existsSync(`${dbPath}-shm`)).toBe(false)

    const row = withReadonlySqliteFile(
      dbPath,
      (db) => db.prepare('SELECT label FROM items WHERE id = ?').get(2),
      { immutableWhenNoWal: true },
    ) as { label?: string } | undefined

    expect(row?.label).toBe('wal-uncheckpointed')
    expect(existsSync(`${dbPath}-wal`)).toBe(false)
    expect(existsSync(`${dbPath}-shm`)).toBe(false)
  })

  it('respects BEGIN EXCLUSIVE locks by default (fails closed with SQLITE_BUSY)', () => {
    const dir = makeTempDir('vela-sqlite-ro-lock-')
    const dbPath = join(dir, 'locked.sqlite')
    seedSqliteDb(dbPath)

    const writer = new DatabaseSync(dbPath)
    try {
      writer.exec('BEGIN EXCLUSIVE')
      expect(() =>
        withReadonlySqliteFile(
          dbPath,
          (db) => db.prepare('SELECT label FROM items WHERE id = 1').get(),
          { busyTimeoutMs: 50 },
        ),
      ).toThrow()
    } finally {
      writer.close()
    }
  })

  it('reads live uncheckpointed WAL rows when -wal/-shm sidecars exist', () => {
    const dir = makeTempDir('vela-sqlite-ro-wal-')
    const dbPath = join(dir, 'live.sqlite')
    const writer = seedSqliteDb(dbPath, { keepWalOpen: true })!
    try {
      expect(existsSync(`${dbPath}-wal`)).toBe(true)
      const rows = withReadonlySqliteFile(
        dbPath,
        (db) =>
          db
            .prepare('SELECT id, label FROM items ORDER BY id ASC')
            .all() as Array<{ id: number; label: string }>,
        { busyTimeoutMs: 500 },
      )
      expect(rows).toEqual([
        { id: 1, label: 'alpha' },
        { id: 2, label: 'wal-uncheckpointed' },
      ])
    } finally {
      writer.close()
    }
  })

  it('enforces rejectSymlink and rejects directories', () => {
    const dir = makeTempDir('vela-sqlite-ro-symlink-')
    const realDb = join(dir, 'real.sqlite')
    seedSqliteDb(realDb)
    const linkDb = join(dir, 'link.sqlite')
    symlinkSync(realDb, linkDb)
    const subDir = join(dir, 'subdir')
    mkdirSync(subDir)

    expect(
      withReadonlySqliteFile(linkDb, () => 'nope', { rejectSymlink: true }),
    ).toBeUndefined()
    expect(
      withReadonlySqliteFile(subDir, () => 'nope', { rejectSymlink: true }),
    ).toBeUndefined()
    expect(
      withReadonlySqliteFile(
        realDb,
        (db) =>
          (db.prepare('SELECT COUNT(*) AS n FROM items').get() as { n: number })
            .n,
        { rejectSymlink: true },
      ),
    ).toBe(1)
  })

  it('enforces requireCanonicalRegularFile (rejects symlinks, hardlinks, and non-canonical parent paths)', () => {
    const dir = makeTempDir('vela-sqlite-ro-canonical-')
    const realDb = join(dir, 'state_1.sqlite')
    seedSqliteDb(realDb)

    // Canonical single-link regular file succeeds.
    expect(
      withReadonlySqliteFile(
        realDb,
        (db) =>
          (
            db.prepare('SELECT label FROM items WHERE id = 1').get() as {
              label: string
            }
          ).label,
        { requireCanonicalRegularFile: true },
      ),
    ).toBe('alpha')

    // Non-canonical path via symlinked parent directory is rejected.
    const aliasDir = join(dir, 'alias-dir')
    symlinkSync(dir, aliasDir)
    expect(
      withReadonlySqliteFile(join(aliasDir, 'state_1.sqlite'), () => 'nope', {
        requireCanonicalRegularFile: true,
      }),
    ).toBeUndefined()

    // Hardlink raises nlink to 2 and is rejected.
    const hardlinkDb = join(dir, 'hardlink.sqlite')
    linkSync(realDb, hardlinkDb)
    expect(
      withReadonlySqliteFile(realDb, () => 'nope', {
        requireCanonicalRegularFile: true,
      }),
    ).toBeUndefined()
    expect(
      withReadonlySqliteFile(hardlinkDb, () => 'nope', {
        requireCanonicalRegularFile: true,
      }),
    ).toBeUndefined()
  })

  it('fails loudly on write attempts and SQL errors while closing handles cleanly', () => {
    const dir = makeTempDir('vela-sqlite-ro-errors-')
    const dbPath = join(dir, 'readonly.sqlite')
    seedSqliteDb(dbPath)

    expect(() =>
      withReadonlySqliteFile(dbPath, (db) => {
        db.exec("INSERT INTO items (id, label) VALUES (99, 'mutated')")
      }),
    ).toThrow()

    expect(() =>
      withReadonlySqliteFile(dbPath, (db) => {
        db.prepare('SELECT * FROM nonexistent_table').all()
      }),
    ).toThrow()

    // Confirm database remained untouched and handle was closed cleanly.
    const count = withReadonlySqliteFile(
      dbPath,
      (db) =>
        (db.prepare('SELECT COUNT(*) AS n FROM items').get() as { n: number })
          .n,
    )
    expect(count).toBe(1)
  })

  it('reads <agentDir>/vela.db via withReadonlyVelaDb and returns undefined when absent', () => {
    const agentDir = makeTempDir('vela-sqlite-ro-agent-')
    expect(withReadonlyVelaDb(agentDir, () => 'absent')).toBeUndefined()

    const dbPath = join(agentDir, 'vela.db')
    seedSqliteDb(dbPath)
    const label = withReadonlyVelaDb(
      agentDir,
      (db) =>
        (
          db.prepare('SELECT label FROM items WHERE id = 1').get() as {
            label: string
          }
        ).label,
    )
    expect(label).toBe('alpha')
  })
})
