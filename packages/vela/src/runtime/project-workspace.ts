import { isAbsolute, join } from 'node:path'
import type { VelaDatabase } from '../db/index.ts'
import type { ExecutionLocation } from '../shared/execution.ts'

/** Hub workspace used by project instructions and relative memory sources across all children. */
export function projectWorkspace(
  db: VelaDatabase,
  projectId: string,
): ExecutionLocation | undefined {
  const row = db.get<{
    location: string | null
    cwd: string | null
    group_dir: string | null
  }>(
    `
    SELECT COALESCE(p.default_location_json, h.location_json) AS location, p.cwd,
           CASE WHEN EXISTS (SELECT 1 FROM channel_bindings b WHERE b.project_id=p.id AND b.kind='group') THEN p.data_dir END AS group_dir
    FROM projects p LEFT JOIN sessions h ON h.id=p.hub_session_id AND h.project_id=p.id WHERE p.id=?`,
    projectId,
  )
  if (!row) return undefined
  const saved: ExecutionLocation | null =
    row.location && JSON.parse(row.location)
  if (saved && saved.environment !== 'local') return saved
  const cwd = row.group_dir
    ? join(row.group_dir, 'workspace')
    : (saved?.cwd ?? row.cwd)
  return cwd && isAbsolute(cwd) ? { environment: 'local', cwd } : undefined
}
