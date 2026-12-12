import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { canonicalLocalPath } from '../db/trust.ts'
import { isPidAlive } from './probe.ts'

const receipt = z.object({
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
  running: z.array(z.string()),
  intervention: z.string().optional(),
  pid: z.number().int().positive(),
  cancel: z.boolean(),
  previous: z.array(z.string()),
  required: z.record(
    z.string(),
    z.object({
      pid: z.number().int().positive(),
      channels: z.array(z.string()),
      webhooks: z.boolean(),
    }),
  ),
})

export type UpdateReceipt = z.infer<typeof receipt>

function journalPath() {
  return join(homedir(), '.local', 'state', 'vela', 'updates')
}

// One short SQLite transaction serializes competing helpers, cancellation and
// launch grants. Never hold a database transaction across IPC or an install.
export function journal<T>(fn: (db: DatabaseSync) => T): T {
  const dir = journalPath()
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(dir, 'operations.db'))
  try {
    db.exec(`PRAGMA busy_timeout=3000;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS operations (installation TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS fences (dir TEXT PRIMARY KEY, installation TEXT NOT NULL, grant_id TEXT, instance TEXT);`)
    const result = fn(db)
    db.exec('COMMIT')
    return result
  } finally {
    db.close()
  }
}

export function lookup(db: DatabaseSync, installationId: string) {
  const row = db
    .prepare('SELECT data FROM operations WHERE installation=?')
    .get(installationId)
  if (!row) return
  const op = receipt.parse(JSON.parse(String(row.data)))
  if (op.installationId !== installationId)
    throw Error('Invalid installation in update journal')
  return op
}

export function save(db: DatabaseSync, op: UpdateReceipt) {
  db.prepare('INSERT OR REPLACE INTO operations VALUES (?,?)').run(
    op.installationId,
    JSON.stringify(op),
  )
}

export function switching(op: UpdateReceipt) {
  return ['stopping', 'installing', 'restarting'].includes(op.phase)
}

function fenced(op: UpdateReceipt) {
  return (
    switching(op) ||
    (op.phase === 'waiting' && !op.cancel && isPidAlive(op.pid))
  )
}

// Check in the launcher, then again under daemon.owner. Only the latter
// consumes the single-use, directory-specific grant before opening vela.db.
export function assertUpdateAllowed(
  agentDir: string,
  installationId?: string,
  token?: string,
  instance?: string,
): void {
  if (!existsSync(join(journalPath(), 'operations.db'))) return
  const dir = canonicalLocalPath(agentDir)
  journal((db) => {
    const row = db
      .prepare('SELECT installation,grant_id FROM fences WHERE dir=?')
      .get(dir)
    for (const key of new Set([
      installationId,
      row?.installation as string | undefined,
    ])) {
      if (!key) continue
      const op = lookup(db, key)
      if (!op) {
        if (row?.installation === key)
          throw Error(
            'Invalid update fence. Repair the installation before starting Vela.',
          )
        continue
      }
      if (!fenced(op)) continue
      if (
        !token ||
        row?.installation !== key ||
        row.grant_id !== token ||
        op.phase !== 'restarting' ||
        !isPidAlive(op.pid)
      )
        throw Error(
          `Vela update in progress for ${key}. Check update status before retrying.`,
        )
      if (instance)
        db.prepare(
          'UPDATE fences SET grant_id=NULL, instance=? WHERE dir=?',
        ).run(instance, dir)
    }
  })
}

export function holdsFence(
  dir: string,
  id: string,
  phase: 'waiting' | 'stopping' | 'restarting',
  instance?: string,
) {
  return journal((db) => {
    const row = db
      .prepare('SELECT installation,instance FROM fences WHERE dir=?')
      .get(dir)
    if (!row || (instance && row.instance !== instance)) return false
    const op = lookup(db, String(row.installation))
    return (
      op?.id === id && op.phase === phase && !op.cancel && isPidAlive(op.pid)
    )
  })
}
