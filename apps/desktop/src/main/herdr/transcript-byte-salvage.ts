/**
 * Oversized JSONL line compaction, bounded head/tail salvage, and shared
 * complete-line buffer decoding dispatched through the engine adapter registry.
 */

import { LARGE_OUTPUT_PLACEHOLDER } from './adapters/engine-driver-helpers.ts'
import { requireHerdrEngineAdapter } from './adapters/registry.ts'
import { asRecord } from './parsers/normalize.ts'
import type { IndexedLine, TranscriptEngine } from './parsers/types.ts'

export { LARGE_OUTPUT_PLACEHOLDER }

/** Compacts a single valid JSONL line exceeding the soft byte budget while preserving pairing/branching. */
export function compactOversizedLine(
  rawText: string,
  engine: TranscriptEngine,
): string {
  const fallback = () =>
    salvageTruncatedOversizedLine(
      Buffer.from(rawText.slice(0, 65_536), 'utf8'),
      Buffer.from(rawText.slice(-4_096), 'utf8'),
      engine,
    )
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return fallback()
  }
  const rec = asRecord(parsed)
  if (!rec) return ''
  try {
    return requireHerdrEngineAdapter(engine).salvage?.compactRecord(rec) ?? ''
  } catch {
    return fallback()
  }
}

/** Salvages a minimal valid JSONL record from bounded head & tail buffers of an oversized line. */
export function salvageTruncatedOversizedLine(
  headBuf: Buffer,
  tailBuf: Buffer,
  engine: TranscriptEngine,
): string {
  return (
    requireHerdrEngineAdapter(engine).salvage?.salvageHeadTail(
      headBuf.toString('utf8'),
      tailBuf.toString('utf8'),
    ) ?? ''
  )
}

/** Decodes a complete `\n`-stripped raw line buffer, trimming `\r` and compacting above `compactThreshold`. */
export function decodeWindowLineText(
  raw: Buffer,
  engine: TranscriptEngine,
  compactThreshold: number,
): string {
  const slice =
    raw.length > 0 && raw[raw.length - 1] === 0x0d
      ? raw.subarray(0, raw.length - 1)
      : raw
  if (slice.length === 0) return ''
  const text = slice.toString('utf8')
  return slice.length > compactThreshold
    ? compactOversizedLine(text, engine)
    : text
}

/** Decodes a complete raw line buffer at 0-based `lineStart` into a 1-based byte-addressed `IndexedLine`. */
export function decodeWindowLine(
  raw: Buffer,
  lineStart: number,
  engine: TranscriptEngine,
  compactThreshold: number,
): IndexedLine | null {
  const text = decodeWindowLineText(raw, engine, compactThreshold)
  return text ? { lineNumber: lineStart + 1, text } : null
}
