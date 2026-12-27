import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { constants, open, realpath, stat } from 'node:fs/promises'
import { basename } from 'node:path'
import type { VelaRuntime } from '@glows777/vela'
import {
  attachmentMimeType,
  isImageMimeType,
  MAX_ATTACHMENT_BYTES,
} from '../shared/attachment-mime.ts'
import type { ComposerAttachment } from '../shared/bridge.ts'

export { MAX_ATTACHMENT_BYTES }
export const MAX_ATTACHMENTS_PER_MESSAGE = 20
export const MAX_TOTAL_ATTACHMENT_BYTES = 50 * 1024 * 1024
const MAX_ATTACHMENT_BASE64_LENGTH = 4 * Math.ceil(MAX_ATTACHMENT_BYTES / 3)
const MAX_APPROVED_ATTACHMENT_PATHS = 256

const approvedAttachmentPaths = new Map<string, number>()

function registerApprovedAttachmentPath(canonicalPath: string): void {
  const count = approvedAttachmentPaths.get(canonicalPath) ?? 0
  if (count > 0) {
    approvedAttachmentPaths.delete(canonicalPath)
    approvedAttachmentPaths.set(canonicalPath, count + 1)
    return
  }
  while (approvedAttachmentPaths.size >= MAX_APPROVED_ATTACHMENT_PATHS) {
    const oldest = approvedAttachmentPaths.keys().next().value
    if (oldest === undefined) break
    approvedAttachmentPaths.delete(oldest)
  }
  approvedAttachmentPaths.set(canonicalPath, 1)
}

/** Clears every native-picker-approved attachment path (called on host disposal). */
export function clearApprovedAttachmentPaths(): void {
  approvedAttachmentPaths.clear()
}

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

/** Validates picked host file paths asynchronously and builds serializable attachment metadata. */
export async function inspectPickedFilePaths(
  paths: readonly string[],
): Promise<ComposerAttachment[]> {
  return (await inspectPickedEntries(paths)).map((entry) => entry.attachment)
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

/** Called only with paths returned by the native picker. Freezes image previews and registers canonical paths for non-images. */
export async function pickAttachments(paths: readonly string[]) {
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
  for (const { attachment, canonicalPath } of entries) {
    if (!attachment.isImage) registerApprovedAttachmentPath(canonicalPath)
  }
  return entries.map((entry) => entry.attachment)
}

type PreparedAttachmentBytes = {
  name: string
  mimeType?: string
  isImage: boolean
  bytes: Buffer
  approvedPath?: string
}

type PreparedDesktopAttachments = readonly PreparedAttachmentBytes[]

function unapprovedAttachmentError(name: string, cause?: unknown): Error {
  return new Error(
    `Attachment "${name}" was not selected through the file picker and cannot be read from disk`,
    cause !== undefined ? { cause } : undefined,
  )
}

function totalBytesLimitMessage(): string {
  return `Total attachment size exceeds the ${MAX_TOTAL_ATTACHMENT_BYTES / (1024 * 1024)} MiB per-message limit`
}

function assertTotalBytes(totalBytes: number): void {
  if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
    throw new Error(totalBytesLimitMessage())
  }
}

function decodeBoundedBase64(data: unknown, label: string): Buffer {
  if (typeof data !== 'string') {
    throw new Error(`${label} has invalid inline data`)
  }
  if (data.length > MAX_ATTACHMENT_BASE64_LENGTH) {
    throw new Error(`${label} exceeds the 20 MiB attachment limit`)
  }
  const bytes = Buffer.from(data, 'base64')
  if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
    throw new Error(`${label} exceeds the 20 MiB attachment limit`)
  }
  return bytes
}

/** Validates count, size bounds, and picker origin, then reads all attachment payloads asynchronously. */
export async function prepareDesktopAttachments(
  attachments: readonly ComposerAttachment[] = [],
  legacyImages?: readonly { data: string; mimeType: string }[],
): Promise<PreparedDesktopAttachments> {
  const totalCount = attachments.length + (legacyImages?.length ?? 0)
  if (totalCount === 0) return []
  if (totalCount > MAX_ATTACHMENTS_PER_MESSAGE) {
    throw new Error(
      `Too many attachments (${totalCount}). Up to ${MAX_ATTACHMENTS_PER_MESSAGE} attachments are allowed per message`,
    )
  }
  const prepared: PreparedAttachmentBytes[] = []
  let totalBytes = 0
  for (const att of attachments) {
    const name = att.name.trim() || 'attachment'
    const mimeType = attachmentMimeType(name, att.mimeType)
    const isImage = att.isImage || isImageMimeType(mimeType)
    let bytes: Buffer
    let approvedPath: string | undefined
    if (att.dataBase64 !== undefined) {
      bytes = decodeBoundedBase64(att.dataBase64, `"${name}"`)
    } else if (att.path) {
      if (typeof att.path !== 'string' || att.path.includes('\0')) {
        throw unapprovedAttachmentError(name)
      }
      let canonical: string
      try {
        canonical = await realpath(att.path)
      } catch (error) {
        if (approvedAttachmentPaths.has(att.path)) throw error
        throw unapprovedAttachmentError(name, error)
      }
      if (!approvedAttachmentPaths.has(canonical)) {
        throw unapprovedAttachmentError(name)
      }
      const remainingTotal = MAX_TOTAL_ATTACHMENT_BYTES - totalBytes
      const maxForFile = Math.min(MAX_ATTACHMENT_BYTES, remainingTotal)
      const sizeError =
        remainingTotal < MAX_ATTACHMENT_BYTES
          ? totalBytesLimitMessage()
          : `"${name}" exceeds the 20 MiB attachment limit`
      bytes = await readBoundedRegularFile(
        canonical,
        maxForFile,
        `"${name}"`,
        sizeError,
      )
      approvedPath = canonical
    } else {
      throw new Error(`Attachment "${name}" has no file path or inline data`)
    }
    totalBytes += bytes.byteLength
    assertTotalBytes(totalBytes)
    prepared.push({
      name,
      ...(mimeType ? { mimeType } : {}),
      isImage,
      bytes,
      ...(approvedPath ? { approvedPath } : {}),
    })
  }
  if (legacyImages?.length) {
    for (const [index, img] of legacyImages.entries()) {
      const ext = img.mimeType.split('/')[1] || 'png'
      const bytes = decodeBoundedBase64(
        img.data,
        `Image attachment #${index + 1}`,
      )
      totalBytes += bytes.byteLength
      assertTotalBytes(totalBytes)
      prepared.push({
        name: `image-${index + 1}.${ext}`,
        mimeType: img.mimeType,
        isImage: true,
        bytes,
      })
    }
  }
  return prepared
}

/** Releases approved picker-path leases after a message submission succeeds. */
export function releaseApprovedAttachmentPaths(
  prepared: PreparedDesktopAttachments,
): void {
  for (const item of prepared) {
    if (!item.approvedPath) continue
    const count = approvedAttachmentPaths.get(item.approvedPath) ?? 0
    if (count <= 1) approvedAttachmentPaths.delete(item.approvedPath)
    else approvedAttachmentPaths.set(item.approvedPath, count - 1)
  }
}

export type StoredDesktopAttachments = {
  promptAttachments: Array<{
    blobId: string
    name: string
    mimeType?: string
    inlineOnly?: boolean
  }>
  steerImages: Array<{ data: string; mimeType: string; blobId: string }>
  hasNonImageFiles: boolean
}

/** Validates all attachment payloads upfront (or accepts pre-validated bytes), then stores inbound blobs on the runtime. */
export async function storeDesktopAttachments(
  runtime: VelaRuntime,
  options: {
    sessionId: string | null
    projectId: string | null
    attachments?: readonly ComposerAttachment[]
    legacyImages?: readonly { data: string; mimeType: string }[]
    prepared?: PreparedDesktopAttachments
    cleanupSessionOnFailure?: boolean
  },
): Promise<StoredDesktopAttachments> {
  try {
    return await writeDesktopAttachments(runtime, options)
  } catch (error) {
    if (options.cleanupSessionOnFailure && options.sessionId) {
      await runtime.sessions
        .delete(options.sessionId, { force: true })
        .catch(() => {})
    }
    throw error
  }
}

async function writeDesktopAttachments(
  runtime: VelaRuntime,
  options: {
    sessionId: string | null
    projectId: string | null
    attachments?: readonly ComposerAttachment[]
    legacyImages?: readonly { data: string; mimeType: string }[]
    prepared?: PreparedDesktopAttachments
  },
): Promise<StoredDesktopAttachments> {
  const prepared =
    options.prepared ??
    (await prepareDesktopAttachments(options.attachments, options.legacyImages))
  if (prepared.length === 0) {
    return {
      promptAttachments: [],
      steerImages: [],
      hasNonImageFiles: false,
    }
  }

  const promptAttachments: StoredDesktopAttachments['promptAttachments'] = []
  const steerImages: StoredDesktopAttachments['steerImages'] = []
  let hasNonImageFiles = false

  for (const item of prepared) {
    if (!item.isImage) hasNonImageFiles = true
    const blob = await runtime.blobs.storeInbound({
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      ...(options.projectId ? { projectId: options.projectId } : {}),
      filename: item.name,
      ...(item.mimeType ? { mimeType: item.mimeType } : {}),
      bytes: item.bytes,
    })
    promptAttachments.push({
      blobId: blob.id,
      name: blob.filename,
      ...(item.mimeType ? { mimeType: item.mimeType } : {}),
      ...(item.isImage ? { inlineOnly: true } : {}),
    })
    if (item.isImage && item.mimeType) {
      steerImages.push({
        blobId: blob.id,
        data: item.bytes.toString('base64'),
        mimeType: item.mimeType,
      })
    }
  }

  return { promptAttachments, steerImages, hasNonImageFiles }
}
