import { activeBranch } from '../../db/active-branch.ts'
import type { VelaDatabase } from '../../db/index.ts'
import type { ExternalPeer, NativeOpen } from './transport.ts'

interface Binding {
  nativeId: string
  history: Exclude<NativeOpen['history'], 'new'>
  sourceCwd?: string
  historyRoot?: string
  fork: boolean
}

export function nativeBinding(
  db: VelaDatabase,
  id: string,
  previous: string,
): Binding {
  const row = db.get<{ value_json: string }>(
    'SELECT value_json FROM kv_meta WHERE key=?',
    `native-session:${id}`,
  )
  const data = row && JSON.parse(row.value_json)
  if (
    data?.nativeId !== previous ||
    !['unsent', 'uncertain', 'confirmed'].includes(data.history)
  )
    throw Error(
      'No matching native session history. Start a new conversation. Legacy adapter sessions cannot resume.',
    )
  return data
}

export function saveBinding(db: VelaDatabase, id: string, binding: Binding) {
  db.run(
    'INSERT INTO kv_meta(key,value_json,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at',
    `native-session:${id}`,
    JSON.stringify(binding),
    new Date().toISOString(),
  )
}

export function nativePoints(db: VelaDatabase, id: string, nativeId: string) {
  const rows = db.all<{ id: string; point: string; position: 'before' | 'at' }>(
    `${activeBranch('?')}
   SELECT id,json_extract(details_json,'$.nativeFork.point') AS point,
     CASE role WHEN 'user' THEN 'before' ELSE 'at' END AS position
   FROM vela_messages WHERE session_id=? AND id IN (SELECT id FROM branch)
   AND kind='message' AND role IN ('user','assistant') AND json_extract(details_json,'$.nativeFork.nativeId')=?`,
    id,
    id,
    id,
    nativeId,
  )
  const unique = new Set<string>()
  const ambiguous = new Set<string>()
  for (const row of rows) {
    const key = JSON.stringify([row.position, row.point])
    if (unique.has(key)) ambiguous.add(key)
    unique.add(key)
  }
  return new Map(
    rows
      .filter(
        (row) =>
          row.point &&
          !ambiguous.has(JSON.stringify([row.position, row.point])),
      )
      .map((row) => [row.id, row]),
  )
}

export function bindOpenedPeer(
  db: VelaDatabase,
  name: string,
  options: NativeOpen,
  peer: ExternalPeer,
  native: boolean,
) {
  const { sessionId: id, previous } = options
  if (
    native &&
    options.historyRoot &&
    peer.historyRoot &&
    options.historyRoot !== peer.historyRoot
  )
    throw Error('Native history root changed during open')
  if (
    native &&
    db.get(
      'SELECT 1 FROM sessions WHERE driver=? AND external_session_id=? AND id<>?',
      name,
      peer.id,
      id,
    )
  )
    throw Error('Native session identity already belongs to another session')
  const saved = db.run(
    'UPDATE sessions SET external_session_id=? WHERE id=? AND driver=? AND external_session_id IS ?',
    peer.id,
    id,
    name,
    previous,
  )
  if (!saved.changes)
    throw Error('Session identity changed during initialization')
  if (native)
    saveBinding(db, id, {
      nativeId: peer.id,
      history: options.history === 'new' ? 'unsent' : options.history,
      sourceCwd: options.sourceCwd,
      historyRoot: peer.historyRoot ?? options.historyRoot,
      fork: !!peer.branch,
    })
}

export function nativePoint(
  db: VelaDatabase,
  id: string,
  source: string,
  entryId: string,
  position = 'before',
) {
  const row = nativePoints(db, id, source).get(entryId)
  if (!row || row.position !== position)
    throw Error('No unique native fork point on the current branch')
  return row.point
}
