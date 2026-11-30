import type { VelaDatabase } from '../db/index.ts'
import type { BashExecutionEntry } from './session/entries.ts'

/** A `!` command result that finished while its session could not take a user message yet. */
export type PendingBashEntry = Omit<
  BashExecutionEntry,
  'id' | 'parentId' | 'timestamp'
>

const pendingKey = (sessionId: string) => `pending_bash:${sessionId}`

function readPending(db: VelaDatabase, sessionId: string): PendingBashEntry[] {
  const row = db.get<{ value_json: string }>(
    'SELECT value_json FROM kv_meta WHERE key = ?',
    pendingKey(sessionId),
  )
  return row ? (JSON.parse(row.value_json) as PendingBashEntry[]) : []
}

/**
 * Durably queues a finished `!` command for a session that is running or waiting for tool
 * results (e.g. an approval), so the result survives a restart before the next turn attaches it.
 */
export function queuePendingBash(
  db: VelaDatabase,
  sessionId: string,
  entry: PendingBashEntry,
): void {
  db.transaction(() => {
    const list = readPending(db, sessionId)
    list.push(entry)
    db.run(
      `INSERT INTO kv_meta (key, value_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      pendingKey(sessionId),
      JSON.stringify(list),
      new Date().toISOString(),
    )
  })
}

/** Removes and returns the session's queued `!` results; call inside the transaction that appends them. */
export function takePendingBash(
  db: VelaDatabase,
  sessionId: string,
): PendingBashEntry[] {
  const list = readPending(db, sessionId)
  if (list.length > 0)
    db.run('DELETE FROM kv_meta WHERE key = ?', pendingKey(sessionId))
  return list
}
