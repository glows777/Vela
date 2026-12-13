import type { VelaDatabase } from '../../db/index.ts'
import { nativePoint } from './native-session.ts'
import type { ExternalPeer } from './transport.ts'

export async function mapPiEntry(
  db: VelaDatabase,
  id: string,
  peer: ExternalPeer,
  before: string[] | undefined,
  inputId: string,
) {
  if (!before || !peer.forkMessages) return
  const prior = new Set(before)
  const next = (await peer.forkMessages().catch(() => [])).filter(
    (key) => !prior.has(key),
  )
  if (next.length === 1)
    db.run(
      "UPDATE vela_messages SET details_json=json_patch(coalesce(details_json,'{}'),?) WHERE session_id=? AND id=?",
      JSON.stringify({ piEntryId: next[0] }),
      id,
      inputId,
    )
}

export async function resolveForkPoint(
  db: VelaDatabase,
  id: string,
  source: string,
  peer: ExternalPeer,
  name: string,
  entryId?: string,
  position?: string,
) {
  if (entryId === undefined) return
  if (name !== 'pi') return nativePoint(db, id, source, entryId, position)
  if (position === 'at') throw Error('Pi forks before a user entry')
  const row = db.get<{ piId: string | null }>(
    "SELECT json_extract(details_json,'$.piEntryId') AS piId FROM vela_messages WHERE session_id=? AND id=?",
    id,
    entryId,
  )
  const point = row ? row.piId : entryId
  if (!point || !(await peer.forkMessages!()).includes(point))
    throw Error('No verified Pi user entry for that fork point')
  return point
}
