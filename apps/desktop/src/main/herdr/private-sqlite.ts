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
  try {
    db.exec('PRAGMA busy_timeout = 1500;')
    if (dbPath !== ':memory:') {
      db.exec('PRAGMA journal_mode = WAL;')
    }
    db.exec(`
      PRAGMA synchronous = NORMAL;
      ${schemaSql}
    `)
    return db
  } catch (error) {
    try {
      db.close()
    } catch {
      // Ignore close errors after failed initialization.
    }
    throw error
  }
}
