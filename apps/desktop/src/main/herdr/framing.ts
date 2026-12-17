/**
 * herdr-core 9-byte framed wire codec (`schema/README.md`, generation 1).
 * Layout: `[channel u32 LE][kind u8][len u32 LE][payload]`, max payload 16 MiB.
 */

export const FRAME_HEADER_BYTES = 9
export const MAX_FRAME_PAYLOAD_BYTES = 16 * 1024 * 1024

export const FRAME_DATA = 0
export const FRAME_CREDIT = 1
export const FRAME_CLOSE = 2
export const FRAME_RESIZE = 3
export const FRAME_FOCUS = 4
export const FRAME_FACTS = 5
export const FRAME_AUTOMATIC_INPUT = 6
export const FRAME_SIZE_CONTROL = 7

export type HerdrFrame = {
  channel: number
  kind: number
  payload: Uint8Array
}

const ENCODER = new TextEncoder()
const DECODER = new TextDecoder()
const EMPTY_BYTES = new Uint8Array(0)
const SHRINK_THRESHOLD = 65_536
const INITIAL_CAPACITY = 4096

function assertUintRange(
  value: number,
  name: string,
  min: number,
  max: number,
): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer in [${min}, ${max}]`)
  }
}

export function encodeFrame(
  channel: number,
  kind: number,
  payload: Uint8Array | string = EMPTY_BYTES,
): Uint8Array {
  assertUintRange(channel, 'channel', 0, 0xffff_ffff)
  assertUintRange(kind, 'kind', 0, 0xff)
  const body = typeof payload === 'string' ? ENCODER.encode(payload) : payload
  const length = body.byteLength
  if (length > MAX_FRAME_PAYLOAD_BYTES) {
    throw new RangeError(
      `Frame payload of ${length} bytes exceeds ${MAX_FRAME_PAYLOAD_BYTES}-byte limit`,
    )
  }
  const frame = new Uint8Array(FRAME_HEADER_BYTES + length)
  frame[0] = channel & 0xff
  frame[1] = (channel >>> 8) & 0xff
  frame[2] = (channel >>> 16) & 0xff
  frame[3] = (channel >>> 24) & 0xff
  frame[4] = kind
  frame[5] = length & 0xff
  frame[6] = (length >>> 8) & 0xff
  frame[7] = (length >>> 16) & 0xff
  frame[8] = (length >>> 24) & 0xff
  frame.set(body, FRAME_HEADER_BYTES)
  return frame
}

export function encodeData(
  channel: number,
  payload: Uint8Array | string,
): Uint8Array {
  return encodeFrame(channel, FRAME_DATA, payload)
}

export function encodeAutomaticInput(
  channel: number,
  payload: Uint8Array | string,
): Uint8Array {
  return encodeFrame(channel, FRAME_AUTOMATIC_INPUT, payload)
}

export function encodeCredit(channel: number, bytes: number): Uint8Array {
  assertUintRange(bytes, 'credit bytes', 0, 0xffff_ffff)
  const payload = new Uint8Array(4)
  new DataView(payload.buffer).setUint32(0, bytes, true)
  return encodeFrame(channel, FRAME_CREDIT, payload)
}

export function encodeResize(
  channel: number,
  cols: number,
  rows: number,
): Uint8Array {
  assertUintRange(cols, 'cols', 0, 0xffff)
  assertUintRange(rows, 'rows', 0, 0xffff)
  const payload = new Uint8Array(4)
  const view = new DataView(payload.buffer)
  view.setUint16(0, cols, true)
  view.setUint16(2, rows, true)
  return encodeFrame(channel, FRAME_RESIZE, payload)
}

export function encodeFocus(channel: number, focused: boolean): Uint8Array {
  return encodeFrame(channel, FRAME_FOCUS, new Uint8Array([focused ? 1 : 0]))
}

export function encodeClose(channel: number): Uint8Array {
  return encodeFrame(channel, FRAME_CLOSE, EMPTY_BYTES)
}

export function decodeResize(
  payload: Uint8Array,
): { cols: number; rows: number } | null {
  if (payload.byteLength !== 4) return null
  const view = new DataView(payload.buffer, payload.byteOffset, 4)
  return { cols: view.getUint16(0, true), rows: view.getUint16(2, true) }
}

export function decodeSizeControl(
  payload: Uint8Array,
): { cols: number; rows: number; leads: boolean } | null {
  if (payload.byteLength !== 5) return null
  const view = new DataView(payload.buffer, payload.byteOffset, 5)
  return {
    cols: view.getUint16(0, true),
    rows: view.getUint16(2, true),
    leads: (payload[4]! & 1) !== 0,
  }
}

export function decodeCloseReason(
  payload: Uint8Array,
): Record<string, unknown> | null {
  if (payload.byteLength === 0) return null
  try {
    const parsed: unknown = JSON.parse(DECODER.decode(payload))
    return typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function nextCapacity(current: number, needed: number): number {
  let cap = Math.max(INITIAL_CAPACITY, current * 2)
  while (cap < needed) cap *= 2
  return cap
}

/**
 * Incremental reader for framed `herdr-core` streams.
 * Scans directly in incoming chunks when no tail is buffered, copies only each
 * frame payload so callers never alias a shared Node socket slab, and stops on
 * the first frame exceeding `maxPayloadBytes`.
 */
export class FrameReader {
  private pending: Uint8Array = EMPTY_BYTES
  private pendingOffset = 0
  private pendingEnd = 0
  private feeding = false
  private failed = false
  private readonly queued: Uint8Array[] = []

  constructor(
    private readonly onFrame: (frame: HerdrFrame) => void,
    private readonly onError: (error: Error) => void,
    private readonly maxPayloadBytes = MAX_FRAME_PAYLOAD_BYTES,
  ) {}

  push(chunk: Uint8Array): void {
    if (this.failed || chunk.byteLength === 0) return
    if (this.feeding) {
      this.queued.push(new Uint8Array(chunk))
      return
    }
    this.feeding = true
    try {
      this.process(chunk)
      while (!this.failed && this.queued.length > 0) {
        this.process(this.queued.shift()!)
      }
    } finally {
      this.feeding = false
      if (this.failed) this.queued.length = 0
    }
  }

  private process(chunk: Uint8Array): void {
    if (this.failed || chunk.byteLength === 0) return
    const held = this.pendingEnd - this.pendingOffset
    let buffer: Uint8Array
    let offset: number
    let end: number
    if (held === 0) {
      buffer = chunk
      offset = 0
      end = chunk.byteLength
    } else {
      const needed = held + chunk.byteLength
      if (this.pending.byteLength - this.pendingEnd >= chunk.byteLength) {
        this.pending.set(chunk, this.pendingEnd)
        this.pendingEnd += chunk.byteLength
      } else if (this.pending.byteLength >= needed) {
        this.pending.copyWithin(0, this.pendingOffset, this.pendingEnd)
        this.pending.set(chunk, held)
        this.pendingOffset = 0
        this.pendingEnd = needed
      } else {
        const grown = new Uint8Array(
          nextCapacity(this.pending.byteLength, needed),
        )
        grown.set(this.pending.subarray(this.pendingOffset, this.pendingEnd), 0)
        grown.set(chunk, held)
        this.pending = grown
        this.pendingOffset = 0
        this.pendingEnd = needed
      }
      buffer = this.pending
      offset = this.pendingOffset
      end = this.pendingEnd
    }

    const frames: HerdrFrame[] = []
    while (end - offset >= FRAME_HEADER_BYTES) {
      const length =
        (buffer[offset + 5]! |
          (buffer[offset + 6]! << 8) |
          (buffer[offset + 7]! << 16) |
          (buffer[offset + 8]! << 24)) >>>
        0
      if (length > this.maxPayloadBytes) {
        this.failed = true
        this.pending = EMPTY_BYTES
        this.pendingOffset = 0
        this.pendingEnd = 0
        for (const frame of frames) this.onFrame(frame)
        this.onError(
          new RangeError(
            `Received ${length}-byte frame exceeding ${this.maxPayloadBytes}-byte limit`,
          ),
        )
        return
      }
      if (end - offset < FRAME_HEADER_BYTES + length) break
      const channel =
        (buffer[offset]! |
          (buffer[offset + 1]! << 8) |
          (buffer[offset + 2]! << 16) |
          (buffer[offset + 3]! << 24)) >>>
        0
      const payload = new Uint8Array(
        buffer.subarray(
          offset + FRAME_HEADER_BYTES,
          offset + FRAME_HEADER_BYTES + length,
        ),
      )
      frames.push({ channel, kind: buffer[offset + 4]!, payload })
      offset += FRAME_HEADER_BYTES + length
    }

    this.retainTail(buffer, offset, end)
    for (const frame of frames) {
      if (this.failed) return
      this.onFrame(frame)
    }
  }

  private retainTail(buffer: Uint8Array, offset: number, end: number): void {
    const remaining = end - offset
    if (remaining === 0) {
      this.pendingOffset = 0
      this.pendingEnd = 0
      if (this.pending.byteLength > SHRINK_THRESHOLD) this.pending = EMPTY_BYTES
      return
    }
    if (buffer === this.pending) {
      if (
        this.pending.byteLength > SHRINK_THRESHOLD &&
        remaining <= INITIAL_CAPACITY
      ) {
        const shrunk = new Uint8Array(INITIAL_CAPACITY)
        shrunk.set(buffer.subarray(offset, end), 0)
        this.pending = shrunk
        this.pendingOffset = 0
        this.pendingEnd = remaining
      } else {
        this.pendingOffset = offset
        this.pendingEnd = end
      }
      return
    }
    if (
      this.pending.byteLength < remaining ||
      (this.pending.byteLength > SHRINK_THRESHOLD &&
        remaining <= INITIAL_CAPACITY)
    ) {
      this.pending = new Uint8Array(nextCapacity(0, remaining))
    }
    this.pending.set(buffer.subarray(offset, end), 0)
    this.pendingOffset = 0
    this.pendingEnd = remaining
  }
}

/** Splits UTF-8 byte streams on `\n` with a strict line-byte ceiling (for event channels). */
export class LineReader {
  private chunks: Uint8Array[] = []
  private bufferedBytes = 0
  private failed = false

  constructor(
    private readonly onLine: (line: string) => void,
    private readonly onTooLong: (bytes: number) => void,
    private readonly maxLineBytes = 4 * 1024 * 1024,
  ) {}

  push(chunk: Uint8Array): void {
    if (this.failed || chunk.byteLength === 0) return
    let start = 0
    while (start < chunk.byteLength) {
      const nl = chunk.indexOf(0x0a, start)
      if (nl === -1) {
        const tail = chunk.subarray(start)
        this.bufferedBytes += tail.byteLength
        if (this.bufferedBytes > this.maxLineBytes) {
          this.fail()
          return
        }
        this.chunks.push(new Uint8Array(tail))
        return
      }
      const part = chunk.subarray(start, nl)
      const total = this.bufferedBytes + part.byteLength
      if (total > this.maxLineBytes) {
        this.bufferedBytes = total
        this.fail()
        return
      }
      let lineBytes: Uint8Array
      if (this.chunks.length === 0) {
        lineBytes = part
      } else {
        lineBytes = new Uint8Array(total)
        let pos = 0
        for (const held of this.chunks) {
          lineBytes.set(held, pos)
          pos += held.byteLength
        }
        lineBytes.set(part, pos)
        this.chunks = []
        this.bufferedBytes = 0
      }
      const end =
        lineBytes.byteLength > 0 && lineBytes[lineBytes.byteLength - 1] === 0x0d
          ? lineBytes.byteLength - 1
          : lineBytes.byteLength
      this.onLine(DECODER.decode(lineBytes.subarray(0, end)))
      if (this.failed) return
      start = nl + 1
    }
  }

  private fail(): void {
    const bytes = this.bufferedBytes
    this.failed = true
    this.chunks = []
    this.bufferedBytes = 0
    this.onTooLong(bytes)
  }
}
