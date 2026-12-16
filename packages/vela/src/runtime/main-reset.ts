import { createHash } from 'node:crypto'
import type { VelaDatabase } from '../db/index.ts'
import type {
  ChannelBindingStore,
  ProjectStore,
  SessionRecord,
  SessionStatusInfo,
  SessionStoreControl,
} from './domain.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import {
  listPreviousMainConversationsInDb,
  type MainConversationListResult,
  type PreviousMainConversationPage,
  type ReadPreviousMainConversationInput,
  readPreviousMainConversationInDb,
  resolveMainHubTarget,
} from './main-reset-history.ts'
import { registerRestartingCheck } from './main-reset-tips.ts'
import { assertNoLiveRun } from './recovery.ts'
import type { TimerScheduler } from './timers.ts'
import type { TurnAdmission } from './turn-admission.ts'

const SQLITE_IN_CHUNK = 500

interface MainSessionPreflight {
  sessionId: string
  projectId: string
  channel: 'local' | 'lark'
  fingerprint: string
  isFresh: boolean
  hasActiveWork: boolean
  status: SessionStatusInfo
  queuedInputs: number
  pendingInboxIds: string[]
  pendingFollowups: number
}

interface MainSessionRestartResult {
  restarted: boolean
  session: SessionRecord
  resetAt?: string
  droppedInboxCount: number
  droppedInboxIds: string[]
  heldInboxCount: number
  heldInboxIds: string[]
}

export interface MainResetClient {
  preflight(sessionId: string): Promise<MainSessionPreflight>
  restart(
    sessionId: string,
    expectedFingerprint: string,
  ): Promise<MainSessionRestartResult>
  listPrevious(sessionId: string): Promise<MainConversationListResult>
  readPrevious(
    input: ReadPreviousMainConversationInput,
  ): Promise<PreviousMainConversationPage>
}

interface MainResetEngine {
  readonly db: VelaDatabase
  readonly projects: ProjectStore
  readonly sessions: SessionStoreControl
  readonly bindings: ChannelBindingStore
  readonly timers: TimerScheduler
  readonly eventBus: RuntimeEventBus
  readonly admission: TurnAdmission
  stopSession(sessionId: string, reason?: string): Promise<boolean>
}

interface MainResetHost {
  engine: MainResetEngine
  activeOwners: ReadonlySet<string>
  onRestartSession: (sessionId: string) => Promise<void> | void
}

const mainResetHosts = new WeakMap<object, MainResetHost>()

export function registerMainResetHost(
  engine: MainResetEngine,
  activeOwners: ReadonlySet<string>,
  onRestartSession: (sessionId: string) => Promise<void> | void,
): void {
  mainResetHosts.set(engine, { engine, activeOwners, onRestartSession })
  registerRestartingCheck(engine.db, (sid) =>
    engine.admission.isRestarting(sid),
  )
}

export function getMainResetClient(key: object): MainResetClient | undefined {
  const host = mainResetHosts.get(key)
  if (!host) return undefined
  return {
    preflight: async (sessionId) => preflightMainSession(host, sessionId),
    restart: (sessionId, expectedFingerprint) =>
      restartMainSession(host, sessionId, expectedFingerprint),
    listPrevious: async (sessionId) =>
      listPreviousMainConversationsInDb({
        db: host.engine.db,
        projects: host.engine.projects,
        sessions: host.engine.sessions,
        bindings: host.engine.bindings,
        sessionId,
      }),
    readPrevious: async (input) =>
      readPreviousMainConversationInDb({
        db: host.engine.db,
        projects: host.engine.projects,
        sessions: host.engine.sessions,
        bindings: host.engine.bindings,
        input,
      }),
  }
}

/** Shared reset path used by `VelaRuntimeEngine.restartSession` (including `!restart` and `sessions.reset`). */
export async function restartSessionInRuntime(
  engine: MainResetEngine,
  activeOwners: ReadonlySet<string>,
  onRestartSession: ((sessionId: string) => Promise<void> | void) | undefined,
  sessionId: string,
): Promise<SessionRecord> {
  engine.admission.assertNotBranching(sessionId)
  if (engine.admission.isRestarting(sessionId)) {
    throw new Error('Main session is already restarting.')
  }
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

function listPendingOrProcessingInboxIds(
  db: VelaDatabase,
  sessionId: string,
): string[] {
  return db
    .all<{ id: string }>(
      `SELECT id FROM inbox_events
       WHERE session_id = ? AND status IN ('pending', 'processing')
       ORDER BY id ASC`,
      sessionId,
    )
    .map((row) => row.id)
}

function selectActiveConfirmedInboxIds(
  db: VelaDatabase,
  sessionId: string,
  confirmedIds: readonly string[],
): string[] {
  if (confirmedIds.length === 0) return []
  const matched: string[] = []
  for (let i = 0; i < confirmedIds.length; i += SQLITE_IN_CHUNK) {
    const chunk = confirmedIds.slice(i, i + SQLITE_IN_CHUNK)
    const placeholders = chunk.map(() => '?').join(', ')
    const rows = db.all<{ id: string }>(
      `SELECT id FROM inbox_events
       WHERE session_id = ?
         AND status IN ('pending', 'processing')
         AND id IN (${placeholders})
       ORDER BY created_at ASC, rowid ASC`,
      sessionId,
      ...chunk,
    )
    for (const row of rows) matched.push(row.id)
  }
  return matched
}

function computePreflightInTx(
  engine: MainResetEngine,
  sessionId: string,
): MainSessionPreflight {
  const { db, projects, sessions, bindings } = engine
  const target = resolveMainHubTarget(
    db,
    projects,
    sessions,
    bindings,
    sessionId,
  )
  const status = sessions.status(target.session.id)
  const pendingInboxIds = listPendingOrProcessingInboxIds(db, target.session.id)
  const approvalIds = db
    .all<{ id: string }>(
      `SELECT id FROM approvals WHERE session_id = ? AND status = 'pending' ORDER BY id ASC`,
      target.session.id,
    )
    .map((r) => r.id)
  const runningJobIds = db
    .all<{ id: string }>(
      `SELECT id FROM background_jobs WHERE session_id = ? AND status = 'running' ORDER BY id ASC`,
      target.session.id,
    )
    .map((r) => r.id)
  const followupIds = db
    .all<{ id: string }>(
      `SELECT id FROM timers WHERE session_id = ? AND kind = 'followup' AND enabled = 1 ORDER BY id ASC`,
      target.session.id,
    )
    .map((r) => r.id)
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify({
        leafMessageId: status.session.leafMessageId,
        activeRunId: status.activeRunId,
        pendingInboxIds,
        approvalIds,
        runningJobIds,
        followupIds,
        state: status.session.state,
        externalSessionId: status.session.externalSessionId,
      }),
    )
    .digest('hex')
  const queuedInputs = pendingInboxIds.length
  const pendingFollowups = followupIds.length
  const hasActiveWork =
    Boolean(status.activeRunId) ||
    queuedInputs > 0 ||
    status.pendingApprovals > 0 ||
    status.runningJobs > 0 ||
    pendingFollowups > 0
  const isFresh =
    status.session.leafMessageId === null &&
    !hasActiveWork &&
    status.session.externalSessionId === null &&
    status.session.state === 'idle'
  return {
    sessionId: target.session.id,
    projectId: target.project.id,
    channel: target.channel,
    fingerprint,
    isFresh,
    hasActiveWork,
    status,
    queuedInputs,
    pendingInboxIds,
    pendingFollowups,
  }
}

function preflightMainSession(
  host: MainResetHost,
  sessionId: string,
): MainSessionPreflight {
  return host.engine.db.transaction(() =>
    computePreflightInTx(host.engine, sessionId),
  )
}

async function restartMainSession(
  host: MainResetHost,
  sessionId: string,
  expectedFingerprint: string,
): Promise<MainSessionRestartResult> {
  if (typeof expectedFingerprint !== 'string' || !expectedFingerprint) {
    throw new Error('expectedFingerprint is required')
  }
  const { engine, activeOwners, onRestartSession } = host
  const { db, sessions, timers, eventBus, admission } = engine

  // Validate hub membership, check fingerprint, record exact confirmed inbox IDs,
  // and enter stop fence + restart gate synchronously before any await.
  const prep = db.transaction(() => {
    admission.assertNotBranching(sessionId)
    const current = computePreflightInTx(engine, sessionId)
    if (current.isFresh) {
      return { fresh: true as const, session: current.status.session }
    }
    if (expectedFingerprint !== current.fingerprint) {
      throw new Error('Main session changed. Review again.')
    }
    return {
      fresh: false as const,
      confirmedInboxIds: current.pendingInboxIds,
    }
  })

  if (prep.fresh) {
    return {
      restarted: false,
      session: prep.session,
      droppedInboxCount: 0,
      droppedInboxIds: [],
      heldInboxCount: 0,
      heldInboxIds: [],
    }
  }

  if (admission.isRestarting(sessionId)) {
    throw new Error('Main session is already restarting.')
  }

  admission.enterStop(sessionId)
  admission.enterRestart(sessionId)
  try {
    await engine.stopSession(sessionId, 'Session restarted')
    assertNoLiveRun(db, sessionId, activeOwners)
    timers.cancelFollowupsForSession(sessionId)
    await onRestartSession(sessionId)

    const outcome = db.transaction(() => {
      const droppedInboxIds = selectActiveConfirmedInboxIds(
        db,
        sessionId,
        prep.confirmedInboxIds,
      )
      const resetSession = sessions.reset(sessionId, {
        dropInboxIds: prep.confirmedInboxIds,
      })
      const heldInboxIds = db
        .all<{ id: string }>(
          `SELECT id FROM inbox_events
           WHERE session_id = ? AND status = 'pending'
           ORDER BY created_at ASC, rowid ASC`,
          sessionId,
        )
        .map((row) => row.id)
      const resetEvent = eventBus.append({
        sessionId,
        projectId: resetSession.projectId,
        payload: { type: 'session_reset' },
      })
      return {
        resetSession,
        droppedInboxIds,
        heldInboxIds,
        resetAt: resetEvent.timestamp,
      }
    })

    return {
      restarted: true,
      session: outcome.resetSession,
      resetAt: outcome.resetAt,
      droppedInboxCount: outcome.droppedInboxIds.length,
      droppedInboxIds: outcome.droppedInboxIds,
      heldInboxCount: outcome.heldInboxIds.length,
      heldInboxIds: outcome.heldInboxIds,
    }
  } finally {
    // Clear the restart gate BEFORE leaveStop invokes its resume callback so held
    // inputs are processed against the final state on both success and failure.
    admission.leaveRestart(sessionId)
    admission.leaveStop(sessionId)
  }
}
