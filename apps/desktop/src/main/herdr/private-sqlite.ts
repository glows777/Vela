/**
 * Shared Electron-free helper to open a private `node:sqlite` WAL database
 * under `<userDataDir>` without touching Core `vela.db`.
 */

import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export function openPrivateHerdrWalDb(
  dbPath: string,
  schemaSql: string,
): DatabaseSync {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true })
  }
  const db = new DatabaseSync(dbPath)
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;')
  }
  db.exec(`
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 1500;
    ${schemaSql}
  `)
  return db
}
