import type { VelaDatabase } from '../db/index.ts'

/**
 * `!` command results that finished while their session could not take a user message yet (running, or
 * waiting for tool results such as an approval). Stored in `kv_meta` so they survive a restart; the
 * driver moves them into the session history at the next safe point. Entries are opaque here.
 */
const pendingKey = (sessionId: string) => `pending_bash:${sessionId}`

export function readPendingBash<T>(db: VelaDatabase, sessionId: string): T[] {
  const row = db.get<{ value_json: string }>(
    'SELECT value_json FROM kv_meta WHERE key = ?',
    pendingKey(sessionId),
  )
  return row ? (JSON.parse(row.value_json) as T[]) : []
}

export function writePendingBash<T>(
  db: VelaDatabase,
  sessionId: string,
  list: readonly T[],
): void {
  if (list.length === 0) {
    clearPendingBash(db, sessionId)
    return
  }
  db.run(
    `INSERT INTO kv_meta (key, value_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    pendingKey(sessionId),
    JSON.stringify(list),
    new Date().toISOString(),
  )
}

/** Drops queued results, e.g. when the session is reset or deleted. */
export function clearPendingBash(db: VelaDatabase, sessionId: string): void {
  db.run('DELETE FROM kv_meta WHERE key = ?', pendingKey(sessionId))
}
