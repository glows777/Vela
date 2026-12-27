import { Buffer } from 'node:buffer'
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

export function decodeImageBytes(value: unknown): Buffer | undefined {
  if (typeof value === 'string') {
    const encoded = base64Body(value)
    if (!encoded || encoded.length > 4 * Math.ceil(MAX_ATTACHMENT_BYTES / 3))
      return
    const bytes = Buffer.from(encoded, 'base64')
    return bytes.toString('base64') === encoded ? bytes : undefined
  }
  if (value instanceof Uint8Array && value.length <= MAX_ATTACHMENT_BYTES)
    return Buffer.from(value)
  const saved = record(value)
  const sequence =
    saved?.type === 'Buffer'
      ? saved.data
      : saved && typeof saved[0] === 'number'
        ? Object.values(saved)
        : undefined
  if (
    Array.isArray(sequence) &&
    sequence.length <= MAX_ATTACHMENT_BYTES &&
    sequence.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)
  ) {
    return Buffer.from(sequence)
  }
}

// A short header supplies the reserved dimensions for retained images and bounds
// remote raster images before Chromium decodes them.
export function imageHeader(
  bytes: Buffer,
): { mimeType: string; width: number; height: number } | undefined {
  if (
    bytes.length >= 24 &&
    bytes
      .subarray(0, 8)
      .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
    bytes.toString('ascii', 12, 16) === 'IHDR'
  ) {
    return {
      mimeType: 'image/png',
      width: bytes.readUInt32BE(16),
      height: bytes.readUInt32BE(20),
    }
  }
  if (
    bytes.length >= 10 &&
    ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))
  ) {
    return {
      mimeType: 'image/gif',
      width: bytes.readUInt16LE(6),
      height: bytes.readUInt16LE(8),
    }
  }
  if (
    bytes.length >= 30 &&
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WEBP'
  ) {
    const mimeType = 'image/webp'
    switch (bytes.toString('ascii', 12, 16)) {
      case 'VP8X':
        return {
          mimeType,
          width: bytes.readUIntLE(24, 3) + 1,
          height: bytes.readUIntLE(27, 3) + 1,
        }
      case 'VP8 ':
        return {
          mimeType,
          width: bytes.readUInt16LE(26) & 0x3fff,
          height: bytes.readUInt16LE(28) & 0x3fff,
        }
      case 'VP8L': {
        const size = bytes.readUInt32LE(21)
        return {
          mimeType,
          width: (size & 0x3fff) + 1,
          height: ((size >>> 14) & 0x3fff) + 1,
        }
      }
    }
  }
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return
  for (let offset = 2; offset + 4 <= bytes.length; ) {
    if (bytes[offset++] !== 0xff) return
    while (bytes[offset] === 0xff) offset++
    const marker = bytes[offset++]!
    if (marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length) return
    if (marker === 1 || (marker >= 0xd0 && marker <= 0xd7)) continue
    const length = bytes.readUInt16BE(offset)
    if (length < 2 || offset + length > bytes.length) return
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      ![0xc4, 0xc8, 0xcc].includes(marker) &&
      length >= 8
    ) {
      return {
        mimeType: 'image/jpeg',
        width: bytes.readUInt16BE(offset + 5),
        height: bytes.readUInt16BE(offset + 3),
      }
    }
    offset += length
  }
}

export function inlineImageBounds(value: unknown) {
  if (typeof value !== 'string') return undefined
  const base64 = base64Body(value)
  if (!base64) return undefined
  return imageHeader(Buffer.from(base64.slice(0, 16_384), 'base64'))
}

export function rasterDataUrl(bytes: Buffer): string | undefined {
  if (bytes.length > MAX_ATTACHMENT_BYTES) return
  const image = imageHeader(bytes)
  if (!image?.width || !image.height || image.width * image.height > 32_000_000)
    return
  return `data:${image.mimeType};base64,${bytes.toString('base64')}`
}
