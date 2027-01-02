/**
 * Private `node:sqlite` WAL persistence layer for Cross-5-Engine `afterturn`
 * Skill Auto-Extraction (`<userDataDir>/herdr-skill-extraction.sqlite`).
 *
 * Strictly Electron-free; ZERO changes to Core `vela.db`.
 */

import type { DatabaseSync } from 'node:sqlite'
import type {
  SkillSuggestionAction,
  SkillSuggestionRecord,
  SkillSuggestionStatus,
} from '../../shared/herdr-skill-extraction.ts'
import { openPrivateHerdrWalDb } from './private-sqlite.ts'

export const META_KEY_DISMISS_STREAK = 'dismiss_streak'
export const META_KEY_QUIET_UNTIL_MS = 'quiet_until_ms'

export type SuggestionRow = {
  id: string
  session_key: string
  terminal_address: string
  turn_id: string
  status: string
  action: string
  skill_name: string
  skill_description: string
  reasoning: string
  content: string
  existing_path: string | null
  synced_engines_json: string | null
  error: string | null
  created_at: number
  updated_at: number
}

type SessionStateRow = {
  last_analyzed_tools: number
  silenced: number
}

export type InsertSuggestionParams = {
  id: string
  sessionKey: string
  terminal: string
  turnId: string
  status: SkillSuggestionStatus
  action: SkillSuggestionAction
  skillName: string
  skillDescription: string
  reasoning: string
  content: string
  existingPath: string | null
  syncedEngines?: string[]
  error: string | null
  createdAt: number
  updatedAt: number
}

export function openSkillExtractionDb(dbPath: string): DatabaseSync {
  return openPrivateHerdrWalDb(
    dbPath,
    `CREATE TABLE IF NOT EXISTS session_state (
      session_key TEXT PRIMARY KEY,
      last_analyzed_tools INTEGER NOT NULL DEFAULT 0,
      silenced INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS suggestions (
      id TEXT PRIMARY KEY,
      session_key TEXT NOT NULL,
      terminal_address TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      status TEXT NOT NULL,
      action TEXT NOT NULL,
      skill_name TEXT NOT NULL,
      skill_description TEXT NOT NULL,
      reasoning TEXT NOT NULL,
      content TEXT NOT NULL,
      existing_path TEXT,
      synced_engines_json TEXT,
      error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_suggestions_session_key
      ON suggestions(session_key, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_suggestions_terminal_address
      ON suggestions(terminal_address, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_suggestions_updated_at
      ON suggestions(updated_at DESC);
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );`,
  )
}

function parseSyncedEngines(raw: string | null): string[] | undefined {
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) {
      return parsed.filter((v): v is string => typeof v === 'string')
    }
  } catch {
    // Ignore corrupt JSON array in partial/legacy row.
  }
  return undefined
}

export function suggestionRowToRecord(
  row: SuggestionRow,
): SkillSuggestionRecord {
  const status: SkillSuggestionStatus =
    row.status === 'analyzing' ||
    row.status === 'pending' ||
    row.status === 'accepted' ||
    row.status === 'dismissed'
      ? row.status
      : 'pending'
  const action: SkillSuggestionAction =
    row.action === 'updated' ? 'updated' : 'created'
  const syncedEngines = parseSyncedEngines(row.synced_engines_json)
  return {
    id: row.id,
    sessionKey: row.session_key,
    terminal: row.terminal_address,
    turnId: row.turn_id,
    status,
    action,
    skillName: row.skill_name,
    skillDescription: row.skill_description,
    reasoning: row.reasoning,
    content: row.content,
    ...(row.existing_path !== null ? { existingPath: row.existing_path } : {}),
    ...(syncedEngines !== undefined ? { syncedEngines } : {}),
    ...(row.error !== null ? { error: row.error } : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }
}

export function runImmediateTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE;')
  try {
    const result = fn()
    db.exec('COMMIT;')
    return result
  } catch (error) {
    try {
      db.exec('ROLLBACK;')
    } catch {
      // Ignore rollback errors if transaction already aborted.
    }
    throw error
  }
}

export function readMetaInt(
  db: DatabaseSync,
  key: string,
): { ok: true; value: number } | { ok: false } {
  try {
    const row = db
      .prepare('SELECT value FROM meta WHERE key = ? LIMIT 1')
      .get(key) as { value?: string } | undefined
    if (!row?.value) return { ok: true, value: 0 }
    const parsed = Number.parseInt(row.value, 10)
    return {
      ok: true,
      value: Number.isFinite(parsed) && parsed > 0 ? parsed : 0,
    }
  } catch {
    return { ok: false }
  }
}

export function writeMetaInt(
  db: DatabaseSync,
  key: string,
  value: number,
): void {
  db.prepare(
    `INSERT INTO meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, String(Math.max(0, Math.trunc(value))))
}

export function readSessionState(
  db: DatabaseSync,
  sessionKey: string,
): { ok: true; lastAnalyzedTools: number; silenced: boolean } | { ok: false } {
  if (!sessionKey) {
    return { ok: true, lastAnalyzedTools: 0, silenced: false }
  }
  try {
    const row = db
      .prepare(
        'SELECT last_analyzed_tools, silenced FROM session_state WHERE session_key = ? LIMIT 1',
      )
      .get(sessionKey) as SessionStateRow | undefined
    return {
      ok: true,
      lastAnalyzedTools: Number(row?.last_analyzed_tools ?? 0),
      silenced: Number(row?.silenced ?? 0) !== 0,
    }
  } catch {
    return { ok: false }
  }
}

export function stampAnalyzedTools(
  db: DatabaseSync,
  sessionKey: string,
  totalTools: number,
  updatedAt: number,
): void {
  db.prepare(
    `INSERT INTO session_state (session_key, last_analyzed_tools, silenced, updated_at)
     VALUES (?, ?, 0, ?)
     ON CONFLICT(session_key) DO UPDATE SET
       last_analyzed_tools = MAX(session_state.last_analyzed_tools, excluded.last_analyzed_tools),
       updated_at = excluded.updated_at`,
  ).run(sessionKey, Math.max(0, Math.trunc(totalTools)), updatedAt)
}

export function markSessionSilenced(
  db: DatabaseSync,
  sessionKey: string,
  updatedAt: number,
): void {
  db.prepare(
    `INSERT INTO session_state (session_key, last_analyzed_tools, silenced, updated_at)
     VALUES (?, 0, 1, ?)
     ON CONFLICT(session_key) DO UPDATE SET
       silenced = 1,
       updated_at = excluded.updated_at`,
  ).run(sessionKey, updatedAt)
}

export function readSuggestionRow(
  db: DatabaseSync,
  id: string,
): SuggestionRow | null {
  try {
    const row = db
      .prepare('SELECT * FROM suggestions WHERE id = ? LIMIT 1')
      .get(id) as SuggestionRow | undefined
    return row ?? null
  } catch {
    return null
  }
}

export function querySuggestionsForTerminal(
  db: DatabaseSync,
  terminalAddress: string,
  sessionKey?: string,
): SuggestionRow[] {
  try {
    if (sessionKey) {
      return db
        .prepare(
          `SELECT * FROM suggestions
           WHERE session_key = ?
           ORDER BY updated_at DESC, rowid DESC
           LIMIT 20`,
        )
        .all(sessionKey) as SuggestionRow[]
    }
    return db
      .prepare(
        `SELECT * FROM suggestions
         WHERE terminal_address = ?
         ORDER BY updated_at DESC, rowid DESC
         LIMIT 20`,
      )
      .all(terminalAddress) as SuggestionRow[]
  } catch {
    return []
  }
}

export function insertSuggestionAndPrune(
  db: DatabaseSync,
  record: InsertSuggestionParams,
  maxSuggestions: number,
): SkillSuggestionRecord {
  db.prepare(
    `INSERT INTO suggestions (
       id, session_key, terminal_address, turn_id, status, action,
       skill_name, skill_description, reasoning, content, existing_path,
       synced_engines_json, error, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    record.id,
    record.sessionKey,
    record.terminal,
    record.turnId,
    record.status,
    record.action,
    record.skillName,
    record.skillDescription,
    record.reasoning,
    record.content,
    record.existingPath,
    record.syncedEngines ? JSON.stringify(record.syncedEngines) : null,
    record.error,
    record.createdAt,
    record.updatedAt,
  )

  const countRow = db
    .prepare('SELECT COUNT(*) AS count FROM suggestions')
    .get() as { count?: number } | undefined
  if (Number(countRow?.count ?? 0) > maxSuggestions) {
    db.prepare(
      `DELETE FROM suggestions
       WHERE id NOT IN (
         SELECT id FROM suggestions
         ORDER BY updated_at DESC, rowid DESC
         LIMIT ?
       )`,
    ).run(maxSuggestions)
  }

  return {
    id: record.id,
    sessionKey: record.sessionKey,
    terminal: record.terminal,
    turnId: record.turnId,
    status: record.status,
    action: record.action,
    skillName: record.skillName,
    skillDescription: record.skillDescription,
    reasoning: record.reasoning,
    content: record.content,
    ...(record.existingPath !== null
      ? { existingPath: record.existingPath }
      : {}),
    ...(record.syncedEngines !== undefined
      ? { syncedEngines: record.syncedEngines }
      : {}),
    ...(record.error !== null ? { error: record.error } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}
