import type { VelaDatabase } from '../db/index.ts'

const prKey = /^github:([a-z0-9_.-]+)\/([a-z0-9_.-]+)#pr\/([1-9][0-9]*)$/i

export function checkPrOwner(
  db: VelaDatabase,
  sessionId: string,
  projectId: string | null,
  key: string,
) {
  const match = prKey.exec(key)
  if (!match || !projectId) return
  const other = db.get<{ id: string; name: string | null }>(
    `SELECT s.id,s.name FROM subscriptions sub JOIN sessions s ON s.id=sub.session_id WHERE sub.source='github' AND sub.event_key=? COLLATE NOCASE AND s.project_id=? AND s.id<>? AND s.archived=0 LIMIT 1`,
    key,
    projectId,
    sessionId,
  )
  if (other)
    throw Error(
      `PR is already subscribed in ${other.name ?? 'session'} (${other.id}). Reuse that session or forward the update to it.`,
    )
  return `https://github.com/${match[1]}/${match[2]}/pull/${match[3]}`
}

export function checkReopenSubscriptions(
  db: VelaDatabase,
  id: string,
  projectId: string | null,
) {
  for (const row of db.all<{ event_key: string }>(
    "SELECT event_key FROM subscriptions WHERE session_id=? AND source='github'",
    id,
  ))
    checkPrOwner(db, id, projectId, row.event_key)
}
