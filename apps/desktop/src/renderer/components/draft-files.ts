import {
  attachmentMimeType,
  isImageMimeType,
} from '../../shared/attachment-mime.ts'
import type { ComposerAttachment } from '../../shared/bridge.ts'
import { createTranslator } from '../../shared/i18n/index.ts'
import { getLocaleState } from '../i18n.tsx'

export type DraftFile = {
  id: string
  name: string
  image: boolean
  ready?: ComposerAttachment
  error?: string
  read?: () => Promise<ComposerAttachment[]>
}

export function readyFile(ready: ComposerAttachment): DraftFile {
  return { id: ready.id, name: ready.name, image: ready.isImage, ready }
}

export function localFile(file: File): DraftFile {
  const mimeType = attachmentMimeType(file.name, file.type)
  const image = isImageMimeType(mimeType)
  const name = file.name || (image ? 'pasted-image.png' : 'attachment')
  const id = crypto.randomUUID()
  const slot = { id, name, image }
  if (file.size > 20 * 1024 * 1024)
    return {
      ...slot,
      error: createTranslator(getLocaleState().locale)(
        'chat.composer.attachLimit',
      ),
    }
  const metadata = {
    id,
    name,
    size: file.size,
    isImage: image,
    mimeType,
  }
  // Read dropped and pasted files inline so submission never forwards unverified host paths.
  return {
    ...slot,
    read: () =>
      new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => {
          const url = String(reader.result)
          resolve([
            { ...metadata, dataBase64: url.slice(url.indexOf(',') + 1) },
          ])
        }
        reader.onabort = reader.onerror = () =>
          reject(
            reader.error ??
              Error(
                createTranslator(getLocaleState().locale)(
                  'chat.composer.attachReadError',
                  { name },
                ),
              ),
          )
        reader.readAsDataURL(file)
      }),
  }
}
