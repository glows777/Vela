import type { VelaDatabase } from '../db/index.ts'
import { SCHEMA_VERSION } from '../db/schema.ts'
import type { TurnAdmission } from './turn-admission.ts'

// Keep lifecycle controls private to the daemon, off the SDK and driver API.
export const driverBusy = new WeakMap<VelaDatabase, () => boolean>()
export const updateControls = new WeakMap<
  object,
  {
    db: VelaDatabase
    admission: TurnAdmission
    updateBusy(): string | undefined
  }
>()

export function inspectWork(db: VelaDatabase) {
  if (!db.open || db.inTransaction || db.schemaVersion !== SCHEMA_VERSION)
    throw Error('Cannot verify the runtime database')
  const row = db.get<{
    jobs: number
    runs: number
    processing: number
    sending: number
    inbox: number
    outbox: number
    approvals: number
    timers: number
  }>(`
    SELECT EXISTS(SELECT 1 FROM background_jobs WHERE status='running') jobs,
      EXISTS(SELECT 1 FROM runs WHERE status IN ('running','queued')) runs,
      EXISTS(SELECT 1 FROM inbox_events WHERE status='processing') processing,
      EXISTS(SELECT 1 FROM outbox WHERE status='sending') sending,
      (SELECT count(*) FROM inbox_events WHERE status='pending') inbox,
      (SELECT count(*) FROM outbox WHERE status='pending') outbox,
      (SELECT count(*) FROM approvals WHERE status='pending') approvals,
      (SELECT count(*) FROM timers WHERE enabled=1) timers`)
  if (!row) throw Error('Cannot verify pending runtime work')
  // Only unclaimed, durable records can cross the restart. recover() wakes
  // pending input and due timers, leaving human approvals suspended.
  return row
}
