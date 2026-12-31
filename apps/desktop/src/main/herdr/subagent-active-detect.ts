/**
 * Multi-engine incremental transcript scanner for active background subagents
 * and teammates across `claude`, `pi`, `agy`, and `codex`, dispatched through
 * the unified five-engine adapter registry (`adapters/registry.ts`).
 */

import {
  type EngineSubagentActiveFoldState,
  requireHerdrEngineAdapter,
} from './adapters/registry.ts'
import type { TranscriptEngine } from './parsers/types.ts'
import {
  discoverUnfinishedClaudeSidecars,
  filterLivePendingSubagents,
  type PendingSubagentRecord,
} from './subagent-active-liveness.ts'

export {
  discoverUnfinishedClaudeSidecars,
  filterLivePendingSubagents,
  type PendingSubagentRecord,
}

export type PendingSubagentFoldState = EngineSubagentActiveFoldState

export function createPendingSubagentFoldState(
  engine: TranscriptEngine,
): PendingSubagentFoldState {
  const driver = requireHerdrEngineAdapter(engine).subagentActive
  if (!driver) {
    throw new Error(`Engine ${engine} does not define subagentActive driver`)
  }
  return driver.createFoldState()
}

export function foldPendingSubagentLine(
  state: PendingSubagentFoldState,
  raw: string,
  fallbackMs: number,
): void {
  requireHerdrEngineAdapter(state.kind).subagentActive?.foldLine(
    state,
    raw,
    fallbackMs,
  )
}

export function snapshotPendingSubagents(
  state: PendingSubagentFoldState,
): PendingSubagentRecord[] {
  return (
    requireHerdrEngineAdapter(state.kind).subagentActive?.snapshot(state) ?? []
  )
}

/**
 * Scans parent transcript lines across `claude`, `pi`, `agy`, and `codex`
 * and returns pending unfinished background subagents or teammates.
 */
export function parsePendingSubagents(
  engine: TranscriptEngine,
  lines: readonly string[],
  fallbackMs: number,
): PendingSubagentRecord[] {
  const fold = createPendingSubagentFoldState(engine)
  for (const line of lines) {
    foldPendingSubagentLine(fold, line, fallbackMs)
  }
  return snapshotPendingSubagents(fold)
}
