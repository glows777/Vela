import type { Readable } from 'node:stream'

/** Native events can include base64 images. Bound each frame, not the whole read. */
export async function* jsonLines(
  stream: Readable,
  label: string,
  { maxMiB = 64, requireNewline = false } = {},
): AsyncGenerator<string> {
  const limit = maxMiB * 1024 * 1024
  let pending = ''
  let bytes = 0
  for await (const chunk of stream.setEncoding('utf8')) {
    let start = 0
    while (start < chunk.length) {
      const end = chunk.indexOf('\n', start)
      const part = end < 0 ? chunk.slice(start) : chunk.slice(start, end)
      bytes += Buffer.byteLength(part)
      if (bytes > limit) throw Error(`${label} response exceeds ${maxMiB} MiB`)
      pending += part
      if (end < 0) break
      const line = pending.endsWith('\r') ? pending.slice(0, -1) : pending
      if (line.trim()) yield line
      pending = ''
      bytes = 0
      start = end + 1
    }
  }
  // Pi requires LF. Other protocols can finish with a final JSON value at EOF.
  if (!requireNewline && pending.trim()) yield pending
}
