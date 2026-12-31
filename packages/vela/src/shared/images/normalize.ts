import type { PhotonImage } from '@silvia-odwyer/photon-node'
import { imageMetadata } from './metadata.ts'

const MAX_DIMENSION = 2000
const MAX_BASE64_LENGTH = 4.5 * 1024 * 1024
// Bound allocation before calling WASM on untrusted, potentially compressed input.
const MAX_DECODE_PIXELS = 64 * 1024 * 1024
const MAX_INPUT_LENGTH = 128 * 1024 * 1024
const JPEG_QUALITY = 80

type Photon = typeof import('@silvia-odwyer/photon-node')

const hasTransparency = (image: PhotonImage): boolean => {
  const pixels = image.get_raw_pixels()
  for (let i = 3; i < pixels.length; i += 4) {
    if (pixels[i] !== 255) return true
  }
  return false
}

let photonPromise: Promise<Photon> | undefined

async function normalizeImageBytesInternal(
  bytes: Buffer,
  options: {
    maxDimension: number
    maxBase64Length: number
    rawBase64?: string
  },
): Promise<{ data?: string; mimeType?: string; reason?: string }> {
  const metadata = imageMetadata(bytes)
  if (!metadata) return { reason: 'unsupported or invalid image format' }
  if (metadata.width * metadata.height > MAX_DECODE_PIXELS) {
    return { reason: 'image exceeds the safe decoding dimension limit' }
  }

  const maxDim = Math.max(1, Math.trunc(options.maxDimension))
  let current: PhotonImage | undefined
  try {
    // The package's Node entry resolves its own adjacent WASM, including from dist/.
    // Load it only when an image is present; text-only requests do not initialize WASM.
    photonPromise ??= import('@silvia-odwyer/photon-node')
    const photon = await photonPromise
    current = photon.PhotonImage.new_from_byteslice(bytes)
    const replace = (next: PhotonImage) => {
      current?.free()
      current = next
    }
    const width = current.get_width()
    const height = current.get_height()
    if (width !== metadata.width || height !== metadata.height) {
      return { reason: 'invalid image dimensions' }
    }
    const estimatedBase64Len =
      options.rawBase64?.length ?? Math.ceil(bytes.length / 3) * 4
    if (
      metadata.orientation === 1 &&
      metadata.mimeType !== 'image/bmp' &&
      Math.max(width, height) <= maxDim &&
      estimatedBase64Len <= options.maxBase64Length
    ) {
      return {
        data: options.rawBase64 ?? bytes.toString('base64'),
        mimeType: metadata.mimeType,
      }
    }

    // Source pixels only. Rotation pads opaque JPEGs with clear corners,
    // and JPEG encode turns real transparency black.
    const keepPng = hasTransparency(current)
    switch (metadata.orientation) {
      case 2:
        photon.fliph(current)
        break
      case 3:
        replace(photon.rotate(current, 180))
        break
      case 4:
        photon.flipv(current)
        break
      case 5:
        photon.fliph(current)
        replace(photon.rotate(current, 270))
        break
      case 6:
        replace(photon.rotate(current, 90))
        break
      case 7:
        photon.fliph(current)
        replace(photon.rotate(current, 90))
        break
      case 8:
        replace(photon.rotate(current, 270))
        break
    }
    const scale = Math.min(
      1,
      maxDim / Math.max(current.get_width(), current.get_height()),
    )
    if (scale < 1) {
      replace(
        photon.resize(
          current,
          Math.max(1, Math.round(current.get_width() * scale)),
          Math.max(1, Math.round(current.get_height() * scale)),
          photon.SamplingFilter.Lanczos3,
        ),
      )
    }
    for (;;) {
      const encoded = keepPng
        ? current.get_bytes()
        : current.get_bytes_jpeg(JPEG_QUALITY)
      const data = Buffer.from(encoded).toString('base64')
      if (data.length <= options.maxBase64Length) {
        return {
          data,
          mimeType: keepPng ? 'image/png' : 'image/jpeg',
        }
      }
      const nextWidth = current.get_width()
      const nextHeight = current.get_height()
      if (nextWidth === 1 && nextHeight === 1) {
        return { reason: 'image could not be reduced below the size limit' }
      }
      replace(
        photon.resize(
          current,
          Math.max(1, Math.floor(nextWidth * 0.85)),
          Math.max(1, Math.floor(nextHeight * 0.85)),
          photon.SamplingFilter.Lanczos3,
        ),
      )
    }
  } catch {
    return { reason: 'invalid image or image decoding failed' }
  } finally {
    current?.free()
  }
}

/** Validate and bound provider image input without exposing decoder errors or data. */
export async function normalizeImage(image: {
  type: 'image'
  data: string
  mimeType: string
}): Promise<{ image?: typeof image; reason?: string }> {
  if (typeof image.data !== 'string' || !image.data.length) {
    return { reason: 'invalid image data' }
  }
  if (image.data.length > MAX_INPUT_LENGTH) {
    return { reason: 'image exceeds the safe decoding size limit' }
  }
  if (
    image.data.length % 4 === 1 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data)
  ) {
    return { reason: 'invalid image base64 data' }
  }
  const bytes = Buffer.from(image.data, 'base64')
  if (
    bytes.toString('base64').replace(/=+$/, '') !==
    image.data.replace(/=+$/, '')
  ) {
    return { reason: 'invalid image base64 data' }
  }
  const result = await normalizeImageBytesInternal(bytes, {
    maxDimension: MAX_DIMENSION,
    maxBase64Length: MAX_BASE64_LENGTH,
    rawBase64: image.data,
  })
  if (!result.data || !result.mimeType) {
    return { reason: result.reason ?? 'invalid image or image decoding failed' }
  }
  return {
    image: { type: 'image', data: result.data, mimeType: result.mimeType },
  }
}

/**
 * Electron-free EXIF-aware raster thumbnail generator shared by Desktop main and
 * headless Mobile Bridge. Applies all 8 EXIF orientations and scales down to `maxEdge`.
 */
export async function resizeImageToDataUrl(
  bytes: Buffer,
  maxEdge: number,
): Promise<string | undefined> {
  if (
    bytes.length === 0 ||
    bytes.length > MAX_INPUT_LENGTH ||
    !Number.isFinite(maxEdge) ||
    maxEdge <= 0
  ) {
    return undefined
  }
  const result = await normalizeImageBytesInternal(bytes, {
    maxDimension: maxEdge,
    maxBase64Length: MAX_BASE64_LENGTH,
  })
  if (!result.data || !result.mimeType) return undefined
  return `data:${result.mimeType};base64,${result.data}`
}
