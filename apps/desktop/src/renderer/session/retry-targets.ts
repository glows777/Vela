import type { ComposerAttachment, UserImage } from '../../shared/bridge.ts'
import { createTranslator } from '../../shared/i18n/index.ts'
import { getLocaleState } from '../i18n.tsx'
import { vela } from '../vela.ts'
import type { DisplayMessage } from './native-replies.ts'

type RetryTarget = {
  prompt: string
  userMessageId: string
  images?: readonly UserImage[]
}

const DATA_URL_BASE64_RE = /^data:([^;,]+);base64,(.+)$/s

/** Decodes a `data:image/...;base64,...` URL into a `ComposerAttachment`, or `null` if invalid. */
export function parseRetryImageDataUrl(
  url: string | undefined,
  name: string,
  index: number,
): ComposerAttachment | null {
  if (!url) return null
  const match = DATA_URL_BASE64_RE.exec(url)
  if (!match) return null
  const mimeType = match[1]?.trim().toLowerCase() ?? ''
  const dataBase64 = match[2]?.replace(/\s+/g, '') ?? ''
  if (!mimeType.startsWith('image/') || !dataBase64) return null
  let size: number
  try {
    size = atob(dataBase64).length
  } catch {
    return null
  }
  if (size === 0) return null
  const label = name.trim() || `image-${index + 1}`
  return {
    id: `retry-img-${index}-${label}`,
    name: label,
    mimeType,
    size,
    isImage: true,
    dataBase64,
  }
}

export async function loadRetryAttachments(
  sessionId: string,
  userMessageId: string,
  images: readonly UserImage[] | undefined,
): Promise<ComposerAttachment[] | undefined> {
  if (!images?.length) return undefined
  const loaded: ComposerAttachment[] = []
  for (let index = 0; index < images.length; index++) {
    const image = images[index]!
    const url =
      image.source === 'draft' && image.preview.startsWith('data:')
        ? image.preview
        : await vela.readUserImage({
            sessionId,
            messageId: userMessageId,
            index,
          })
    const parsed = parseRetryImageDataUrl(url, image.name, index)
    if (!parsed) {
      const label = image.name.trim() || `image-${index + 1}`
      throw Error(
        createTranslator(getLocaleState().locale)(
          'chat.branch.retryImageReadFailed',
          { label },
        ),
      )
    }
    loaded.push(parsed)
  }
  return loaded
}

/** Maps each user and assistant message to its retry prompt, owning user message ID, and images. */
export function collectRetryTargets(
  messages: readonly DisplayMessage[],
): Map<string, RetryTarget> {
  const map = new Map<string, RetryTarget>()
  let lastUser: RetryTarget | undefined
  for (const message of messages) {
    if (message.role === 'user') {
      const trimmed = message.text.trim()
      const images = message.images?.length ? message.images : undefined
      if (trimmed || images) {
        lastUser = {
          prompt: trimmed,
          userMessageId: message.id,
          ...(images ? { images } : {}),
        }
        map.set(message.id, lastUser)
      } else {
        lastUser = undefined
      }
    } else if (message.role === 'assistant' && lastUser) {
      map.set(message.id, lastUser)
    }
  }
  return map
}
