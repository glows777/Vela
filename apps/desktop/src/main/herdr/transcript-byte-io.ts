/**
 * Local (`O_NOFOLLOW`, `nlink === 1`, bounded `readSync`) byte-window reader and
 * shared byte-window types/constants for transcripts larger than `herdr-core`'s
 * 64 MiB whole-file `file.read` limit.
 */

import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  type Stats,
} from 'node:fs'
import type { IndexedLine, TranscriptEngine } from './parsers/types.ts'
import {
  compactOversizedLine,
  salvageTruncatedOversizedLine,
} from './transcript-byte-salvage.ts'

export const LARGE_TRANSCRIPT_THRESHOLD_BYTES = 64 * 1024 * 1024
export const BYTE_WINDOW_TARGET_BYTES = 2 * 1024 * 1024
const BYTE_WINDOW_CHUNK_BYTES = 256 * 1024
const MAX_SINGLE_LINE_READ_BYTES = 8 * 1024 * 1024
export const REMOTE_MAX_WINDOW_BYTES = 4 * 1024 * 1024
export const REMOTE_MAX_SINGLE_LINE_BYTES = 2 * 1024 * 1024
export const TAIL_FINGERPRINT_BYTES = 4096
const OVERSIZE_HEAD_BYTES = 64 * 1024
const OVERSIZE_TAIL_BYTES = 4 * 1024

const OVER_64MB_RE = /\bis over 64\s*MB\b/i
const RAW_REMOTE_READER_ERR_RE =
  /\b(?:python3|traceback \(most recent call last\)|vela[-_]byte[-_]win|os\.lstat|os\.open)\b/i

export const LARGE_TRANSCRIPT_UNREADABLE_MESSAGE =
  'Unable to load this large transcript right now. Open Terminal to view it.'

type ByteWindowOptions = {
  targetBytes?: number
  maxSingleLineReadBytes?: number
  expectedIdentity?: ByteWindowIdentity
}

export type ByteWindowIdentity = {
  dev: string
  ino: string
}

export type ByteWindowPage = {
  fileSize: number
  identity: ByteWindowIdentity
  windowStartByte: number
  windowEndByte: number
  fingerprint: string
  lines: IndexedLine[]
}

export type ByteWindowTailResult =
  | { kind: 'unchanged'; fileSize: number }
  | { kind: 'reset' }
  | { kind: 'append'; page: ByteWindowPage }

type ByteSpan = { start: number; end: number }

export function isOver64MbError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return OVER_64MB_RE.test(message)
}

/**
 * Masks `is over 64 MB` and internal remote-reader failures behind a concise
 * user-facing fallback while leaving actionable errors (e.g. `EACCES`, SSH drop)
 * intact for callers that surface them.
 */
export function sanitizeTranscriptError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  if (OVER_64MB_RE.test(message) || RAW_REMOTE_READER_ERR_RE.test(message)) {
    return LARGE_TRANSCRIPT_UNREADABLE_MESSAGE
  }
  return message
}

function readExact(fd: number, buf: Buffer, position: number, len: number) {
  let offset = 0
  while (offset < len) {
    const n = readSync(fd, buf, offset, len - offset, position + offset)
    if (n <= 0) break
    offset += n
  }
  return offset
}

function withLocalRegularFd<T>(
  safePath: string,
  fn: (fd: number, stat: Stats) => T,
): T | null {
  if (!safePath || safePath.includes('\0')) return null
  const flags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0)
  let fd: number
  try {
    fd = openSync(safePath, flags)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw err
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) {
      throw new Error(`Transcript path is not a regular file: ${safePath}`)
    }
    if (stat.nlink !== 1) {
      throw new Error(
        `Transcript path must not have multiple hard links: ${safePath}`,
      )
    }
    return fn(fd, stat)
  } finally {
    closeSync(fd)
  }
}

/** Returns local regular-file byte size, or `null` when the file does not exist locally. */
export function statLocalTranscriptSize(safePath: string): number | null {
  return withLocalRegularFd(safePath, (_fd, stat) => stat.size)
}

function readLocalFingerprint(fd: number, endByte: number): string {
  if (endByte <= 0) return ''
  const len = Math.min(TAIL_FINGERPRINT_BYTES, endByte)
  const buf = Buffer.allocUnsafe(len)
  const got = readExact(fd, buf, endByte - len, len)
  return buf.subarray(0, got).toString('hex')
}

function findLastNewlineBefore(
  fd: number,
  endByte: number,
  chunkBuf: Buffer,
): number {
  let cursor = endByte
  while (cursor > 0) {
    const start = Math.max(0, cursor - chunkBuf.byteLength)
    const got = readExact(fd, chunkBuf, start, cursor - start)
    if (got <= 0) return -1
    const idx = chunkBuf.subarray(0, got).lastIndexOf(0x0a)
    if (idx >= 0) return start + idx
    cursor = start
  }
  return -1
}

function findNextNewlineFrom(
  fd: number,
  startByte: number,
  fileSize: number,
  chunkBuf: Buffer,
): number {
  let cursor = startByte
  while (cursor < fileSize) {
    const len = Math.min(chunkBuf.byteLength, fileSize - cursor)
    const got = readExact(fd, chunkBuf, cursor, len)
    if (got <= 0) return -1
    const idx = chunkBuf.subarray(0, got).indexOf(0x0a)
    if (idx >= 0) return cursor + idx
    cursor += got
  }
  return -1
}

function decodeLineAtSpan(
  fd: number,
  span: ByteSpan,
  engine: TranscriptEngine,
  targetBytes: number,
  maxSingleLineReadBytes: number,
): IndexedLine | null {
  const rawLen = span.end - span.start
  if (rawLen <= 0) return null
  if (rawLen > maxSingleLineReadBytes) {
    const headLen = Math.min(OVERSIZE_HEAD_BYTES, rawLen)
    const tailLen = Math.min(OVERSIZE_TAIL_BYTES, rawLen)
    const headBuf = Buffer.allocUnsafe(headLen)
    const tailBuf = Buffer.allocUnsafe(tailLen)
    const headGot = readExact(fd, headBuf, span.start, headLen)
    const tailGot = readExact(fd, tailBuf, span.end - tailLen, tailLen)
    const salvaged = salvageTruncatedOversizedLine(
      headBuf.subarray(0, headGot),
      tailBuf.subarray(0, tailGot),
      engine,
    )
    return salvaged ? { lineNumber: span.start + 1, text: salvaged } : null
  }
  const buf = Buffer.allocUnsafe(rawLen)
  const got = readExact(fd, buf, span.start, rawLen)
  let slice = buf.subarray(0, got)
  if (slice.length > 0 && slice[slice.length - 1] === 0x0d) {
    slice = slice.subarray(0, slice.length - 1)
  }
  if (slice.length === 0) return null
  const text = slice.toString('utf8')
  const finalText =
    slice.length > targetBytes ? compactOversizedLine(text, engine) : text
  return finalText ? { lineNumber: span.start + 1, text: finalText } : null
}

/**
 * Reads a bounded backward page of complete `\n`-terminated lines ending at
 * `endByte` (or at the last complete `\n` before EOF when `endByte` is omitted).
 * Always advances by at least 1 complete line even when that line exceeds `targetBytes`.
 */
export function readLocalBackwardPage(
  safePath: string,
  engine: TranscriptEngine,
  endByte: number | undefined,
  pageSize: number,
  options?: ByteWindowOptions,
): ByteWindowPage | 'shrunk' | null {
  const targetBytes = options?.targetBytes ?? BYTE_WINDOW_TARGET_BYTES
  const maxSingleLineReadBytes =
    options?.maxSingleLineReadBytes ?? MAX_SINGLE_LINE_READ_BYTES
  const expectedIdentity = options?.expectedIdentity
  return withLocalRegularFd(safePath, (fd, stat) => {
    const fileSize = stat.size
    const identity: ByteWindowIdentity = {
      dev: String(stat.dev),
      ino: String(stat.ino),
    }
    if (
      endByte !== undefined &&
      (fileSize < endByte ||
        (expectedIdentity &&
          (identity.dev !== expectedIdentity.dev ||
            identity.ino !== expectedIdentity.ino)))
    ) {
      return 'shrunk' as const
    }
    const chunkBuf = Buffer.allocUnsafe(BYTE_WINDOW_CHUNK_BYTES)
    const windowEndByte =
      endByte === undefined
        ? fileSize <= 0
          ? 0
          : (() => {
              const lastNl = findLastNewlineBefore(fd, fileSize, chunkBuf)
              return lastNl >= 0 ? lastNl + 1 : 0
            })()
        : endByte

    if (windowEndByte <= 0) {
      return {
        fileSize,
        identity,
        windowStartByte: 0,
        windowEndByte: 0,
        fingerprint: '',
        lines: [],
      }
    }

    const spansRev: ByteSpan[] = []
    let cursor = windowEndByte
    while (cursor > 0 && spansRev.length < pageSize) {
      const lineEnd = cursor - 1
      const prevNl = findLastNewlineBefore(fd, lineEnd, chunkBuf)
      const lineStart = prevNl >= 0 ? prevNl + 1 : 0
      spansRev.push({ start: lineStart, end: lineEnd })
      cursor = lineStart
      if (windowEndByte - cursor >= targetBytes) break
    }

    const lines: IndexedLine[] = []
    for (let i = spansRev.length - 1; i >= 0; i--) {
      const entry = decodeLineAtSpan(
        fd,
        spansRev[i]!,
        engine,
        targetBytes,
        maxSingleLineReadBytes,
      )
      if (entry) lines.push(entry)
    }

    return {
      fileSize,
      identity,
      windowStartByte: cursor,
      windowEndByte,
      fingerprint: readLocalFingerprint(fd, windowEndByte),
      lines,
    }
  })
}

/**
 * Incrementally reads newly completed lines starting from `fromByte`.
 * Detects truncation, replacement (`dev`/`ino` change), and in-place rewrites
 * via trailing byte fingerprint comparison.
 */
export function readLocalForwardTail(
  safePath: string,
  engine: TranscriptEngine,
  fromByte: number,
  expectedIdentity: ByteWindowIdentity,
  expectedFingerprint: string,
  pageSize: number,
  options?: ByteWindowOptions,
): ByteWindowTailResult {
  const targetBytes = options?.targetBytes ?? BYTE_WINDOW_TARGET_BYTES
  const maxSingleLineReadBytes =
    options?.maxSingleLineReadBytes ?? MAX_SINGLE_LINE_READ_BYTES
  const outcome = withLocalRegularFd(safePath, (fd, stat) => {
    const dev = String(stat.dev)
    const ino = String(stat.ino)
    if (
      dev !== expectedIdentity.dev ||
      ino !== expectedIdentity.ino ||
      stat.size < fromByte
    ) {
      return { kind: 'reset' } as const
    }
    if (
      fromByte > 0 &&
      readLocalFingerprint(fd, fromByte) !== expectedFingerprint
    ) {
      return { kind: 'reset' } as const
    }
    if (stat.size === fromByte) {
      return { kind: 'unchanged', fileSize: stat.size } as const
    }

    const chunkBuf = Buffer.allocUnsafe(BYTE_WINDOW_CHUNK_BYTES)
    const spans: ByteSpan[] = []
    let cursor = fromByte
    while (cursor < stat.size && spans.length < pageSize) {
      const nl = findNextNewlineFrom(fd, cursor, stat.size, chunkBuf)
      if (nl < 0) break
      spans.push({ start: cursor, end: nl })
      cursor = nl + 1
      if (cursor - fromByte >= targetBytes) break
    }
    if (spans.length === 0) {
      return { kind: 'unchanged', fileSize: stat.size } as const
    }

    const lines: IndexedLine[] = []
    for (const span of spans) {
      const entry = decodeLineAtSpan(
        fd,
        span,
        engine,
        targetBytes,
        maxSingleLineReadBytes,
      )
      if (entry) lines.push(entry)
    }
    return {
      kind: 'append',
      page: {
        fileSize: stat.size,
        identity: { dev, ino },
        windowStartByte: fromByte,
        windowEndByte: cursor,
        fingerprint: readLocalFingerprint(fd, cursor),
        lines,
      },
    } as const
  })
  return outcome ?? { kind: 'reset' }
}
