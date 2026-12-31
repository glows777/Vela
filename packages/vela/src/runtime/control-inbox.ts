import type { VelaDatabase } from '../db/index.ts'
import { resolveWaitForInputOnUserReplyInTx } from './approvals.ts'
import type { SessionStoreControl } from './domain.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import { enqueueInboxEvent, type InboxEventRecord } from './inbox.ts'

export function extractInboxText(payloadJson: string): string | undefined {
  try {
    const parsed = JSON.parse(payloadJson) as {
      text?: unknown
      imagesPending?: unknown
    }
    if (parsed.imagesPending === true) return undefined
    if (typeof parsed.text === 'string' && parsed.text.trim().length > 0) {
      return parsed.text
    }
  } catch {
    return undefined
  }
  return undefined
}

/**
 * Lists non-empty pending user inbox entries (`id` + `text`) for a session in FIFO order.
 */
export function listPendingUserInboxEntries(
  db: VelaDatabase,
  sessionId: string,
): Array<{ id: string; text: string }> {
  const rows = db.all<{ id: string; payload_json: string }>(
    `SELECT id, payload_json
     FROM inbox_events
     WHERE session_id = ? AND source = 'user' AND status = 'pending'
     ORDER BY created_at ASC, rowid ASC`,
    sessionId,
  )
  const entries: Array<{ id: string; text: string }> = []
  for (const row of rows) {
    const text = extractInboxText(row.payload_json)
    if (text !== undefined) entries.push({ id: row.id, text })
  }
  return entries
}

/**
 * Deletes and returns all pending user inbox message texts for a session.
 */
export function clearPendingUserInbox(
  db: VelaDatabase,
  sessionId: string,
): string[] {
  return db.transaction(() => {
    const texts = listPendingUserInboxEntries(db, sessionId).map((e) => e.text)
    db.run(
      `DELETE FROM inbox_events
       WHERE session_id = ? AND source = 'user' AND status = 'pending'`,
      sessionId,
    )
    return texts
  })
}

export interface SubmitRuntimePromptInput {
  sessionId: string
  text: string
  /** Client correlation token persisted on the committed user message; not an idempotency key. */
  clientMessageId?: string
  dedupeKey?: string
  source?: 'user' | 'handoff' | 'session'
  wake?: boolean
  passive?: boolean
  attachments?: Array<{
    blobId: string
    name: string
    mimeType?: string
    inlineOnly?: boolean
  }>
  /** Name a new standalone conversation and suggest a title after its first reply. */
  autoTitle?: boolean
  metadata?: Record<string, unknown>
}

export function validateClientMessageId(id: unknown) {
  if (
    id !== undefined &&
    (typeof id !== 'string' || id.length < 1 || id.length > 200)
  )
    throw new Error('clientMessageId must be a string from 1 to 200 characters')
}

function validatePromptAttachmentsInTx(
  db: VelaDatabase,
  sessionId: string,
  attachments: SubmitRuntimePromptInput['attachments'],
): void {
  if (!attachments?.length) return
  for (const att of attachments) {
    if (typeof att.blobId !== 'string' || !att.blobId) {
      throw new Error('Attachment requires a non-empty blobId')
    }
    const blob = db.get<{ id: string; session_id: string | null }>(
      'SELECT id, session_id FROM blobs WHERE id = ?',
      att.blobId,
    )
    if (!blob) {
      throw new Error(`Blob ${att.blobId} not found`)
    }
    if (blob.session_id !== null && blob.session_id !== sessionId) {
      throw new Error(
        `Blob ${blob.id} belongs to session ${blob.session_id}, not ${sessionId}`,
      )
    }
    if (blob.session_id === null) {
      throw new Error(`Blob ${blob.id} is not bound to session ${sessionId}`)
    }
  }
}

export function submitPromptInRuntime(params: {
  disposed: boolean
  db: VelaDatabase
  sessions: SessionStoreControl
  eventBus: RuntimeEventBus
  scheduleSession: (sessionId: string) => void
  isRestartingSession?: (sessionId: string) => boolean
  input: SubmitRuntimePromptInput
}): { event: InboxEventRecord; inserted: boolean } {
  const {
    disposed,
    db,
    sessions,
    eventBus,
    scheduleSession,
    isRestartingSession,
    input,
  } = params
  if (disposed) throw new Error('Runtime has been disposed')
  validateClientMessageId(input.clientMessageId)
  const session = sessions.get(input.sessionId)
  if (!session) throw new Error(`Session ${input.sessionId} not found`)
  const passive = input.passive === true
  const wake = input.wake ?? !passive
  const source = input.source ?? 'user'
  const result = db.transaction(() => {
    validatePromptAttachmentsInTx(db, input.sessionId, input.attachments)
    const title =
      input.autoTitle === true &&
      db.path !== ':memory:' &&
      source === 'user' &&
      wake &&
      !passive &&
      session.projectId === null &&
      !session.parentSessionId &&
      (session.kind === 'chat' || session.kind === 'work') &&
      !session.externalSessionId &&
      !session.name?.trim() &&
      !session.leafMessageId &&
      !db.get(
        'SELECT 1 FROM channel_bindings WHERE session_id=? LIMIT 1',
        session.id,
      ) &&
      !db.get(
        'SELECT 1 FROM vela_messages WHERE session_id=? LIMIT 1',
        session.id,
      )
        ? Array.from(
            (
              input.text.trim() ||
              input.attachments?.[0]?.name ||
              'Attachment session'
            ).replace(/\s+/g, ' '),
          )
            .slice(0, 60)
            .join('')
        : undefined
    const enqueued = enqueueInboxEvent(db, {
      sessionId: input.sessionId,
      projectId: session.projectId,
      source,
      dedupeKey: input.dedupeKey ?? null,
      wake,
      passive,
      payload: {
        type: source,
        ...(title && { initialTitle: title }),
        text: input.text,
        ...(input.clientMessageId
          ? { clientMessageId: input.clientMessageId }
          : {}),
        ...(input.attachments?.length
          ? { attachments: input.attachments }
          : {}),
        ...(input.metadata ? { metadata: input.metadata } : {}),
      },
    })
    if (enqueued.inserted && title) {
      db.run('UPDATE sessions SET name=? WHERE id=?', title, session.id)
      eventBus.append({
        sessionId: session.id,
        projectId: null,
        payload: {
          type: 'thread_updated',
          threadSessionId: session.id,
          reason: 'renamed',
          name: title,
        },
      })
    }
    if (
      enqueued.inserted &&
      wake &&
      !passive &&
      source === 'user' &&
      !(isRestartingSession?.(input.sessionId) ?? false)
    ) {
      resolveWaitForInputOnUserReplyInTx(db, eventBus, {
        sessionId: input.sessionId,
        replyText: input.text,
        inboxEventId: enqueued.event.id,
        rejectPermissionReply: true,
      })
    }
    return enqueued
  })
  if (result.inserted && result.event.wake) {
    db.afterCommit(() => scheduleSession(input.sessionId))
  }
  return result
}
