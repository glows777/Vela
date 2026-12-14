import type { VelaDatabase } from '../db/index.ts'
import type { VelaMessage } from '../shared/messages.ts'
import type { ProviderUsage } from '../shared/provider-types.ts'
import type { DriverTurnRequest } from './driver.ts'
import type { RuntimeEventPayload } from './events.ts'

type Receipt = NonNullable<
  Extract<RuntimeEventPayload, { type: 'message_committed' }>['details']
>

/** Append once to the active branch in the same transaction as its input or decision. */
export function appendExternalMessageInTx(
  db: VelaDatabase,
  run: Pick<DriverTurnRequest, 'sessionId' | 'runId' | 'onEvent'>,
  id: string,
  message: VelaMessage,
  details?: Receipt & Record<string, unknown>,
  accounting?: {
    inputTokens?: number
    outputTokens?: number
    cacheReadTokens?: number
    cacheWriteTokens?: number
    costUsd?: number
    model: string
    usage: ProviderUsage
  },
) {
  const now = new Date().toISOString()
  const inserted = db.run(
    `INSERT INTO vela_messages (session_id, id, parent_id, seq, run_id, kind, role,
       content_json, details_json, input_tokens, output_tokens, cache_read_tokens,
       cache_write_tokens, cost_usd, choice_json, created_at)
     SELECT id, ?, leaf_message_id,
       (SELECT COALESCE(MAX(seq), 0) + 1 FROM vela_messages WHERE session_id = sessions.id),
       ?, 'message', ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM sessions WHERE id = ?
     ON CONFLICT(session_id, id) DO NOTHING`,
    id,
    run.runId,
    message.role,
    JSON.stringify(message),
    details ? JSON.stringify(details) : null,
    accounting?.inputTokens ?? null,
    accounting?.outputTokens ?? null,
    accounting?.cacheReadTokens ?? null,
    accounting?.cacheWriteTokens ?? null,
    accounting?.costUsd ?? null,
    accounting ? JSON.stringify({ model: accounting.model }) : null,
    now,
    run.sessionId,
  )
  if (!inserted.changes) return
  db.run(
    'UPDATE sessions SET leaf_message_id=?,updated_at=? WHERE id=?',
    id,
    now,
    run.sessionId,
  )
  // Never spread persisted tool payloads, attachment paths or fork metadata into the event.
  const receipt: Receipt = {}
  if (details?.nativePart)
    receipt.nativePart = { final: details.nativePart.final }
  if (details?.clientMessageIds)
    receipt.clientMessageIds = details.clientMessageIds
  if (details?.attachments)
    receipt.attachments = details.attachments.map(({ name }) => ({ name }))
  if (details?.nativePart && details.tools)
    receipt.tools = details.tools.map(({ id, name, status }) => ({
      id,
      name,
      status,
    }))
  run.onEvent({
    type: 'message_committed',
    runId: run.runId,
    messageId: id,
    message,
    ...(Object.keys(receipt).length && { details: receipt }),
    ...(accounting && { usage: accounting.usage }),
  })
}
