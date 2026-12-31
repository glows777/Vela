/**
 * Remote (`io.exec`) byte-window fallback readers (`python3` primary with
 * POSIX `sh` fallback in `transcript-store/remote-posix-window.ts` when
 * `python3` is missing) for transcripts rejected by `herdr-core`'s 64 MiB
 * `file.read` cap. All paths and offsets pass strictly as argv.
 */

import { allowedRootRelative } from './parsers/normalize.ts'
import type {
  IndexedLine,
  TranscriptEngine,
  TranscriptIO,
} from './parsers/types.ts'
import {
  isPythonUnavailable,
  isPythonUnavailableError,
} from './remote-probe/exec.ts'
import {
  adaptiveFirstChunkBytes,
  type ByteWindowIdentity,
  type ByteWindowPage,
  type ByteWindowTailResult,
  LARGE_TRANSCRIPT_UNREADABLE_MESSAGE,
  REMOTE_MAX_SINGLE_LINE_BYTES,
  REMOTE_MAX_WINDOW_BYTES,
} from './transcript-byte-io.ts'
import {
  compactOversizedLine,
  salvageTruncatedOversizedLine,
} from './transcript-byte-salvage.ts'
import { REMOTE_PYTHON_BYTE_WINDOW_SCRIPT } from './transcript-byte-scripts.ts'
import { readRemotePosixFallback } from './transcript-store/remote-posix-window.ts'

const REMOTE_EXEC_TIMEOUT_SEC = 30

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
    if (isPythonUnavailableError(err)) pythonMissing = true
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
