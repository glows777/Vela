import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import type { VelaRuntime } from '@glows777/vela'
import type { UserImageRequest } from '../shared/bridge.ts'
import { historyOwner } from './message-search.ts'
import { MAX_ATTACHMENT_BYTES } from './runtime-attachments.ts'
import { userMedia, withUserMessage } from './user-image-slots.ts'

type AuthorizedImageResolver = (
  identity: string,
  load: () => Promise<string | undefined>,
) => Promise<string | undefined>

export async function readUserImage(
  rt: VelaRuntime,
  { sessionId, messageId, index }: UserImageRequest,
  pinned: readonly string[],
  resolve?: AuthorizedImageResolver,
) {
  if (
    typeof sessionId !== 'string' ||
    !sessionId ||
    typeof messageId !== 'string' ||
    !messageId ||
    !Number.isSafeInteger(index) ||
    index < 0
  )
    return
  const [record, owner] = await Promise.all([
    rt.sessions.get(sessionId),
    historyOwner(rt, pinned),
  ])
  if (!record || !(await owner(record))) return
  return withUserMessage(rt, sessionId, messageId, async (row, current) => {
    const slot = userMedia(row).slots[index]
    if (
      !slot ||
      typeof slot.mimeType !== 'string' ||
      !/^image\/[a-z0-9.+-]+$/i.test(slot.mimeType)
    )
      return
    const { blobId, mimeType } = slot
    if (slot.image.source === 'original') {
      if (typeof blobId !== 'string' || !blobId) return
      const blob = await rt.blobs.get(blobId)
      if (
        !current() ||
        blob?.id !== blobId ||
        blob.sessionId !== sessionId ||
        blob.direction !== 'inbound' ||
        (blob.messageId !== null && blob.messageId !== messageId) ||
        (blob.mimeType !== null &&
          blob.mimeType.toLowerCase() !== mimeType.toLowerCase()) ||
        blob.sizeBytes > MAX_ATTACHMENT_BYTES
      )
        return
      const load = async () => {
        const bytes = Buffer.from(await rt.blobs.read(blobId))
        if (
          !current() ||
          !bytes.length ||
          bytes.length > MAX_ATTACHMENT_BYTES ||
          bytes.length !== blob.sizeBytes ||
          createHash('sha256').update(bytes).digest('hex') !== blob.sha256
        )
          return
        return `data:${mimeType};base64,${bytes.toString('base64')}`
      }
      if (!resolve) return load()
      const identity = JSON.stringify([
        'user-blob',
        sessionId,
        messageId,
        index,
        blobId,
        blob.sha256,
        blob.sizeBytes,
        mimeType.toLowerCase(),
      ])
      return resolve(identity, load)
    }
    if (
      typeof slot.data !== 'string' ||
      slot.data.length > 4 * Math.ceil(MAX_ATTACHMENT_BYTES / 3)
    )
      return
    const raw = slot.data
    const load = async () => {
      const bytes = Buffer.from(raw, 'base64')
      if (
        !bytes.length ||
        bytes.length > MAX_ATTACHMENT_BYTES ||
        bytes.toString('base64') !== raw
      )
        return
      return `data:${mimeType};base64,${bytes.toString('base64')}`
    }
    if (!resolve) return load()
    const sha = createHash('sha256').update(raw).digest('hex')
    const identity = JSON.stringify([
      'user-inline',
      sessionId,
      messageId,
      index,
      sha,
      mimeType.toLowerCase(),
    ])
    return resolve(identity, load)
  })
}
