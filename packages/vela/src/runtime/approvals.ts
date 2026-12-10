import { randomUUID } from 'node:crypto'
import type { VelaDatabase } from '../db/index.ts'
import type {
  ApprovalRecord,
  ApprovalStatus,
  ResolveApprovalInput,
} from './approval-types.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import {
  answerQuestion,
  externalQuestion,
  PERMISSION_CHOICE_HINT,
  questionInput,
} from './external-question.ts'
import { appendExternalMessageInTx } from './external-transcript.ts'
import { enqueueInboxEvent } from './inbox.ts'
import { enqueueOutboxInTx } from './outbox.ts'
import { clearRunKvMetaInTx } from './run-state.ts'
import { setSessionStateInTx } from './thread-updates.ts'
import { storedQuestionOptions } from './wait-for-input.ts'

export type {
  ApprovalRecord,
  ApprovalStatus,
  ResolveApprovalInput,
} from './approval-types.ts'

type ApprovalRow = {
  id: string
  session_id: string
  run_id: string
  tool_call_row_id: string | null
  tool_call_id: string | null
  tool_name: string
  summary: string
  input_json: string | null
  status: string
  decision_reason: string | null
  decided_by: string | null
  created_at: string
  resolved_at: string | null
}

function rowToApproval(row: ApprovalRow): ApprovalRecord {
  let input: unknown
  if (row.input_json !== null) {
    try {
      input = JSON.parse(row.input_json)
    } catch {
      input = row.input_json
    }
  }
  return {
    id: row.id,
    sessionId: row.session_id,
    runId: row.run_id,
    toolCallRowId: row.tool_call_row_id,
    toolCallId: row.tool_call_id,
    toolName: row.tool_name,
    summary: row.summary,
    input,
    status: row.status as ApprovalStatus,
    decisionReason: row.decision_reason,
    decidedBy: row.decided_by,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
  }
}

/**
 * Shared transition helper used by both `Runtime` approvals and `driver/step-recovery.ts`
 * so `approvals` decisions update `vela_tool_calls` consistently.
 */
export function syncToolCallForApprovalDecisionInTx(
  db: VelaDatabase,
  params: {
    sessionId: string
    runId: string
    toolCallRowId: string | null
    toolCallId: string | null
    toolName: string
    decision: 'approved' | 'denied' | 'cancelled'
    reason?: string
    now: string
  },
): void {
  if (!params.toolCallRowId && !params.toolCallId) return
  if (params.decision === 'approved') {
    if (params.toolCallRowId) {
      db.run(
        `UPDATE vela_tool_calls
         SET status = 'pending', updated_at = ?
         WHERE id = ? AND status = 'awaiting_approval'`,
        params.now,
        params.toolCallRowId,
      )
    } else {
      db.run(
        `UPDATE vela_tool_calls
         SET status = 'pending', updated_at = ?
         WHERE session_id = ? AND run_id = ? AND tool_call_id = ? AND status = 'awaiting_approval'`,
        params.now,
        params.sessionId,
        params.runId,
        params.toolCallId,
      )
    }
    return
  }

  const label = params.decision === 'cancelled' ? 'Cancelled' : 'Denied'
  const verb = params.decision === 'cancelled' ? 'cancelled' : 'denied'
  const text = params.reason
    ? `[${label}] ${params.reason}`
    : `[${label}] ${params.toolName} was ${verb} by user`
  const out = JSON.stringify({ type: 'error-text', value: text })
  if (params.toolCallRowId) {
    db.run(
      `UPDATE vela_tool_calls
       SET status = 'failed', is_error = 1, preview = ?, result_json = ?,
           finished_at = ?, updated_at = ?
       WHERE id = ? AND status = 'awaiting_approval'`,
      text,
      out,
      params.now,
      params.now,
      params.toolCallRowId,
    )
  } else {
    db.run(
      `UPDATE vela_tool_calls
       SET status = 'failed', is_error = 1, preview = ?, result_json = ?,
           finished_at = ?, updated_at = ?
       WHERE session_id = ? AND run_id = ? AND tool_call_id = ? AND status = 'awaiting_approval'`,
      text,
      out,
      params.now,
      params.now,
      params.sessionId,
      params.runId,
      params.toolCallId,
    )
  }
}

export function createApprovalRequest(
  db: VelaDatabase,
  eventBus: RuntimeEventBus,
  input: {
    id?: string
    sessionId: string
    projectId: string | null
    runId: string
    toolCallRowId?: string | null
    toolCallId?: string | null
    toolName: string
    summary: string
    input?: unknown
  },
): ApprovalRecord {
  const id = input.id ?? randomUUID()
  const now = new Date().toISOString()
  const inputJson =
    input.input === undefined ? null : JSON.stringify(input.input)
  return db.transaction(() => {
    db.run(
      `INSERT INTO approvals (
         id, session_id, run_id, tool_call_row_id, tool_call_id, tool_name,
         summary, input_json, status, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      id,
      input.sessionId,
      input.runId,
      input.toolCallRowId ?? null,
      input.toolCallId ?? null,
      input.toolName,
      input.summary,
      inputJson,
      now,
    )
    eventBus.append({
      sessionId: input.sessionId,
      projectId: input.projectId,
      runId: input.runId,
      payload: {
        type: 'approval_requested',
        runId: input.runId,
        approvalId: id,
        toolCallId: input.toolCallId ?? id,
        toolName: input.toolName,
        summary: input.summary,
        input: input.input ?? {},
      },
    })
    const row = db.get<ApprovalRow>('SELECT * FROM approvals WHERE id = ?', id)!
    return rowToApproval(row)
  })
}

export function listRuntimePendingApprovals(
  db: VelaDatabase,
  sessionId?: string,
): ApprovalRecord[] {
  const rows = sessionId
    ? db.all<ApprovalRow>(
        `SELECT * FROM approvals WHERE session_id = ? AND status = 'pending' ORDER BY created_at ASC`,
        sessionId,
      )
    : db.all<ApprovalRow>(
        `SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at ASC`,
      )
  return rows.map(rowToApproval)
}

/** The option ID lives in the committed event, including for rows created before channel cards. */
export function getSessionApproval(
  db: VelaDatabase,
  sessionId: string,
  approvalId: string,
) {
  const row = db.get<ApprovalRow>(
    'SELECT * FROM approvals WHERE session_id = ? AND id = ?',
    sessionId,
    approvalId,
  )
  if (!row) return undefined
  const resolution =
    row.status === 'pending'
      ? undefined
      : db.get<{ option_id: string | null }>(
          `SELECT json_extract(payload_json, '$.optionId') AS option_id FROM events
     WHERE session_id = ? AND run_id = ? AND type = 'approval_resolved'
       AND json_extract(payload_json, '$.approvalId') = ? ORDER BY seq DESC LIMIT 1`,
          sessionId,
          row.run_id,
          approvalId,
        )
  return {
    ...rowToApproval(row),
    ...(resolution?.option_id ? { optionId: resolution.option_id } : {}),
  }
}

export function resolveRuntimeApproval(
  db: VelaDatabase,
  eventBus: RuntimeEventBus,
  input: ResolveApprovalInput & { enqueueWake?: boolean },
): { approval: ApprovalRecord; shouldWake: boolean } {
  const now = new Date().toISOString()
  return db.transaction(() => {
    const row = db.get<ApprovalRow>(
      'SELECT * FROM approvals WHERE id = ?',
      input.approvalId,
    )
    if (!row) throw new Error(`Approval ${input.approvalId} not found`)
    if (row.status !== 'pending') {
      throw new Error(
        `Approval ${input.approvalId} is already ${row.status} and cannot be resolved again`,
      )
    }
    const isWaitForInput =
      row.tool_name === 'wait_for_input' && row.tool_call_row_id === null
    const question = isWaitForInput
      ? externalQuestion(rowToApproval(row).input)
      : undefined
    const answer =
      question &&
      answerQuestion(question, input.decision, input.optionId, input.reason)
    let reason = input.reason
    let optionId: string | undefined
    if (input.optionId !== undefined) {
      if (!isWaitForInput || input.decision !== 'approved') {
        throw new Error(
          'optionId is only valid when answering a wait_for_input question with an approved decision',
        )
      }
      if (typeof input.optionId !== 'string' || !input.optionId.trim()) {
        throw new Error('optionId must be a non-empty string')
      }
      optionId = input.optionId.trim()
      const matched = storedQuestionOptions(rowToApproval(row).input)?.find(
        (option) => option.id === optionId,
      )
      if (!matched)
        throw new Error(
          'Unknown optionId for this question. Choose a listed option or reply with text.',
        )
      reason = input.reason?.trim() || matched.label
    }
    const runRow = db.get<{ status: string }>(
      'SELECT status FROM runs WHERE id = ?',
      row.run_id,
    )
    if (
      input.enqueueWake !== false &&
      runRow &&
      runRow.status !== 'running' &&
      runRow.status !== 'waiting_human'
    ) {
      throw new Error(
        `Run ${row.run_id} is already ${runRow.status} and can no longer accept approval ${input.approvalId}`,
      )
    }

    db.run(
      `UPDATE approvals
       SET status = ?, decision_reason = ?, decided_by = ?, resolved_at = ?
       WHERE id = ?`,
      input.decision,
      reason ?? null,
      input.decidedBy ?? null,
      now,
      row.id,
    )

    syncToolCallForApprovalDecisionInTx(db, {
      sessionId: row.session_id,
      runId: row.run_id,
      toolCallRowId: row.tool_call_row_id,
      toolCallId: row.tool_call_id,
      toolName: row.tool_name,
      decision: input.decision,
      reason,
      now,
    })

    const sessionRow = db.get<{ project_id: string | null }>(
      'SELECT project_id FROM sessions WHERE id = ?',
      row.session_id,
    )
    eventBus.append({
      sessionId: row.session_id,
      projectId: sessionRow?.project_id ?? null,
      runId: row.run_id,
      payload: {
        type: 'approval_resolved',
        runId: row.run_id,
        approvalId: row.id,
        decision: input.decision,
        ...(reason ? { reason } : {}),
        ...(optionId ? { optionId } : {}),
        ...(input.decidedBy ? { decidedBy: input.decidedBy } : {}),
      },
    })

    if (answer?.next) {
      // Intermediate answers open another card without scheduling a driver turn.
      if (reason)
        appendExternalMessageInTx(
          db,
          {
            sessionId: row.session_id,
            runId: row.run_id,
            onEvent: (payload) =>
              eventBus.append({
                sessionId: row.session_id,
                projectId: sessionRow?.project_id ?? null,
                runId: row.run_id,
                payload,
              }),
          },
          `external-answer-${row.id}`,
          { role: 'user', content: reason },
        )
      const next = questionInput(answer.next)
      const card = createApprovalRequest(db, eventBus, {
        sessionId: row.session_id,
        projectId: sessionRow?.project_id ?? null,
        runId: row.run_id,
        toolCallId: row.tool_call_id,
        toolName: 'wait_for_input',
        summary: next.question,
        input: next,
      })
      const route = db.get<{
        channel: string
        external_chat_id: string
        thread_id: string | null
        reply_to_message_id: string | null
      }>(
        'SELECT channel,external_chat_id,thread_id,reply_to_message_id FROM outbox WHERE id=? AND session_id=?',
        `approval:${row.id}`,
        row.session_id,
      )
      if (route)
        enqueueOutboxInTx(db, {
          id: `approval:${card.id}`,
          sessionId: row.session_id,
          runId: row.run_id,
          channel: route.channel,
          externalChatId: route.external_chat_id,
          threadId: route.thread_id,
          replyToMessageId: route.reply_to_message_id,
          text: next.question,
          ...(next.options?.length && {
            approvalCard: {
              cardKind: 'decision',
              sessionId: row.session_id,
              approvalId: card.id,
              summary: next.question,
              options: next.options,
            },
          }),
        })
      setSessionStateInTx(
        db,
        row.session_id,
        'waiting_human',
        next.question,
        now,
      )
    }
    const remaining = db.get<{ id: string }>(
      `SELECT id FROM approvals WHERE run_id = ? AND status = 'pending' LIMIT 1`,
      row.run_id,
    )
    const hasPendingToolCalls = Boolean(
      db.get<{ id: string }>(
        `SELECT id FROM vela_tool_calls
         WHERE run_id = ? AND status IN ('pending', 'awaiting_approval')
         LIMIT 1`,
        row.run_id,
      ),
    )
    if (input.decision !== 'cancelled') {
      db.run(
        'UPDATE sessions SET followup_streak = 0, updated_at = ? WHERE id = ?',
        now,
        row.session_id,
      )
    }
    let closedWaitingRun = false
    let originTarget:
      | {
          channel: string
          externalChatId: string
          threadId?: string
          replyToMessageId?: string
        }
      | undefined
    if (isWaitForInput && !question && !remaining && !hasPendingToolCalls) {
      const targetRow = db.get<{ value_json: string }>(
        'SELECT value_json FROM kv_meta WHERE key = ?',
        `run_target:${row.run_id}`,
      )
      if (targetRow) {
        try {
          const parsed = JSON.parse(targetRow.value_json) as {
            channel?: unknown
            externalChatId?: unknown
            threadId?: unknown
            replyToMessageId?: unknown
          }
          if (
            typeof parsed.channel === 'string' &&
            typeof parsed.externalChatId === 'string'
          ) {
            originTarget = {
              channel: parsed.channel,
              externalChatId: parsed.externalChatId,
              ...(typeof parsed.threadId === 'string'
                ? { threadId: parsed.threadId }
                : {}),
              ...(typeof parsed.replyToMessageId === 'string'
                ? { replyToMessageId: parsed.replyToMessageId }
                : {}),
            }
          }
        } catch {
          /* ignore malformed run_target */
        }
      }
      const nextRunStatus =
        input.decision === 'cancelled' ? 'stopped' : 'completed'
      const updatedRun = db.run(
        `UPDATE runs
         SET status = ?, owner_token = NULL, finished_at = COALESCE(finished_at, ?), updated_at = ?
         WHERE id = ? AND status = 'waiting_human'`,
        nextRunStatus,
        now,
        now,
        row.run_id,
      )
      closedWaitingRun = updatedRun.changes === 1
      if (closedWaitingRun) {
        setSessionStateInTx(db, row.session_id, 'idle', null, now, [
          'waiting_human',
        ])
        clearRunKvMetaInTx(db, row.run_id)
        if (nextRunStatus === 'stopped') {
          eventBus.append({
            sessionId: row.session_id,
            projectId: sessionRow?.project_id ?? null,
            runId: row.run_id,
            payload: {
              type: 'run_finished',
              runId: row.run_id,
              status: 'stopped',
            },
          })
        }
      }
    }
    const shouldWake =
      !remaining &&
      input.enqueueWake !== false &&
      !(
        isWaitForInput &&
        !question &&
        input.decision === 'cancelled' &&
        !hasPendingToolCalls
      )
    if (shouldWake || (answer?.response && input.enqueueWake !== false)) {
      enqueueInboxEvent(db, {
        sessionId: row.session_id,
        projectId: sessionRow?.project_id ?? null,
        source: 'approval',
        dedupeKey: `approval:${row.id}`,
        wake: true,
        payload: {
          type: 'approval_resolved',
          approvalId: row.id,
          runId: row.run_id,
          toolName: row.tool_name,
          waitForInput: isWaitForInput,
          ...(answer?.response &&
            question && {
              nativeDecision: {
                group: question.group,
                kind: question.kind,
                response: answer.response,
              },
            }),
          decision: input.decision,
          ...(reason ? { reason } : {}),
          ...(optionId ? { optionId } : {}),
          ...(input.decidedBy ? { decidedBy: input.decidedBy } : {}),
          ...(originTarget ?? {}),
        },
      })
    }

    const updated = db.get<ApprovalRow>(
      'SELECT * FROM approvals WHERE id = ?',
      row.id,
    )!
    return { approval: rowToApproval(updated), shouldWake }
  })
}

/**
 * When a session is suspended purely on `wait_for_input` and receives an ordinary human reply,
 * resolve the pending `wait_for_input` approvals and unblock the session so the new prompt runs.
 */
export function resolveWaitForInputOnUserReplyInTx(
  db: VelaDatabase,
  eventBus: RuntimeEventBus,
  input: {
    sessionId: string
    replyText: string
    rejectPermissionReply?: boolean
    decidedBy?: string
    inboxEventId?: string
  },
): boolean | 'native' {
  const pending = listRuntimePendingApprovals(db, input.sessionId)
  if (
    pending.length === 0 ||
    pending.some(
      (item) =>
        item.toolName !== 'wait_for_input' || item.toolCallRowId !== null,
    )
  ) {
    return false
  }
  if (pending.some((item) => externalQuestion(item.input))) {
    if (
      pending.some(
        (item) => externalQuestion(item.input)?.kind === 'permission',
      )
    ) {
      if (input.rejectPermissionReply) throw new Error(PERMISSION_CHOICE_HINT)
      return false
    }
    if (pending.length !== 1) return false
    resolveRuntimeApproval(db, eventBus, {
      approvalId: pending[0]!.id,
      decision: 'approved',
      reason: input.replyText,
      decidedBy: input.decidedBy,
    })
    if (input.inboxEventId)
      db.run(
        "UPDATE inbox_events SET status='done',run_id=?,processed_at=? WHERE id=? AND session_id=? AND status='pending'",
        pending[0]!.runId,
        new Date().toISOString(),
        input.inboxEventId,
        input.sessionId,
      )
    return 'native'
  }
  const runIds = [...new Set(pending.map((item) => item.runId))]
  const placeholders = runIds.map(() => '?').join(', ')
  const hasPendingToolCalls = Boolean(
    db.get<{ id: string }>(
      `SELECT id FROM vela_tool_calls
       WHERE run_id IN (${placeholders}) AND status IN ('pending', 'awaiting_approval')
       LIMIT 1`,
      ...runIds,
    ),
  )
  if (hasPendingToolCalls) {
    return false
  }
  const now = new Date().toISOString()
  for (const item of pending) {
    resolveRuntimeApproval(db, eventBus, {
      approvalId: item.id,
      decision: 'approved',
      reason: input.replyText,
      decidedBy: input.decidedBy,
      enqueueWake: false,
    })
  }
  db.run(
    `UPDATE runs
     SET status = 'completed', finished_at = COALESCE(finished_at, ?), updated_at = ?
     WHERE session_id = ? AND status = 'waiting_human'`,
    now,
    now,
    input.sessionId,
  )
  setSessionStateInTx(db, input.sessionId, 'idle', null, now, ['waiting_human'])
  return true
}

export function cancelPendingApprovalsForSession(
  db: VelaDatabase,
  eventBus: RuntimeEventBus,
  sessionId: string,
  reason = 'Cancelled by session control action',
  runId?: string,
): number {
  return db.transaction(() => {
    const pending = listRuntimePendingApprovals(db, sessionId).filter((item) =>
      runId === undefined ? true : item.runId === runId,
    )
    for (const item of pending) {
      resolveRuntimeApproval(db, eventBus, {
        approvalId: item.id,
        decision: 'cancelled',
        reason,
        enqueueWake: false,
      })
    }
    return pending.length
  })
}
