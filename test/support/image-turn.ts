import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { crc32 } from 'node:zlib'

// The model strips this metadata. The original files must stay distinct.
export function labeledWidePng(label: string) {
  const png = readFileSync(join(import.meta.dir, '../fixtures/images/wide.png'))
  const chunk = Buffer.from(`tEXtLabel\0${label}`)
  const size = Buffer.alloc(4),
    crc = Buffer.alloc(4)
  size.writeUInt32BE(chunk.length - 4)
  crc.writeUInt32BE(crc32(chunk))
  return Buffer.concat([
    png.subarray(0, -12),
    size,
    chunk,
    crc,
    png.subarray(-12),
  ]).toString('base64')
}

// Leave time for the outer test to close the socket and the held peer on failure.
export async function waitForImageTurn<T>(
  event: Promise<T>,
  description: string,
) {
  const timeout = Promise.withResolvers<never>()
  const timer = setTimeout(
    () => timeout.reject(Error(`Timed out waiting for ${description}`)),
    5000,
  )
  try {
    return await Promise.race([event, timeout.promise])
  } finally {
    clearTimeout(timer)
  }
}
