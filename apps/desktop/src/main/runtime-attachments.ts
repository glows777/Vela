import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import type { VelaRuntime } from '@glows777/vela'
import type { ComposerAttachment } from '../shared/bridge.ts'

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024

const MIME_BY_EXTENSION: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.jsx': 'text/javascript',
  '.py': 'text/x-python',
  '.sh': 'text/x-shellscript',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.toml': 'application/toml',
  '.zip': 'application/zip',
  '.log': 'text/plain',
}

export function inferAttachmentMimeType(name: string): string | undefined {
  const ext = extname(name).toLowerCase()
  return MIME_BY_EXTENSION[ext]
}

export function isImageMimeType(mimeType?: string): boolean {
  return Boolean(mimeType?.toLowerCase().startsWith('image/'))
}

/** Validates picked host file paths and builds serializable attachment metadata. */
export function inspectPickedFilePaths(
  paths: readonly string[],
): ComposerAttachment[] {
  const out: ComposerAttachment[] = []
  for (const filePath of paths) {
    if (!filePath) continue
    // Whitespace can distinguish two files. Only normalize the extension for MIME lookup.
    const name = basename(filePath)
    const stat = statSync(filePath)
    if (!stat.isFile()) {
      throw new Error(`"${name}" is not a regular file`)
    }
    if (stat.size > MAX_ATTACHMENT_BYTES) {
      throw new Error(`"${name}" exceeds the 20 MiB attachment limit`)
    }
    const mimeType = inferAttachmentMimeType(name.trimEnd())
    out.push({
      id: randomUUID(),
      name,
      ...(mimeType ? { mimeType } : {}),
      size: stat.size,
      isImage: isImageMimeType(mimeType),
      path: filePath,
    })
  }
  return out
}

/** Called only with paths returned by the native picker. Freeze the bytes the user previews. */
export async function pickAttachments(paths: readonly string[]) {
  const files = inspectPickedFilePaths(paths)
  for (const file of files) {
    if (!file.isImage) continue
    const bytes = await readFile(file.path!)
    if (bytes.length > MAX_ATTACHMENT_BYTES)
      throw Error(`"${file.name}" exceeds the 20 MiB attachment limit`)
    file.size = bytes.length
    file.dataBase64 = bytes.toString('base64')
  }
  return files
}

type PreparedAttachmentBytes = {
  name: string
  mimeType?: string
  isImage: boolean
  bytes: Buffer
}

function readAndValidateAttachments(
  attachments: readonly ComposerAttachment[],
  legacyImages?: readonly { data: string; mimeType: string }[],
): PreparedAttachmentBytes[] {
  const prepared: PreparedAttachmentBytes[] = []
  for (const att of attachments) {
    const name = att.name.trim() || 'attachment'
    const mimeType = att.mimeType?.trim() || inferAttachmentMimeType(name)
    const isImage = att.isImage || isImageMimeType(mimeType)
    let bytes: Buffer
    if (att.dataBase64 !== undefined) {
      bytes = Buffer.from(att.dataBase64, 'base64')
    } else if (att.path) {
      const stat = statSync(att.path)
      if (!stat.isFile()) {
        throw new Error(`"${name}" is not a regular file`)
      }
      if (stat.size > MAX_ATTACHMENT_BYTES) {
        throw new Error(`"${name}" exceeds the 20 MiB attachment limit`)
      }
      bytes = readFileSync(att.path)
    } else {
      throw new Error(`Attachment "${name}" has no file path or inline data`)
    }
    if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
      throw new Error(`"${name}" exceeds the 20 MiB attachment limit`)
    }
    prepared.push({
      name,
      ...(mimeType ? { mimeType } : {}),
      isImage,
      bytes,
    })
  }
  if (legacyImages?.length) {
    legacyImages.forEach((img, index) => {
      const ext = img.mimeType.split('/')[1] || 'png'
      const bytes = Buffer.from(img.data, 'base64')
      if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
        throw new Error(
          `Image attachment #${index + 1} exceeds the 20 MiB attachment limit`,
        )
      }
      prepared.push({
        name: `image-${index + 1}.${ext}`,
        mimeType: img.mimeType,
        isImage: true,
        bytes,
      })
    })
  }
  return prepared
}

export type StoredDesktopAttachments = {
  promptAttachments: Array<{
    blobId: string
    name: string
    mimeType?: string
    inlineOnly?: boolean
  }>
  steerImages: Array<{ data: string; mimeType: string }>
  hasNonImageFiles: boolean
}

/** Validates all attachment payloads upfront, then stores inbound blobs on the runtime. */
export async function storeDesktopAttachments(
  runtime: VelaRuntime,
  options: {
    sessionId: string | null
    projectId: string | null
    attachments?: readonly ComposerAttachment[]
    legacyImages?: readonly { data: string; mimeType: string }[]
  },
): Promise<StoredDesktopAttachments> {
  const prepared = readAndValidateAttachments(
    options.attachments ?? [],
    options.legacyImages,
  )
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
        data: item.bytes.toString('base64'),
        mimeType: item.mimeType,
      })
    }
  }

  return { promptAttachments, steerImages, hasNonImageFiles }
}
