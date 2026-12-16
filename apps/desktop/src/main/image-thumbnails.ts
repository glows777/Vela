import type { VelaRuntime } from '@glows777/vela'
import { nativeImage } from 'electron'
import type { Request } from '../shared/bridge.ts'
import { decodeImageBytes, imageHeader } from './image-data.ts'
import { readOutputImage } from './output-images.ts'
import { readUserImage } from './user-images.ts'

const PREVIEW_EDGE = 480

export async function readImage(
  rt: VelaRuntime,
  input: Extract<Request, { method: 'readImage' }>['input'],
  pinned: readonly string[],
  isCurrent: () => boolean,
) {
  if (!input || typeof input !== 'object')
    throw Error('Choose an image to open.')
  const src = await ('ref' in input
    ? readOutputImage(rt, input, pinned)
    : readUserImage(rt, input, pinned)
  ).catch(() => undefined)
  if (!isCurrent()) return
  if (!src || !input.thumbnail) return src
  const bytes = decodeImageBytes(src)
  if (!bytes) return src
  const header = imageHeader(bytes)
  if (
    !header?.width ||
    !header.height ||
    header.width * header.height > 32_000_000 ||
    Math.max(header.width, header.height) <= PREVIEW_EDGE
  )
    return src
  const image = nativeImage.createFromBuffer(bytes)
  if (image.isEmpty()) return src
  const { width, height } = image.getSize()
  return image
    .resize(
      width >= height ? { width: PREVIEW_EDGE } : { height: PREVIEW_EDGE },
    )
    .toDataURL()
}
