import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isPidAlive } from '../daemon/probe.ts'
import {
  journal,
  lookup,
  save,
  switching,
  type UpdateReceipt,
} from '../daemon/update-fence.ts'

export type UpdateStatus = Omit<
  UpdateReceipt,
  'pid' | 'cancel' | 'previous' | 'required' | 'fromVersion'
>

function ongoing(op: UpdateReceipt) {
  return switching(op) || op.phase === 'preparing' || op.phase === 'waiting'
}

export function readUpdate(installationId: string): UpdateStatus | undefined {
  const op = journal((db) => lookup(db, installationId))
  if (op && ongoing(op) && !isPidAlive(op.pid)) {
    op.phase = 'interrupted'
    op.message =
      'Update helper exited. Verify the same release to reconcile the installation.'
  }
  return op
}

export function cancelUpdate(installationId: string, id: string) {
  return journal((db) => {
    const op = lookup(db, installationId)
    if (!op || op.id !== id || !['preparing', 'waiting'].includes(op.phase))
      return false
    save(db, { ...op, cancel: true })
    return true
  })
}

export function claim(
  plan: Pick<
    UpdateReceipt,
    'installationId' | 'candidateId' | 'targetVersion' | 'fromVersion'
  >,
) {
  const { installationId, candidateId, targetVersion, fromVersion } = plan
  if (!installationId || !candidateId || !targetVersion || !fromVersion)
    throw Error('A pinned installation and candidate are required')
  return journal((db) => {
    const old = lookup(db, installationId)
    if (old && ongoing(old)) {
      const same =
        old.candidateId === candidateId &&
        old.targetVersion === targetVersion &&
        old.fromVersion === fromVersion
      if (isPidAlive(old.pid)) {
        if (!same)
          throw Error(
            'Another version is being installed. Check update status.',
          )
        return { duplicate: old }
      }
      if (switching(old)) {
        if (!same)
          throw Error(
            'Reconcile the interrupted release before starting another update.',
          )
        old.pid = process.pid
        save(db, old)
        return { op: old, recover: true }
      }
    }
    db.prepare('DELETE FROM fences WHERE installation=?').run(installationId)
    const op: UpdateReceipt = {
      installationId,
      candidateId,
      targetVersion,
      fromVersion,
      id: randomUUID(),
      phase: 'preparing',
      message: 'Checking candidate',
      running: [],
      previous: [],
      required: {},
      pid: process.pid,
      cancel: false,
    }
    save(db, op)
    return { op, recover: false }
  })
}

export class Cancelled extends Error {}

export function record(
  op: UpdateReceipt,
  phase: UpdateStatus['phase'],
  message: string,
  edit?: (db: DatabaseSync) => void,
) {
  journal((db) => {
    const current = lookup(db, op.installationId)
    if (!current || current.id !== op.id || current.pid !== process.pid)
      throw Error('Stale update worker')
    if (current.cancel) {
      if (phase !== 'failed' && phase !== 'cancelled') throw new Cancelled()
      phase = 'cancelled'
      message = 'Update cancelled'
    }
    edit?.(db)
    const next = { ...op, phase, message }
    if (!ongoing(next))
      db.prepare('DELETE FROM fences WHERE installation=?').run(
        op.installationId,
      )
    save(db, next)
  })
  op.phase = phase
  op.message = message
}

export function fence(op: UpdateReceipt, dirs: string[]) {
  record(op, 'waiting', 'Checking service activity', (db) => {
    for (const dir of dirs) {
      const row = db
        .prepare('SELECT installation FROM fences WHERE dir=?')
        .get(dir)
      if (row) {
        const other = lookup(db, String(row.installation))
        if (!other || switching(other) || isPidAlive(other.pid))
          throw Error(`Another update holds ${dir}`)
      }
      db.prepare(
        'INSERT OR REPLACE INTO fences(dir,installation) VALUES (?,?)',
      ).run(dir, op.installationId)
    }
  })
}

export function grant(op: UpdateReceipt, dir: string) {
  const token = randomUUID()
  record(op, 'restarting', `Starting ${dir}`, (db) => {
    if (
      !db
        .prepare(
          'UPDATE fences SET grant_id=?,instance=NULL WHERE dir=? AND installation=?',
        )
        .run(token, dir, op.installationId).changes
    )
      throw Error(`Missing restart fence for ${dir}`)
  })
  return token
}
