import { randomUUID } from 'node:crypto'
import { createApprovalRequest } from '../../runtime/approvals.ts'
import {
  type DriverTurnRequest,
  type DriverTurnResult,
  LostRunOwnershipError,
} from '../../runtime/driver.ts'
import {
  type ExternalQuestion,
  questionInput,
} from '../../runtime/external-question.ts'
import type { VelaRuntimeEngine } from '../../runtime/runtime.ts'
import { type NativeReport, withSignal } from './transport.ts'

type Request = Pick<ExternalQuestion, 'kind' | 'request' | 'fields'>
export type AskExternal = (
  request: Request,
  signal?: AbortSignal,
) => Promise<Record<string, unknown>>

/** Suspends the Vela worker while the transport still owns its original prompt and request IDs. */
export function nativeDecisions(
  engine: VelaRuntimeEngine,
  lifetime: AbortSignal,
  active: () => DriverTurnRequest | undefined,
) {
  const replies = new Map<string, (result: Record<string, unknown>) => void>()
  let pause: (summary: string) => void = () => {}
  let parkedRun: DriverTurnRequest | undefined
  type Result = DriverTurnResult & { report?: NativeReport }
  let pending: Promise<Result> | undefined
  let pendingRun: string | undefined
  const ask: AskExternal = async (request, signal) => {
    signal?.throwIfAborted()
    const run = active() ?? parkedRun
    if (!run || run.abortSignal.aborted || lifetime.aborted)
      throw Error('Native question outside an active turn')
    const group = randomUUID()
    const input = questionInput({ ...request, group, index: 0, answers: {} })
    const reply = new Promise<Record<string, unknown>>((resolve) =>
      replies.set(group, resolve),
    )
    const withdrawn = () => {
      if (lifetime.aborted || run.abortSignal.aborted || !engine.db.open) return
      const card = engine
        .listPendingApprovals(run.sessionId)
        .find(
          (a) =>
            (a.input as { native?: { group?: string } } | null)?.native
              ?.group === group,
        )
      if (card) {
        try {
          engine.resolveApproval({
            approvalId: card.id,
            decision: 'cancelled',
            reason: 'The adapter closed this request',
          })
        } catch {
          // Concurrent resolution (user or timeout) already closed this approval.
        }
      }
    }
    try {
      engine.db.transaction(() => {
        if (
          !engine.db.get(
            "SELECT 1 FROM runs WHERE id=? AND session_id=? AND owner_token=? AND status IN ('running','waiting_human')",
            run.runId,
            run.sessionId,
            run.ownerToken,
          )
        )
          throw new LostRunOwnershipError(run.runId)
        createApprovalRequest(engine.db, engine.eventBus, {
          id: group,
          runId: run.runId,
          sessionId: run.sessionId,
          projectId: run.projectId,
          toolName: 'wait_for_input',
          summary: input.question,
          input,
        })
        // Publish the card, park the run and consume its input as one commit.
        run.onTerminalCommitInTx!({
          status: 'completed',
          replyText: input.question,
        })
      })
      if (signal?.aborted) withdrawn()
      else signal?.addEventListener('abort', withdrawn, { once: true })
      parkedRun = run
      pause(input.question)
      return await withSignal(
        reply,
        AbortSignal.any([lifetime, run.abortSignal]),
      )
    } finally {
      signal?.removeEventListener('abort', withdrawn)
      replies.delete(group)
    }
  }
  return {
    ask,
    get runId() {
      return pendingRun
    },
    async turn(
      run: DriverTurnRequest,
      start: (continuation?: string) => Promise<Result>,
    ) {
      const rows = run.inputs.filter(
        (i) => i.source === 'approval' && i.payload.nativeDecision,
      )
      const continuations: object[] = []
      const paused = new Promise<Result>((r) => {
        pause = (summary) =>
          r({
            status: 'waiting_human',
            replyText: summary,
            committedInTx: true,
          })
      })
      for (const row of rows) {
        const decision = row.payload.nativeDecision as {
          group: string
          kind: string
          response: Record<string, unknown>
          attempted?: boolean
        }
        const resolve = replies.get(decision.group)
        if (
          !engine.db.run(
            "UPDATE inbox_events SET payload_json=json_set(payload_json,'$.nativeDecision.attempted',json('true')) WHERE id=? AND session_id=? AND run_id=? AND status='processing'",
            row.id,
            run.sessionId,
            run.runId,
          ).changes
        )
          throw new LostRunOwnershipError(run.runId)
        if (resolve && pending) {
          parkedRun = undefined
          resolve(decision.response)
        } else
          continuations.push({
            approvalId: row.payload.approvalId,
            requestId: decision.group,
            kind: decision.kind,
            request: engine.db.get<{ request: string }>(
              "SELECT json_extract(input_json,'$.native.request') AS request FROM approvals WHERE id=? AND session_id=?",
              decision.group,
              run.sessionId,
            )?.request,
            decision: decision.response,
            previousDelivery: decision.attempted ? 'unconfirmed' : 'pending',
          })
      }
      if (
        continuations.length &&
        rows.some(
          (row) =>
            (row.payload.nativeDecision as { attempted?: boolean }).attempted,
        )
      )
        run.onEvent({
          type: 'notify',
          runId: run.runId,
          level: 'warning',
          message:
            'Previous decision delivery was not acknowledged. Resuming the session to verify the outcome.',
        })
      if (!pending) {
        const continuation = continuations.length
          ? `Human decision continuation for this resumed session. Match the recorded decision to its original request. Verify any unconfirmed action before proceeding. Request fresh permission for a new action.\n${JSON.stringify(continuations)}`
          : undefined
        pendingRun = run.runId
        pending = start(continuation)
        void pending.catch(() => {})
      }
      try {
        const result = await Promise.race([pending, paused])
        if (result.status !== 'waiting_human') {
          pending = undefined
          pendingRun = undefined
          parkedRun = undefined
        }
        return result
      } catch (error) {
        pending = undefined
        pendingRun = undefined
        parkedRun = undefined
        throw error
      }
    },
  }
}
