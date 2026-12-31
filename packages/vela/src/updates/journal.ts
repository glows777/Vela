import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { entryEnvironment } from '../shared/environment.ts'
import { isPidAlive } from '../shared/process.ts'

const receiptSchema = z.object({
  id: z.string(),
  installationId: z.string(),
  candidateId: z.string(),
  fromVersion: z.string(),
  targetVersion: z.string(),
  phase: z.enum([
    'preparing',
    'waiting',
    'stopping',
    'installing',
    'restarting',
    'completed',
    'cancelled',
    'failed',
    'interrupted',
  ]),
  message: z.string(),
  installed: z.string().optional(),
  intervention: z.string().optional(),
  pid: z.number().int().positive(),
  cancel: z.boolean(),
})

export type UpdateReceipt = z.infer<typeof receiptSchema>
export type UpdateStatus = Omit<UpdateReceipt, 'pid' | 'cancel' | 'fromVersion'>

export class Cancelled extends Error {}

function journalPath(): string {
  const home =
    entryEnvironment && entryEnvironment.name !== 'Vela'
      ? entryEnvironment.agentDir
      : homedir()
  return join(home, '.local', 'state', 'vela', 'updates')
}

function journal<T>(fn: (db: DatabaseSync) => T): T {
  const dir = journalPath()
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(dir, 'operations.db'))
  try {
    db.exec(`PRAGMA busy_timeout=3000;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS operations (installation TEXT PRIMARY KEY, data TEXT NOT NULL);`)
    const result = fn(db)
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  } finally {
    db.close()
  }
}

function lookup(
  db: DatabaseSync,
  installationId: string,
): UpdateReceipt | undefined {
  const row = db
    .prepare('SELECT data FROM operations WHERE installation=?')
    .get(installationId)
  if (!row) return undefined
  const op = receiptSchema.parse(JSON.parse(String(row.data)))
  if (op.installationId !== installationId)
    throw Error('Invalid installation in update journal')
  return op
}

function save(db: DatabaseSync, op: UpdateReceipt): void {
  db.prepare('INSERT OR REPLACE INTO operations VALUES (?,?)').run(
    op.installationId,
    JSON.stringify(op),
  )
}

export function switching(op: UpdateReceipt): boolean {
  return (
    op.phase === 'installing' ||
    op.phase === 'stopping' ||
    op.phase === 'restarting'
  )
}

function ongoing(op: UpdateReceipt): boolean {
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

export function cancelUpdate(installationId: string, id: string): boolean {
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
):
  | { duplicate: UpdateReceipt; op?: undefined; recover?: undefined }
  | { duplicate?: undefined; op: UpdateReceipt; recover: boolean } {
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
    const op: UpdateReceipt = {
      installationId,
      candidateId,
      targetVersion,
      fromVersion,
      id: randomUUID(),
      phase: 'preparing',
      message: 'Checking candidate',
      pid: process.pid,
      cancel: false,
    }
    save(db, op)
    return { op, recover: false }
  })
}

export function record(
  op: UpdateReceipt,
  phase: UpdateStatus['phase'],
  message: string,
): void {
  journal((db) => {
    const current = lookup(db, op.installationId)
    if (!current || current.id !== op.id || current.pid !== process.pid)
      throw Error('Stale update worker')
    if (current.cancel) {
      if (phase !== 'failed' && phase !== 'cancelled') throw new Cancelled()
      phase = 'cancelled'
      message = 'Update cancelled'
    }
    save(db, { ...op, phase, message })
  })
  op.phase = phase
  op.message = message
}
