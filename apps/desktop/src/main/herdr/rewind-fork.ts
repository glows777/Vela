/**
 * Pure session rewind-point discovery and session JSONL forking for Herdr engines
 * (`claude`, `codex`, `pi`, `vela`), backed by the 5-engine capability driver
 * registry (`adapters/engine-driver.ts`) and unified `.jsonl`/`.jsonl.zst`
 * transcript store (`transcript-store/`).
 */

import { lstatSync } from 'node:fs'
import type { Message } from '../../shared/bridge.ts'
import {
  type EngineDiscoveredPoint,
  type EngineForkedSessionFile,
  requireEngineCapabilityDriver,
} from './adapters/engine-driver.ts'
import {
  buildRewindPointsFromMessages,
  formatLocalDateSegments,
} from './adapters/engine-driver-helpers.ts'
import { parseTranscript } from './parsers/index.ts'
import { assertUnderAllowedRoot } from './parsers/normalize.ts'
import type { TranscriptEngine } from './parsers/types.ts'
import {
  buildTranscriptLineIndex,
  splitBufferLinesWithOffsets,
} from './transcript-store/addressing.ts'
import { readLocalTranscriptFullBuffer } from './transcript-store/io.ts'

export { formatLocalDateSegments }

export type DiscoveredRewindPoint = EngineDiscoveredPoint

export type DiscoveredTranscriptPoints = {
  messages: Message[]
  points: DiscoveredRewindPoint[]
  /** 0-based byte offset of each 1-based line number (index = lineNumber - 1). */
  lineByteOffsets: number[]
  /** Raw text lines without trailing LF. */
  rawLines: string[]
  /** File size in bytes. */
  fileSizeBytes: number
}

export type ForkedSessionFile = EngineForkedSessionFile

const FIRST_TURN_LOOKBACK_MS = 5 * 60_000

/** Computes the `[afterMs, beforeMs)` checkpoint time window for a user turn. */
export function checkpointWindowForPoint(
  point: Pick<
    DiscoveredRewindPoint,
    'activityBeforeMs' | 'activityAfterMs' | 'time'
  >,
): { afterMs: number | null; beforeMs: number | null } {
  let afterMs = point.activityBeforeMs
  if (afterMs === null && point.time) {
    const parsed = Date.parse(point.time)
    if (Number.isFinite(parsed)) {
      afterMs = parsed - FIRST_TURN_LOOKBACK_MS
    }
  }
  return { afterMs, beforeMs: point.activityAfterMs }
}

/**
 * Parses pre-extracted JSONL transcript lines and byte offsets (`claude` | `codex` | `pi` | `agy`)
 * into ordered user rewind points via the engine's capability driver.
 */
export function buildDiscoveredTranscriptPointsFromLines(input: {
  engine: TranscriptEngine
  sessionId: string
  rawLines: string[]
  lineByteOffsets: number[]
  fileSizeBytes: number
  idMode?: 'byte' | 'line'
  compactedLineNumbers?: ReadonlySet<number>
}): DiscoveredTranscriptPoints {
  const { rawLines, lineByteOffsets, fileSizeBytes, compactedLineNumbers } =
    input
  const isTruncatedLine = (lineNumber: number) =>
    lineNumber > 0 && Boolean(compactedLineNumbers?.has(lineNumber))
  const { indexedLines, parseLines, resolveLocation } =
    buildTranscriptLineIndex(rawLines, lineByteOffsets, input.idMode ?? 'line')
  const parsed = parseTranscript(input.engine, parseLines, input.sessionId)
  const driver = requireEngineCapabilityDriver(input.engine)
  const points =
    driver.rewind.extractRewindPoints?.({
      sessionId: input.sessionId,
      messages: parsed.messages,
      indexedLines,
      lineByteOffsets,
      resolveLocation,
      isTruncatedLine,
    }) ?? []
  return {
    messages: parsed.messages,
    points,
    lineByteOffsets,
    rawLines,
    fileSizeBytes,
  }
}

/**
 * Parses a local file transcript (`.jsonl` or `.jsonl.zst` across `claude`,
 * `codex`, `pi`, `agy`) into ordered user rewind points.
 */
export function discoverFileRewindPoints(input: {
  engine: TranscriptEngine
  sessionId: string
  filePath: string
  homeDir: string
  agyDataDir?: string
  idMode?: 'byte' | 'line'
}): DiscoveredTranscriptPoints {
  const safeFile = assertUnderAllowedRoot(
    input.engine,
    input.filePath,
    input.homeDir,
    {
      ...(input.agyDataDir ? { agyDataDir: input.agyDataDir } : {}),
      verifyLocal: true,
    },
  )
  const buffer = readLocalTranscriptFullBuffer(safeFile)
  const { rawLines, lineByteOffsets } = splitBufferLinesWithOffsets(buffer)
  return buildDiscoveredTranscriptPointsFromLines({
    engine: input.engine,
    sessionId: input.sessionId,
    rawLines,
    lineByteOffsets,
    fileSizeBytes: buffer.byteLength,
    idMode: input.idMode,
  })
}

/** Builds ordered user rewind points from Vela RPC messages. */
export function discoverVelaRewindPoints(
  messages: readonly Message[],
): DiscoveredTranscriptPoints {
  const points = buildRewindPointsFromMessages(messages, (msg) => ({
    lineNumber: -1,
    byteOffset: -1,
    entryId: msg.id,
  }))
  return {
    messages: [...messages],
    points,
    lineByteOffsets: [],
    rawLines: [],
    fileSizeBytes: 0,
  }
}

/** Forks a Claude Code JSONL file up to `cutByteOffset` via the Claude capability driver. */
export function forkClaudeJsonl(input: {
  sourcePath: string
  cutByteOffset: number
  homeDir: string
  newSessionId?: string
}): ForkedSessionFile {
  return requireEngineCapabilityDriver('claude').rewind.forkLocalFile!(input)
}

/** Forks a Codex rollout (`.jsonl` or `.jsonl.zst`) via the Codex capability driver. */
export function forkCodexJsonl(input: {
  sourcePath: string
  cutByteOffset: number
  homeDir: string
  newSessionId?: string
  now?: Date
}): ForkedSessionFile {
  return requireEngineCapabilityDriver('codex').rewind.forkLocalFile!(input)
}

/** Forks a `pi` tree JSONL session file via the Pi capability driver. */
export function forkPiJsonl(input: {
  sourcePath: string
  targetEntryId?: string
  includeTarget: boolean
  homeDir: string
  newSessionId?: string
  now?: Date
}): ForkedSessionFile {
  return requireEngineCapabilityDriver('pi').rewind.forkLocalFile!(input)
}

/**
 * Resolves the branch target inside a discovered transcript for `mode: 'before' | 'after'`.
 * Returns `cutBefore` (the next user point to cut before, or `null` to keep to EOF) and
 * `fresh: true` when branching before the very first user turn.
 */
export function resolveBranchCutTarget(input: {
  discovered: DiscoveredTranscriptPoints
  messageId?: string
  mode: 'after' | 'before'
}):
  | {
      ok: true
      fresh: boolean
      cutBefore: DiscoveredRewindPoint | null
      piTargetEntryId?: string
      piIncludeTarget: boolean
      velaEntryId?: string
      velaPosition: 'before' | 'at'
      prefillText?: string
      prefillPoint?: DiscoveredRewindPoint
    }
  | { ok: false; reason: 'message_not_found' } {
  const { discovered, messageId, mode } = input
  const { points, messages } = discovered

  if (mode === 'before') {
    if (!messageId) return { ok: false, reason: 'message_not_found' }
    const idx = points.findIndex((pt) => pt.id === messageId)
    if (idx < 0) return { ok: false, reason: 'message_not_found' }
    const target = points[idx]!
    return {
      ok: true,
      fresh: idx === 0,
      cutBefore: idx === 0 ? null : target,
      piTargetEntryId: target.entryId,
      piIncludeTarget: false,
      velaEntryId: target.entryId ?? target.id,
      velaPosition: 'before',
      prefillText: target.text,
      prefillPoint: target,
    }
  }

  // mode === 'after'
  if (!messageId) {
    return {
      ok: true,
      fresh: false,
      cutBefore: null,
      piIncludeTarget: true,
      velaPosition: 'at',
    }
  }

  const userIdx = points.findIndex((pt) => pt.id === messageId)
  if (userIdx >= 0) {
    const nextUser = userIdx + 1 < points.length ? points[userIdx + 1]! : null
    return {
      ok: true,
      fresh: false,
      cutBefore: nextUser,
      piTargetEntryId: nextUser?.entryId,
      piIncludeTarget: nextUser === null,
      velaEntryId: points[userIdx]!.entryId ?? points[userIdx]!.id,
      velaPosition: 'at',
    }
  }

  // Assistant (or other non-user) message ID: keep through the turn containing `messageId`.
  const msgIdx = messages.findIndex((m) => m.id === messageId)
  if (msgIdx < 0) return { ok: false, reason: 'message_not_found' }
  const nextUser = points.find((pt) => pt.messageIndex > msgIdx) ?? null
  return {
    ok: true,
    fresh: false,
    cutBefore: nextUser,
    piTargetEntryId: nextUser?.entryId,
    piIncludeTarget: nextUser === null,
    velaEntryId: messages[msgIdx]!.id,
    velaPosition: 'at',
  }
}

/** Returns regular-file size in bytes for `safePath` without following symlinks. */
export function statTranscriptSize(safePath: string): number {
  const st = lstatSync(safePath)
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refusing symlink or non-regular transcript: ${safePath}`)
  }
  return st.size
}
