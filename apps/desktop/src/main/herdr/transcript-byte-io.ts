/**
 * Local (`O_NOFOLLOW`, `nlink === 1`, single-pass adaptive `readSync`)
 * byte-window reader and shared byte-window types/constants for unified
 * Herdr JSONL transcript paging from byte 0 (and remote fallback when
 * `herdr-core`'s 64 MiB `file.read` cap is hit).
 */

import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  type Stats,
} from 'node:fs'
import { assertUnderAllowedRoot } from './parsers/normalize.ts'
import type { IndexedLine, TranscriptEngine } from './parsers/types.ts'
import {
  compactOversizedLine,
  salvageTruncatedOversizedLine,
} from './transcript-byte-salvage.ts'

/** Unified adaptive byte-window threshold: read every local regular transcript from byte 0. */
export const UNIFIED_BYTE_WINDOW_THRESHOLD_BYTES = 0
const ADAPTIVE_MIN_CHUNK_BYTES = 64 * 1024
const ADAPTIVE_MAX_CHUNK_BYTES = 2 * 1024 * 1024
const ADAPTIVE_BYTES_PER_ITEM = 8 * 1024
const COMPACT_LINE_THRESHOLD_BYTES = ADAPTIVE_MAX_CHUNK_BYTES
const BYTE_WINDOW_CHUNK_BYTES = 256 * 1024
const MAX_SINGLE_LINE_READ_BYTES = 8 * 1024 * 1024
export const REMOTE_MAX_WINDOW_BYTES = 4 * 1024 * 1024
export const REMOTE_MAX_SINGLE_LINE_BYTES = 2 * 1024 * 1024
export const TAIL_FINGERPRINT_BYTES = 4096
const OVERSIZE_HEAD_BYTES = 64 * 1024
const OVERSIZE_TAIL_BYTES = 4 * 1024
const AGY_HYDRATE_MAX_BYTES = 2 * 1024 * 1024

const OVER_64MB_RE = /\bis over 64\s*MB\b/i
const RAW_REMOTE_READER_ERR_RE =
  /\b(?:python3|traceback \(most recent call last\)|vela[-_]byte[-_]win|os\.lstat|os\.open)\b/i

export const LARGE_TRANSCRIPT_UNREADABLE_MESSAGE =
  'Unable to load this large transcript right now. Open Terminal to view it.'

/**
 * Adaptive initial byte window sized to requested items/lines:
 * `min(2 MiB, max(64 KiB, want * 8 KiB))`.
 */
export function adaptiveFirstChunkBytes(want: number): number {
  const safeWant = Number.isFinite(want) ? Math.max(1, Math.floor(want)) : 1
  return Math.min(
    ADAPTIVE_MAX_CHUNK_BYTES,
    Math.max(ADAPTIVE_MIN_CHUNK_BYTES, safeWant * ADAPTIVE_BYTES_PER_ITEM),
  )
}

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
  /** Exact number of bytes read from disk during this page operation (local path). */
  bytesRead?: number
}

export type ByteWindowTailResult =
  | { kind: 'unchanged'; fileSize: number }
  | { kind: 'reset' }
  | { kind: 'append'; page: ByteWindowPage }

type CachedChunk = { start: number; end: number; buf: Buffer }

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

export function withLocalRegularFd<T>(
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

function readLocalFingerprint(
  fd: number,
  endByte: number,
): {
  hex: string
  bytesRead: number
} {
  if (endByte <= 0) return { hex: '', bytesRead: 0 }
  const len = Math.min(TAIL_FINGERPRINT_BYTES, endByte)
  const buf = Buffer.allocUnsafe(len)
  const got = readExact(fd, buf, endByte - len, len)
  return { hex: buf.subarray(0, got).toString('hex'), bytesRead: got }
}

function decodeLineBuffer(
  raw: Buffer,
  lineStart: number,
  engine: TranscriptEngine,
  compactThreshold: number,
): IndexedLine | null {
  let slice = raw
  if (slice.length > 0 && slice[slice.length - 1] === 0x0d) {
    slice = slice.subarray(0, slice.length - 1)
  }
  if (slice.length === 0) return null
  const text = slice.toString('utf8')
  const finalText =
    slice.length > compactThreshold ? compactOversizedLine(text, engine) : text
  return finalText ? { lineNumber: lineStart + 1, text: finalText } : null
}

function sliceFromChunks(
  chunksDesc: readonly CachedChunk[],
  start: number,
  end: number,
): Buffer {
  const parts: Buffer[] = []
  for (let i = chunksDesc.length - 1; i >= 0; i--) {
    const c = chunksDesc[i]!
    if (c.end <= start || c.start >= end) continue
    const lo = Math.max(start, c.start) - c.start
    const hi = Math.min(end, c.end) - c.start
    parts.push(c.buf.subarray(lo, hi))
  }
  if (parts.length === 0) return Buffer.alloc(0)
  return parts.length === 1 ? parts[0]! : Buffer.concat(parts)
}

function findLastNewlineInCached(
  chunksDesc: readonly CachedChunk[],
  beforeByte: number,
): number {
  for (let i = 0; i < chunksDesc.length; i++) {
    const c = chunksDesc[i]!
    if (c.start >= beforeByte) continue
    const limit = Math.min(c.end, beforeByte) - c.start
    if (limit <= 0) continue
    const idx = c.buf.subarray(0, limit).lastIndexOf(0x0a)
    if (idx >= 0) return c.start + idx
  }
  return -1
}

/**
 * Reads a bounded, single-pass adaptive backward page of complete `\n`-terminated
 * lines ending at `endByte` (or at the last complete `\n` before EOF when
 * `endByte` is omitted). Never re-reads already scanned bytes, uses
 * `firstChunk(want) = min(2 MiB, max(64 KiB, want * 8 KiB))` by default, and
 * always advances by at least 1 complete line while salvaging lines `> 8 MiB`.
 */
export function readLocalBackwardPage(
  safePath: string,
  engine: TranscriptEngine,
  endByte: number | undefined,
  pageSize: number,
  options?: ByteWindowOptions,
): ByteWindowPage | 'shrunk' | null {
  const targetBytes = options?.targetBytes ?? adaptiveFirstChunkBytes(pageSize)
  const compactThreshold = options?.targetBytes ?? COMPACT_LINE_THRESHOLD_BYTES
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

    const effectiveEnd = endByte === undefined ? fileSize : endByte
    if (effectiveEnd <= 0) {
      return {
        fileSize,
        identity,
        windowStartByte: 0,
        windowEndByte: 0,
        fingerprint: '',
        lines: [],
        bytesRead: 0,
      }
    }

    let bytesRead = 0
    let readFloor = effectiveEnd
    let nextStep = Math.min(
      BYTE_WINDOW_CHUNK_BYTES,
      Math.max(
        TAIL_FINGERPRINT_BYTES,
        Math.min(targetBytes, ADAPTIVE_MIN_CHUNK_BYTES),
      ),
    )
    // Contiguous descending chunks covering `[readFloor, effectiveEnd)`.
    const chunksDesc: CachedChunk[] = []

    const readPrevChunk = (retain: boolean): CachedChunk | null => {
      if (readFloor <= 0) return null
      const len = Math.min(nextStep, readFloor)
      const start = readFloor - len
      const buf = Buffer.allocUnsafe(len)
      const got = readExact(fd, buf, start, len)
      bytesRead += got
      readFloor = start
      nextStep = Math.min(BYTE_WINDOW_CHUNK_BYTES, nextStep * 4)
      if (got <= 0) return null
      const chunk: CachedChunk = {
        start,
        end: start + got,
        buf: buf.subarray(0, got),
      }
      if (retain) chunksDesc.push(chunk)
      return chunk
    }

    let windowEndByte = effectiveEnd
    if (endByte === undefined) {
      let lastNl = -1
      while (lastNl < 0 && readFloor > 0) {
        const chunk = readPrevChunk(true)
        if (!chunk) break
        const idx = chunk.buf.lastIndexOf(0x0a)
        if (idx >= 0) {
          lastNl = chunk.start + idx
          break
        }
        // Trailing incomplete line longer than 8 MiB: drop intermediate chunks.
        if (effectiveEnd - readFloor > maxSingleLineReadBytes) {
          chunksDesc.length = 0
        }
      }
      if (lastNl < 0) {
        return {
          fileSize,
          identity,
          windowStartByte: 0,
          windowEndByte: 0,
          fingerprint: '',
          lines: [],
          bytesRead,
        }
      }
      windowEndByte = lastNl + 1
    }

    // Capture trailing fingerprint once while the bytes ending at `windowEndByte` are in memory.
    const fpNeeded = Math.min(TAIL_FINGERPRINT_BYTES, windowEndByte)
    while (readFloor > windowEndByte - fpNeeded && readFloor > 0) {
      if (!readPrevChunk(true)) break
    }
    let fingerprint = ''
    if (fpNeeded > 0) {
      const fpSlice = sliceFromChunks(
        chunksDesc,
        windowEndByte - fpNeeded,
        windowEndByte,
      )
      if (fpSlice.length === fpNeeded) {
        fingerprint = fpSlice.toString('hex')
      } else {
        const fp = readLocalFingerprint(fd, windowEndByte)
        fingerprint = fp.hex
        bytesRead += fp.bytesRead
      }
    }

    const linesRev: IndexedLine[] = []
    let linesScanned = 0
    let cursor = windowEndByte

    while (cursor > 0 && linesScanned < pageSize) {
      const lineEnd = cursor - 1
      let prevNl = findLastNewlineInCached(chunksDesc, lineEnd)
      let oversized = false
      let tailBuf: Buffer | null = null

      while (prevNl < 0 && readFloor > 0) {
        const spanSoFar = lineEnd - readFloor
        if (!oversized && spanSoFar > maxSingleLineReadBytes) {
          oversized = true
          const tailLen = Math.min(OVERSIZE_TAIL_BYTES, lineEnd)
          tailBuf = sliceFromChunks(chunksDesc, lineEnd - tailLen, lineEnd)
          if (tailBuf.length < tailLen) {
            const extra = Buffer.allocUnsafe(tailLen)
            const got = readExact(fd, extra, lineEnd - tailLen, tailLen)
            bytesRead += got
            tailBuf = extra.subarray(0, got)
          }
          chunksDesc.length = 0
        }

        const chunk = readPrevChunk(!oversized)
        if (!chunk) break
        const idx = chunk.buf.lastIndexOf(0x0a)
        if (idx >= 0) {
          prevNl = chunk.start + idx
          if (oversized) {
            // Keep this boundary chunk for reading the head & subsequent lines.
            chunksDesc.push(chunk)
          }
          break
        }
        if (oversized && readFloor === 0) {
          chunksDesc.push(chunk)
        }
      }

      const lineStart = prevNl >= 0 ? prevNl + 1 : 0
      const rawLen = lineEnd - lineStart
      if (rawLen > 0) {
        if (oversized || rawLen > maxSingleLineReadBytes) {
          const headLen = Math.min(OVERSIZE_HEAD_BYTES, rawLen)
          const tailLen = Math.min(OVERSIZE_TAIL_BYTES, rawLen)
          let headBuf = sliceFromChunks(
            chunksDesc,
            lineStart,
            lineStart + headLen,
          )
          if (headBuf.length < headLen) {
            const fullHead = Buffer.allocUnsafe(headLen)
            const got = readExact(fd, fullHead, lineStart, headLen)
            bytesRead += got
            headBuf = fullHead.subarray(0, got)
          }
          if (!tailBuf || tailBuf.length < tailLen) {
            const cachedTail = sliceFromChunks(
              chunksDesc,
              lineEnd - tailLen,
              lineEnd,
            )
            if (cachedTail.length === tailLen) {
              tailBuf = cachedTail
            } else {
              const fullTail = Buffer.allocUnsafe(tailLen)
              const got = readExact(fd, fullTail, lineEnd - tailLen, tailLen)
              bytesRead += got
              tailBuf = fullTail.subarray(0, got)
            }
          }
          const salvaged = salvageTruncatedOversizedLine(
            headBuf,
            tailBuf,
            engine,
          )
          if (salvaged) {
            linesRev.push({ lineNumber: lineStart + 1, text: salvaged })
          }
        } else {
          const rawLine = sliceFromChunks(chunksDesc, lineStart, lineEnd)
          const entry = decodeLineBuffer(
            rawLine,
            lineStart,
            engine,
            compactThreshold,
          )
          if (entry) linesRev.push(entry)
        }
      }

      // Discard chunks strictly after `lineStart` to keep peak memory bounded.
      while (chunksDesc.length > 0 && chunksDesc[0]!.start >= lineStart) {
        chunksDesc.shift()
      }

      cursor = lineStart
      linesScanned += 1
      if (windowEndByte - cursor >= targetBytes) break
    }

    linesRev.reverse()
    return {
      fileSize,
      identity,
      windowStartByte: cursor,
      windowEndByte,
      fingerprint,
      lines: linesRev,
      bytesRead,
    }
  })
}

/**
 * Incrementally reads newly completed lines starting from `fromByte` in a
 * single forward pass. Detects truncation, replacement (`dev`/`ino` change),
 * and in-place rewrites via trailing byte fingerprint comparison.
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
  const targetBytes = options?.targetBytes ?? adaptiveFirstChunkBytes(pageSize)
  const compactThreshold = options?.targetBytes ?? COMPACT_LINE_THRESHOLD_BYTES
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
    let bytesRead = 0
    if (fromByte > 0) {
      const fp = readLocalFingerprint(fd, fromByte)
      bytesRead += fp.bytesRead
      if (fp.hex !== expectedFingerprint) return { kind: 'reset' } as const
    }
    if (stat.size === fromByte) {
      return { kind: 'unchanged', fileSize: stat.size } as const
    }

    const lines: IndexedLine[] = []
    let linesScanned = 0
    let lineStart = fromByte
    let readPos = fromByte
    let windowEndByte = fromByte
    let lineChunks: Buffer[] = []
    let lineChunkBytes = 0
    let oversized = false
    let headBuf: Buffer | null = null
    let rollingTail = Buffer.alloc(0)

    const stepSize = Math.min(
      BYTE_WINDOW_CHUNK_BYTES,
      Math.max(
        TAIL_FINGERPRINT_BYTES,
        Math.min(targetBytes, ADAPTIVE_MIN_CHUNK_BYTES),
      ),
    )
    let curStep = stepSize

    while (readPos < stat.size && linesScanned < pageSize) {
      const len = Math.min(curStep, stat.size - readPos)
      const buf = Buffer.allocUnsafe(len)
      const got = readExact(fd, buf, readPos, len)
      bytesRead += got
      if (got <= 0) break
      const chunk = buf.subarray(0, got)
      const chunkBase = readPos
      readPos += got
      curStep = Math.min(BYTE_WINDOW_CHUNK_BYTES, curStep * 4)

      let pos = 0
      while (pos < chunk.length && linesScanned < pageSize) {
        const nl = chunk.indexOf(0x0a, pos)
        if (nl < 0) break
        const seg = chunk.subarray(pos, nl)
        const lineEnd = chunkBase + nl
        const rawLen = lineEnd - lineStart

        if (rawLen > 0) {
          if (oversized || rawLen > maxSingleLineReadBytes) {
            const headLen = Math.min(OVERSIZE_HEAD_BYTES, rawLen)
            const tailLen = Math.min(OVERSIZE_TAIL_BYTES, rawLen)
            if (!headBuf || headBuf.length < headLen) {
              const fullHead = Buffer.allocUnsafe(headLen)
              const hGot = readExact(fd, fullHead, lineStart, headLen)
              bytesRead += hGot
              headBuf = fullHead.subarray(0, hGot)
            }
            const combinedTail = Buffer.concat([rollingTail, seg]).subarray(
              -tailLen,
            )
            const salvaged = salvageTruncatedOversizedLine(
              headBuf,
              combinedTail,
              engine,
            )
            if (salvaged) {
              lines.push({ lineNumber: lineStart + 1, text: salvaged })
            }
          } else {
            const rawLine =
              lineChunks.length === 0
                ? seg
                : Buffer.concat([...lineChunks, seg])
            const entry = decodeLineBuffer(
              rawLine,
              lineStart,
              engine,
              compactThreshold,
            )
            if (entry) lines.push(entry)
          }
        }

        lineChunks = []
        lineChunkBytes = 0
        oversized = false
        headBuf = null
        rollingTail = Buffer.alloc(0)
        windowEndByte = lineEnd + 1
        lineStart = windowEndByte
        linesScanned += 1
        pos = nl + 1

        if (windowEndByte - fromByte >= targetBytes) break
      }

      if (linesScanned >= pageSize || windowEndByte - fromByte >= targetBytes) {
        break
      }

      if (pos < chunk.length) {
        const rem = chunk.subarray(pos)
        if (
          !oversized &&
          lineChunkBytes + rem.length > maxSingleLineReadBytes
        ) {
          const allSoFar = Buffer.concat([...lineChunks, rem])
          headBuf = Buffer.from(
            allSoFar.subarray(
              0,
              Math.min(OVERSIZE_HEAD_BYTES, allSoFar.length),
            ),
          )
          rollingTail = Buffer.from(
            allSoFar.subarray(-Math.min(OVERSIZE_TAIL_BYTES, allSoFar.length)),
          )
          lineChunks = []
          lineChunkBytes = 0
          oversized = true
        } else if (oversized) {
          rollingTail = Buffer.from(
            Buffer.concat([rollingTail, rem]).subarray(-OVERSIZE_TAIL_BYTES),
          )
        } else {
          lineChunks.push(rem)
          lineChunkBytes += rem.length
        }
      }
    }

    if (linesScanned === 0) {
      return { kind: 'unchanged', fileSize: stat.size } as const
    }

    const fp = readLocalFingerprint(fd, windowEndByte)
    bytesRead += fp.bytesRead
    return {
      kind: 'append',
      page: {
        fileSize: stat.size,
        identity: { dev, ino },
        windowStartByte: fromByte,
        windowEndByte,
        fingerprint: fp.hex,
        lines,
        bytesRead,
      },
    } as const
  })
  return outcome ?? { kind: 'reset' }
}

/**
 * Hydrates truncated local Agy `USER_INPUT`/`PLANNER_RESPONSE` lines directly
 * from `transcript_full.jsonl` by `step_index` using a bounded `O_NOFOLLOW`
 * adaptive tail read (zero `io.readLines` calls).
 */
export function hydrateLocalAgyTruncatedLines(input: {
  fullPath: string
  homeDir: string
  agyDataDir?: string
  neededSteps: ReadonlyMap<number, number>
}): Map<number, string> {
  const result = new Map<number, string>()
  if (input.neededSteps.size === 0) return result
  let safeFullPath: string
  try {
    safeFullPath = assertUnderAllowedRoot(
      'agy',
      input.fullPath,
      input.homeDir,
      {
        agyDataDir: input.agyDataDir,
        verifyLocal: true,
      },
    )
  } catch {
    return result
  }
  const page = readLocalBackwardPage(
    safeFullPath,
    'agy',
    undefined,
    Math.max(64, input.neededSteps.size * 8),
    { targetBytes: AGY_HYDRATE_MAX_BYTES },
  )
  if (!page || page === 'shrunk') return result
  for (const line of page.lines) {
    let parsed: unknown
    try {
      parsed = JSON.parse(line.text)
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    const rec = parsed as Record<string, unknown>
    const stepIndex =
      typeof rec.step_index === 'number' && Number.isSafeInteger(rec.step_index)
        ? rec.step_index
        : null
    if (stepIndex === null) continue
    const targetLineNum = input.neededSteps.get(stepIndex)
    if (targetLineNum === undefined) continue
    if (rec.type !== 'USER_INPUT' && rec.type !== 'PLANNER_RESPONSE') continue
    if (typeof rec.status === 'string' && rec.status !== 'DONE') continue
    result.set(targetLineNum, line.text)
  }
  return result
}
