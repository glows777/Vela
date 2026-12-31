/**
 * Canonical Turn/Byte/Line ID addressing, `.jsonl`/`.jsonl.zst` extension
 * handling, allowed-root path checks, and buffer line slicing. Electron-free.
 */

import { basename } from 'node:path'
import { assertUnderAllowedRoot } from '../parsers/normalize.ts'
import type {
  IndexedLine,
  TranscriptEngine,
  TranscriptIO,
  TranscriptReadResult,
} from '../parsers/types.ts'
import type { TranscriptIdMode, TranscriptLineLocation } from './types.ts'

const MESSAGE_LINE_ID_RE = /:L(\d+)$/
const ZSTD_EXT = '.jsonl.zst'
const JSONL_EXT = '.jsonl'

export const isZstdTranscriptPath = (p: string): boolean =>
  p.toLowerCase().endsWith(ZSTD_EXT)

export const isTranscriptFilePath = (p: string): boolean => {
  const l = p.toLowerCase()
  return l.endsWith(JSONL_EXT) || l.endsWith(ZSTD_EXT)
}

export function stripTranscriptExtension(p: string): string {
  const l = p.toLowerCase()
  if (l.endsWith(ZSTD_EXT)) return p.slice(0, -ZSTD_EXT.length)
  if (l.endsWith(JSONL_EXT)) return p.slice(0, -JSONL_EXT.length)
  return p
}

export function transcriptFileStem(p: string): string | null {
  const name = basename(p)
  return isTranscriptFilePath(name) ? stripTranscriptExtension(name) : null
}

export function extractLineNumberFromMessageId(id: string): number {
  const m = MESSAGE_LINE_ID_RE.exec(id)
  const n = m?.[1] ? Number.parseInt(m[1], 10) : -1
  return Number.isSafeInteger(n) && n > 0 ? n : -1
}

/** Validates `filePath` under `engine`'s allowed root using `io`'s local overrides when local. */
export function resolveAllowedTranscriptPath(
  engine: TranscriptEngine,
  filePath: string,
  on: string | null,
  io: TranscriptIO,
): string {
  const isLocal = io.isLocal(on)
  return assertUnderAllowedRoot(engine, filePath, io.homeDir, {
    agyDataDir: isLocal ? io.agyDataDir : undefined,
    codexHome: isLocal ? io.codexHome : undefined,
    piSessionDir: isLocal ? io.piSessionDir : undefined,
    claudeConfigDir: isLocal ? io.claudeConfigDir : undefined,
    verifyLocal: isLocal,
  })
}

export function splitBufferLinesWithOffsets(buffer: Buffer) {
  const rawLines: string[] = []
  const indexedLines: IndexedLine[] = []
  const lineByteOffsets: number[] = []
  let start = 0
  for (let i = 0; i <= buffer.length; i++) {
    if (i === buffer.length || buffer[i] === 0x0a) {
      if (i === buffer.length && start === i) break
      const end = i > start && buffer[i - 1] === 0x0d ? i - 1 : i
      const text = buffer.subarray(start, end).toString('utf8')
      lineByteOffsets.push(start)
      rawLines.push(text)
      indexedLines.push({ lineNumber: rawLines.length, text })
      start = i + 1
    }
  }
  return { rawLines, indexedLines, lineByteOffsets }
}

export function sliceBufferLineSpans(buf: Buffer): Array<[number, number]> {
  const spans: Array<[number, number]> = []
  for (let pos = 0; pos < buf.length; ) {
    const nl = buf.indexOf(0x0a, pos)
    const end = nl < 0 ? buf.length : nl
    if (end > pos) spans.push([pos, end])
    pos = end + 1
  }
  return spans
}

export function splitCompleteLines(
  res: TranscriptReadResult,
  requestedOffset: number,
): { lines: IndexedLine[]; nextOffset: number } {
  if (!res.text || res.last < res.first)
    return { lines: [], nextOffset: requestedOffset }
  const endsNl = res.text.endsWith('\n')
  const parts = (endsNl ? res.text.slice(0, -1) : res.text).split('\n')
  if (!endsNl) parts.pop()
  const lines = parts.map((raw, i) => ({
    lineNumber: res.first + i,
    text: raw.endsWith('\r') ? raw.slice(0, -1) : raw,
  }))
  const nextOffset =
    !endsNl && res.last >= res.lines
      ? res.first + lines.length
      : Math.max(requestedOffset, res.last + 1)
  return { lines, nextOffset }
}

export function buildTranscriptLineIndex(
  rawLines: readonly string[],
  lineByteOffsets: readonly number[],
  idMode: TranscriptIdMode,
) {
  const indexedLines: IndexedLine[] = []
  const parseLines: IndexedLine[] = []
  const byId = new Map<number, TranscriptLineLocation>()
  for (let i = 0; i < rawLines.length; i++) {
    const text = rawLines[i]!
    const lineNumber = i + 1
    const byteOffset = lineByteOffsets[i]!
    const idNum = idMode === 'byte' ? byteOffset + 1 : lineNumber
    const row = { lineNumber, text }
    indexedLines.push(row)
    parseLines.push(idMode === 'byte' ? { lineNumber: idNum, text } : row)
    byId.set(idNum, { lineNumber, byteOffset })
  }
  return {
    indexedLines,
    parseLines,
    resolveLocation: (messageId: string): TranscriptLineLocation =>
      byId.get(extractLineNumberFromMessageId(messageId)) ?? {
        lineNumber: -1,
        byteOffset: -1,
      },
  }
}

export function resolveDefaultTranscriptIdMode(input: {
  isLocal: boolean
  path?: string
  largeThresholdBytes?: number
}): TranscriptIdMode {
  if (input.path && isZstdTranscriptPath(input.path)) return 'line'
  return input.isLocal && (input.largeThresholdBytes ?? 0) <= 0
    ? 'byte'
    : 'line'
}
