import type { VelaDatabase } from '../../db/index.ts'
import type { ModelMessage } from '../messages.ts'
import type { SessionStore } from './index.ts'
import { messageText } from './message-queue.ts'

/** Only updates retained on the active model branch count, including after compaction. */
export function lastActiveCustomMessageText(options: {
  db: VelaDatabase
  sessionId: string
  messages: readonly ModelMessage[]
  store: SessionStore
  customType: string
}): string | undefined {
  const active = new Map<string, ModelMessage>()
  for (const message of options.messages) {
    const id = options.store.idOf(message)
    if (id !== undefined) active.set(id, message)
  }
  if (active.size === 0) return undefined
  const match = options.db.get<{ id: string }>(
    `SELECT id FROM vela_messages
     WHERE session_id = ? AND kind = 'custom_message'
     AND json_extract(CASE WHEN json_valid(content_json) THEN content_json END, '$.customType') = ?
     AND id IN (SELECT value FROM json_each(?)) ORDER BY seq DESC LIMIT 1`,
    options.sessionId,
    options.customType,
    JSON.stringify([...active.keys()]),
  )
  const message = match && active.get(match.id)
  return message ? messageText(message) : undefined
}
