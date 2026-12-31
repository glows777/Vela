/**
 * Oversized JSONL line compaction and bounded head/tail salvage for large
 * (> 64 MiB) Herdr transcripts, dispatched through the 5-engine capability
 * driver registry (`adapters/engine-driver.ts`).
 */

import { requireEngineCapabilityDriver } from './adapters/engine-driver.ts'
import { LARGE_OUTPUT_PLACEHOLDER } from './adapters/engine-driver-helpers.ts'
import { asRecord } from './parsers/normalize.ts'
import type { TranscriptEngine } from './parsers/types.ts'

export { LARGE_OUTPUT_PLACEHOLDER }

/**
 * Compacts a single valid JSONL line larger than the soft byte budget (2 MiB)
 * so huge tool outputs / embedded images never bloat `lineStore` while keeping
 * roles, timestamps, branch links, and tool pairing intact.
 */
export function compactOversizedLine(
  rawText: string,
  engine: TranscriptEngine,
): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    const sample = Buffer.from(rawText.slice(0, 65_536), 'utf8')
    const tail = Buffer.from(rawText.slice(-4_096), 'utf8')
    return salvageTruncatedOversizedLine(sample, tail, engine)
  }
  const rec = asRecord(parsed)
  if (!rec) return ''
  try {
    const salvage = requireEngineCapabilityDriver(engine).salvage
    return salvage ? salvage.compactRecord(rec) : ''
  } catch {
    const sample = Buffer.from(rawText.slice(0, 65_536), 'utf8')
    const tail = Buffer.from(rawText.slice(-4_096), 'utf8')
    return salvageTruncatedOversizedLine(sample, tail, engine)
  }
}

/**
 * Salvages a minimal valid JSONL record from only the bounded head & tail of a
 * line that exceeds the hard single-line read cap (8 MiB locally, 2 MiB remote).
 * Uses a depth-1 scanner so nested keys never shadow top-level metadata.
 */
export function salvageTruncatedOversizedLine(
  headBuf: Buffer,
  tailBuf: Buffer,
  engine: TranscriptEngine,
): string {
  const salvage = requireEngineCapabilityDriver(engine).salvage
  return salvage
    ? salvage.salvageHeadTail(
        headBuf.toString('utf8'),
        tailBuf.toString('utf8'),
      )
    : ''
}
