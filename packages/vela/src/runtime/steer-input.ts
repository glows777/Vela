import { createHash } from 'node:crypto'
import type { BlobStore } from './blobs.ts'
import { validateClientMessageId } from './control-inbox.ts'
import type { AgentDriver } from './driver.ts'

export type SteeringImage = { data: string; mimeType: string; blobId?: string }
export type SteeringAttachment = {
  kind: 'image'
  blobId: string
  name: string
  mimeType: string
  inlineOnly: true
}
export type SteeringInput = {
  sessionId: string
  text: string
  images?: SteeringImage[]
  attachments?: SteeringAttachment[]
  clientMessageId?: string
}

// The public AgentDriver interface stays byte-only. Only the built-in driver
// accepts prevalidated references and client correlation on this path.
export const builtInSteers = new WeakMap<
  AgentDriver,
  (input: SteeringInput) => boolean | Promise<boolean>
>()

export function resolveSteerInput(
  blobs: BlobStore,
  sessionId: string,
  images: SteeringImage[] | undefined,
  clientMessageId?: string,
) {
  validateClientMessageId(clientMessageId)
  if (!images?.some((image) => image.blobId !== undefined)) return
  return images.map<SteeringAttachment>(({ blobId, mimeType, data }) => {
    if (typeof blobId !== 'string' || !blobId)
      throw Error(
        'Provide a blobId for every steer image or omit all references',
      )
    const blob = blobs.get(blobId)
    if (
      blob?.direction !== 'inbound' ||
      blob.sessionId !== sessionId ||
      blob.messageId !== null ||
      blob.mimeType !== mimeType ||
      !mimeType?.startsWith('image/') ||
      typeof data !== 'string'
    )
      throw Error(
        'Expected an inbound image for this session with the supplied MIME type',
      )
    const bytes = Buffer.from(data, 'base64')
    if (
      bytes.toString('base64') !== data ||
      createHash('sha256').update(bytes).digest('hex') !== blob.sha256
    )
      throw Error('Steer image bytes do not match the stored image')
    return {
      kind: 'image',
      blobId,
      name: blob.filename,
      mimeType,
      inlineOnly: true,
    }
  })
}
