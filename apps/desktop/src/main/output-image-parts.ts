import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  attachmentMimeType,
  isImageMimeType,
} from '../shared/attachment-mime.ts'
import type { ReplyBlock } from '../shared/bridge.ts'
import type {
  OutputImage,
  OutputImageRef,
  ToolOutputBlock,
} from '../shared/images.ts'
import { imageData, inlineImageBounds, record } from './image-data.ts'

const deliveryKey = randomBytes(32)

function deliveryDigest(
  sessionId: string,
  messageId: string,
  blobId: string,
): string {
  return createHmac('sha256', deliveryKey)
    .update(JSON.stringify([sessionId, messageId, blobId]))
    .digest('base64url')
}

export function verifiesDeliveredImage(
  sessionId: string,
  ref: Extract<OutputImageRef, { kind: 'delivered' }>,
) {
  if (
    typeof ref.blobId !== 'string' ||
    typeof ref.messageId !== 'string' ||
    typeof ref.proof !== 'string'
  )
    return false
  const expected = deliveryDigest(sessionId, ref.messageId, ref.blobId)
  return (
    ref.proof.length === expected.length &&
    /^[\w-]+$/.test(ref.proof) &&
    timingSafeEqual(Buffer.from(ref.proof), Buffer.from(expected))
  )
}

function deliveredImages(
  details: unknown,
  sessionId: string,
  messageId: string,
): OutputImage[] {
  const files = record(details)?.deliveredFiles
  if (!Array.isArray(files)) return []
  return files.flatMap((raw) => {
    const file = record(raw)
    if (
      typeof file?.blobId !== 'string' ||
      typeof file.name !== 'string' ||
      !isImageMimeType(
        attachmentMimeType(
          file.name,
          typeof file.mimeType === 'string' ? file.mimeType : undefined,
        ),
      )
    )
      return []
    const { blobId, name } = file
    return [
      {
        name,
        ref: {
          kind: 'delivered',
          messageId,
          blobId,
          proof: deliveryDigest(sessionId, messageId, blobId),
        },
      },
    ]
  })
}

export function isOutputImagePart(value: unknown) {
  const part = record(value)
  return (
    part?.type === 'image' ||
    part?.type === 'image-ref' ||
    part?.type === 'inputImage' ||
    (part?.type === 'file' &&
      typeof part.mediaType === 'string' &&
      isImageMimeType(part.mediaType))
  )
}

function outputImage(part: unknown, ref: OutputImageRef): OutputImage {
  const entry = record(part)
  const label = entry?.name ?? entry?.filename
  const name =
    typeof label === 'string' ? label.split(/[\\/]/).at(-1) || 'Image' : 'Image'
  const size =
    entry?.type === 'image-ref' ? entry : inlineImageBounds(imageData(entry))
  const width = size?.width
  const height = size?.height
  return {
    name,
    ...(entry?.type !== 'image-ref' || typeof entry.blobId === 'string'
      ? { ref }
      : {}),
    ...(typeof width === 'number' &&
    typeof height === 'number' &&
    width > 0 &&
    height > 0 &&
    width * height <= 32_000_000
      ? { width, height }
      : {}),
  }
}

export function resultParts(output: unknown, toolName?: string): unknown[] {
  if (Array.isArray(output)) return output
  const wrapped = record(output)
  if (Array.isArray(wrapped?.content)) return wrapped.content
  if (wrapped?.type === 'content' && Array.isArray(wrapped.value))
    return wrapped.value
  if (isOutputImagePart(output)) return [output]
  if (toolName === 'imageGeneration') {
    // Older Codex rows kept the generation string rather than a display reference.
    return [
      typeof output === 'string'
        ? { type: 'image', data: output }
        : { type: 'image-ref' },
    ]
  }
  return []
}

export function outputBlocks(
  output: unknown,
  toolName: string | undefined,
  locate: (item: number) => OutputImageRef,
): ToolOutputBlock[] | undefined {
  const parts = resultParts(output, toolName)
  if (!parts.some(isOutputImagePart)) return undefined
  const blocks: ToolOutputBlock[] = []
  let remaining = 12_000
  for (const [index, part] of parts.entries()) {
    if (isOutputImagePart(part)) {
      blocks.push({
        type: 'image',
        index,
        image: outputImage(part, locate(index)),
      })
      continue
    }
    const item = record(part)
    if (
      (item?.type === 'text' || item?.type === 'inputText') &&
      typeof item.text === 'string' &&
      remaining > 0
    ) {
      const text =
        item.text.length > remaining
          ? `${item.text.slice(0, remaining)}\n…(truncated)`
          : item.text
      blocks.push({ type: 'text', index, text })
      remaining -= item.text.length
    }
  }
  return blocks
}

export function assistantBlocks(msg: {
  id: string
  sessionId: string
  content: unknown
  details?: unknown
  text: string
  delivery?: { messageId?: string }
}): ReplyBlock[] | undefined {
  const delivered = deliveredImages(msg.details, msg.sessionId, msg.id)
  if (!Array.isArray(msg.content) && !delivered.length) return
  const blocks: ReplyBlock[] = []
  const messageId = msg.delivery?.messageId ?? msg.id
  const content: unknown[] = Array.isArray(msg.content) ? msg.content : []
  for (const [index, raw] of content.entries()) {
    const part = record(raw)
    if (
      (part?.type === 'text' || part?.type === 'thinking') &&
      typeof part.text === 'string'
    ) {
      blocks.push({ type: part.type, text: part.text, index })
    } else if (
      part?.type === 'tool_call' &&
      typeof part.toolCallId === 'string'
    ) {
      blocks.push({ type: 'tool', id: part.toolCallId, index })
    } else if (isOutputImagePart(part)) {
      blocks.push({
        type: 'image',
        image: outputImage(part, {
          kind: 'message',
          ...sourcePart(msg.details, messageId, index),
        }),
        index,
      })
    }
  }
  for (const [index, image] of delivered.entries())
    blocks.push({ type: 'image', image, index: content.length + index })
  if (
    delivered.length &&
    !content.length &&
    msg.text &&
    msg.text !== '[image]'
  ) {
    blocks.unshift({ type: 'text', text: msg.text })
  }
  return blocks.length > 1 || blocks[0]?.type === 'image' ? blocks : undefined
}

export function sourcePart(
  details: unknown,
  messageId: string,
  part: number,
): { messageId: string; part: number } {
  const sources = record(details)?.displaySources
  const source = record(Array.isArray(sources) ? sources[part] : undefined)
  if (typeof source?.messageId === 'string' && typeof source.part === 'number')
    return { messageId: source.messageId, part: source.part }
  return { messageId, part }
}
