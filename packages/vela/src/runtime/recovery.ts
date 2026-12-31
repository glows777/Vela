import type { VelaDatabase } from '../db/index.ts'
import { cancelPendingApprovalsForSession } from './approvals.ts'
import type { BackgroundJobManager } from './background-jobs.ts'
import { recordChildStatusNoteForHubInTx } from './child-status.ts'
import type {
  SessionRecord,
  SessionState,
  SessionStoreControl,
} from './domain.ts'
import {
  type AgentDriver,
  abortLiveProcessOwner,
  isOwnerLive,
} from './driver.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import {
  enqueueInboxEvent,
  hasSessionPendingWake,
  isArchivedStandaloneSessionInDb,
  isTopicAwaitingBindingInDb,
  listSessionsWithPendingWake,
  requeueProcessingForRunInTx,
} from './inbox.ts'
import type { OutboxDispatcher } from './outbox.ts'
import { clearRunKvMetaInTx, hasRunProgressInTx } from './run-state.ts'
import { setSessionStateInTx } from './thread-updates.ts'
import type { TimerScheduler } from './timers.ts'
import {
  isSessionInChannels,
  isTimerInChannels,
  scheduleRuntimeWakeTimer,
} from './wake-timer.ts'

export { isSessionInChannels, scheduleRuntimeWakeTimer }

function interruptAndDropRunInTx(
  db: VelaDatabase,
  runId: string,
  sessionId: string,
  nowIso: string,
  interruptToolCalls: boolean,
  fromState: SessionState = 'running',
): void {
  db.run(
    `UPDATE runs SET status = 'interrupted', owner_token = NULL, finished_at = COALESCE(finished_at, ?), updated_at = ? WHERE id = ?`,
    nowIso,
    nowIso,
    runId,
  )
  setSessionStateInTx(db, sessionId, 'idle', null, nowIso, [fromState])
  db.run(
    `UPDATE inbox_events SET status = 'dropped', processed_at = COALESCE(processed_at, ?) WHERE run_id = ? AND status IN ('pending', 'processing')`,
    nowIso,
    runId,
  )
  if (interruptToolCalls) {
    db.run(
      `UPDATE vela_tool_calls SET status = 'interrupted', updated_at = ? WHERE run_id = ? AND status IN ('pending', 'running', 'awaiting_approval')`,
      nowIso,
      runId,
    )
  }
  clearRunKvMetaInTx(db, runId)
}

/** Single-DB startup crash recovery across `background_jobs`, `outbox`, `runs`, `approvals`, `inbox_events`, and `timers`. */
export function recoverRuntimeState(params: {
  db: VelaDatabase
  backgroundJobs: BackgroundJobManager
  outbox: OutboxDispatcher
  timers: TimerScheduler
  activeOwners: ReadonlySet<string>
  nowMs: number
  ignoredChannels?: ReadonlySet<string>
}): {
  interruptedJobs: string[]
  recoveredRuns: string[]
  requeuedInboxRuns: string[]
  sessionsToWake: Set<string>
} {
  const {
    db,
    backgroundJobs,
    outbox,
    timers,
    activeOwners,
    nowMs,
    ignoredChannels,
  } = params
  const hasIgnored = Boolean(ignoredChannels && ignoredChannels.size > 0)
  const skipSession = (sessionId: string) =>
    hasIgnored && isSessionInChannels(db, sessionId, ignoredChannels!)
  const nowIso = new Date(nowMs).toISOString()
  const interruptedJobs = backgroundJobs.recoverInterrupted(nowIso, skipSession)
  outbox.recoverStaleSending(ignoredChannels)

  const recoveredRuns: string[] = []
  const requeuedInboxRuns: string[] = []
  const sessionsToWake = new Set<string>()

  db.transaction(() => {
    const stopRequestedRunIds = new Set(
      db
        .all<{ key: string }>(
          `SELECT key FROM kv_meta WHERE key LIKE 'stop_requested:%'`,
        )
        .map((row) => row.key.slice('stop_requested:'.length)),
    )
    const staleRuns = db.all<{
      id: string
      session_id: string
      owner_token: string | null
    }>(
      `SELECT id, session_id, owner_token FROM runs
       WHERE status IN ('queued', 'running')
       ORDER BY started_at ASC`,
    )
    for (const run of staleRuns) {
      if (skipSession(run.session_id)) continue
      if (isOwnerLive(run.owner_token, activeOwners)) continue
      const runInboxStats = db.get<{ total: number; non_passive: number }>(
        `SELECT count(*) AS total,
                sum(CASE WHEN passive = 0 THEN 1 ELSE 0 END) AS non_passive
         FROM inbox_events
         WHERE run_id = ?`,
        run.id,
      )
      const isPassiveOnlyRun =
        (runInboxStats?.total ?? 0) > 0 &&
        (runInboxStats?.non_passive ?? 0) === 0
      const archivedStandalone = isArchivedStandaloneSessionInDb(
        db,
        run.session_id,
      )
      if (isPassiveOnlyRun || archivedStandalone) {
        interruptAndDropRunInTx(
          db,
          run.id,
          run.session_id,
          nowIso,
          archivedStandalone,
        )
        requeuedInboxRuns.push(run.id)
        continue
      }
      if (hasRunProgressInTx(db, run.session_id, run.id)) {
        db.run(
          `UPDATE runs SET owner_token = NULL, updated_at = ? WHERE id = ?`,
          nowIso,
          run.id,
        )
        setSessionStateInTx(db, run.session_id, 'running', null, nowIso)
        recoveredRuns.push(run.id)
        if (!isTopicAwaitingBindingInDb(db, run.session_id)) {
          sessionsToWake.add(run.session_id)
        }
      } else {
        db.run(
          `UPDATE runs
           SET status = 'interrupted', owner_token = NULL, finished_at = COALESCE(finished_at, ?), updated_at = ?
           WHERE id = ?`,
          nowIso,
          nowIso,
          run.id,
        )
        setSessionStateInTx(db, run.session_id, 'idle', null, nowIso, [
          'running',
        ])
        requeueProcessingForRunInTx(db, run.id)
        clearRunKvMetaInTx(db, run.id)
        requeuedInboxRuns.push(run.id)
        if (!isTopicAwaitingBindingInDb(db, run.session_id)) {
          sessionsToWake.add(run.session_id)
        }
      }
    }

    const waitingRuns = db.all<{
      id: string
      session_id: string
      project_id: string | null
    }>(
      `SELECT id, session_id, project_id FROM runs WHERE status = 'waiting_human' ORDER BY started_at ASC`,
    )
    for (const run of waitingRuns) {
      if (skipSession(run.session_id)) continue
      const pendingApproval = db.get<{ id: string }>(
        `SELECT id FROM approvals WHERE run_id = ? AND status = 'pending' LIMIT 1`,
        run.id,
      )
      if (pendingApproval) continue
      if (isArchivedStandaloneSessionInDb(db, run.session_id)) {
        // Skip approval-resume (which would flip archived = 0) and interrupt the
        // resolved run so a later unarchive or reopen does not replay it.
        interruptAndDropRunInTx(
          db,
          run.id,
          run.session_id,
          nowIso,
          true,
          'waiting_human',
        )
        continue
      }
      const existingPendingWake = db.get<{ id: string }>(
        `SELECT id FROM inbox_events WHERE session_id = ? AND source = 'approval' AND status = 'pending' LIMIT 1`,
        run.session_id,
      )
      if (!existingPendingWake) {
        const resolvedStats = db.get<{
          cnt: number
          latest: string | null
        }>(
          `SELECT count(*) AS cnt, max(resolved_at) AS latest
           FROM approvals
           WHERE run_id = ? AND status != 'pending'`,
          run.id,
        )
        const epoch = `${resolvedStats?.cnt ?? 0}:${resolvedStats?.latest ?? ''}`
        enqueueInboxEvent(db, {
          sessionId: run.session_id,
          projectId: run.project_id,
          source: 'approval',
          dedupeKey: `approval-resume:${run.id}:${epoch}`,
          wake: true,
          payload: { type: 'approval_resolved', runId: run.id },
        })
      }
      if (!isTopicAwaitingBindingInDb(db, run.session_id)) {
        sessionsToWake.add(run.session_id)
      }
    }

    const orphanedProcessing = db.all<{
      id: string
      session_id: string | null
      run_id: string | null
      passive: number
    }>(
      `SELECT id, session_id, run_id, passive FROM inbox_events WHERE status = 'processing'`,
    )
    for (const row of orphanedProcessing) {
      if (row.session_id && skipSession(row.session_id)) continue
      const liveRun = row.run_id
        ? db.get<{ status: string; owner_token: string | null }>(
            'SELECT status, owner_token FROM runs WHERE id = ?',
            row.run_id,
          )
        : undefined
      if (
        liveRun &&
        liveRun.status === 'running' &&
        (!liveRun.owner_token || isOwnerLive(liveRun.owner_token, activeOwners))
      ) {
        continue
      }
      if (row.passive === 1) {
        db.run(
          `UPDATE inbox_events SET status = 'dropped', processed_at = COALESCE(processed_at, ?) WHERE id = ?`,
          nowIso,
          row.id,
        )
        continue
      }
      if (
        liveRun?.status === 'waiting_human' &&
        row.session_id &&
        row.run_id &&
        hasRunProgressInTx(db, row.session_id, row.run_id)
      ) {
        db.run(
          `UPDATE inbox_events SET status = 'done', processed_at = COALESCE(processed_at, ?) WHERE id = ?`,
          nowIso,
          row.id,
        )
        continue
      }
      if (
        row.session_id &&
        isArchivedStandaloneSessionInDb(db, row.session_id)
      ) {
        db.run(
          `UPDATE inbox_events SET status = 'dropped', processed_at = COALESCE(processed_at, ?) WHERE id = ?`,
          nowIso,
          row.id,
        )
        continue
      }
      db.run(
        `UPDATE inbox_events SET status = 'pending', run_id = NULL WHERE id = ?`,
        row.id,
      )
      if (row.session_id && !isTopicAwaitingBindingInDb(db, row.session_id)) {
        sessionsToWake.add(row.session_id)
      }
    }
    const pendingPassiveRows = db.all<{
      id: string
      session_id: string
    }>(
      `SELECT id, session_id FROM inbox_events
       WHERE passive = 1 AND wake = 1 AND status = 'pending'`,
    )
    for (const row of pendingPassiveRows) {
      if (skipSession(row.session_id)) continue
      db.run(
        `UPDATE inbox_events
         SET status = 'dropped', processed_at = COALESCE(processed_at, ?)
         WHERE id = ?`,
        nowIso,
        row.id,
      )
    }
    const pendingSteerRows = db.all<{
      id: string
      session_id: string | null
      payload_json: string
    }>(
      `SELECT id, session_id, payload_json FROM inbox_events
       WHERE source = 'user' AND status = 'pending' AND wake = 0`,
    )
    for (const row of pendingSteerRows) {
      if (row.session_id && skipSession(row.session_id)) continue
      let payload: Record<string, unknown> | undefined
      try {
        payload = JSON.parse(row.payload_json) as Record<string, unknown>
      } catch {
        continue
      }
      const steerRunId =
        typeof payload?.steerRunId === 'string' ? payload.steerRunId : undefined
      const runRow = steerRunId
        ? db.get<{ status: string; owner_token: string | null }>(
            'SELECT status, owner_token FROM runs WHERE id = ?',
            steerRunId,
          )
        : undefined
      if (
        runRow &&
        (runRow.status === 'queued' || runRow.status === 'running') &&
        isOwnerLive(runRow.owner_token, activeOwners)
      ) {
        continue
      }
      if (!steerRunId && row.session_id) {
        const liveSessionRuns = db.all<{ owner_token: string | null }>(
          `SELECT owner_token FROM runs WHERE session_id = ? AND status IN ('queued', 'running')`,
          row.session_id,
        )
        if (
          liveSessionRuns.some((r) => isOwnerLive(r.owner_token, activeOwners))
        ) {
          continue
        }
      }
      if (
        payload?.imagesPending === true ||
        (row.session_id !== null &&
          payload?.steer === true &&
          payload.stopped !== true &&
          isArchivedStandaloneSessionInDb(db, row.session_id))
      ) {
        db.run(
          `UPDATE inbox_events
           SET status = 'dropped', processed_at = COALESCE(processed_at, ?)
           WHERE id = ? AND status = 'pending'`,
          nowIso,
          row.id,
        )
        continue
      }
      if (payload?.steer === true && payload.stopped !== true) {
        const wasStopped =
          runRow?.status === 'stopped' ||
          (steerRunId !== undefined && stopRequestedRunIds.has(steerRunId))
        if (wasStopped) {
          db.run(
            `UPDATE inbox_events SET payload_json = ? WHERE id = ? AND status = 'pending'`,
            JSON.stringify({ ...payload, stopped: true }),
            row.id,
          )
        } else {
          db.run(
            `UPDATE inbox_events SET wake = 1 WHERE id = ? AND status = 'pending'`,
            row.id,
          )
          if (
            row.session_id &&
            !isTopicAwaitingBindingInDb(db, row.session_id)
          ) {
            sessionsToWake.add(row.session_id)
          }
        }
      }
    }
  })

  timers.tick(nowMs, (timer) =>
    isTimerInChannels(
      db,
      timer,
      hasIgnored ? ignoredChannels! : new Set<string>(),
    ),
  )
  for (const sessionId of listSessionsWithPendingWake(db)) {
    if (!skipSession(sessionId)) {
      sessionsToWake.add(sessionId)
    }
  }
  return { interruptedJobs, recoveredRuns, requeuedInboxRuns, sessionsToWake }
}

async function stopExternalSessionRuns(params: {
  db: VelaDatabase
  activeOwners: ReadonlySet<string>
  sessionId: string
  reason: string
  isStopped: () => boolean
  expectedRunId?: string
}): Promise<{ cancelled: boolean; stillOwnedRemotely: boolean }> {
  const { db, activeOwners, sessionId, reason, isStopped, expectedRunId } =
    params
  const otherLiveRuns = expectedRunId
    ? db.all<{
        id: string
        owner_token: string | null
      }>(
        `SELECT id, owner_token FROM runs
         WHERE session_id = ? AND id = ? AND status IN ('queued', 'running')`,
        sessionId,
        expectedRunId,
      )
    : db.all<{
        id: string
        owner_token: string | null
      }>(
        `SELECT id, owner_token FROM runs
         WHERE session_id = ? AND status IN ('queued', 'running')`,
        sessionId,
      )
  let cancelled = false
  const externalRunIds: string[] = []
  for (const run of otherLiveRuns) {
    if (!run.owner_token || !isOwnerLive(run.owner_token, activeOwners)) {
      continue
    }
    const abortedLocal = await abortLiveProcessOwner(run.owner_token, reason)
    if (abortedLocal) {
      cancelled = true
    } else {
      externalRunIds.push(run.id)
      db.run(
        `INSERT INTO kv_meta (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        `stop_requested:${run.id}`,
        JSON.stringify({ reason }),
        new Date().toISOString(),
      )
    }
  }
  if (externalRunIds.length > 0) {
    const deadline = Date.now() + 2000
    while (Date.now() < deadline && db.open && !isStopped()) {
      const placeholders = externalRunIds.map(() => '?').join(', ')
      const stillLive = db.get<{ id: string }>(
        `SELECT id FROM runs WHERE id IN (${placeholders}) AND status IN ('queued', 'running') LIMIT 1`,
        ...externalRunIds,
      )
      if (!stillLive) break
      await new Promise((r) => setTimeout(r, 25))
    }
    const placeholders = externalRunIds.map(() => '?').join(', ')
    const remaining = db.all<{
      id: string
      owner_token: string | null
    }>(
      `SELECT id, owner_token FROM runs WHERE id IN (${placeholders}) AND status IN ('queued', 'running')`,
      ...externalRunIds,
    )
    if (remaining.some((r) => isOwnerLive(r.owner_token, activeOwners))) {
      return { cancelled, stillOwnedRemotely: true }
    }
    cancelled = true
  }
  return { cancelled, stillOwnedRemotely: false }
}

export function stopSessionRunsInDb(
  db: VelaDatabase,
  session: SessionRecord | undefined,
  sessionId: string,
  reason: string,
  activeOwners: ReadonlySet<string> = new Set(),
  expectedRunId?: string,
  eventBus?: RuntimeEventBus,
): { cancelled: boolean; liveOtherRuns: boolean } {
  const now = new Date().toISOString()
  return db.transaction(() => {
    const rows = expectedRunId
      ? db.all<{
          id: string
          status: string
          owner_token: string | null
        }>(
          `SELECT id, status, owner_token FROM runs
           WHERE session_id = ? AND id = ? AND status IN ('queued', 'running', 'waiting_human')`,
          sessionId,
          expectedRunId,
        )
      : db.all<{
          id: string
          status: string
          owner_token: string | null
        }>(
          `SELECT id, status, owner_token FROM runs
           WHERE session_id = ? AND status IN ('queued', 'running', 'waiting_human')`,
          sessionId,
        )
    if (
      rows.some(
        (r) =>
          r.status === 'running' && isOwnerLive(r.owner_token, activeOwners),
      )
    ) {
      return { cancelled: false, liveOtherRuns: true }
    }
    if (rows.length === 0) {
      if (!expectedRunId) {
        setSessionStateInTx(db, sessionId, 'idle', null, now, [
          'running',
          'waiting_human',
        ])
      }
      return { cancelled: false, liveOtherRuns: false }
    }
    const placeholders = rows.map(() => '?').join(', ')
    const runIds = rows.map((r) => r.id)
    const updated = db.run(
      `UPDATE runs
       SET status = 'stopped', owner_token = NULL, finished_at = COALESCE(finished_at, ?), updated_at = ?
       WHERE id IN (${placeholders}) AND status IN ('queued', 'running', 'waiting_human')`,
      now,
      now,
      ...runIds,
    )
    for (const r of rows) {
      db.run(
        `UPDATE vela_tool_calls SET status = 'interrupted', updated_at = ?
         WHERE run_id = ? AND status IN ('pending', 'running', 'awaiting_approval')`,
        now,
        r.id,
      )
      clearRunKvMetaInTx(db, r.id)
      if (eventBus && updated.changes > 0) {
        eventBus.append({
          sessionId,
          projectId: session?.projectId ?? null,
          runId: r.id,
          payload: {
            type: 'run_finished',
            runId: r.id,
            status: 'stopped',
          },
        })
      }
    }
    const otherLiveRun = expectedRunId
      ? db.get<{ id: string }>(
          `SELECT id FROM runs WHERE session_id = ? AND id != ? AND status IN ('queued', 'running', 'waiting_human') LIMIT 1`,
          sessionId,
          expectedRunId,
        )
      : undefined
    if (!otherLiveRun) {
      setSessionStateInTx(db, sessionId, 'idle', null, now, [
        'running',
        'waiting_human',
      ])
    }
    const latestStoppedRun = rows.at(-1)
    if (session && latestStoppedRun) {
      recordChildStatusNoteForHubInTx(
        db,
        { session, runId: latestStoppedRun.id, inputs: [] },
        'stopped',
        { detail: reason },
      )
    }
    return { cancelled: updated.changes > 0, liveOtherRuns: false }
  })
}

export function assertNoLiveRun(
  db: VelaDatabase,
  id: string,
  owners: ReadonlySet<string>,
) {
  const remaining = db.all<{ owner_token: string | null }>(
    "SELECT owner_token FROM runs WHERE session_id=? AND status IN ('queued','running')",
    id,
  )
  if (remaining.some((r) => isOwnerLive(r.owner_token, owners)))
    throw Error(
      `Cannot restart session ${id} while another live worker owns an active run`,
    )
}

export function canWakeSessionInDb(
  db: VelaDatabase,
  sessions: SessionStoreControl,
  sessionId: string,
  excludeInboxIds?: ReadonlySet<string>,
): boolean {
  if (!db.open) return false
  const session = sessions.get(sessionId)
  if (!session) return false
  // Standalone archived sessions stay asleep on leftover pending inbox rows;
  // archived worktree sessions wake on non-passive pending input so
  // ensureWorktreeWake can restore their checkout before claiming.
  const archivedOrBlocked = db.get<{ archived: number; attached: number }>(
    "SELECT s.archived, (w.id IS NOT NULL) AS attached FROM sessions s LEFT JOIN worktrees w ON w.id=s.worktree_id WHERE s.id=? AND (s.archived=1 OR w.status!='active')",
    sessionId,
  )
  if (archivedOrBlocked)
    return Boolean(
      archivedOrBlocked.archived &&
        archivedOrBlocked.attached &&
        db.get(
          "SELECT 1 FROM inbox_events WHERE session_id=? AND status='pending' AND wake=1 AND passive=0",
          sessionId,
        ),
    )
  if (session.kind === 'topic' && isTopicAwaitingBindingInDb(db, sessionId)) {
    return false
  }
  if (session.state === 'waiting_human') {
    const pendingApproval = db.get<{ id: string }>(
      `SELECT id FROM approvals WHERE session_id = ? AND status = 'pending' LIMIT 1`,
      sessionId,
    )
    if (pendingApproval) return false
    return Boolean(
      db.get<{ id: string }>(
        `SELECT id FROM inbox_events WHERE session_id = ? AND status = 'pending' AND source = 'approval' LIMIT 1`,
        sessionId,
      ),
    )
  }
  if (session.state !== 'idle') return false
  return hasSessionPendingWake(db, sessionId, excludeInboxIds)
}

export async function stopSessionInRuntime(params: {
  db: VelaDatabase
  sessions: SessionStoreControl
  drivers: ReadonlyMap<string, AgentDriver>
  eventBus: RuntimeEventBus
  backgroundJobs: BackgroundJobManager
  activeWorkers: ReadonlyMap<
    string,
    { runId: string; controller: AbortController; promise: Promise<void> }
  >
  activeOwners: ReadonlySet<string>
  isDisposed: () => boolean
  sessionId: string
  reason: string
  expectedRunId?: string
  preserveBackgroundJobs?: boolean
}): Promise<boolean> {
  const {
    db,
    sessions,
    drivers,
    eventBus,
    backgroundJobs,
    activeWorkers,
    activeOwners,
    isDisposed,
    sessionId,
    reason,
    expectedRunId,
  } = params
  let cancelledRun = false
  let cancelledApprovals = 0
  let stoppedJobs = 0
  for (let pass = 0; pass < 2; pass++) {
    const active = activeWorkers.get(sessionId)
    if (expectedRunId !== undefined) {
      const hasTargetedDbRun = Boolean(
        db.get<{ id: string }>(
          `SELECT id FROM runs
           WHERE session_id = ? AND id = ? AND status IN ('queued', 'running', 'waiting_human')
           LIMIT 1`,
          sessionId,
          expectedRunId,
        ),
      )
      const hasTargetedApproval = Boolean(
        db.get<{ id: string }>(
          `SELECT id FROM approvals
           WHERE session_id = ? AND run_id = ? AND status = 'pending'
           LIMIT 1`,
          sessionId,
          expectedRunId,
        ),
      )
      const activeMatches = active?.runId === expectedRunId
      if (!activeMatches && !hasTargetedDbRun && !hasTargetedApproval) {
        return cancelledRun || cancelledApprovals > 0 || stoppedJobs > 0
      }
      if (active && activeMatches) {
        cancelledRun = true
        active.controller.abort(new DOMException(reason, 'AbortError'))
        const session = sessions.get(sessionId)
        const driver = session ? drivers.get(session.driver) : undefined
        await driver?.abort?.(sessionId)
        await active.promise.catch(() => {})
      }
    } else if (active) {
      cancelledRun = true
      active.controller.abort(new DOMException(reason, 'AbortError'))
      const session = sessions.get(sessionId)
      const driver = session ? drivers.get(session.driver) : undefined
      await driver?.abort?.(sessionId)
      await active.promise.catch(() => {})
    } else {
      const session = sessions.get(sessionId)
      const driver = session ? drivers.get(session.driver) : undefined
      const abortControl = (
        driver as
          | {
              control?: {
                abortActiveControl?: (s: string, r?: string) => Promise<boolean>
              }
            }
          | undefined
      )?.control?.abortActiveControl
      if (await abortControl?.(sessionId, reason)) cancelledRun = true
    }
    const parked = sessions.get(sessionId)
    if (
      parked?.state === 'waiting_human' &&
      drivers.get(parked.driver)?.capabilities.recovery === 'turn' &&
      (!expectedRunId ||
        db.get(
          "SELECT 1 FROM runs WHERE id=? AND session_id=? AND status='waiting_human'",
          expectedRunId,
          sessionId,
        ))
    )
      await drivers.get(parked.driver)?.abort?.(sessionId)
    const external = await stopExternalSessionRuns({
      db,
      activeOwners,
      sessionId,
      reason,
      isStopped: isDisposed,
      expectedRunId,
    })
    if (external.stillOwnedRemotely) return false
    if (external.cancelled) cancelledRun = true
    cancelledApprovals += cancelPendingApprovalsForSession(
      db,
      eventBus,
      sessionId,
      reason,
      expectedRunId,
    )
    if (!params.preserveBackgroundJobs && expectedRunId === undefined) {
      stoppedJobs += backgroundJobs.stopSessionJobs(sessionId)
    }
    const dbStopped = stopSessionRunsInDb(
      db,
      sessions.get(sessionId),
      sessionId,
      reason,
      activeOwners,
      expectedRunId,
      eventBus,
    )
    if (dbStopped.cancelled) cancelledRun = true
    if (
      expectedRunId !== undefined &&
      !params.preserveBackgroundJobs &&
      (cancelledRun || cancelledApprovals > 0)
    ) {
      stoppedJobs += backgroundJobs.stopSessionJobs(sessionId, expectedRunId)
    }
    if (!dbStopped.liveOtherRuns) {
      return cancelledRun || cancelledApprovals > 0 || stoppedJobs > 0
    }
  }
  return false
}
