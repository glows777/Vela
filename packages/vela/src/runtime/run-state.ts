import type { VelaDatabase } from '../db/index.ts'

export function clearRunKvMetaInTx(db: VelaDatabase, runId: string): void {
  db.run(
    'DELETE FROM kv_meta WHERE key IN (?, ?, ?, ?, ?)',
    `run_target:${runId}`,
    `stop_requested:${runId}`,
    `run_silent:${runId}`,
    `run_handoff_depth:${runId}`,
    `run_input_meta:${runId}`,
  )
}

export function hasRunProgressInTx(
  db: VelaDatabase,
  sessionId: string,
  runId: string,
): boolean {
  return Boolean(
    db.get(
      'SELECT 1 FROM vela_messages WHERE session_id = ? AND run_id = ? LIMIT 1',
      sessionId,
      runId,
    ) ??
      db.get(
        'SELECT 1 FROM vela_tool_calls WHERE session_id = ? AND run_id = ? LIMIT 1',
        sessionId,
        runId,
      ),
  )
}
