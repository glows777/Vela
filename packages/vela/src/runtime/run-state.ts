import type { VelaDatabase } from '../db/index.ts'
import type { SessionState } from './domain-types.ts'

export const MAX_HANDOFF_DEPTH = 5

export function setSessionStateInTx(
  db: VelaDatabase,
  id: string,
  state: SessionState,
  waitingReason: string | null,
  now: string,
  from?: readonly SessionState[],
): void {
  db.run(
    `UPDATE sessions SET state = ?, waiting_reason = ?, updated_at = ?
     WHERE id = ? AND (state != ? OR waiting_reason IS NOT ?)
     ${from ? `AND state IN (${from.map(() => '?').join(', ')})` : ''}`,
    state,
    waitingReason,
    now,
    id,
    state,
    waitingReason,
    ...(from ?? []),
  )
}

export function handoffDepthFromPayload(
  payload: Record<string, unknown>,
): number {
  const depth = Number(payload.depth ?? payload.handoffDepth ?? 0)
  return Number.isFinite(depth) && depth > 0 ? depth : 0
}

export function clearRunKvMetaInTx(db: VelaDatabase, runId: string): void {
  db.run(
    'DELETE FROM kv_meta WHERE key IN (?, ?, ?, ?, ?, ?)',
    `run_target:${runId}`,
    `stop_requested:${runId}`,
    `run_silent:${runId}`,
    `run_handoff_depth:${runId}`,
    `run_input_meta:${runId}`,
    `run_hub_message:${runId}`,
  )
}

export function hasRunProgressInTx(
  db: VelaDatabase,
  sessionId: string,
  runId: string,
): boolean {
  return Boolean(
    db.get(
      "SELECT 1 FROM inbox_events WHERE run_id=? AND session_id=? AND json_extract(payload_json,'$.externalSendId') IS NOT NULL LIMIT 1",
      runId,
      sessionId,
    ) ??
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
