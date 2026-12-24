/**
 * In-band `OSC 7599` structured live-streaming codec over `herdr-core` PTY streams.
 *
 * Wire format: `\x1b]7599;v1:<op>:<seq>:<payload>(\x07|\x1b\\)`
 *   - `s`: `turn_start`       (optional ASCII turnId <= 64 B)
 *   - `k`: `thinking_delta`   (base64url UTF-8 chunk, sender <= 384 raw B)
 *   - `t`: `text_delta`       (base64url UTF-8 chunk, sender <= 384 raw B)
 *   - `c`: `commentary_delta` (base64url UTF-8 chunk, sender <= 384 raw B)
 *   - `u`: `tool_start`       (optional ASCII toolId <= 64 B; engages anti-spoofing gate)
 *   - `v`: `tool_end`         (matching ASCII toolId <= 64 B; releases anti-spoofing gate)
 *   - `e`: `turn_end`         (optional ASCII turnId <= 64 B)
 */

export type Osc7599Op = 's' | 'k' | 't' | 'c' | 'u' | 'v' | 'e'

export type HerdrStructuredDelta =
  | { type: 'turn_start'; turnId?: string; seq?: number }
  | { type: 'thinking_delta'; delta: string; seq?: number }
  | { type: 'text_delta'; delta: string; seq?: number }
  | { type: 'commentary_delta'; delta: string; seq?: number }
  | { type: 'tool_start'; toolId?: string; seq?: number }
  | { type: 'tool_end'; toolId?: string; seq?: number }
  | { type: 'turn_end'; seq?: number }

const OSC_7599_PREFIX = '\x1b]7599;'
const OSC_7599_VERSION = 'v1'
export const OSC_7599_MAX_FRAME_BYTES = 2048
export const OSC_7599_MAX_CHUNK_BYTES = 384
const OSC_7599_MAX_ID_BYTES = 64

const PREFIX_BYTES = Buffer.from(OSC_7599_PREFIX, 'ascii')
const BEL = 0x07
const LF = 0x0a
const CR = 0x0d
const CAN = 0x18
const SUB = 0x1a
const ESC = 0x1b
const BACKSLASH = 0x5c
const RBRACKET = 0x5d
const MAX_ACTIVE_TOOLS = 64

const SEQ_RE = /^(?:0|[1-9]\d{0,15})$/
const BASE64URL_RE = /^[A-Za-z0-9_-]*$/
const ASCII_ID_RE = /^[!-~]*$/
const INVALID_ID_CHAR_RE = /[^!-~]/g
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

enum ParserState {
  Idle = 0,
  Prefix = 1,
  Body = 2,
  BodyEsc = 3,
  Overflow = 4,
  OverflowEsc = 5,
}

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

/** Encodes a `HerdrStructuredDelta` into one or more bounded (`<= 384` raw UTF-8 B) `OSC 7599` frames. */
export function encodeOsc7599Delta(
  delta: HerdrStructuredDelta,
  nextSeq: () => number,
  maxChunkBytes = OSC_7599_MAX_CHUNK_BYTES,
): string[] {
  switch (delta.type) {
    case 'turn_start':
      return [encodeOsc7599Frame('s', nextSeq(), delta.turnId ?? '')]
    case 'thinking_delta':
      return splitUtf8Chunks(delta.delta, maxChunkBytes).map((chunk) =>
        encodeOsc7599Frame('k', nextSeq(), chunk),
      )
    case 'text_delta':
      return splitUtf8Chunks(delta.delta, maxChunkBytes).map((chunk) =>
        encodeOsc7599Frame('t', nextSeq(), chunk),
      )
    case 'commentary_delta':
      return splitUtf8Chunks(delta.delta, maxChunkBytes).map((chunk) =>
        encodeOsc7599Frame('c', nextSeq(), chunk),
      )
    case 'tool_start':
      return [encodeOsc7599Frame('u', nextSeq(), delta.toolId ?? '')]
    case 'tool_end':
      return [encodeOsc7599Frame('v', nextSeq(), delta.toolId ?? '')]
    case 'turn_end':
      return [encodeOsc7599Frame('e', nextSeq(), '')]
  }
}

export type Osc7599DecoderOptions = {
  maxFrameBytes?: number
}

/**
 * Stateful byte-stream decoder for `OSC 7599` frames arriving across arbitrary PTY chunks.
 * Enforces frame size cap (2048 B), strict base64url + UTF-8 decoding, monotonic `seq`,
 * and `tool_start..tool_end` anti-spoofing suppression without corrupting `lastSeq`.
 */
export class Osc7599Decoder {
  private readonly maxFrameBytes: number
  private readonly maxBodyBytes: number
  private readonly bodyBuf: Uint8Array

  private state: ParserState = ParserState.Idle
  private matchIdx = 0
  private bodyLen = 0

  private lastSeq = -1
  private activeTurnId: string | null = null
  private turnEnded = false
  private readonly activeToolIds = new Set<string>()
  private anonymousToolDepth = 0

  constructor(options?: Osc7599DecoderOptions) {
    this.maxFrameBytes = Math.max(
      32,
      Math.floor(options?.maxFrameBytes ?? OSC_7599_MAX_FRAME_BYTES),
    )
    // Reserve prefix (`\x1b]7599;`) + minimum 1-byte terminator (BEL `\x07`).
    this.maxBodyBytes = this.maxFrameBytes - PREFIX_BYTES.length - 1
    this.bodyBuf = new Uint8Array(this.maxBodyBytes)
  }

  get inTool(): boolean {
    return this.activeToolIds.size > 0 || this.anonymousToolDepth > 0
  }

  reset(): void {
    this.state = ParserState.Idle
    this.matchIdx = 0
    this.bodyLen = 0
    this.lastSeq = -1
    this.activeTurnId = null
    this.turnEnded = false
    this.activeToolIds.clear()
    this.anonymousToolDepth = 0
  }

  feed(chunk: Uint8Array | string): HerdrStructuredDelta[] {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    if (bytes.byteLength === 0) return []
    const deltas: HerdrStructuredDelta[] = []

    for (let i = 0; i < bytes.byteLength; i++) {
      const b = bytes[i]!
      switch (this.state) {
        case ParserState.Idle:
          if (b === ESC) {
            this.state = ParserState.Prefix
            this.matchIdx = 1
          }
          break

        case ParserState.Prefix:
          if (b === PREFIX_BYTES[this.matchIdx]) {
            this.matchIdx++
            if (this.matchIdx === PREFIX_BYTES.length) {
              this.state = ParserState.Body
              this.bodyLen = 0
            }
          } else if (b === ESC) {
            this.matchIdx = 1
          } else {
            this.state = ParserState.Idle
            this.matchIdx = 0
          }
          break

        case ParserState.Body:
          if (b === BEL) {
            const parsed = this.finalizeBody(1)
            if (parsed) deltas.push(parsed)
          } else if (b === ESC) {
            this.state = ParserState.BodyEsc
          } else if (b === CAN || b === SUB || b === LF || b === CR) {
            this.state = ParserState.Idle
            this.bodyLen = 0
          } else if (
            b < 0x20 ||
            b > 0x7e ||
            this.bodyLen >= this.maxBodyBytes
          ) {
            this.state = ParserState.Overflow
            this.bodyLen = 0
          } else {
            this.bodyBuf[this.bodyLen++] = b
          }
          break

        case ParserState.BodyEsc:
          if (b === BACKSLASH) {
            const parsed = this.finalizeBody(2)
            if (parsed) deltas.push(parsed)
          } else if (b === RBRACKET) {
            this.bodyLen = 0
            this.state = ParserState.Prefix
            this.matchIdx = 2
          } else if (b === ESC) {
            this.bodyLen = 0
            this.state = ParserState.Prefix
            this.matchIdx = 1
          } else {
            this.bodyLen = 0
            this.state = ParserState.Idle
          }
          break

        case ParserState.Overflow:
          if (b === BEL || b === CAN || b === SUB || b === LF || b === CR) {
            this.state = ParserState.Idle
          } else if (b === ESC) {
            this.state = ParserState.OverflowEsc
          }
          break

        case ParserState.OverflowEsc:
          if (b === BACKSLASH) {
            this.state = ParserState.Idle
          } else if (b === RBRACKET) {
            this.state = ParserState.Prefix
            this.matchIdx = 2
          } else if (b === ESC) {
            this.state = ParserState.Prefix
            this.matchIdx = 1
          } else {
            this.state = ParserState.Idle
          }
          break
      }
    }

    return deltas
  }

  private finalizeBody(terminatorBytes: number): HerdrStructuredDelta | null {
    const len = this.bodyLen
    this.bodyLen = 0
    this.state = ParserState.Idle
    if (PREFIX_BYTES.length + len + terminatorBytes > this.maxFrameBytes) {
      return null
    }
    const raw = Buffer.from(
      this.bodyBuf.buffer,
      this.bodyBuf.byteOffset,
      len,
    ).toString('ascii')
    return this.parseAndFilter(raw)
  }

  private parseAndFilter(body: string): HerdrStructuredDelta | null {
    const c1 = body.indexOf(':')
    if (c1 < 0) return null
    const c2 = body.indexOf(':', c1 + 1)
    if (c2 < 0) return null
    const c3 = body.indexOf(':', c2 + 1)
    if (c3 < 0) return null

    if (body.slice(0, c1) !== OSC_7599_VERSION) return null
    const op = body.slice(c1 + 1, c2)
    if (
      op !== 's' &&
      op !== 'k' &&
      op !== 't' &&
      op !== 'c' &&
      op !== 'u' &&
      op !== 'v' &&
      op !== 'e'
    ) {
      return null
    }

    const seqStr = body.slice(c2 + 1, c3)
    if (!SEQ_RE.test(seqStr)) return null
    const seq = Number(seqStr)
    if (!Number.isSafeInteger(seq) || seq < 0) return null

    const payload = body.slice(c3 + 1)
    const isTextOp = op === 'k' || op === 't' || op === 'c'
    let decodedText = ''
    if (isTextOp) {
      if (payload.length % 4 === 1 || !BASE64URL_RE.test(payload)) return null
      try {
        decodedText = UTF8_DECODER.decode(Buffer.from(payload, 'base64url'))
      } catch {
        return null
      }
    } else if (
      payload.length > OSC_7599_MAX_ID_BYTES ||
      !ASCII_ID_RE.test(payload)
    ) {
      return null
    }

    // Anti-spoofing gate: while any tool is executing, suppress text/thinking/commentary
    // and turn boundaries without advancing `lastSeq`, and only accept matching `tool_end`.
    if (this.inTool) {
      if (op === 'v') {
        if (seq <= this.lastSeq) return null
        if (payload) {
          if (!this.activeToolIds.has(payload)) return null
          this.activeToolIds.delete(payload)
          this.lastSeq = seq
          return { type: 'tool_end', toolId: payload, seq }
        }
        if (this.anonymousToolDepth <= 0) return null
        this.anonymousToolDepth--
        this.lastSeq = seq
        return { type: 'tool_end', seq }
      }
      if (op === 'u') {
        // Tightly bound nested tool starts to the immediate next sequence number
        // so spoofed arbitrary-seq `u` payloads cannot poison `lastSeq` or `activeToolIds`.
        if (
          seq !== this.lastSeq + 1 ||
          this.activeToolIds.size + this.anonymousToolDepth >= MAX_ACTIVE_TOOLS
        ) {
          return null
        }
        if (payload) this.activeToolIds.add(payload)
        else this.anonymousToolDepth++
        this.lastSeq = seq
        return payload
          ? { type: 'tool_start', toolId: payload, seq }
          : { type: 'tool_start', seq }
      }
      return null
    }

    if (op === 's') {
      const canResetSeq =
        this.lastSeq < 0 ||
        this.turnEnded ||
        (Boolean(payload) && payload !== this.activeTurnId)
      if (!canResetSeq && seq <= this.lastSeq) return null
      this.lastSeq = seq
      this.activeTurnId = payload || null
      this.turnEnded = false
      return payload
        ? { type: 'turn_start', turnId: payload, seq }
        : { type: 'turn_start', seq }
    }

    // After `turn_end`, reject all non-`turn_start` frames until a fresh `turn_start` (`s`).
    if (this.turnEnded) return null
    // Drop unmatched `tool_end` when no tool is open so stray `v` never promotes structured mode.
    if (op === 'v') return null
    if (seq <= this.lastSeq) return null
    this.lastSeq = seq

    if (op === 'u') {
      if (payload) this.activeToolIds.add(payload)
      else this.anonymousToolDepth++
      return payload
        ? { type: 'tool_start', toolId: payload, seq }
        : { type: 'tool_start', seq }
    }
    if (op === 'e') {
      this.turnEnded = true
      return { type: 'turn_end', seq }
    }

    if (op === 'k') return { type: 'thinking_delta', delta: decodedText, seq }
    if (op === 'c') {
      return { type: 'commentary_delta', delta: decodedText, seq }
    }
    return { type: 'text_delta', delta: decodedText, seq }
  }
}
