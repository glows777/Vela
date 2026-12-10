import { randomUUID } from 'node:crypto'
import type { VelaDatabase } from '../../db/index.ts'
import {
  isOwnerLive,
  PROCESS_OWNER_PREFIX,
  registerLiveOwner,
  unregisterLiveOwner,
} from '../driver.ts'

export class WorktreeBusyError extends Error {}

/** Serialize lifecycle I/O across engines without holding a SQLite transaction during Git calls. */
export function acquireWorktreeLease(
  db: VelaDatabase,
  id: string,
  field: 'operationOwner' | 'cleanupOwner' | 'shellOwner',
) {
  const path = `$.${field}`
  const token = `${PROCESS_OWNER_PREFIX}:${process.pid}:${randomUUID()}`
  db.transaction(() => {
    const row = db.get<{ owner: string | null }>(
      'SELECT json_extract(meta_json,?) AS owner FROM worktrees WHERE id=?',
      path,
      id,
    )
    if (!row) throw Error(`Worktree ${id} not found`)
    if (field === 'shellOwner') {
      const state = db.get<{ status: string; operation: string | null }>(
        "SELECT status,json_extract(meta_json,'$.operationOwner') AS operation FROM worktrees WHERE id=?",
        id,
      )
      if (state?.status !== 'active' || isOwnerLive(state.operation))
        throw Error('Worktree is unavailable for writes')
    }
    if (isOwnerLive(row.owner))
      throw new WorktreeBusyError(`Worktree ${id} has an operation in progress`)
    db.run(
      "UPDATE worktrees SET meta_json=json_set(coalesce(meta_json,'{}'),?,?) WHERE id=?",
      path,
      token,
      id,
    )
  })
  registerLiveOwner(token)
  return () => {
    try {
      db.run(
        'UPDATE worktrees SET meta_json=json_remove(meta_json,?) WHERE id=? AND json_extract(meta_json,?)=?',
        path,
        id,
        path,
        token,
      )
    } finally {
      unregisterLiveOwner(token)
    }
  }
}
