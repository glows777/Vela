import type { VelaDatabase } from '../db/index.ts'
import type { SessionRecord } from './domain-types.ts'

/** Check inside the write transaction, including the gap between first prompt admission and transcript commit. */
export function requireBlankSession(
  db: VelaDatabase,
  session: SessionRecord | undefined,
) {
  if (!session) throw Error('Session no longer exists')
  if (
    session.archived ||
    session.hasStoredEntries ||
    session.leafMessageId !== null ||
    session.externalSessionId !== null ||
    db.get(
      `SELECT 1 FROM inbox_events WHERE session_id=? AND status IN ('pending','processing') UNION ALL SELECT 1 FROM runs WHERE session_id=? AND status IN ('queued','running') LIMIT 1`,
      session.id,
      session.id,
    )
  )
    throw Error('This action requires a blank session with no pending turn')
  return session
}
