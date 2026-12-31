import type { VelaDatabase } from '../db/index.ts'
import type { SessionRecord, SessionStoreControl } from './domain.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import { assertNoLiveRun } from './recovery.ts'
import type { TimerScheduler } from './timers.ts'
import type { TurnAdmission } from './turn-admission.ts'

interface MainResetEngine {
  readonly db: VelaDatabase
  readonly sessions: SessionStoreControl
  readonly timers: TimerScheduler
  readonly eventBus: RuntimeEventBus
  readonly admission: TurnAdmission
  stopSession(sessionId: string, reason?: string): Promise<boolean>
}

/** Shared reset path used by `VelaRuntimeEngine.restartSession` (including `!restart` and `sessions.reset`). */
export async function restartSessionInRuntime(
  engine: MainResetEngine,
  activeOwners: ReadonlySet<string>,
  onRestartSession: ((sessionId: string) => Promise<void> | void) | undefined,
  sessionId: string,
): Promise<SessionRecord> {
  engine.admission.assertNotBranching(sessionId)
  engine.admission.enterStop(sessionId)
  try {
    await engine.stopSession(sessionId, 'Session restarted')
    assertNoLiveRun(engine.db, sessionId, activeOwners)
    engine.timers.cancelFollowupsForSession(sessionId)
    await onRestartSession?.(sessionId)
    const resetSession = engine.sessions.reset(sessionId)
    engine.eventBus.append({
      sessionId,
      projectId: resetSession.projectId,
      payload: { type: 'session_reset' },
    })
    return resetSession
  } finally {
    engine.admission.leaveStop(sessionId)
  }
}
