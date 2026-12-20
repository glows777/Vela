/**
 * Binary WebSocket PTY frame codec matching the locked §3.1 contract and
 * `apps/mobile/Packages/VelaMobile/Sources/VelaProtocol/PTYFrameCodec.swift`.
 *
 * Wire layout: `[u8 kind][u16 BE streamIdLen][utf8 streamId][raw payload bytes]`
 * - `0x01`: Server -> Client PTY output
 * - `0x02`: Client -> Server PTY raw input
 * - `0x03`: Client -> Server PTY `automatic_input`
 */

export const PTY_FRAME_KIND_OUT = 0x01
export const PTY_FRAME_KIND_IN = 0x02
export const PTY_FRAME_KIND_AUTO_IN = 0x03

const PTY_FRAME_HEADER_BYTES = 3
const PTY_MAX_STREAM_ID_BYTES = 0xffff

type PtyFrameKind =
  | typeof PTY_FRAME_KIND_OUT
  | typeof PTY_FRAME_KIND_IN
  | typeof PTY_FRAME_KIND_AUTO_IN

export type PtyFrame = {
  kind: PtyFrameKind
  streamId: string
  payload: Uint8Array
}

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

function isValidKind(raw: number): raw is PtyFrameKind {
  return (
    raw === PTY_FRAME_KIND_OUT ||
    raw === PTY_FRAME_KIND_IN ||
    raw === PTY_FRAME_KIND_AUTO_IN
  )
}

export function encodePtyFrame(frame: PtyFrame): Uint8Array {
  if (!isValidKind(frame.kind)) {
    throw new RangeError(
      `Unknown PTY frame kind byte 0x${Number(frame.kind).toString(16).padStart(2, '0')}`,
    )
  }
  const streamBytes = utf8Encoder.encode(frame.streamId)
  if (streamBytes.byteLength === 0) {
    throw new TypeError('PTY frame streamId must not be empty')
  }
  if (streamBytes.byteLength > PTY_MAX_STREAM_ID_BYTES) {
    throw new RangeError(
      `PTY frame streamId is ${streamBytes.byteLength} bytes, exceeding the ${PTY_MAX_STREAM_ID_BYTES}-byte wire limit`,
    )
  }

  const out = new Uint8Array(
    PTY_FRAME_HEADER_BYTES + streamBytes.byteLength + frame.payload.byteLength,
  )
  out[0] = frame.kind
  out[1] = (streamBytes.byteLength >>> 8) & 0xff
  out[2] = streamBytes.byteLength & 0xff
  out.set(streamBytes, PTY_FRAME_HEADER_BYTES)
  out.set(frame.payload, PTY_FRAME_HEADER_BYTES + streamBytes.byteLength)
  return out
}

export function decodePtyFrame(data: Uint8Array | ArrayBuffer): PtyFrame {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
  if (bytes.byteLength < PTY_FRAME_HEADER_BYTES) {
    throw new RangeError(
      `PTY frame is truncated: expected at least ${PTY_FRAME_HEADER_BYTES} header bytes, got ${bytes.byteLength}`,
    )
  }

  const rawKind = bytes[0]!
  if (!isValidKind(rawKind)) {
    throw new RangeError(
      `Unknown PTY frame kind byte 0x${rawKind.toString(16).padStart(2, '0')}`,
    )
  }

  const streamLength = (bytes[1]! << 8) | bytes[2]!
  if (streamLength === 0) {
    throw new TypeError('PTY frame streamId must not be empty')
  }

  const remaining = bytes.byteLength - PTY_FRAME_HEADER_BYTES
  if (streamLength > remaining) {
    throw new RangeError(
      `PTY frame streamId is truncated: header declares ${streamLength} bytes but only ${remaining} remain`,
    )
  }

  const streamBytes = bytes.subarray(
    PTY_FRAME_HEADER_BYTES,
    PTY_FRAME_HEADER_BYTES + streamLength,
  )
  let streamId: string
  try {
    streamId = utf8Decoder.decode(streamBytes)
  } catch {
    throw new TypeError('PTY frame streamId bytes are not valid UTF-8')
  }

  const payload = bytes.subarray(PTY_FRAME_HEADER_BYTES + streamLength)
  return { kind: rawKind, streamId, payload }
}
