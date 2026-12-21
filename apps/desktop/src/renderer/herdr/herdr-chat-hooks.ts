/**
 * Send-attachment preparation helpers for `HerdrChatView`.
 */

import { attachmentMimeType } from '../../shared/attachment-mime.ts'
import type { ComposerAttachment } from '../../shared/bridge.ts'
import { HERDR_MAX_PUT_BYTES } from '../../shared/herdr.ts'
import {
  type HerdrMessageAttachment,
  isImageAttachmentName,
} from './herdr-attachment-chips.tsx'
import { sanitizePutFilename } from './view-helpers.ts'

const PREVIEWABLE_RASTER_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
])

function resolveOptimisticPreview(
  name: string,
  mimeType: string | undefined,
  dataBase64: string,
  isImage: boolean,
): string | undefined {
  if (!isImage || !dataBase64) return undefined
  const raw = attachmentMimeType(name, mimeType)?.toLowerCase()
  const normalized = raw === 'image/jpg' ? 'image/jpeg' : raw
  if (!normalized || !PREVIEWABLE_RASTER_MIMES.has(normalized)) return undefined
  return `data:${normalized};base64,${dataBase64}`
}

export function joinHerdrMessageLines(
  body: string,
  extras: readonly string[],
): string {
  if (extras.length === 0) return body
  return body ? `${body}\n${extras.join('\n')}` : extras.join('\n')
}

export function prepareHerdrSendAttachments(
  attachments: ComposerAttachment[] | undefined,
):
  | { ok: true; items: HerdrMessageAttachment[] }
  | { ok: false; error: string } {
  const items: HerdrMessageAttachment[] = []
  for (const attachment of attachments ?? []) {
    if (attachment.size > HERDR_MAX_PUT_BYTES) {
      return {
        ok: false,
        error: `${attachment.name} exceeds the 8 MiB Herdr upload limit.`,
      }
    }
    if (!attachment.dataBase64) {
      return {
        ok: false,
        error: `Could not read ${attachment.name} for upload.`,
      }
    }
    const name = sanitizePutFilename(attachment.name)
    const isImage = attachment.isImage || isImageAttachmentName(name)
    const preview = resolveOptimisticPreview(
      name,
      attachment.mimeType,
      attachment.dataBase64,
      isImage,
    )
    items.push({
      name,
      isImage,
      ...(preview ? { preview } : {}),
    })
  }
  return { ok: true, items }
}
