/**
 * In-band `OSC 7599` v1 wire-format encoding primitives shared between the CLI
 * emitter (`cli/tui/osc-7599.ts`) and Desktop Herdr decoder (`main/herdr/osc-7599.ts`).
 */

export type Osc7599Op = 's' | 'k' | 't' | 'c' | 'u' | 'v' | 'e'

export const OSC_7599_MAX_CHUNK_BYTES = 384

const OSC_7599_PREFIX = '\x1b]7599;'
const OSC_7599_VERSION = 'v1'
const OSC_7599_MAX_ID_BYTES = 64
const INVALID_ID_CHAR_RE = /[^!-~]/g

function utf8CodePointLength(cp: number): number {
  if (cp <= 0x7f) return 1
  if (cp <= 0x7ff) return 2
  if (cp <= 0xffff) return 3
  return 4
}

/** Splits UTF-8 text into valid chunks of at most `maxBytes` raw UTF-8 bytes without splitting code points. */
export function splitUtf8Chunks(
  text: string,
  maxBytes = OSC_7599_MAX_CHUNK_BYTES,
): string[] {
  if (!text) return []
  const limit = Math.max(4, Math.floor(maxBytes))
  const chunks: string[] = []
  let start = 0
  let idx = 0
  let chunkBytes = 0

  while (idx < text.length) {
    const cp = text.codePointAt(idx)!
    const step = cp > 0xffff ? 2 : 1
    const cpBytes = utf8CodePointLength(cp)
    if (chunkBytes + cpBytes > limit && idx > start) {
      chunks.push(text.slice(start, idx))
      start = idx
      chunkBytes = 0
    }
    chunkBytes += cpBytes
    idx += step
  }
  if (start < text.length) {
    chunks.push(text.slice(start))
  }
  return chunks
}

function sanitizeControlId(id: string | undefined): string {
  if (!id) return ''
  return id.replace(INVALID_ID_CHAR_RE, '').slice(0, OSC_7599_MAX_ID_BYTES)
}

/** Encodes a single BEL-terminated `OSC 7599` v1 frame. */
export function encodeOsc7599Frame(
  op: Osc7599Op,
  seq: number,
  payload = '',
): string {
  if (!Number.isSafeInteger(seq) || seq < 0) {
    throw new RangeError(
      `OSC 7599 seq must be a non-negative safe integer: ${seq}`,
    )
  }
  const encoded =
    op === 'k' || op === 't' || op === 'c'
      ? Buffer.from(payload, 'utf8').toString('base64url')
      : sanitizeControlId(payload)
  return `${OSC_7599_PREFIX}${OSC_7599_VERSION}:${op}:${seq}:${encoded}\x07`
}
