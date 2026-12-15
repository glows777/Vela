import {
  attachmentMimeType,
  isImageMimeType,
} from '../../shared/attachment-mime.ts'
import type { ComposerAttachment } from '../../shared/bridge.ts'
import { vela } from '../vela.ts'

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
    return { ...slot, error: 'Exceeds the 20 MiB attachment limit' }
  const metadata = {
    id,
    name,
    size: file.size,
    isImage: image,
    mimeType,
  }
  // Keep the preview and submission identical even if the dropped image changes on disk.
  const path = vela.getDroppedFilePath?.(file)
  if (path && !image) return readyFile({ ...metadata, path })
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
          reject(reader.error ?? Error(`Could not read ${name}`))
        reader.readAsDataURL(file)
      }),
  }
}
