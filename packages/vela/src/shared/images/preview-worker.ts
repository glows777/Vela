import { parentPort } from 'node:worker_threads'
import { normalizeImage } from './normalize.ts'

export type PreviewRequest = { data: string } | { tiles: Uint8Array[] }

// Only the interactive CLI starts this worker. Keep the same input limits, header
// checks, orientation and decoder validation as a user image, including for PNG.
async function prepare(data: string) {
  const { image } = await normalizeImage({ type: 'image', data, mimeType: '' })
  return image
}

async function preview(request: PreviewRequest): Promise<string | undefined> {
  const photon = await import('@silvia-odwyer/photon-node')
  if ('data' in request) {
    const image = await prepare(request.data)
    if (!image || image.mimeType === 'image/png') return image?.data
    const decoded = photon.PhotonImage.new_from_byteslice(
      Buffer.from(image.data, 'base64'),
    )
    try {
      return Buffer.from(decoded.get_bytes()).toString('base64')
    } finally {
      decoded.free()
    }
  }

  // One anchor lets the alt-screen compositor crop and remove the entire strip.
  const size = 64
  const tiles = []
  for (const bytes of request.tiles) {
    const image = await prepare(Buffer.from(bytes).toString('base64'))
    if (!image) continue
    const source = photon.PhotonImage.new_from_byteslice(
      Buffer.from(image.data, 'base64'),
    )
    try {
      const scale =
        (size - 4) / Math.max(source.get_width(), source.get_height())
      const width = Math.max(1, Math.round(source.get_width() * scale))
      const height = Math.max(1, Math.round(source.get_height() * scale))
      const tile = photon.resize(
        source,
        width,
        height,
        photon.SamplingFilter.Triangle,
      )
      try {
        tiles.push({ width, height, pixels: tile.get_raw_pixels() })
      } finally {
        tile.free()
      }
    } finally {
      source.free()
    }
  }
  if (!tiles.length) return
  const stride = size * tiles.length
  const pixels = new Uint8Array(stride * size * 4)
  for (const [index, tile] of tiles.entries()) {
    const x = index * size + Math.floor((size - tile.width) / 2)
    const y = Math.floor((size - tile.height) / 2)
    for (let row = 0; row < tile.height; row++) {
      const start = row * tile.width * 4
      pixels.set(
        tile.pixels.subarray(start, start + tile.width * 4),
        ((row + y) * stride + x) * 4,
      )
    }
  }
  const strip = new photon.PhotonImage(pixels, stride, size)
  try {
    return Buffer.from(strip.get_bytes()).toString('base64')
  } finally {
    strip.free()
  }
}

parentPort?.on('message', async (request: PreviewRequest) => {
  try {
    parentPort!.postMessage(await preview(request))
  } catch {
    // Do not forward decoder errors or untrusted payloads to the terminal.
    parentPort!.postMessage(undefined)
  }
})
