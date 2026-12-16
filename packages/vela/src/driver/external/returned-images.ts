import { Buffer } from 'node:buffer'
import { MAX_BLOB_BYTES } from '../../runtime/blob-files.ts'
import type { BlobStore } from '../../runtime/blobs.ts'
import type { DriverTurnRequest } from '../../runtime/driver.ts'
import { imageMetadata } from '../../shared/images/metadata.ts'

export async function retainReturnedImage(
  blobs: BlobStore,
  run: DriverTurnRequest,
  { data, fileId }: { data?: string; fileId?: string },
) {
  const reference = {
    type: 'image-ref',
    ...(fileId && fileId.length <= 2048 ? { fileId } : {}),
  }
  const encoded = data?.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '')
  if (!encoded || encoded.length > 4 * Math.ceil(MAX_BLOB_BYTES / 3))
    return reference
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.length > MAX_BLOB_BYTES || bytes.toString('base64') !== encoded)
    return reference
  const image = imageMetadata(bytes)
  if (!image || image.width * image.height > 32_000_000) return reference
  const { mimeType, width, height, orientation } = image
  const filename = `Generated image.${mimeType.slice('image/'.length)}`
  try {
    const blob = await blobs.storeOutboundBytes({
      messageId: null,
      sessionId: run.sessionId,
      projectId: run.projectId,
      filename,
      mimeType,
      bytes,
      signal: run.abortSignal,
    })
    return {
      ...reference,
      blobId: blob.id,
      name: filename,
      mimeType,
      width: orientation >= 5 ? height : width,
      height: orientation >= 5 ? width : height,
    }
  } catch (cause) {
    if (!run.abortSignal.aborted) {
      run.onEvent({
        type: 'notify',
        runId: run.runId,
        level: 'warning',
        message: `Could not retain generated image: ${cause instanceof Error ? cause.message : String(cause)}`,
      })
    }
    return reference
  }
}
