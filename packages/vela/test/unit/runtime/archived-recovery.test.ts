import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../../../src/db/sqlite.ts'
import { resolveRuntimeApproval } from '../../../src/runtime/approvals.ts'
import { PROCESS_OWNER_PREFIX } from '../../../src/runtime/driver.ts'
import { enqueueInboxEvent } from '../../../src/runtime/inbox.ts'
import { VelaRuntimeEngine } from '../../../src/runtime/index.ts'
import {
  claimNextTurnInDb,
  recoverRuntimeState,
} from '../../../src/runtime/worker.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function setupRuntime() {
  const agentDir = mkdtempSync(join(tmpdir(), 'vela-archived-recovery-'))
  dirs.push(agentDir)
  const db = openDatabase({ path: ':memory:' })
  const runtime = new VelaRuntimeEngine({ db, agentDir })
  const now = new Date().toISOString()
  const recover = () =>
    recoverRuntimeState({
      db,
      backgroundJobs: runtime.backgroundJobs,
      outbox: runtime.outbox,
      timers: runtime.timers,
      activeOwners: new Set(),
      nowMs: Date.now(),
    })
  const claim = (sessionId: string) =>
    claimNextTurnInDb({
      db,
      sessions: runtime.sessions,
      eventBus: runtime.eventBus,
      activeOwners: new Set(),
      sessionId,
    })
  const insertToolCall = (params: {
    id: string
    sessionId: string
    runId: string
    status: string
  }) => {
    db.run(
      `INSERT INTO vela_tool_calls (
         id, session_id, run_id, assistant_message_id, tool_call_id, call_index,
         tool_name, input_json, status, created_at, updated_at
       ) VALUES (?, ?, ?, 'msg-1', ?, 0, 'bash', '{}', ?, ?, ?)`,
      params.id,
      params.sessionId,
      params.runId,
      `call-${params.id}`,
      params.status,
      now,
      now,
    )
  }
  return { db, runtime, now, recover, claim, insertToolCall }
}

test('recoverRuntimeState interrupts resolved waiting_human runs on archived standalone sessions without unarchiving', async () => {
  const { db, runtime, now, recover, claim, insertToolCall } = setupRuntime()
  try {
    const resolvedSession = runtime.sessions.create({ kind: 'chat' })
    db.run(
      `INSERT INTO runs (id, session_id, driver, trigger, status, started_at, updated_at)
       VALUES ('r-wait', ?, 'vela', 'user', 'waiting_human', ?, ?)`,
      resolvedSession.id,
      now,
      now,
    )
    db.run(
      `UPDATE sessions SET state = 'waiting_human', waiting_reason = 'approval' WHERE id = ?`,
      resolvedSession.id,
    )
    insertToolCall({
      id: 'tc-wait',
      sessionId: resolvedSession.id,
      runId: 'r-wait',
      status: 'awaiting_approval',
    })
    const approval = runtime.requestApproval({
      sessionId: resolvedSession.id,
      runId: 'r-wait',
      toolCallRowId: 'tc-wait',
      toolCallId: 'call-tc-wait',
      toolName: 'bash',
      summary: 'Run command',
    })
    db.run(
      `INSERT INTO kv_meta (key, value_json, updated_at) VALUES ('run_target:r-wait', '{}', ?)`,
      now,
    )
    // Resolve while wake is held (no scheduleSession), then archive before resume runs.
    resolveRuntimeApproval(db, runtime.eventBus, {
      approvalId: approval.id,
      decision: 'approved',
    })
    runtime.sessions.setArchived(resolvedSession.id, true)
    expect(
      db.get<{ status: string }>(
        'SELECT status FROM inbox_events WHERE source = ? AND dedupe_key = ?',
        'approval',
        `approval:${approval.id}`,
      )?.status,
    ).toBe('dropped')

    // A second archived standalone session whose approval is still pending remains untouched.
    const pendingSession = runtime.sessions.create({ kind: 'chat' })
    db.run(
      `INSERT INTO runs (id, session_id, driver, trigger, status, started_at, updated_at)
       VALUES ('r-still-pending', ?, 'vela', 'user', 'waiting_human', ?, ?)`,
      pendingSession.id,
      now,
      now,
    )
    db.run(
      `UPDATE sessions SET state = 'waiting_human', waiting_reason = 'approval' WHERE id = ?`,
      pendingSession.id,
    )
    const pendingApproval = runtime.requestApproval({
      sessionId: pendingSession.id,
      runId: 'r-still-pending',
      toolName: 'wait_for_input',
      summary: 'Still waiting?',
    })
    runtime.sessions.setArchived(pendingSession.id, true)

    const rec = recover()
    const runRow = db.get<{ status: string; finished_at: string | null }>(
      `SELECT status, finished_at FROM runs WHERE id = 'r-wait'`,
    )
    expect({
      archived: runtime.sessions.get(resolvedSession.id)?.archived,
      state: runtime.sessions.get(resolvedSession.id)?.state,
      inWake: rec.sessionsToWake.has(resolvedSession.id),
      resumeEventCount: db.get<{ n: number }>(
        `SELECT count(*) AS n FROM inbox_events WHERE session_id = ? AND dedupe_key LIKE 'approval-resume:%'`,
        resolvedSession.id,
      )?.n,
      runStatus: runRow?.status,
      hasFinishedAt: runRow?.finished_at !== null,
      toolStatus: db.get<{ status: string }>(
        `SELECT status FROM vela_tool_calls WHERE id = 'tc-wait'`,
      )?.status,
      kvRemaining: db.get<{ key: string }>(
        `SELECT key FROM kv_meta WHERE key = 'run_target:r-wait'`,
      ),
      claimedWhileArchived: claim(resolvedSession.id) !== undefined,
    }).toEqual({
      archived: true,
      state: 'idle',
      inWake: false,
      resumeEventCount: 0,
      runStatus: 'interrupted',
      hasFinishedAt: true,
      toolStatus: 'interrupted',
      kvRemaining: undefined,
      claimedWhileArchived: false,
    })

    // Manual unarchive must not resume the interrupted pre-archive waiting_human run.
    runtime.sessions.setArchived(resolvedSession.id, false)
    expect(claim(resolvedSession.id)).toBeUndefined()

    // Pending approval on the other archived standalone session stays waiting and pending.
    expect(runtime.sessions.get(pendingSession.id)).toMatchObject({
      archived: true,
      state: 'waiting_human',
    })
    expect(
      db.get<{ status: string }>(
        `SELECT status FROM runs WHERE id = 'r-still-pending'`,
      )?.status,
    ).toBe('waiting_human')
    expect(
      db.get<{ status: string }>(
        'SELECT status FROM approvals WHERE id = ?',
        pendingApproval.id,
      )?.status,
    ).toBe('pending')
    expect(rec.sessionsToWake.has(pendingSession.id)).toBe(false)
  } finally {
    await runtime.dispose()
    db.close()
  }
})

test('recoverRuntimeState interrupts stale runs on archived standalone sessions so updates are not blocked', async () => {
  const { db, runtime, now, recover, claim, insertToolCall } = setupRuntime()
  try {
    const deadOwner = `${PROCESS_OWNER_PREFIX}:0:dead`

    // Branch A: hasRunProgressInTx === true (previously stranded running + processing forever).
    const withProgress = runtime.sessions.create({ kind: 'chat' })
    db.run(
      `INSERT INTO runs (id, session_id, driver, trigger, status, owner_token, started_at, updated_at)
       VALUES ('r-prog', ?, 'vela', 'user', 'running', ?, ?, ?)`,
      withProgress.id,
      deadOwner,
      now,
      now,
    )
    db.run(
      `UPDATE sessions SET state = 'running' WHERE id = ?`,
      withProgress.id,
    )
    const { event: progEvent } = enqueueInboxEvent(db, {
      sessionId: withProgress.id,
      source: 'user',
      payload: { type: 'user', text: 'in progress before archive' },
    })
    db.run(
      `UPDATE inbox_events SET status = 'processing', run_id = 'r-prog' WHERE id = ?`,
      progEvent.id,
    )
    insertToolCall({
      id: 'tc-prog',
      sessionId: withProgress.id,
      runId: 'r-prog',
      status: 'running',
    })
    db.run(
      `INSERT INTO kv_meta (key, value_json, updated_at) VALUES ('run_target:r-prog', '{}', ?)`,
      now,
    )
    runtime.sessions.setArchived(withProgress.id, true)

    // Branch B: hasRunProgressInTx === false (previously requeued to pending and replayed on reopen).
    const withoutProgress = runtime.sessions.create({ kind: 'chat' })
    db.run(
      `INSERT INTO runs (id, session_id, driver, trigger, status, owner_token, started_at, updated_at)
       VALUES ('r-noprog', ?, 'vela', 'user', 'running', ?, ?, ?)`,
      withoutProgress.id,
      deadOwner,
      now,
      now,
    )
    db.run(
      `UPDATE sessions SET state = 'running' WHERE id = ?`,
      withoutProgress.id,
    )
    const { event: noProgEvent } = enqueueInboxEvent(db, {
      sessionId: withoutProgress.id,
      source: 'user',
      payload: { type: 'user', text: 'no progress before archive' },
    })
    db.run(
      `UPDATE inbox_events SET status = 'processing', run_id = 'r-noprog' WHERE id = ?`,
      noProgEvent.id,
    )
    runtime.sessions.setArchived(withoutProgress.id, true)

    const rec = recover()
    const progRun = db.get<{
      status: string
      owner_token: string | null
      finished_at: string | null
    }>(`SELECT status, owner_token, finished_at FROM runs WHERE id = 'r-prog'`)
    const noProgRun = db.get<{
      status: string
      owner_token: string | null
      finished_at: string | null
    }>(
      `SELECT status, owner_token, finished_at FROM runs WHERE id = 'r-noprog'`,
    )
    const work = db.get<{ runs: number; processing: number; inbox: number }>(
      `SELECT (SELECT count(*) FROM runs WHERE status IN ('running', 'queued')) runs,
              (SELECT count(*) FROM inbox_events WHERE status='processing') processing,
              (SELECT count(*) FROM inbox_events WHERE status='pending') inbox`,
    )!

    expect({
      recoveredRuns: rec.recoveredRuns,
      inWakeProg: rec.sessionsToWake.has(withProgress.id),
      inWakeNoProg: rec.sessionsToWake.has(withoutProgress.id),
      progRunStatus: progRun?.status,
      progOwner: progRun?.owner_token,
      progHasFinishedAt: progRun?.finished_at !== null,
      progState: runtime.sessions.get(withProgress.id)?.state,
      progEventStatus: db.get<{ status: string }>(
        'SELECT status FROM inbox_events WHERE id = ?',
        progEvent.id,
      )?.status,
      progToolStatus: db.get<{ status: string }>(
        `SELECT status FROM vela_tool_calls WHERE id = 'tc-prog'`,
      )?.status,
      progKvRemaining: db.get<{ key: string }>(
        `SELECT key FROM kv_meta WHERE key = 'run_target:r-prog'`,
      ),
      noProgRunStatus: noProgRun?.status,
      noProgOwner: noProgRun?.owner_token,
      noProgHasFinishedAt: noProgRun?.finished_at !== null,
      noProgState: runtime.sessions.get(withoutProgress.id)?.state,
      noProgEventStatus: db.get<{ status: string }>(
        'SELECT status FROM inbox_events WHERE id = ?',
        noProgEvent.id,
      )?.status,
      workRuns: work.runs,
      workProcessing: work.processing,
      workInbox: work.inbox,
    }).toEqual({
      recoveredRuns: [],
      inWakeProg: false,
      inWakeNoProg: false,
      progRunStatus: 'interrupted',
      progOwner: null,
      progHasFinishedAt: true,
      progState: 'idle',
      progEventStatus: 'dropped',
      progToolStatus: 'interrupted',
      progKvRemaining: undefined,
      noProgRunStatus: 'interrupted',
      noProgOwner: null,
      noProgHasFinishedAt: true,
      noProgState: 'idle',
      noProgEventStatus: 'dropped',
      workRuns: 0,
      workProcessing: 0,
      workInbox: 0,
    })

    // Manual unarchive or fresh auto-reopen must not replay the pre-archive no-progress event.
    runtime.sessions.setArchived(withoutProgress.id, false)
    expect(claim(withoutProgress.id)).toBeUndefined()
    runtime.sessions.setArchived(withoutProgress.id, true)
    const { event: fresh } = enqueueInboxEvent(db, {
      sessionId: withoutProgress.id,
      source: 'user',
      payload: { type: 'user', text: 'fresh prompt' },
    })
    expect(claim(withoutProgress.id)?.inputs.map((item) => item.id)).toEqual([
      fresh.id,
    ])
  } finally {
    await runtime.dispose()
    db.close()
  }
})

test('recoverRuntimeState drops orphaned processing and pre-archive pending steer rows on archived standalone sessions', async () => {
  const { db, runtime, now, recover } = setupRuntime()
  try {
    const session = runtime.sessions.create({ kind: 'chat' })
    const { event: orphan } = enqueueInboxEvent(db, {
      sessionId: session.id,
      source: 'user',
      wake: true,
      passive: false,
      payload: { type: 'user', text: 'orphaned processing' },
    })
    db.run(
      `UPDATE inbox_events SET status = 'processing', run_id = NULL WHERE id = ?`,
      orphan.id,
    )
    const { event: steer } = enqueueInboxEvent(db, {
      sessionId: session.id,
      source: 'user',
      wake: false,
      passive: false,
      payload: {
        type: 'user',
        steer: true,
        steerRunId: 'r-dead',
        text: 'nudge',
      },
    })
    // Simulate a legacy archived row that still held a pending wake=0 steer alongside an orphaned processing row.
    db.run(
      'UPDATE sessions SET archived = 1, updated_at = ? WHERE id = ?',
      now,
      session.id,
    )

    const rec = recover()
    const orphanRow = db.get<{ status: string; processed_at: string | null }>(
      'SELECT status, processed_at FROM inbox_events WHERE id = ?',
      orphan.id,
    )
    const steerRow = db.get<{
      status: string
      wake: number
      processed_at: string | null
    }>(
      'SELECT status, wake, processed_at FROM inbox_events WHERE id = ?',
      steer.id,
    )
    const work = db.get<{ processing: number; inbox: number }>(
      `SELECT EXISTS(SELECT 1 FROM inbox_events WHERE status='processing') processing,
              (SELECT count(*) FROM inbox_events WHERE status='pending') inbox`,
    )!
    expect({
      inWake: rec.sessionsToWake.has(session.id),
      orphanStatus: orphanRow?.status,
      orphanProcessed: orphanRow?.processed_at !== null,
      steerStatus: steerRow?.status,
      steerWake: steerRow?.wake,
      steerProcessed: steerRow?.processed_at !== null,
      workProcessing: work.processing,
      workInbox: work.inbox,
    }).toEqual({
      inWake: false,
      orphanStatus: 'dropped',
      orphanProcessed: true,
      steerStatus: 'dropped',
      steerWake: 0,
      steerProcessed: true,
      workProcessing: 0,
      workInbox: 0,
    })
  } finally {
    await runtime.dispose()
    db.close()
  }
})
