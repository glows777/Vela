import { Buffer } from 'node:buffer'
import { imageMetadata } from '@glows777/vela/internal/shared/images/metadata'
import { resizeImageToDataUrl } from '@glows777/vela/internal/shared/images/normalize'
import { MAX_ATTACHMENT_BYTES } from '../shared/attachment-mime.ts'

export function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'object' && value !== null && !Array.isArray(value))
    return value as Record<string, unknown>
}

export function imageData(value: unknown): unknown {
  const part = record(value)
  if (part?.type === 'inputImage') return part.imageUrl
  const data = record(part?.data)
  return data?.type === 'data' ? data.data : part?.data
}

function base64Body(value: string): string | undefined {
  if (!value.startsWith('data:')) return value
  const prefix = /^data:image\/[a-z0-9.+-]+;base64,/i.exec(value)
  if (prefix) return value.slice(prefix[0].length)
}

/**
 * Parses PNG/JPEG/GIF/WebP headers via `@glows777/vela/internal/shared/images/metadata`
 * and returns EXIF-corrected visual dimensions (swapping width/height for EXIF 5..8).
 */
export function imageHeader(
  bytes: Buffer,
  options?: { allowTruncatedPayload?: boolean },
):
  | { mimeType: string; width: number; height: number; orientation: number }
  | undefined {
  const meta = imageMetadata(bytes, options)
  if (!meta || meta.mimeType === 'image/bmp') return undefined
  const rotated = meta.orientation >= 5 && meta.orientation <= 8
  return {
    mimeType: meta.mimeType,
    width: rotated ? meta.height : meta.width,
    height: rotated ? meta.width : meta.height,
    orientation: meta.orientation,
  }
}

export function inlineImageBounds(value: unknown) {
  if (typeof value !== 'string') return undefined
  const base64 = base64Body(value)
  if (!base64) return undefined
  return imageHeader(Buffer.from(base64.slice(0, 65_536), 'base64'), {
    allowTruncatedPayload: true,
  })
}

export function decodeImageBytes(value: unknown): Buffer | undefined {
  if (typeof value !== 'string') return undefined
  const base64 = base64Body(value)?.replace(/\s+/g, '')
  if (!base64 || base64.length > Math.ceil((MAX_ATTACHMENT_BYTES * 4) / 3) + 4)
    return undefined
  const bytes = Buffer.from(base64, 'base64')
  return bytes.length > 0 && bytes.length <= MAX_ATTACHMENT_BYTES
    ? bytes
    : undefined
}

export function rasterDataUrl(bytes: Buffer): string | undefined {
  if (bytes.length > MAX_ATTACHMENT_BYTES) return
  const image = imageHeader(bytes)
  if (!image?.width || !image.height || image.width * image.height > 32_000_000)
    return
  return `data:${image.mimeType};base64,${bytes.toString('base64')}`
}

/**
 * Electron-free EXIF-aware thumbnail resizer shared by Desktop IPC and headless Bridge.
 * Applies all 8 EXIF orientations and scales down to `maxEdge`.
 */
export function resizeRasterImageThumbnail(
  bytes: Buffer,
  maxEdge: number,
): Promise<string | undefined> {
  return resizeImageToDataUrl(bytes, maxEdge)
}
