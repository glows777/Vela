import {
  attachmentMimeType,
  isImageMimeType,
} from '../shared/attachment-mime.ts'
import type { UserImage } from '../shared/bridge.ts'

type Slot = {
  image: UserImage
  mimeType?: string
  blobId?: string
  data?: string
}

export function userMedia({
  role,
  kind,
  content,
  details,
}: {
  kind: string
  role: string | null
  content: unknown
  details?: unknown
}) {
  const slots: Slot[] = []
  const files: string[] = []
  if (role !== 'user' || kind !== 'message') return { slots, files }
  if (
    details &&
    typeof details === 'object' &&
    'attachments' in details &&
    Array.isArray(details.attachments)
  ) {
    for (const att of details.attachments) {
      if (typeof att?.name !== 'string') continue
      const name = att.name.split(/[\\/]/).pop() || 'Image'
      const mimeType = attachmentMimeType(
        name,
        typeof att.mimeType === 'string' ? att.mimeType : undefined,
      )
      if (isImageMimeType(mimeType))
        slots.push({
          image: { source: 'original', name },
          mimeType,
          blobId: att.blobId,
        })
      else files.push(name)
    }
  }
  // Normalization can omit individual parts. Never zip surviving parts to originals.
  if (!slots.length && Array.isArray(content)) {
    for (const part of content)
      if (part?.type === 'image')
        slots.push({
          image: { source: 'retained', name: 'Retained image' },
          mimeType: part.mimeType,
          data: part.data,
        })
  }
  return { slots, files }
}
