import { randomUUID } from 'node:crypto'
import type { VelaDatabase } from '../db/index.ts'

function mergeBindingConfigJson(
  existingJson: string | null | undefined,
  rootId: string | undefined,
): string | null {
  if (!rootId) return existingJson ?? null
  let parsed: Record<string, unknown> = {}
  if (existingJson) {
    try {
      const candidate = JSON.parse(existingJson) as unknown
      if (
        candidate &&
        typeof candidate === 'object' &&
        !Array.isArray(candidate)
      ) {
        parsed = candidate as Record<string, unknown>
      }
    } catch {}
  }
  return JSON.stringify({ ...parsed, rootId })
}

export function syncTopicBindingOnDeliveryInTx(
  db: VelaDatabase,
  row: { sessionId: string; channel: string; externalChatId: string },
  threadId: string,
  now: string,
  rootId?: string,
): void {
  const session = db.get<{ project_id: string | null }>(
    'SELECT project_id FROM sessions WHERE id = ?',
    row.sessionId,
  )
  const projectId = session?.project_id ?? null
  const existingByThread = db.get<{
    id: string
    session_id: string | null
    config_json: string | null
  }>(
    `SELECT id, session_id, config_json FROM channel_bindings WHERE channel = ? AND external_id = ? AND thread_id = ?`,
    row.channel,
    row.externalChatId,
    threadId,
  )
  if (existingByThread) {
    if (
      existingByThread.session_id &&
      existingByThread.session_id !== row.sessionId
    ) {
      throw new Error(
        `Channel thread ${threadId} is already bound to session ${existingByThread.session_id}`,
      )
    }
    db.run(
      `UPDATE channel_bindings
       SET project_id = COALESCE(?, project_id), session_id = ?, enabled = 1, config_json = ?, updated_at = ?
       WHERE id = ?`,
      projectId,
      row.sessionId,
      mergeBindingConfigJson(existingByThread.config_json, rootId),
      now,
      existingByThread.id,
    )
    return
  }
  const existingBySession = db.get<{ id: string; config_json: string | null }>(
    `SELECT id, config_json FROM channel_bindings WHERE session_id = ? AND channel = ? AND external_id = ?`,
    row.sessionId,
    row.channel,
    row.externalChatId,
  )
  if (existingBySession) {
    db.run(
      `UPDATE channel_bindings
       SET thread_id = ?, project_id = COALESCE(?, project_id), enabled = 1, config_json = ?, updated_at = ?
       WHERE id = ?`,
      threadId,
      projectId,
      mergeBindingConfigJson(existingBySession.config_json, rootId),
      now,
      existingBySession.id,
    )
    return
  }
  db.run(
    `INSERT INTO channel_bindings (
       id, channel, external_id, thread_id, kind, project_id, session_id,
       enabled, config_json, created_at, updated_at
     ) VALUES (?, ?, ?, ?, 'group', ?, ?, 1, ?, ?, ?)`,
    randomUUID(),
    row.channel,
    row.externalChatId,
    threadId,
    projectId,
    row.sessionId,
    mergeBindingConfigJson(null, rootId),
    now,
    now,
  )
}
