import { getSessionChannel } from './driver/session/db-store.ts'
import { resolveSessionChannelBinding } from './runtime/channel-history.ts'
import type { VelaRuntimeEngine } from './runtime/runtime.ts'
export function branchBusy(engine: VelaRuntimeEngine, id: string) {
  const s = engine.sessions.get(id)
  if (!s) throw Error(`Session ${id} not found`)
  return (
    engine.isSessionBusy(id) ||
    engine.admission.isPreparingFirstPrompt(id) ||
    s.state === 'running' ||
    s.state === 'waiting_human' ||
    !!engine.getDriver(s.driver)?.control?.hasWorktreeWriter?.(id) ||
    !!engine.db.get(
      `SELECT 1 FROM runs WHERE session_id=? AND status IN ('running','queued','waiting_human')
      UNION ALL SELECT 1 FROM inbox_events WHERE session_id=? AND status IN ('pending','processing') AND passive=0
      UNION ALL SELECT 1 FROM background_jobs WHERE session_id=? AND status='running' LIMIT 1`,
      id,
      id,
      id,
    )
  )
}

export function assertEditableSession(engine: VelaRuntimeEngine, id: string) {
  const s = engine.sessions.get(id)
  if (!s || s.archived || s.driver !== 'vela')
    throw Error('Editing requires a current Vela session')
  if (
    getSessionChannel(engine.db, id) === 'lark' ||
    resolveSessionChannelBinding(
      engine.db,
      engine.bindings,
      s,
      (binding) => binding.channel === 'lark',
    )
  )
    throw Error('Cannot change the tree of a Lark session in place')
}
