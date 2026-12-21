import { Buffer } from 'node:buffer'
import type { VelaRuntime } from '@glows777/vela'
import { nativeImage } from 'electron'
import type { Request } from '../shared/bridge.ts'
import { decodeImageBytes, imageHeader } from './image-data.ts'
import { readOutputImage } from './output-images.ts'
import { readUserImage } from './user-images.ts'
import { readWorkspaceImage } from './workspace-images.ts'

const PREVIEW_EDGE = 480
const MAX_PREVIEW_PIXELS = 32_000_000
const MAX_THUMBNAIL_ENTRIES = 32
const MAX_THUMBNAIL_BYTES = 16 * 1024 * 1024

type CacheEntry = { value: string; bytes: number }
type RuntimeThumbnailCache = {
  entries: Map<string, CacheEntry>
  totalBytes: number
}

const thumbnailCaches = new WeakMap<VelaRuntime, RuntimeThumbnailCache>()

function readCachedThumbnail(rt: VelaRuntime, key: string): string | undefined {
  const cache = thumbnailCaches.get(rt)
  const entry = cache?.entries.get(key)
  if (!cache || !entry) return undefined
  cache.entries.delete(key)
  cache.entries.set(key, entry)
  return entry.value
}

function writeCachedThumbnail(
  rt: VelaRuntime,
  key: string,
  value: string,
): void {
  const bytes = Buffer.byteLength(value, 'utf8')
  if (bytes > MAX_THUMBNAIL_BYTES) return
  let cache = thumbnailCaches.get(rt)
  if (!cache) {
    cache = { entries: new Map(), totalBytes: 0 }
    thumbnailCaches.set(rt, cache)
  }
  const existing = cache.entries.get(key)
  if (existing) {
    cache.totalBytes -= existing.bytes
    cache.entries.delete(key)
  }
  while (
    cache.entries.size > 0 &&
    (cache.entries.size >= MAX_THUMBNAIL_ENTRIES ||
      cache.totalBytes + bytes > MAX_THUMBNAIL_BYTES)
  ) {
    const oldestKey = cache.entries.keys().next().value
    if (oldestKey === undefined) break
    const oldest = cache.entries.get(oldestKey)
    if (oldest) cache.totalBytes -= oldest.bytes
    cache.entries.delete(oldestKey)
  }
  cache.entries.set(key, { value, bytes })
  cache.totalBytes += bytes
}

function resizeThumbnail(src: string): { value: string; cacheable: boolean } {
  const bytes = decodeImageBytes(src)
  if (!bytes) return { value: src, cacheable: false }
  const header = imageHeader(bytes)
  if (
    !header?.width ||
    !header.height ||
    header.width * header.height > MAX_PREVIEW_PIXELS
  ) {
    return { value: src, cacheable: false }
  }
  if (Math.max(header.width, header.height) <= PREVIEW_EDGE) {
    return { value: src, cacheable: true }
  }
  const image = nativeImage.createFromBuffer(bytes)
  if (image.isEmpty()) return { value: src, cacheable: false }
  const { width, height } = image.getSize()
  return {
    value: image
      .resize(
        width >= height ? { width: PREVIEW_EDGE } : { height: PREVIEW_EDGE },
      )
      .toDataURL(),
    cacheable: true,
  }
}

export async function readImage(
  rt: VelaRuntime,
  input: Extract<Request, { method: 'readImage' }>['input'],
  pinned: readonly string[],
  isCurrent: () => boolean,
) {
  if (!input || typeof input !== 'object')
    throw Error('Choose an image to open.')
  // Authorization and active-branch checks resolve `identity` inside the reader before this runs.
  const resolve =
    input.thumbnail === true
      ? async (
          identity: string,
          load: () => Promise<string | undefined>,
        ): Promise<string | undefined> => {
          if (!isCurrent()) return undefined
          const key = `${PREVIEW_EDGE}:${identity}`
          const hit = readCachedThumbnail(rt, key)
          if (hit !== undefined) return hit
          const src = await load()
          if (!src || !isCurrent()) return undefined
          const rendered = resizeThumbnail(src)
          if (rendered.cacheable) writeCachedThumbnail(rt, key, rendered.value)
          return rendered.value
        }
      : undefined
  const src = await ('ref' in input
    ? readOutputImage(rt, input, pinned, resolve)
    : 'path' in input
      ? readWorkspaceImage(rt, input, pinned, resolve)
      : readUserImage(rt, input, pinned, resolve)
  ).catch(() => undefined)
  if (!isCurrent()) return
  return src
}
