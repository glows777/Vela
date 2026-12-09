import type { VelaDatabase } from '../db/index.ts'
import { listRuntimePendingApprovals } from './approvals.ts'
import type { ChannelOutboundMessage } from './channels.ts'
import type { RunEndStatus } from './events.ts'
import { externalQuestion } from './external-question.ts'
import { type EnqueueOutboxInput, enqueueOutboxInTx } from './outbox.ts'
import { storedQuestionOptions } from './wait-for-input.ts'

/** Called inside the transaction that commits the wait or final reply. */
export function enqueueTurnReplies(
  db: VelaDatabase,
  sessionId: string,
  runId: string,
  status: RunEndStatus,
  result: {
    silent?: boolean
    replyText?: string
    /** Persisted assistant message this reply was committed as, bound when its row is created. */
    assistantMessageId?: string
  },
  target?: Omit<EnqueueOutboxInput, 'sessionId' | 'text'>,
): boolean {
  if (
    !target ||
    result.silent ||
    (status !== 'completed' && status !== 'waiting_human')
  )
    return false
  const base = { ...target, sessionId, runId }
  if (status === 'waiting_human' && target.channel === 'lark') {
    let hasCards = false
    for (const approval of listRuntimePendingApprovals(db, sessionId)) {
      if (approval.runId !== runId) continue
      const { id: approvalId, summary, toolName } = approval
      const common = { sessionId, approvalId, summary }
      let approvalCard: ChannelOutboundMessage['approvalCard']
      if (toolName === 'wait_for_input' && !approval.toolCallRowId) {
        const options = storedQuestionOptions(approval.input)
        if (!options?.length) {
          if (!externalQuestion(approval.input)) continue
          const id = `approval:${approvalId}`
          if (!db.get('SELECT 1 FROM outbox WHERE id=?', id))
            enqueueOutboxInTx(db, { ...base, id, text: summary })
          hasCards = true
          continue
        }
        approvalCard = { ...common, cardKind: 'decision', options }
      } else {
        approvalCard = { ...common, cardKind: 'tool', toolName }
      }
      hasCards = true
      const id = `approval:${approvalId}`
      if (!db.get('SELECT id FROM outbox WHERE id = ?', id)) {
        enqueueOutboxInTx(db, {
          ...base,
          id,
          approvalCard,
          text: result.replyText || summary,
          ...(result.assistantMessageId
            ? { assistantMessageId: result.assistantMessageId }
            : {}),
        })
      }
    }
    if (hasCards) return true
  }
  if (!result.replyText) return false
  enqueueOutboxInTx(db, {
    ...base,
    text: result.replyText,
    ...(result.assistantMessageId
      ? { assistantMessageId: result.assistantMessageId }
      : {}),
  })
  return true
}
