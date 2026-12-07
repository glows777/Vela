import { randomUUID } from 'node:crypto'
import type { VelaDatabase } from '../db/index.ts'
import type { ProjectRecord } from './domain-types.ts'

export function setHubOptOutInTx(
  db: VelaDatabase,
  id: string,
  optedOut: boolean,
  now = new Date().toISOString(),
): void {
  const key = `project_hub_opt_out:${id}`
  if (optedOut)
    db.run(
      "INSERT OR REPLACE INTO kv_meta (key, value_json, updated_at) VALUES (?, 'true', ?)",
      key,
      now,
    )
  else db.run('DELETE FROM kv_meta WHERE key = ?', key)
}

export function ensureProjectHubInTx(
  db: VelaDatabase,
  project: ProjectRecord,
  createHub: (id: string) => void,
): ProjectRecord {
  const { id, hubSessionId } = project
  if (
    project.archived ||
    project.config?.cliImplicit === true ||
    (hubSessionId &&
      db.get(
        'SELECT 1 FROM sessions WHERE id = ? AND archived = 0',
        hubSessionId,
      )) ||
    db.get('SELECT 1 FROM channel_bindings WHERE project_id = ? LIMIT 1', id) ||
    db.get('SELECT 1 FROM kv_meta WHERE key = ?', `project_hub_opt_out:${id}`)
  )
    return project

  const existing = db.get<{ id: string }>(
    "SELECT id FROM sessions WHERE project_id = ? AND kind = 'hub' AND archived = 0 ORDER BY created_at, id LIMIT 1",
    id,
  )
  const preferredId = `hub-${id}`
  // An archived hub or an unrelated session may already own the preferred id.
  const nextId =
    existing?.id ??
    (db.get('SELECT 1 FROM sessions WHERE id = ?', preferredId)
      ? randomUUID()
      : preferredId)
  const updatedAt = new Date().toISOString()
  db.run(
    'UPDATE projects SET hub_session_id = ?, updated_at = ? WHERE id = ?',
    nextId,
    updatedAt,
    id,
  )
  if (!existing) createHub(nextId)
  return { ...project, hubSessionId: nextId, updatedAt }
}
