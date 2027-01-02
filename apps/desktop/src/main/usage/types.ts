/**
 * Internal Electron-free domain types for the Usage stats subsystem.
 */

import type {
  UsageCostStatus,
  UsageEngine,
  UsageTrackedEngine,
} from '../../shared/usage.ts'

export type NormalizedUsageEvent = {
  id: string
  host: string
  engine: UsageEngine
  sourceKind: string
  sessionId: string
  filePath: string | null
  cwd: string | null
  projectSlug: string | null
  model: string
  tsMs: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  costUsdRaw: number | null
}

export type UsageEventRow = {
  id: string
  host: string
  engine: UsageEngine
  sourceKind: string
  sessionId: string
  cwd: string | null
  projectSlug: string | null
  model: string
  tsMs: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  costUsdRaw: number | null
}

export type AuxUsageInput = {
  id?: string
  purpose: string
  model: string
  sessionId?: string | null
  projectSlug?: string | null
  tsMs?: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
  costUsdRaw?: number | null
}

export type FileWatermark = {
  host: string
  engine: UsageTrackedEngine
  filePath: string
  inode: number
  mtimeMs: number
  sizeBytes: number
  byteOffset: number
  lastModel: string | null
  lastTotalJson: string | null
  updatedAt: number
}

export type CodexTotalSnapshot = {
  hasTokenUsageRecord?: boolean
  emittedTokenCount?: boolean
  inputTokens: number
  cachedInputTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
}

export type ParserCarryState = {
  lastModel: string | null
  cwd: string | null
  sessionId: string | null
  codexTotals?: CodexTotalSnapshot
}

export type ModelRate = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export type PricedEventResult = {
  costUsd: number
  status: UsageCostStatus
}

export type ProjectSlugResolver = (
  cwd: string | null | undefined,
  host?: string,
) => string | null

export type ProjectRootMatch = {
  slug: string
  matchedRootLength: number
  priority?: number
}

export type ProjectRootMatcher = (
  cwd: string | null | undefined,
  host?: string,
) => ProjectRootMatch | null

export type RemoteMachineExec = (input: {
  on: string
  argv: string[]
  input?: Uint8Array | string
  timeout?: number
}) => Promise<{
  stdout: string
  stderr: string
  code: number | null
  timed_out?: boolean
  timedOut?: boolean
  truncated?: boolean
}>
