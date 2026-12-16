import { randomUUID } from 'node:crypto'
import type { VelaDatabase } from '../db/index.ts'
import { sanitizeBlobFilename } from '../runtime/blob-files.ts'
import { enqueueInboxEvent } from '../runtime/inbox.ts'
import type { BlobStore } from '../runtime/index.ts'
import type {
  SteeringAttachment,
  SteeringInput,
} from '../runtime/steer-input.ts'
import type { ModelMessage } from './messages.ts'
import type { DriverSharedState } from './runtime-dispose.ts'
import { messageText } from './session/message-queue.ts'

// A step can consume its inbox item before the first write finishes. Reserve
// the same IDs for the inbox, transcript and BlobStore before admitting it.
function reserveImages(images: readonly { mimeType: string }[]) {
  return images.map<SteeringAttachment>((img, i) => {
    const mimeType = img.mimeType || 'image/png'
    const ext = mimeType.split('/')[1] || 'png'
    return {
      kind: 'image',
      blobId: randomUUID(),
      name: sanitizeBlobFilename(`steer-image-${i + 1}.${ext}`),
      mimeType,
      inlineOnly: true,
    }
  })
}

async function storeSteeringImageAttachments(
  blobs: BlobStore,
  sessionId: string,
  projectId: string | null,
  images: readonly { data: string; mimeType: string }[],
  attachments = reserveImages(images),
): Promise<SteeringAttachment[]> {
  for (const [i, att] of attachments.entries()) {
    await blobs.storeInbound({
      id: att.blobId,
      sessionId,
      ...(projectId ? { projectId } : {}),
      filename: att.name,
      mimeType: att.mimeType,
      bytes: Buffer.from(images[i]!.data, 'base64'),
    })
  }
  return attachments
}

/**
 * Persists a `VelaDriver.steer()` input synchronously to `inbox_events` (`wake = 0`)
 * before pushing into `state.activeSteering`, keeping current-step timing while
 * ensuring acknowledged steers survive daemon crashes.
 */
export function enqueueDurableSteer(
  params: SteeringInput & { state: DriverSharedState },
): boolean | Promise<boolean> {
  const { state, sessionId, text, images, clientMessageId } = params
  const {
    db,
    options: { blobs },
  } = state
  const list = state.activeSteering.get(sessionId)
  if (!list) return false
  const activeRun = state.activeSteeringRun.get(sessionId)
  const msg = buildSteeringMessage(text, images)
  const pending =
    !params.attachments && images?.length ? reserveImages(images) : undefined
  const attachments = params.attachments ?? pending
  const storedText =
    text.trim().length > 0
      ? text
      : images && images.length > 0
        ? '[Image attachment]'
        : text
  const basePayload: Record<string, unknown> = {
    type: 'user',
    text: storedText,
    steer: true,
    ...(attachments && { attachments }),
    ...(clientMessageId && { clientMessageId }),
    ...(activeRun ? { steerRunId: activeRun.runId } : {}),
  }
  const enqueued = enqueueInboxEvent(db, {
    sessionId,
    projectId: activeRun?.projectId ?? null,
    source: 'user',
    wake: false,
    passive: false,
    payload: pending ? { ...basePayload, imagesPending: true } : basePayload,
  })
  state.activeSteeringInboxIds.set(msg, enqueued.event.id)
  list.push(msg)
  if (!pending) return true

  const attachPromise = (async (): Promise<boolean> => {
    if (state.disposed) return false
    try {
      await storeSteeringImageAttachments(
        blobs,
        sessionId,
        activeRun?.projectId ?? null,
        images!,
        pending,
      )
      if (state.disposed) return false
      db.run(
        `UPDATE inbox_events
         SET payload_json = json_remove(payload_json, '$.imagesPending')
         WHERE id = ? AND status IN ('pending','done')`,
        enqueued.event.id,
      )
      return true
    } catch (error) {
      const current = db.get<{ status: string; run_id: string | null }>(
        'SELECT status, run_id FROM inbox_events WHERE id = ?',
        enqueued.event.id,
      )
      if (current?.status === 'done' && current.run_id !== null) {
        return true
      }
      if (!state.disposed) {
        const now = new Date().toISOString()
        db.run(
          `UPDATE inbox_events
           SET status = 'dropped', processed_at = COALESCE(processed_at, ?)
           WHERE id = ? AND status = 'pending'`,
          now,
          enqueued.event.id,
        )
        const idx = list.indexOf(msg)
        if (idx !== -1) list.splice(idx, 1)
        state.activeSteeringInboxIds.delete(msg)
      }
      throw error
    }
  })()

  let set = state.pendingSteerAttaches.get(sessionId)
  if (!set) {
    set = new Set()
    state.pendingSteerAttaches.set(sessionId, set)
  }
  const tracked = attachPromise.then(
    () => undefined,
    () => undefined,
  )
  set.add(tracked)
  void tracked.finally(() => {
    set.delete(tracked)
    if (set.size === 0 && state.pendingSteerAttaches.get(sessionId) === set) {
      state.pendingSteerAttaches.delete(sessionId)
    }
  })
  return attachPromise
}

export function buildSteeringMessage(
  text: string,
  images?: Array<{ data: string; mimeType: string }>,
): ModelMessage {
  if (images && images.length > 0) {
    const parts: Array<
      | { type: 'text'; text: string }
      | { type: 'image'; data: string; mimeType: string }
    > = []
    if (text) parts.push({ type: 'text', text })
    for (const img of images) {
      parts.push({ type: 'image', data: img.data, mimeType: img.mimeType })
    }
    return { role: 'user', content: parts }
  }
  return { role: 'user', content: text }
}

/**
 * Drains active steering messages for `sessionId`, skipping any inbox-backed
 * entries whose `inbox_events` row is no longer pending. Completion (`status = 'done'`)
 * is deferred to `commitSteeredInboxInTx` so it commits atomically with transcript append.
 */
export function takeSessionSteering(params: {
  db: VelaDatabase
  sessionId: string
  activeSteering: Map<string, ModelMessage[]>
  activeSteeringInboxIds: WeakMap<ModelMessage, string>
  pendingCommitSteering?: ModelMessage[]
}): ModelMessage[] {
  const {
    db,
    sessionId,
    activeSteering,
    activeSteeringInboxIds,
    pendingCommitSteering,
  } = params
  const list = activeSteering.get(sessionId) ?? []
  activeSteering.set(sessionId, [])
  if (list.length === 0) return []
  const accepted: ModelMessage[] = []
  for (const msg of list) {
    const inboxEventId = activeSteeringInboxIds.get(msg)
    if (!inboxEventId) {
      accepted.push(msg)
      pendingCommitSteering?.push(msg)
      continue
    }
    const row = db.get<{ status: string }>(
      `SELECT status FROM inbox_events WHERE id = ?`,
      inboxEventId,
    )
    if (row?.status === 'pending') {
      accepted.push(msg)
      pendingCommitSteering?.push(msg)
    } else {
      activeSteeringInboxIds.delete(msg)
    }
  }
  return accepted
}

function appendUniqueId(
  details: Record<string, unknown>,
  key: 'clientMessageIds' | 'externalMessageIds',
  id: string | undefined,
): boolean {
  if (!id) return false
  const existing = Array.isArray(details[key])
    ? (details[key] as unknown[]).filter(
        (item): item is string => typeof item === 'string' && item.length > 0,
      )
    : []
  if (existing.includes(id)) return false
  details[key] = [...existing, id]
  return true
}

function attachSteeredDetailsInTx(
  db: VelaDatabase,
  sessionId: string,
  messageId: string,
  payloadJson: string,
  message: ModelMessage,
): void {
  let payload: Record<string, unknown>
  try {
    const parsed = JSON.parse(payloadJson) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    payload = parsed as Record<string, unknown>
  } catch {
    return
  }
  const clientMessageId =
    typeof payload.clientMessageId === 'string' &&
    payload.clientMessageId.length >= 1 &&
    payload.clientMessageId.length <= 200
      ? payload.clientMessageId
      : undefined
  const externalMessageId =
    typeof payload.externalMessageId === 'string' && payload.externalMessageId
      ? payload.externalMessageId
      : typeof payload.messageId === 'string' && payload.messageId
        ? payload.messageId
        : undefined
  // Channel admission builds one image part per inline attachment, in order,
  // and may have inferred the MIME from the bytes of an untyped file.
  const parts = Array.isArray(message.content)
    ? message.content.filter((part) => part.type === 'image')
    : []
  const attachments = payload.attachments
  const originals =
    parts.length &&
    Array.isArray(attachments) &&
    attachments.length === parts.length &&
    attachments.every(
      (att) => typeof att?.blobId === 'string' && typeof att.name === 'string',
    )
      ? parts.map(({ mimeType }, i) => ({
          blobId: attachments[i].blobId,
          name: sanitizeBlobFilename(attachments[i].name),
          mimeType,
        }))
      : undefined
  if (!clientMessageId && !externalMessageId && !originals) return

  const msgRow = db.get<{ details_json: string | null }>(
    'SELECT details_json FROM vela_messages WHERE session_id = ? AND id = ?',
    sessionId,
    messageId,
  )
  if (!msgRow) return
  let details: Record<string, unknown> = {}
  if (msgRow.details_json) {
    try {
      const parsed = JSON.parse(msgRow.details_json) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return
      }
      details = { ...(parsed as Record<string, unknown>) }
    } catch {
      return
    }
  }
  const changedClient = appendUniqueId(
    details,
    'clientMessageIds',
    clientMessageId,
  )
  const changedExternal = appendUniqueId(
    details,
    'externalMessageIds',
    externalMessageId,
  )
  if (originals) details.attachments = originals
  if (changedClient || changedExternal || originals) {
    db.run(
      'UPDATE vela_messages SET details_json = ? WHERE session_id = ? AND id = ?',
      JSON.stringify(details),
      sessionId,
      messageId,
    )
  }
}

/** Atomically transitions an inbox-backed steering message to `done` inside the transcript append transaction. */
export function commitSteeredInboxInTx(params: {
  db: VelaDatabase
  message: ModelMessage
  messageId?: string
  runId: string
  activeSteeringInboxIds: WeakMap<ModelMessage, string>
  pendingCommitSteering?: ModelMessage[]
}): void {
  const {
    db,
    message,
    messageId,
    runId,
    activeSteeringInboxIds,
    pendingCommitSteering,
  } = params
  if (pendingCommitSteering) {
    const idx = pendingCommitSteering.indexOf(message)
    if (idx !== -1) pendingCommitSteering.splice(idx, 1)
  }
  const inboxEventId = activeSteeringInboxIds.get(message)
  if (!inboxEventId) return
  activeSteeringInboxIds.delete(message)
  const now = new Date().toISOString()
  const res = db.run(
    `UPDATE inbox_events
     SET status = 'done', run_id = ?, processed_at = COALESCE(processed_at, ?)
     WHERE id = ? AND status = 'pending'`,
    runId,
    now,
    inboxEventId,
  )
  if (res.changes === 0) {
    throw new Error(`Steering inbox event ${inboxEventId} is no longer pending`)
  }
  if (messageId) {
    const row = db.get<{ session_id: string | null; payload_json: string }>(
      'SELECT session_id, payload_json FROM inbox_events WHERE id = ?',
      inboxEventId,
    )
    if (row?.session_id)
      attachSteeredDetailsInTx(
        db,
        row.session_id,
        messageId,
        row.payload_json,
        message,
      )
  }
}

/**
 * Preserves unconsumed steering inputs when a turn exits: inbox-backed events
 * remain intact in `inbox_events`, while standalone steer inputs are re-enqueued
 * (including any inline image attachments).
 */
export async function flushSessionSteering(params: {
  db: VelaDatabase
  blobs?: BlobStore
  sessionId: string
  projectId: string | null
  activeSteering: Map<string, ModelMessage[]>
  activeSteeringInboxIds: WeakMap<ModelMessage, string>
  pendingSteerAttaches?: Map<string, Set<Promise<void>>>
  deferredSteering: ModelMessage[]
  pendingCommitSteering?: ModelMessage[]
  wake: boolean
  shouldWakeSession: boolean
  wakeSession?: (sessionId: string) => void
}): Promise<void> {
  const {
    db,
    blobs,
    sessionId,
    projectId,
    activeSteering,
    activeSteeringInboxIds,
    pendingSteerAttaches,
    deferredSteering,
    pendingCommitSteering,
    wake,
    shouldWakeSession,
    wakeSession,
  } = params
  // Close live steer admission before waiting on in-flight image blob writes so
  // concurrent steer() calls cannot enter a queue that is already being drained.
  const live = activeSteering.get(sessionId)
  activeSteering.delete(sessionId)
  while (true) {
    const pendingAttaches = pendingSteerAttaches?.get(sessionId)
    if (!pendingAttaches || pendingAttaches.size === 0) break
    await Promise.allSettled([...pendingAttaches])
  }
  const allUnconsumed = [
    ...deferredSteering.splice(0),
    ...(pendingCommitSteering?.splice(0) ?? []),
    ...(live ?? []),
  ]
  const standalone: ModelMessage[] = []
  let hasPreservedInbox = false
  for (const msg of allUnconsumed) {
    const inboxEventId = activeSteeringInboxIds.get(msg)
    if (inboxEventId) {
      activeSteeringInboxIds.delete(msg)
      const pending = db.get<{ wake: number; payload_json: string }>(
        `SELECT wake, payload_json FROM inbox_events WHERE id = ? AND status = 'pending'`,
        inboxEventId,
      )
      if (!pending) continue
      let payload: Record<string, unknown> | undefined
      try {
        payload = JSON.parse(pending.payload_json) as Record<string, unknown>
      } catch {
        payload = undefined
      }
      if (payload?.steer === true) {
        if (payload.imagesPending === true) {
          db.run(
            `UPDATE inbox_events
             SET status = 'dropped', processed_at = COALESCE(processed_at, ?)
             WHERE id = ? AND status = 'pending'`,
            new Date().toISOString(),
            inboxEventId,
          )
          continue
        }
        if (wake) {
          if (pending.wake === 0) {
            db.run(
              `UPDATE inbox_events SET wake = 1 WHERE id = ? AND status = 'pending'`,
              inboxEventId,
            )
          }
          hasPreservedInbox = true
        } else {
          db.run(
            `UPDATE inbox_events SET payload_json = ? WHERE id = ? AND status = 'pending'`,
            JSON.stringify({ ...payload, stopped: true }),
            inboxEventId,
          )
        }
        continue
      }
      if (pending.wake === 1) {
        hasPreservedInbox = true
      }
      continue
    }
    standalone.push(msg)
  }
  const residual = await flushUnconsumedSteering({
    db,
    blobs,
    sessionId,
    projectId,
    unconsumed: standalone,
    wake,
    shouldWakeSession,
    wakeSession,
  })
  if (residual.remaining.length > 0) {
    deferredSteering.push(...residual.remaining)
    throw residual.error
  }
  if (
    standalone.length === 0 &&
    hasPreservedInbox &&
    wake &&
    shouldWakeSession
  ) {
    wakeSession?.(sessionId)
  }
}

/** Re-enqueues unconsumed in-memory `steer()` inputs into durable `inbox_events` when a turn exits before consuming them. */
async function flushUnconsumedSteering(options: {
  db: VelaDatabase
  blobs?: BlobStore
  sessionId: string
  projectId: string | null
  unconsumed: readonly ModelMessage[]
  wake: boolean
  shouldWakeSession: boolean
  wakeSession?: (sessionId: string) => void
}): Promise<{ remaining: ModelMessage[]; error?: unknown }> {
  if (options.unconsumed.length === 0) return { remaining: [] }
  let insertedAny = false
  for (let idx = 0; idx < options.unconsumed.length; idx++) {
    const msg = options.unconsumed[idx]!
    try {
      const rawText = messageText(msg).trim()
      const imageParts = Array.isArray(msg.content)
        ? msg.content.filter(
            (part): part is { type: 'image'; data: string; mimeType: string } =>
              part.type === 'image' && typeof part.data === 'string',
          )
        : []
      const attachments =
        options.blobs && imageParts.length > 0
          ? await storeSteeringImageAttachments(
              options.blobs,
              options.sessionId,
              options.projectId,
              imageParts,
            )
          : []
      const text =
        rawText || (imageParts.length > 0 ? '[Image attachment]' : '')
      if (!text) continue
      const res = enqueueInboxEvent(options.db, {
        sessionId: options.sessionId,
        projectId: options.projectId,
        source: 'user',
        wake: options.wake,
        passive: false,
        payload: {
          type: 'user',
          text,
          ...(attachments.length > 0 ? { attachments } : {}),
        },
      })
      if (res.inserted) insertedAny = true
    } catch (error) {
      if (insertedAny && options.wake && options.shouldWakeSession) {
        options.wakeSession?.(options.sessionId)
      }
      return { remaining: options.unconsumed.slice(idx), error }
    }
  }
  if (insertedAny && options.wake && options.shouldWakeSession) {
    options.wakeSession?.(options.sessionId)
  }
  return { remaining: [] }
}
