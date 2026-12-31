/**
 * Canonical Turn/Byte/Line ID addressing, transcript file extension handling
 * (`.jsonl` and `.jsonl.zst`), and line/offset buffer slicing shared by all
 * local and remote transcript consumers. Strictly Electron-free.
 */

import { basename } from 'node:path'
import type { IndexedLine } from '../parsers/types.ts'
import type { TranscriptIdMode, TranscriptLineLocation } from './types.ts'

const MESSAGE_LINE_ID_RE = /:L(\d+)$/
const ZSTD_EXT = '.jsonl.zst'
const JSONL_EXT = '.jsonl'

/** Returns true when `filePath` is a zstd-compressed `.jsonl.zst` transcript archive. */
export function isZstdTranscriptPath(filePath: string): boolean {
  return filePath.toLowerCase().endsWith(ZSTD_EXT)
}

/** Returns true when `filePath` ends with `.jsonl` or `.jsonl.zst` (case-insensitive). */
export function isTranscriptFilePath(filePath: string): boolean {
  const lower = filePath.toLowerCase()
  return lower.endsWith(JSONL_EXT) || lower.endsWith(ZSTD_EXT)
}

/** Strips `.jsonl.zst` or `.jsonl` suffix from a filename or path, preserving unmatched names. */
export function stripTranscriptExtension(filePath: string): string {
  const lower = filePath.toLowerCase()
  if (lower.endsWith(ZSTD_EXT)) return filePath.slice(0, -ZSTD_EXT.length)
  if (lower.endsWith(JSONL_EXT)) return filePath.slice(0, -JSONL_EXT.length)
  return filePath
}

/** Returns the basename without `.jsonl` / `.jsonl.zst`, or `null` if neither suffix matches. */
export function transcriptFileStem(filePath: string): string | null {
  const name = basename(filePath)
  if (!isTranscriptFilePath(name)) return null
  return stripTranscriptExtension(name)
}

/** Extracts the positive 1-based line or byte `:L<n>` suffix from a parsed message ID. */
export function extractLineNumberFromMessageId(id: string): number {
  const match = MESSAGE_LINE_ID_RE.exec(id)
  if (!match?.[1]) return -1
  const n = Number.parseInt(match[1], 10)
  return Number.isSafeInteger(n) && n > 0 ? n : -1
}

/** Splits a UTF-8 JSONL buffer into raw text lines, 1-based indexed lines, and 0-based byte offsets. */
export function splitBufferLinesWithOffsets(buffer: Buffer): {
  rawLines: string[]
  indexedLines: IndexedLine[]
  lineByteOffsets: number[]
} {
  const rawLines: string[] = []
  const indexedLines: IndexedLine[] = []
  const lineByteOffsets: number[] = []
  let start = 0
  let lineNumber = 1
  for (let i = 0; i <= buffer.length; i++) {
    if (i === buffer.length || buffer[i] === 0x0a) {
      if (i === buffer.length && start === i) break
      const end = i > start && buffer[i - 1] === 0x0d ? i - 1 : i
      const text = buffer.subarray(start, end).toString('utf8')
      lineByteOffsets.push(start)
      rawLines.push(text)
      indexedLines.push({ lineNumber, text })
      lineNumber++
      start = i + 1
    }
  }
  return { rawLines, indexedLines, lineByteOffsets }
}

/** Returns `[start, end)` byte spans of non-empty lines inside `buf` (excluding LF). */
export function sliceBufferLineSpans(buf: Buffer): Array<[number, number]> {
  const spans: Array<[number, number]> = []
  let pos = 0
  while (pos < buf.length) {
    let nl = buf.indexOf(0x0a, pos)
    if (nl < 0) nl = buf.length
    if (nl > pos) spans.push([pos, nl])
    pos = nl + 1
  }
  return spans
}

/**
 * Builds canonical `parseLines` (addressed by 1-based line number or 1-based byte offset)
 * and a fast `resolveLocation(messageId)` lookup shared by local and remote rewind/branch discovery.
 */
export function buildTranscriptLineIndex(
  rawLines: readonly string[],
  lineByteOffsets: readonly number[],
  idMode: TranscriptIdMode,
): {
  indexedLines: IndexedLine[]
  parseLines: IndexedLine[]
  resolveLocation: (messageId: string) => TranscriptLineLocation
} {
  const indexedLines: IndexedLine[] = rawLines.map((text, i) => ({
    lineNumber: i + 1,
    text,
  }))
  const parseLines: IndexedLine[] =
    idMode === 'byte'
      ? rawLines.map((text, i) => ({
          lineNumber: lineByteOffsets[i]! + 1,
          text,
        }))
      : indexedLines
  const locationByIdNum = new Map<number, TranscriptLineLocation>()
  for (let i = 0; i < rawLines.length; i++) {
    const lineNumber = i + 1
    const byteOffset = lineByteOffsets[i]!
    locationByIdNum.set(idMode === 'byte' ? byteOffset + 1 : lineNumber, {
      lineNumber,
      byteOffset,
    })
  }
  return {
    indexedLines,
    parseLines,
    resolveLocation: (messageId: string): TranscriptLineLocation => {
      const idNum = extractLineNumberFromMessageId(messageId)
      const loc = idNum > 0 ? locationByIdNum.get(idNum) : undefined
      return {
        lineNumber: loc?.lineNumber ?? -1,
        byteOffset: loc?.byteOffset ?? -1,
      }
    },
  }
}

/** Resolves the canonical `:L<n>` ID mode for a file transcript binding. */
export function resolveDefaultTranscriptIdMode(input: {
  isLocal: boolean
  path?: string
  largeThresholdBytes?: number
}): TranscriptIdMode {
  if (input.path && isZstdTranscriptPath(input.path)) return 'line'
  if (input.isLocal && (input.largeThresholdBytes ?? 0) <= 0) return 'byte'
  return 'line'
}
