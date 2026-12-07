import type { VelaDatabase } from '../db/index.ts'
import type { SessionState } from './domain-types.ts'
import { appendDurableEvent } from './event-bus.ts'
import type { RuntimeEventPayload } from './events.ts'

type ThreadUpdate = Omit<
  Extract<RuntimeEventPayload, { type: 'thread_updated' }>,
  'type' | 'threadSessionId'
>

export function appendThreadUpdateInTx(
  db: VelaDatabase,
  threadSessionId: string,
  update: ThreadUpdate,
): void {
  // The hub owns the event so deleting a child cannot cascade away its final update.
  const project = db.get<{ id: string; hub_session_id: string }>(
    `SELECT p.id, p.hub_session_id FROM sessions s JOIN projects p ON p.id = s.project_id
     WHERE s.id = ? AND p.hub_session_id != s.id`,
    threadSessionId,
  )
  if (project)
    appendDurableEvent(db, {
      sessionId: project.hub_session_id,
      projectId: project.id,
      payload: { type: 'thread_updated', threadSessionId, ...update },
    })
}

export function setSessionStateInTx(
  db: VelaDatabase,
  id: string,
  state: SessionState,
  waitingReason: string | null,
  now: string,
  from?: readonly SessionState[],
): void {
  const result = db.run(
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
  if (result.changes)
    appendThreadUpdateInTx(db, id, {
      reason: 'state_changed',
      state,
      waitingReason,
    })
}
