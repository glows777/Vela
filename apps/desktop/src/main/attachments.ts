import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { constants, open, realpath, stat } from 'node:fs/promises'
import { basename } from 'node:path'
import {
  attachmentMimeType,
  isImageMimeType,
  MAX_ATTACHMENT_BYTES,
} from '../shared/attachment-mime.ts'
import type { ComposerAttachment } from '../shared/bridge.ts'

export { MAX_ATTACHMENT_BYTES }
export const MAX_ATTACHMENTS_PER_MESSAGE = 20
export const MAX_TOTAL_ATTACHMENT_BYTES = 50 * 1024 * 1024

type InspectedPickedFile = {
  attachment: ComposerAttachment
  canonicalPath: string
}

async function inspectPickedEntries(
  paths: readonly string[],
): Promise<InspectedPickedFile[]> {
  const out: InspectedPickedFile[] = []
  for (const filePath of paths) {
    if (!filePath) continue
    const name = basename(filePath)
    const canonicalPath = await realpath(filePath)
    const info = await stat(canonicalPath)
    if (!info.isFile()) {
      throw new Error(`"${name}" is not a regular file`)
    }
    if (info.size > MAX_ATTACHMENT_BYTES) {
      throw new Error(`"${name}" exceeds the 20 MiB attachment limit`)
    }
    const mimeType = attachmentMimeType(name)
    out.push({
      canonicalPath,
      attachment: {
        id: randomUUID(),
        name,
        ...(mimeType ? { mimeType } : {}),
        size: info.size,
        isImage: isImageMimeType(mimeType),
        path: filePath,
      },
    })
  }
  return out
}

/** Opens a canonical path without following symlinks and reads strictly at most `maxBytes` bytes. */
export async function readBoundedRegularFile(
  canonicalPath: string,
  maxBytes: number,
  label: string,
  sizeError = `${label} exceeds the 20 MiB attachment limit`,
): Promise<Buffer> {
  const flags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0)
  const handle = await open(canonicalPath, flags)
  try {
    const info = await handle.stat()
    if (!info.isFile()) {
      throw new Error(`${label} is not a regular file`)
    }
    if (info.size > maxBytes) {
      throw new Error(sizeError)
    }
    const chunks: Buffer[] = []
    let total = 0
    const chunkSize = Math.min(1024 * 1024, Math.max(1024, maxBytes + 1))
    while (true) {
      const remaining = maxBytes + 1 - total
      if (remaining <= 0) throw new Error(sizeError)
      const buf = Buffer.allocUnsafe(Math.min(chunkSize, remaining))
      const { bytesRead } = await handle.read(buf, 0, buf.length, null)
      if (bytesRead === 0) break
      total += bytesRead
      if (total > maxBytes) throw new Error(sizeError)
      chunks.push(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead))
    }
    return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total)
  } finally {
    await handle.close()
  }
}

/** Called only with paths returned by the native picker. Freezes image previews as inline base64. */
export async function pickAttachments(
  paths: readonly string[],
): Promise<ComposerAttachment[]> {
  const entries = await inspectPickedEntries(paths)
  for (const { attachment, canonicalPath } of entries) {
    if (!attachment.isImage) continue
    const bytes = await readBoundedRegularFile(
      canonicalPath,
      MAX_ATTACHMENT_BYTES,
      `"${attachment.name}"`,
    )
    attachment.size = bytes.length
    attachment.dataBase64 = bytes.toString('base64')
  }
  return entries.map((entry) => entry.attachment)
}
