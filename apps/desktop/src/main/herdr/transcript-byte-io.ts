/**
 * Local (`O_NOFOLLOW`, `nlink === 1`, single-pass adaptive `readSync`)
 * byte-window reader and `ByteWindowSource` factory for Herdr JSONL transcripts.
 */

import { assertUnderAllowedRoot } from './parsers/normalize.ts'
import type {
  FileSessionBinding,
  IndexedLine,
  TranscriptEngine,
  TranscriptIO,
} from './parsers/types.ts'
import {
  decodeWindowLine,
  salvageTruncatedOversizedLine,
} from './transcript-byte-salvage.ts'
import { resolveAllowedTranscriptPath } from './transcript-store/addressing.ts'
import {
  readExactSync,
  readLocalFingerprintBuf,
  readLocalFingerprintSync,
  withLocalRegularFd,
} from './transcript-store/local-fd.ts'
import {
  ADAPTIVE_MAX_CHUNK_BYTES,
  ADAPTIVE_MIN_CHUNK_BYTES,
  adaptiveFirstChunkBytes,
  BYTE_WINDOW_CHUNK_BYTES,
  type ByteWindowIdentity,
  type ByteWindowPage,
  type ByteWindowSource,
  type ByteWindowTailResult,
  createByteWindowAdapter,
  LARGE_TRANSCRIPT_UNREADABLE_MESSAGE,
  MAX_SINGLE_LINE_READ_BYTES,
  OVERSIZE_HEAD_BYTES,
  OVERSIZE_TAIL_BYTES,
  REMOTE_MAX_WINDOW_BYTES,
  sanitizeTranscriptError,
  TAIL_FINGERPRINT_BYTES,
  UNIFIED_BYTE_WINDOW_THRESHOLD_BYTES,
} from './transcript-store/types.ts'

export {
  adaptiveFirstChunkBytes,
  LARGE_TRANSCRIPT_UNREADABLE_MESSAGE,
  REMOTE_MAX_WINDOW_BYTES,
  sanitizeTranscriptError,
  UNIFIED_BYTE_WINDOW_THRESHOLD_BYTES,
}

const AGY_HYDRATE_MAX_BYTES = 2 * 1024 * 1024

type ByteWindowOptions = {
  targetBytes?: number
  maxSingleLineReadBytes?: number
  expectedIdentity?: ByteWindowIdentity
}
type CachedChunk = { start: number; end: number; buf: Buffer }

const initialStep = (target: number, pageSize: number) =>
  Math.min(
    BYTE_WINDOW_CHUNK_BYTES,
    Math.max(
      TAIL_FINGERPRINT_BYTES,
      Math.min(
        target,
        pageSize <= 8 ? ADAPTIVE_MIN_CHUNK_BYTES : BYTE_WINDOW_CHUNK_BYTES,
      ),
    ),
  )

const emptyPage = (
  fileSize: number,
  identity: ByteWindowIdentity,
  bytesRead: number,
): ByteWindowPage => ({
  fileSize,
  identity,
  windowStartByte: 0,
  windowEndByte: 0,
  fingerprint: '',
  lines: [],
  bytesRead,
})

function sliceChunks(
  chunks: readonly CachedChunk[],
  s: number,
  e: number,
): Buffer {
  if (chunks.length === 1 && chunks[0]!.start <= s && chunks[0]!.end >= e) {
    return chunks[0]!.buf.subarray(s - chunks[0]!.start, e - chunks[0]!.start)
  }
  const parts: Buffer[] = []
  for (let i = chunks.length - 1; i >= 0; i--) {
    const c = chunks[i]!
    if (c.end > s && c.start < e) {
      parts.push(
        c.buf.subarray(
          Math.max(s, c.start) - c.start,
          Math.min(e, c.end) - c.start,
        ),
      )
    }
  }
  return !parts.length
    ? Buffer.alloc(0)
    : parts.length === 1
      ? parts[0]!
      : Buffer.concat(parts)
}

function findPrevNl(chunks: readonly CachedChunk[], before: number): number {
  for (const c of chunks) {
    if (c.start >= before) continue
    const idx = c.buf
      .subarray(0, Math.min(c.end, before) - c.start)
      .lastIndexOf(0x0a)
    if (idx >= 0) return c.start + idx
  }
  return -1
}

function pushSalvaged(
  out: IndexedLine[],
  lineStart: number,
  head: Buffer,
  tail: Buffer,
  engine: TranscriptEngine,
): void {
  const text = salvageTruncatedOversizedLine(head, tail, engine)
  if (text) out.push({ lineNumber: lineStart + 1, text })
}

/** Single-pass adaptive backward page reader for local regular files (`O_NOFOLLOW`, `nlink === 1`). */
export function readLocalBackwardPage(
  safePath: string,
  engine: TranscriptEngine,
  endByte: number | undefined,
  pageSize: number,
  options?: ByteWindowOptions,
): ByteWindowPage | 'shrunk' | null {
  const targetBytes = options?.targetBytes ?? adaptiveFirstChunkBytes(pageSize)
  const compactCap = options?.targetBytes ?? ADAPTIVE_MAX_CHUNK_BYTES
  const maxLine = options?.maxSingleLineReadBytes ?? MAX_SINGLE_LINE_READ_BYTES
  const expectedId = options?.expectedIdentity

  return withLocalRegularFd(safePath, (fd, stat) => {
    const fileSize = stat.size
    const identity = { dev: String(stat.dev), ino: String(stat.ino) }
    if (
      endByte !== undefined &&
      (fileSize < endByte ||
        (expectedId &&
          (identity.dev !== expectedId.dev || identity.ino !== expectedId.ino)))
    ) {
      return 'shrunk' as const
    }
    const effectiveEnd = endByte ?? fileSize
    if (effectiveEnd <= 0) return emptyPage(fileSize, identity, 0)

    let bytesRead = 0
    let readFloor = effectiveEnd
    let step = initialStep(targetBytes, pageSize)
    const chunks: CachedChunk[] = []

    const readSpan = (s: number, len: number): Buffer => {
      const cached = sliceChunks(chunks, s, s + len)
      if (cached.length === len) return cached
      const buf = Buffer.allocUnsafe(len)
      const got = readExactSync(fd, buf, s, len)
      bytesRead += got
      return buf.subarray(0, got)
    }

    const pullPrev = (retain: boolean): CachedChunk | null => {
      if (readFloor <= 0) return null
      const len = Math.min(step, readFloor)
      const start = readFloor - len
      const buf = Buffer.allocUnsafe(len)
      const got = readExactSync(fd, buf, start, len)
      bytesRead += got
      readFloor = start
      step = Math.min(BYTE_WINDOW_CHUNK_BYTES, step * 4)
      if (got <= 0) return null
      const c = { start, end: start + got, buf: buf.subarray(0, got) }
      if (retain) chunks.push(c)
      return c
    }

    let windowEndByte = effectiveEnd
    if (endByte === undefined) {
      let lastNl = -1
      while (lastNl < 0 && readFloor > 0) {
        const c = pullPrev(true)
        if (!c) break
        const idx = c.buf.lastIndexOf(0x0a)
        if (idx >= 0) {
          lastNl = c.start + idx
          break
        }
        if (effectiveEnd - readFloor > maxLine) chunks.length = 0
      }
      if (lastNl < 0) return emptyPage(fileSize, identity, bytesRead)
      windowEndByte = lastNl + 1
    }

    let fingerprint = ''
    if (endByte === undefined) {
      const fpLen = Math.min(TAIL_FINGERPRINT_BYTES, windowEndByte)
      while (readFloor > windowEndByte - fpLen && pullPrev(true)) {}
      fingerprint =
        fpLen > 0 ? readSpan(windowEndByte - fpLen, fpLen).toString('hex') : ''
    }

    const linesRev: IndexedLine[] = []
    let cursor = windowEndByte
    for (let scanned = 0; cursor > 0 && scanned < pageSize; scanned++) {
      const lineEnd = cursor - 1
      let prevNl = findPrevNl(chunks, lineEnd)
      let oversized = false
      let tailBuf: Buffer | null = null

      while (prevNl < 0 && readFloor > 0) {
        if (!oversized && lineEnd - readFloor > maxLine) {
          oversized = true
          const tLen = Math.min(OVERSIZE_TAIL_BYTES, lineEnd)
          tailBuf = readSpan(lineEnd - tLen, tLen)
          chunks.length = 0
        }
        const c = pullPrev(!oversized)
        if (!c) break
        const searchEnd = Math.min(c.end, lineEnd) - c.start
        const idx =
          searchEnd > 0 ? c.buf.subarray(0, searchEnd).lastIndexOf(0x0a) : -1
        if (idx >= 0) {
          prevNl = c.start + idx
          if (oversized) chunks.push(c)
          break
        }
        if (oversized && readFloor === 0) chunks.push(c)
      }

      const lineStart = prevNl >= 0 ? prevNl + 1 : 0
      const rawLen = lineEnd - lineStart
      if (rawLen > 0) {
        if (oversized || rawLen > maxLine) {
          const tLen = Math.min(OVERSIZE_TAIL_BYTES, rawLen)
          pushSalvaged(
            linesRev,
            lineStart,
            readSpan(lineStart, Math.min(OVERSIZE_HEAD_BYTES, rawLen)),
            tailBuf && tailBuf.length >= tLen
              ? tailBuf
              : readSpan(lineEnd - tLen, tLen),
            engine,
          )
        } else {
          const entry = decodeWindowLine(
            sliceChunks(chunks, lineStart, lineEnd),
            lineStart,
            engine,
            compactCap,
          )
          if (entry) linesRev.push(entry)
        }
      }
      while (chunks.length > 0 && chunks[0]!.start >= lineStart) chunks.shift()
      cursor = lineStart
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

function readLocalForwardTail(
  safePath: string,
  engine: TranscriptEngine,
  fromByte: number,
  expectedId: ByteWindowIdentity,
  expectedFp: string,
  pageSize: number,
  options?: ByteWindowOptions,
): ByteWindowTailResult {
  const targetBytes = options?.targetBytes ?? adaptiveFirstChunkBytes(pageSize)
  const compactCap = options?.targetBytes ?? ADAPTIVE_MAX_CHUNK_BYTES
  const maxLine = options?.maxSingleLineReadBytes ?? MAX_SINGLE_LINE_READ_BYTES

  const outcome = withLocalRegularFd(safePath, (fd, stat) => {
    const dev = String(stat.dev)
    const ino = String(stat.ino)
    if (
      dev !== expectedId.dev ||
      ino !== expectedId.ino ||
      stat.size < fromByte
    )
      return { kind: 'reset' } as const
    let bytesRead = 0
    const fpLen = fromByte > 0 ? Math.min(TAIL_FINGERPRINT_BYTES, fromByte) : 0
    let step = initialStep(targetBytes, pageSize)
    let combinedBuf: Buffer | null = null
    let firstChunk: Buffer | null = null
    if (stat.size === fromByte) {
      if (fpLen > 0) {
        const fp = readLocalFingerprintBuf(fd, fromByte)
        bytesRead += fp.bytesRead
        if (fp.buf.toString('hex') !== expectedFp)
          return { kind: 'reset' } as const
      }
      return { kind: 'unchanged', fileSize: stat.size } as const
    }
    if (fpLen > 0) {
      const want = fpLen + Math.min(step, stat.size - fromByte)
      const buf = Buffer.allocUnsafe(want)
      const got = readExactSync(fd, buf, fromByte - fpLen, want)
      bytesRead += got
      if (got < fpLen || buf.subarray(0, fpLen).toString('hex') !== expectedFp)
        return { kind: 'reset' } as const
      combinedBuf = buf.subarray(0, got)
      firstChunk = combinedBuf.subarray(fpLen)
    }

    const lines: IndexedLine[] = []
    let scanned = 0
    let lineStart = fromByte
    let readPos = fromByte
    let windowEndByte = fromByte
    let lineChunks: Buffer[] = []
    let lineBytes = 0
    let oversized = false
    let headBuf: Buffer | null = null
    let rollingTail = Buffer.alloc(0)
    let chunkCount = 0

    while (readPos < stat.size && scanned < pageSize) {
      let chunk: Buffer
      if (chunkCount === 0 && firstChunk && firstChunk.length > 0) {
        chunk = firstChunk
      } else {
        const buf = Buffer.allocUnsafe(Math.min(step, stat.size - readPos))
        const got = readExactSync(fd, buf, readPos, buf.length)
        bytesRead += got
        if (got <= 0) break
        chunk = buf.subarray(0, got)
        if (chunkCount === 0) firstChunk = chunk
      }
      chunkCount += 1
      const base = readPos
      readPos += chunk.length
      step = Math.min(BYTE_WINDOW_CHUNK_BYTES, step * 4)

      let pos = 0
      while (pos < chunk.length && scanned < pageSize) {
        const nl = chunk.indexOf(0x0a, pos)
        if (nl < 0) break
        const seg = chunk.subarray(pos, nl)
        const lineEnd = base + nl
        const rawLen = lineEnd - lineStart
        if (rawLen > 0) {
          if (oversized || rawLen > maxLine) {
            const hLen = Math.min(OVERSIZE_HEAD_BYTES, rawLen)
            if (!headBuf || headBuf.length < hLen) {
              const full = Buffer.allocUnsafe(hLen)
              const hGot = readExactSync(fd, full, lineStart, hLen)
              bytesRead += hGot
              headBuf = full.subarray(0, hGot)
            }
            pushSalvaged(
              lines,
              lineStart,
              headBuf,
              Buffer.concat([rollingTail, seg]).subarray(
                -Math.min(OVERSIZE_TAIL_BYTES, rawLen),
              ),
              engine,
            )
          } else {
            const raw = lineChunks.length
              ? Buffer.concat([...lineChunks, seg])
              : seg
            const entry = decodeWindowLine(raw, lineStart, engine, compactCap)
            if (entry) lines.push(entry)
          }
        }
        lineChunks = []
        lineBytes = 0
        oversized = false
        headBuf = null
        rollingTail = Buffer.alloc(0)
        windowEndByte = lineEnd + 1
        lineStart = windowEndByte
        scanned += 1
        pos = nl + 1
        if (windowEndByte - fromByte >= targetBytes) break
      }

      if (scanned >= pageSize || windowEndByte - fromByte >= targetBytes) break
      if (pos < chunk.length) {
        const rem = chunk.subarray(pos)
        if (!oversized && lineBytes + rem.length > maxLine) {
          const all = Buffer.concat([...lineChunks, rem])
          headBuf = Buffer.from(all.subarray(0, OVERSIZE_HEAD_BYTES))
          rollingTail = Buffer.from(all.subarray(-OVERSIZE_TAIL_BYTES))
          lineChunks = []
          lineBytes = 0
          oversized = true
        } else if (oversized) {
          rollingTail = Buffer.from(
            Buffer.concat([rollingTail, rem]).subarray(-OVERSIZE_TAIL_BYTES),
          )
        } else {
          lineChunks.push(rem)
          lineBytes += rem.length
        }
      }
    }

    if (scanned === 0)
      return { kind: 'unchanged', fileSize: stat.size } as const

    let fingerprint: string
    const deltaLen = windowEndByte - fromByte
    if (
      chunkCount === 1 &&
      combinedBuf &&
      fpLen + deltaLen <= combinedBuf.length
    ) {
      fingerprint = combinedBuf
        .subarray(
          Math.max(0, fpLen + deltaLen - TAIL_FINGERPRINT_BYTES),
          fpLen + deltaLen,
        )
        .toString('hex')
    } else if (
      chunkCount === 1 &&
      firstChunk &&
      deltaLen <= firstChunk.length
    ) {
      fingerprint = firstChunk
        .subarray(Math.max(0, deltaLen - TAIL_FINGERPRINT_BYTES), deltaLen)
        .toString('hex')
    } else {
      const fp = readLocalFingerprintSync(fd, windowEndByte)
      bytesRead += fp.bytesRead
      fingerprint = fp.hex
    }

    return {
      kind: 'append',
      page: {
        fileSize: stat.size,
        identity: { dev, ino },
        windowStartByte: fromByte,
        windowEndByte,
        fingerprint,
        lines,
        bytesRead,
      },
    } as const
  })
  return outcome ?? { kind: 'reset' }
}

/** Local FD `ByteWindowSource` backed by `createByteWindowAdapter`. */
export function createLocalByteWindowSource(input: {
  binding: FileSessionBinding
  io: TranscriptIO
  pageSize: number
  targetBytes?: number
  maxSingleLineReadBytes?: number
}): ByteWindowSource {
  const { binding, io, pageSize, targetBytes, maxSingleLineReadBytes } = input
  const assertPath = () =>
    resolveAllowedTranscriptPath(binding.engine, binding.path, null, io)
  const opts = { targetBytes, maxSingleLineReadBytes }

  return createByteWindowAdapter({
    open: async () => {
      const p = readLocalBackwardPage(
        assertPath(),
        binding.engine,
        undefined,
        pageSize,
        opts,
      )
      return !p || p === 'shrunk' ? 'missing' : p
    },
    tail: async (cur, id, fp) =>
      readLocalForwardTail(
        assertPath(),
        binding.engine,
        cur,
        id,
        fp,
        pageSize,
        opts,
      ),
    before: async (cur, id) =>
      readLocalBackwardPage(assertPath(), binding.engine, cur, pageSize, {
        ...opts,
        ...(id ? { expectedIdentity: id } : {}),
      }),
    async hydrateAgy({ truncatedContentLines, buffer }) {
      const none = { changed: false, hasPending: false }
      if (binding.engine !== 'agy' || !binding.fullPath) return none
      const needed = new Map<number, number>()
      for (const n of truncatedContentLines) {
        const raw = buffer.hydrated.has(n) ? undefined : buffer.get(n)
        if (!raw) continue
        try {
          const step = (JSON.parse(raw) as Record<string, unknown>).step_index
          if (typeof step === 'number' && Number.isSafeInteger(step))
            needed.set(step, n)
        } catch {}
      }
      if (!needed.size) return none
      let safeFull: string
      try {
        safeFull = assertUnderAllowedRoot('agy', binding.fullPath, io.homeDir, {
          agyDataDir: io.agyDataDir,
          verifyLocal: true,
        })
      } catch {
        return none
      }
      const page = readLocalBackwardPage(
        safeFull,
        'agy',
        undefined,
        Math.max(64, needed.size * 8),
        { targetBytes: AGY_HYDRATE_MAX_BYTES },
      )
      if (!page || page === 'shrunk') return none
      let changed = false
      for (const line of page.lines) {
        try {
          const rec = JSON.parse(line.text) as Record<string, unknown>
          const target =
            typeof rec?.step_index === 'number'
              ? needed.get(rec.step_index)
              : undefined
          if (
            target !== undefined &&
            (rec.type === 'USER_INPUT' || rec.type === 'PLANNER_RESPONSE') &&
            (typeof rec.status !== 'string' || rec.status === 'DONE')
          ) {
            buffer.hydrated.add(target)
            if (buffer.store(target, line.text)) changed = true
          }
        } catch {}
      }
      return { changed, hasPending: false }
    },
  })
}
