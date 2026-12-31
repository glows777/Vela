/**
 * Read-only, bounded session title extraction dispatcher for all 5 Herdr AI
 * engines, backed by the 5-engine capability driver registry (`engine-driver.ts`)
 * and unified `.jsonl` / `.jsonl.zst` transcript I/O (`transcript-store/io.ts`).
 */

import { parsePbtxtTitle, unescapePbtxtString } from './adapters/agy/driver.ts'
import { getEngineCapabilityDriver } from './adapters/engine-driver.ts'
import { normalizeSessionTitle } from './parsers/normalize.ts'
import type { SessionBinding, TranscriptIO } from './parsers/types.ts'

export { normalizeSessionTitle, parsePbtxtTitle, unescapePbtxtString }

export type VelaSessionTitleFetcher = (
  sessionId: string,
) => Promise<string | undefined>

/** Extracts a normalized real session title from an already-resolved `SessionBinding`. */
export async function extractSessionTitleForBinding(input: {
  binding: SessionBinding
  on: string | null
  io: TranscriptIO
  fetchVelaSessionTitle?: VelaSessionTitleFetcher
}): Promise<string | undefined> {
  if (input.binding.kind !== 'file' && input.binding.kind !== 'vela-rpc') {
    return undefined
  }
  const driver = getEngineCapabilityDriver(input.binding.engine)
  if (!driver) return undefined
  return driver.title.resolveTitle(input)
}
