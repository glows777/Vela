import type { VelaDatabase } from '../db/index.ts'
import type { BlobStore } from './blobs.ts'
import type {
  ChannelHostSubmitAttachment,
  ChannelHostSubmitAttachmentUpload,
} from './channels.ts'

/**
 * Authorizes every attachment of a host submission against its destination, then returns bytes.
 *
 * Validation covers the whole list before anything is claimed or read, so a rejected attachment
 * leaves every blob's ownership unchanged and the adapter can answer `not-sent` without posting.
 * Unbound blobs are claimed for a known destination; without one (a new topic), only unbound blobs
 * are accepted and the ingest transaction claims them for the session it creates.
 */
export async function resolveHostSubmitAttachmentsInRuntime(params: {
  db: VelaDatabase
  blobs: BlobStore
  attachments: readonly ChannelHostSubmitAttachment[]
  sessionId?: string
  signal?: AbortSignal
}): Promise<ChannelHostSubmitAttachmentUpload[]> {
  const { db, blobs, attachments, sessionId, signal } = params
  if (sessionId) {
    const session = db.get<{ id: string }>(
      'SELECT id FROM sessions WHERE id = ?',
      sessionId,
    )
    if (!session) throw new Error(`Session ${sessionId} not found`)
  }
  const resolved = attachments.map((attachment) => {
    if (!attachment.name || !attachment.blobId) {
      throw new Error('Host submit attachments require a name and blobId')
    }
    const blob = blobs.get(attachment.blobId)
    if (!blob) {
      throw new Error(
        `Attachment "${attachment.name}" references unknown blob ${attachment.blobId}`,
      )
    }
    if (blob.sessionId !== null && blob.sessionId !== sessionId) {
      throw new Error(
        sessionId
          ? `Attachment "${attachment.name}" belongs to session ${blob.sessionId}, not ${sessionId}`
          : `Attachment "${attachment.name}" is already bound to session ${blob.sessionId}; a new topic accepts only unbound attachments`,
      )
    }
    return { attachment, blobId: blob.id }
  })

  if (sessionId) {
    db.transaction(() => {
      for (const item of resolved) {
        const claimed = db.run(
          'UPDATE blobs SET session_id = ? WHERE id = ? AND session_id IS NULL',
          sessionId,
          item.blobId,
        )
        if (claimed.changes !== 0) continue
        const owner = db.get<{ session_id: string | null }>(
          'SELECT session_id FROM blobs WHERE id = ?',
          item.blobId,
        )
        if (owner?.session_id !== sessionId) {
          throw new Error(
            `Attachment "${item.attachment.name}" was claimed by another session during submission`,
          )
        }
      }
    })
  }

  const uploads: ChannelHostSubmitAttachmentUpload[] = []
  for (const item of resolved) {
    const bytes = await blobs.readHostAttachmentBytes(
      item.blobId,
      sessionId,
      signal,
    )
    const mimeType =
      item.attachment.mimeType ?? blobs.get(item.blobId)?.mimeType
    uploads.push({
      name: item.attachment.name,
      ...(mimeType ? { mimeType } : {}),
      bytes,
    })
  }
  return uploads
}
