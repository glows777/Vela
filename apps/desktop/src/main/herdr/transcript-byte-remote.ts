/**
 * Remote (`io.exec`) byte-window fallback readers (`python3` primary with
 * POSIX `sh` fallback when `python3` is missing) for transcripts rejected by
 * `herdr-core`'s 64 MiB `file.read` cap. All paths and offsets pass strictly as argv.
 */

import { allowedRootRelative } from './parsers/normalize.ts'
import type {
  IndexedLine,
  TranscriptEngine,
  TranscriptIO,
} from './parsers/types.ts'
import {
  adaptiveFirstChunkBytes,
  type ByteWindowIdentity,
  type ByteWindowPage,
  type ByteWindowTailResult,
  LARGE_TRANSCRIPT_UNREADABLE_MESSAGE,
  REMOTE_MAX_SINGLE_LINE_BYTES,
  REMOTE_MAX_WINDOW_BYTES,
  TAIL_FINGERPRINT_BYTES,
} from './transcript-byte-io.ts'
import {
  compactOversizedLine,
  salvageTruncatedOversizedLine,
} from './transcript-byte-salvage.ts'
import {
  REMOTE_POSIX_BYTE_WINDOW_SCRIPT,
  REMOTE_PYTHON_BYTE_WINDOW_SCRIPT,
} from './transcript-byte-scripts.ts'

const REMOTE_EXEC_TIMEOUT_SEC = 30
const MIN_POSIX_WINDOW_BYTES = 512 * 1024
const MAX_OVERSIZE_SKIP_BYTES = 64 * 1024 * 1024
const OVERSIZE_HEAD_BYTES = 64 * 1024
const OVERSIZE_TAIL_BYTES = 4 * 1024
const PYTHON_MISSING_RE =
  /\bpython3\b.*(?:not found|no such file or directory)|\benoent\b/i

const POSIX_IDENTITY: ByteWindowIdentity = { dev: 'posix', ino: 'posix' }

class TruncatedExecError extends Error {
  constructor() {
    super(LARGE_TRANSCRIPT_UNREADABLE_MESSAGE)
  }
}

function isPythonUnavailable(code: number | null, stderr: string): boolean {
  return code === 127 || PYTHON_MISSING_RE.test(stderr)
}

function decodeRemoteLines(
  rawLines: unknown,
  engine: TranscriptEngine,
  targetBytes: number,
): IndexedLine[] {
  if (!Array.isArray(rawLines)) return []
  const lines: IndexedLine[] = []
  for (const item of rawLines) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const byteStart =
      typeof rec.byteStart === 'number' && Number.isSafeInteger(rec.byteStart)
        ? rec.byteStart
        : -1
    if (byteStart < 0) continue
    if (rec.oversized === true) {
      const head =
        typeof rec.head === 'string' ? Buffer.from(rec.head, 'base64') : null
      const tail =
        typeof rec.tail === 'string' ? Buffer.from(rec.tail, 'base64') : null
      if (!head || !tail) continue
      const salvaged = salvageTruncatedOversizedLine(head, tail, engine)
      if (salvaged) lines.push({ lineNumber: byteStart + 1, text: salvaged })
      continue
    }
    if (typeof rec.text === 'string' && rec.text.length > 0) {
      const text =
        Buffer.byteLength(rec.text, 'utf8') > targetBytes
          ? compactOversizedLine(rec.text, engine)
          : rec.text
      if (text) lines.push({ lineNumber: byteStart + 1, text })
    }
  }
  return lines
}

function decodeCompleteLine(
  buf: Buffer,
  engine: TranscriptEngine,
  targetBytes: number,
): string {
  const slice =
    buf.length > 0 && buf[buf.length - 1] === 0x0d
      ? buf.subarray(0, buf.length - 1)
      : buf
  if (slice.length === 0) return ''
  const text = slice.toString('utf8')
  return slice.length > targetBytes ? compactOversizedLine(text, engine) : text
}

interface PosixLineEntry {
  line: IndexedLine
  startRel: number
  endRel: number
}

function collectBufferLines(
  buf: Buffer,
  baseByte: number,
  startOffset: number,
  engine: TranscriptEngine,
  targetBytes: number,
): { entries: PosixLineEntry[]; endOffset: number } {
  const entries: PosixLineEntry[] = []
  let pos = startOffset
  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos)
    if (nl < 0) break
    const finalText = decodeCompleteLine(
      buf.subarray(pos, nl),
      engine,
      targetBytes,
    )
    if (finalText) {
      entries.push({
        line: { lineNumber: baseByte + pos + 1, text: finalText },
        startRel: pos,
        endRel: nl + 1,
      })
    }
    pos = nl + 1
  }
  return { entries, endOffset: pos }
}

function parsePosixHeader(stdout: string): {
  fileSize: number
  sliceStart: number
  sliceEnd: number
  fpB64: string
  buf: Buffer
} | null {
  const nlIdx = stdout.indexOf('\n')
  const header = nlIdx >= 0 ? stdout.slice(0, nlIdx) : stdout
  const match = /^VELA_BYTE_WIN:(\d+):(\d+):(\d+):([A-Za-z0-9+/=]*)$/.exec(
    header.trim(),
  )
  if (!match) return null
  const bodyB64 = nlIdx >= 0 ? stdout.slice(nlIdx + 1).trim() : ''
  const fileSize = Number.parseInt(match[1]!, 10)
  const sliceStart = Number.parseInt(match[2]!, 10)
  const sliceEnd = Number.parseInt(match[3]!, 10)
  if (sliceEnd < sliceStart) return null
  const buf = bodyB64 ? Buffer.from(bodyB64, 'base64') : Buffer.alloc(0)
  if (buf.length !== sliceEnd - sliceStart) return null
  return {
    fileSize,
    sliceStart,
    sliceEnd,
    fpB64: match[4] ?? '',
    buf,
  }
}

function parsePosixWindowStdout(input: {
  stdout: string
  mode: 'tail_open' | 'before' | 'after'
  cursor: number
  pageSize: number
  expectedFingerprint?: string
  engine: TranscriptEngine
  targetBytes: number
}): ByteWindowTailResult | ByteWindowPage | 'retry_wider' {
  const {
    stdout,
    mode,
    cursor,
    pageSize,
    expectedFingerprint,
    engine,
    targetBytes,
  } = input
  const limit = Math.max(1, pageSize)
  if (stdout.startsWith('VELA_BYTE_RESET')) return { kind: 'reset' }
  const parsed = parsePosixHeader(stdout)
  if (!parsed) throw new Error(LARGE_TRANSCRIPT_UNREADABLE_MESSAGE)
  const { fileSize, sliceStart, sliceEnd, fpB64, buf } = parsed
  if (mode === 'after') {
    const actualFp = fpB64 ? Buffer.from(fpB64, 'base64').toString('hex') : ''
    if (expectedFingerprint && cursor > 0 && actualFp !== expectedFingerprint) {
      return { kind: 'reset' }
    }
    if (fileSize === cursor) return { kind: 'unchanged', fileSize }
    const { entries, endOffset } = collectBufferLines(
      buf,
      sliceStart,
      0,
      engine,
      targetBytes,
    )
    if (endOffset === 0) {
      if (buf.length > 0 && sliceEnd < fileSize) return 'retry_wider'
      return { kind: 'unchanged', fileSize }
    }
    const kept = entries.length > limit ? entries.slice(0, limit) : entries
    const keptEndRel =
      entries.length > limit ? kept[kept.length - 1]!.endRel : endOffset
    const windowEndByte = sliceStart + keptEndRel
    const fpSliceStart = Math.max(0, keptEndRel - TAIL_FINGERPRINT_BYTES)
    const fpBuf =
      keptEndRel >= TAIL_FINGERPRINT_BYTES
        ? buf.subarray(fpSliceStart, keptEndRel)
        : Buffer.concat([
            Buffer.from(fpB64, 'base64'),
            buf.subarray(0, keptEndRel),
          ]).subarray(-TAIL_FINGERPRINT_BYTES)
    return {
      kind: 'append',
      page: {
        fileSize,
        identity: POSIX_IDENTITY,
        windowStartByte: sliceStart,
        windowEndByte,
        fingerprint: fpBuf.toString('hex'),
        lines: kept.map((entry) => entry.line),
      },
    }
  }

  let windowEndByte = sliceEnd
  if (mode === 'tail_open') {
    const lastNl = buf.lastIndexOf(0x0a)
    if (lastNl < 0) {
      if (sliceStart > 0) return 'retry_wider'
      return {
        fileSize,
        identity: POSIX_IDENTITY,
        windowStartByte: 0,
        windowEndByte: 0,
        fingerprint: '',
        lines: [],
      }
    }
    windowEndByte = sliceStart + lastNl + 1
  }
  const usable = buf.subarray(0, Math.max(0, windowEndByte - sliceStart))
  let firstOffset = 0
  if (sliceStart > 0) {
    const firstNl = usable.indexOf(0x0a)
    if (firstNl < 0 || firstNl + 1 >= usable.length) return 'retry_wider'
    firstOffset = firstNl + 1
  }
  const { entries } = collectBufferLines(
    usable,
    sliceStart,
    firstOffset,
    engine,
    targetBytes,
  )
  const kept = entries.length > limit ? entries.slice(-limit) : entries
  const windowStartByte =
    entries.length > limit
      ? sliceStart + kept[0]!.startRel
      : sliceStart + firstOffset
  const fpStart = Math.max(0, usable.length - TAIL_FINGERPRINT_BYTES)
  return {
    fileSize,
    identity: POSIX_IDENTITY,
    windowStartByte,
    windowEndByte,
    fingerprint: usable.subarray(fpStart).toString('hex'),
    lines: kept.map((entry) => entry.line),
  }
}

async function execPosixScript(
  io: TranscriptIO,
  on: string,
  rootRel: string,
  path: string,
  mode: 'tail_open' | 'before' | 'after' | 'raw_slice',
  cursor: number,
  maxBytes: number,
): Promise<string> {
  const res = await io.exec({
    on,
    argv: [
      'sh',
      '-c',
      REMOTE_POSIX_BYTE_WINDOW_SCRIPT,
      'vela-byte-win',
      rootRel,
      path,
      mode,
      String(cursor),
      String(maxBytes),
    ],
    timeout: REMOTE_EXEC_TIMEOUT_SEC,
  })
  if (res.code === 11) throw new Error('ENOENT: Transcript file not found')
  if (res.truncated === true) throw new TruncatedExecError()
  if (res.code !== 0) throw new Error(LARGE_TRANSCRIPT_UNREADABLE_MESSAGE)
  return res.stdout
}

async function readPosixChunk(
  io: TranscriptIO,
  on: string,
  rootRel: string,
  path: string,
  start: number,
  len: number,
) {
  const out = await execPosixScript(
    io,
    on,
    rootRel,
    path,
    'raw_slice',
    start,
    len,
  )
  const chunk = parsePosixHeader(out)
  if (!chunk) throw new Error(LARGE_TRANSCRIPT_UNREADABLE_MESSAGE)
  return chunk
}

async function skipOversizePosixBackward(input: {
  io: TranscriptIO
  on: string
  rootRel: string
  engine: TranscriptEngine
  path: string
  mode: 'tail_open' | 'before'
  cursor: number
  chunkBytes: number
  targetBytes: number
}): Promise<ByteWindowPage> {
  const {
    io,
    on,
    rootRel,
    engine,
    path,
    mode,
    cursor,
    chunkBytes,
    targetBytes,
  } = input
  const step = Math.max(1, chunkBytes)
  const maxSteps = Math.ceil(MAX_OVERSIZE_SKIP_BYTES / step)
  let fileSize = cursor
  let windowEndByte = cursor

  if (mode === 'tail_open') {
    const meta = await readPosixChunk(io, on, rootRel, path, 0, 0)
    fileSize = meta.fileSize
    let scanEnd = fileSize
    let foundNl = -1
    for (let i = 0; i < maxSteps && scanEnd > 0; i++) {
      const s = Math.max(0, scanEnd - step)
      const chunk = await readPosixChunk(io, on, rootRel, path, s, scanEnd - s)
      const nl = chunk.buf.lastIndexOf(0x0a)
      if (nl >= 0) {
        foundNl = s + nl
        break
      }
      scanEnd = s
    }
    if (foundNl < 0) {
      if (scanEnd > 0) throw new Error(LARGE_TRANSCRIPT_UNREADABLE_MESSAGE)
      return {
        fileSize,
        identity: POSIX_IDENTITY,
        windowStartByte: 0,
        windowEndByte: 0,
        fingerprint: '',
        lines: [],
      }
    }
    windowEndByte = foundNl + 1
  }

  let scanEnd = Math.max(0, windowEndByte - 1)
  const lineBodyEnd = scanEnd
  let lineStart = 0
  let tailBuf: Buffer = Buffer.alloc(0)
  let headBuf: Buffer = Buffer.alloc(0)
  let exactLine: Buffer | null = null
  const collectedRev: Buffer[] = []
  let collectedBytes = 0
  let canCollect = true
  let foundBoundary = scanEnd === 0
  for (let i = 0; i < maxSteps && scanEnd > 0; i++) {
    const s = Math.max(0, scanEnd - step)
    const chunk = await readPosixChunk(io, on, rootRel, path, s, scanEnd - s)
    fileSize = chunk.fileSize
    if (i === 0)
      tailBuf = chunk.buf.subarray(
        Math.max(0, chunk.buf.length - OVERSIZE_TAIL_BYTES),
      )
    const nl = chunk.buf.lastIndexOf(0x0a)
    if (nl >= 0 || s === 0) {
      lineStart = nl >= 0 ? s + nl + 1 : 0
      const headStart = nl >= 0 ? nl + 1 : 0
      const lineBodyLen = lineBodyEnd - lineStart
      if (
        lineBodyLen <= REMOTE_MAX_SINGLE_LINE_BYTES &&
        (i === 0 || canCollect)
      ) {
        const headSlice = chunk.buf.subarray(headStart)
        exactLine =
          i === 0
            ? headSlice
            : Buffer.concat([headSlice, ...collectedRev.reverse()])
      } else {
        headBuf = chunk.buf.subarray(
          headStart,
          Math.min(chunk.buf.length, headStart + OVERSIZE_HEAD_BYTES),
        )
        if (
          headBuf.length < OVERSIZE_HEAD_BYTES &&
          lineStart + headBuf.length < lineBodyEnd
        ) {
          const headChunk = await readPosixChunk(
            io,
            on,
            rootRel,
            path,
            lineStart,
            Math.min(OVERSIZE_HEAD_BYTES, lineBodyEnd - lineStart),
          )
          headBuf = headChunk.buf
        }
      }
      foundBoundary = true
      break
    }
    if (canCollect) {
      if (collectedBytes + chunk.buf.length <= REMOTE_MAX_SINGLE_LINE_BYTES) {
        collectedRev.push(chunk.buf)
        collectedBytes += chunk.buf.length
      } else {
        canCollect = false
        collectedRev.length = 0
      }
    }
    scanEnd = s
  }
  if (!foundBoundary) throw new Error(LARGE_TRANSCRIPT_UNREADABLE_MESSAGE)
  const lineText = exactLine
    ? decodeCompleteLine(exactLine, engine, Math.min(targetBytes, step))
    : salvageTruncatedOversizedLine(headBuf, tailBuf, engine)
  const fpBuf =
    tailBuf.length > 0
      ? Buffer.concat([tailBuf, Buffer.from('\n')]).subarray(
          -TAIL_FINGERPRINT_BYTES,
        )
      : Buffer.alloc(0)
  return {
    fileSize,
    identity: POSIX_IDENTITY,
    windowStartByte: lineStart,
    windowEndByte,
    fingerprint: fpBuf.toString('hex'),
    lines: lineText ? [{ lineNumber: lineStart + 1, text: lineText }] : [],
  }
}

async function skipOversizePosixForward(input: {
  io: TranscriptIO
  on: string
  rootRel: string
  engine: TranscriptEngine
  path: string
  cursor: number
  chunkBytes: number
  targetBytes: number
}): Promise<ByteWindowTailResult> {
  const { io, on, rootRel, engine, path, cursor, chunkBytes, targetBytes } =
    input
  const step = Math.max(1, chunkBytes)
  const maxSteps = Math.ceil(MAX_OVERSIZE_SKIP_BYTES / step)
  let scanStart = cursor
  let headBuf: Buffer = Buffer.alloc(0)
  let tailBuf: Buffer = Buffer.alloc(0)
  const collected: Buffer[] = []
  let collectedBytes = 0
  let canCollect = true
  let fileSize = cursor
  for (let i = 0; i < maxSteps; i++) {
    const chunk = await readPosixChunk(io, on, rootRel, path, scanStart, step)
    fileSize = chunk.fileSize
    if (i === 0)
      headBuf = chunk.buf.subarray(
        0,
        Math.min(chunk.buf.length, OVERSIZE_HEAD_BYTES),
      )
    const nl = chunk.buf.indexOf(0x0a)
    if (nl >= 0) {
      const windowEndByte = scanStart + nl + 1
      const lineBodyLen = windowEndByte - 1 - cursor
      if (nl < OVERSIZE_TAIL_BYTES && windowEndByte - 1 > 0) {
        const tailLen = Math.min(windowEndByte - 1, OVERSIZE_TAIL_BYTES)
        const tailChunk = await readPosixChunk(
          io,
          on,
          rootRel,
          path,
          windowEndByte - 1 - tailLen,
          tailLen,
        )
        tailBuf = tailChunk.buf
      } else {
        tailBuf = chunk.buf.subarray(Math.max(0, nl - OVERSIZE_TAIL_BYTES), nl)
      }
      const lineText =
        lineBodyLen <= REMOTE_MAX_SINGLE_LINE_BYTES && (i === 0 || canCollect)
          ? decodeCompleteLine(
              i === 0
                ? chunk.buf.subarray(0, nl)
                : Buffer.concat([...collected, chunk.buf.subarray(0, nl)]),
              engine,
              Math.min(targetBytes, step),
            )
          : salvageTruncatedOversizedLine(headBuf, tailBuf, engine)
      const fpBuf = Buffer.concat([tailBuf, Buffer.from('\n')]).subarray(
        -TAIL_FINGERPRINT_BYTES,
      )
      return {
        kind: 'append',
        page: {
          fileSize,
          identity: POSIX_IDENTITY,
          windowStartByte: cursor,
          windowEndByte,
          fingerprint: fpBuf.toString('hex'),
          lines: lineText ? [{ lineNumber: cursor + 1, text: lineText }] : [],
        },
      }
    }
    if (chunk.sliceEnd >= fileSize) return { kind: 'unchanged', fileSize }
    if (canCollect) {
      if (collectedBytes + chunk.buf.length <= REMOTE_MAX_SINGLE_LINE_BYTES) {
        collected.push(chunk.buf)
        collectedBytes += chunk.buf.length
      } else {
        canCollect = false
        collected.length = 0
      }
    }
    scanStart = chunk.sliceEnd
  }
  throw new Error(LARGE_TRANSCRIPT_UNREADABLE_MESSAGE)
}

async function ensureCompletePosixFingerprint(
  io: TranscriptIO,
  on: string,
  rootRel: string,
  path: string,
  mode: 'tail_open' | 'before' | 'after',
  res: ByteWindowPage | ByteWindowTailResult,
): Promise<ByteWindowPage | ByteWindowTailResult> {
  if (mode === 'before') return res
  const page = 'kind' in res ? (res.kind === 'append' ? res.page : null) : res
  if (!page) return res
  const expectedLen = Math.min(TAIL_FINGERPRINT_BYTES, page.windowEndByte)
  if (expectedLen <= 0 || page.fingerprint.length === expectedLen * 2) {
    return res
  }
  const fpChunk = await readPosixChunk(
    io,
    on,
    rootRel,
    path,
    page.windowEndByte - expectedLen,
    expectedLen,
  )
  const nextPage = { ...page, fingerprint: fpChunk.buf.toString('hex') }
  return 'kind' in res ? { kind: 'append', page: nextPage } : nextPage
}

async function readRemotePosixFallback(input: {
  io: TranscriptIO
  on: string
  engine: TranscriptEngine
  path: string
  mode: 'tail_open' | 'before' | 'after'
  cursor: number
  pageSize: number
  expectedFingerprint?: string
  targetBytes: number
}): Promise<ByteWindowPage | ByteWindowTailResult> {
  const rootRel = allowedRootRelative(input.engine)
  const withFullFp = (res: ByteWindowPage | ByteWindowTailResult) =>
    ensureCompletePosixFingerprint(
      input.io,
      input.on,
      rootRel,
      input.path,
      input.mode,
      res,
    )
  let maxBytes = input.targetBytes
  let capped = false
  let widened = false
  while (true) {
    let stdout: string
    try {
      stdout = await execPosixScript(
        input.io,
        input.on,
        rootRel,
        input.path,
        input.mode,
        input.cursor,
        maxBytes,
      )
    } catch (err) {
      if (err instanceof TruncatedExecError) {
        capped = true
        if (maxBytes <= MIN_POSIX_WINDOW_BYTES) {
          throw new Error(LARGE_TRANSCRIPT_UNREADABLE_MESSAGE)
        }
        maxBytes = Math.max(MIN_POSIX_WINDOW_BYTES, Math.floor(maxBytes / 2))
        continue
      }
      throw err
    }
    const parsed = parsePosixWindowStdout({
      stdout,
      mode: input.mode,
      cursor: input.cursor,
      pageSize: input.pageSize,
      expectedFingerprint: input.expectedFingerprint,
      engine: input.engine,
      targetBytes: input.targetBytes,
    })
    if (parsed !== 'retry_wider') return withFullFp(parsed)
    if (!capped && !widened && maxBytes < REMOTE_MAX_WINDOW_BYTES) {
      widened = true
      maxBytes = REMOTE_MAX_WINDOW_BYTES
      continue
    }
    break
  }
  const chunkBytes = capped
    ? Math.min(REMOTE_MAX_SINGLE_LINE_BYTES, maxBytes)
    : REMOTE_MAX_SINGLE_LINE_BYTES
  if (input.mode === 'after') {
    return withFullFp(
      await skipOversizePosixForward({
        io: input.io,
        on: input.on,
        rootRel,
        engine: input.engine,
        path: input.path,
        cursor: input.cursor,
        chunkBytes,
        targetBytes: input.targetBytes,
      }),
    )
  }
  return withFullFp(
    await skipOversizePosixBackward({
      io: input.io,
      on: input.on,
      rootRel,
      engine: input.engine,
      path: input.path,
      mode: input.mode,
      cursor: input.cursor,
      chunkBytes,
      targetBytes: input.targetBytes,
    }),
  )
}

/**
 * Reads a bounded remote byte window via `io.exec` (`python3` primary, POSIX `sh`
 * fallback when `python3` is missing). All paths and offsets pass strictly as argv.
 */
export async function readRemoteByteWindow(input: {
  io: TranscriptIO
  on: string
  engine: TranscriptEngine
  path: string
  mode: 'tail_open' | 'before' | 'after'
  cursor: number
  pageSize: number
  expectedIdentity?: ByteWindowIdentity
  expectedFingerprint?: string
  targetBytes?: number
}): Promise<ByteWindowPage | ByteWindowTailResult> {
  const targetBytes =
    input.targetBytes ?? adaptiveFirstChunkBytes(input.pageSize)
  const rootRel = allowedRootRelative(input.engine)
  let pyRes: Awaited<ReturnType<TranscriptIO['exec']>> | null = null
  let pythonMissing = false
  try {
    pyRes = await input.io.exec({
      on: input.on,
      argv: [
        'python3',
        '-c',
        REMOTE_PYTHON_BYTE_WINDOW_SCRIPT,
        rootRel,
        input.path,
        input.mode,
        String(input.cursor),
        String(input.pageSize),
        String(targetBytes),
        String(REMOTE_MAX_SINGLE_LINE_BYTES),
        String(REMOTE_MAX_WINDOW_BYTES),
        input.expectedFingerprint ?? '',
      ],
      timeout: REMOTE_EXEC_TIMEOUT_SEC,
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (PYTHON_MISSING_RE.test(msg)) pythonMissing = true
    else throw new Error(LARGE_TRANSCRIPT_UNREADABLE_MESSAGE)
  }

  if (
    pythonMissing ||
    (pyRes && isPythonUnavailable(pyRes.code, pyRes.stderr))
  ) {
    return readRemotePosixFallback({
      io: input.io,
      on: input.on,
      engine: input.engine,
      path: input.path,
      mode: input.mode,
      cursor: input.cursor,
      pageSize: input.pageSize,
      expectedFingerprint: input.expectedFingerprint,
      targetBytes,
    })
  }

  if (!pyRes || pyRes.code === 11) {
    throw new Error('ENOENT: Transcript file not found')
  }
  if (pyRes.truncated === true) {
    throw new Error(LARGE_TRANSCRIPT_UNREADABLE_MESSAGE)
  }
  if (pyRes.code !== 0) throw new Error(LARGE_TRANSCRIPT_UNREADABLE_MESSAGE)

  let data: Record<string, unknown>
  try {
    data = JSON.parse(pyRes.stdout) as Record<string, unknown>
  } catch {
    throw new Error(LARGE_TRANSCRIPT_UNREADABLE_MESSAGE)
  }
  if (data.reset === true) return { kind: 'reset' }
  const fileSize =
    typeof data.fileSize === 'number' ? data.fileSize : input.cursor
  const dev = typeof data.dev === 'string' ? data.dev : ''
  const ino = typeof data.ino === 'string' ? data.ino : ''
  if (
    (input.mode === 'after' || input.mode === 'before') &&
    input.expectedIdentity &&
    (dev !== input.expectedIdentity.dev || ino !== input.expectedIdentity.ino)
  ) {
    return { kind: 'reset' }
  }
  const page: ByteWindowPage = {
    fileSize,
    identity: { dev, ino },
    windowStartByte:
      typeof data.windowStartByte === 'number' ? data.windowStartByte : 0,
    windowEndByte:
      typeof data.windowEndByte === 'number' ? data.windowEndByte : 0,
    fingerprint: typeof data.fingerprint === 'string' ? data.fingerprint : '',
    lines: decodeRemoteLines(data.lines, input.engine, targetBytes),
  }
  if (input.mode === 'after') {
    return page.lines.length === 0 && page.windowEndByte === input.cursor
      ? { kind: 'unchanged', fileSize }
      : { kind: 'append', page }
  }
  return page
}
