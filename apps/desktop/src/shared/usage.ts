/**
 * Shared serializable IPC contract for cross-engine Usage stats & Live Quotas
 * (`window.vela.usage`).
 *
 * Strictly free of runtime `zod`, Node, Electron, and Bun imports so preload,
 * renderer, bridge, and main share one clean type boundary.
 */

import { USAGE_METHODS, USAGE_REQUEST } from './protocol/methods.ts'
import type { UsageContractRequest } from './protocol/usage-contract.ts'

export { USAGE_METHODS, USAGE_REQUEST }

export type UsageEngine = 'claude' | 'codex' | 'agy' | 'pi' | 'vela' | 'aux'
export type UsageTrackedEngine = Exclude<UsageEngine, 'aux'>
export type UsagePeriod = 'day' | 'week' | 'month' | 'year' | 'all'
export type UsageCostStatus = 'priced' | 'included' | 'unknown'
type UsageRemoteSyncStatus =
  | 'ok'
  | 'syncing'
  | 'timeout'
  | 'offline'
  | 'no_python'
  | 'error'
type UsageQuotaEngine = 'agy' | 'codex' | 'claude'
type UsageQuotaSource = 'cli' | 'transcript' | 'oauth'

export type UsageStatsQuery = {
  period?: UsagePeriod
  date?: string
  engine?: UsageEngine
  host?: string
  model?: string
}

export type UsageTokenMetrics = {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  totalTokens: number
  cacheHitRate: number
  turns: number
  costUsd: number
  pricedTurns: number
  includedTurns: number
  unknownTurns: number
  costStatus: UsageCostStatus
}

export type UsageSummary = UsageTokenMetrics & {
  unpricedModelCount: number
  activeDays: number
  engineCount: number
  hostCount: number
}

export type UsageDailyEngineSlice = {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  tokens: number
  turns: number
  costUsd: number
}

export type UsageDailyBucket = UsageTokenMetrics & {
  date: string
  byEngine: Record<string, UsageDailyEngineSlice>
}

export type UsageHourlyBucket = UsageTokenMetrics & {
  hour: number
  byEngine: Record<string, UsageDailyEngineSlice>
}

export type UsageActivityDay = {
  date: string
  totalTokens: number
  turns: number
  costUsd: number
  level: number
}

export type UsageEngineBreakdown = UsageTokenMetrics & {
  engine: UsageEngine
  included: boolean
  share: number
}

export type UsageProjectBreakdown = UsageTokenMetrics & {
  projectSlug: string
  share: number
}

export type UsageMachineBreakdown = UsageTokenMetrics & {
  host: string
  share: number
  remoteStatus?: UsageRemoteSyncStatus
}

export type UsageModelBreakdown = UsageTokenMetrics & {
  model: string
  engine: UsageEngine
  provider: string
  share: number
}

export type UsageFilterOptions = {
  engines: UsageEngine[]
  hosts: string[]
  models: string[]
}

export type UsageRemoteHostMeta = {
  host: string
  status: UsageRemoteSyncStatus
  syncedAtMs: number | null
  error?: string
}

export type UsageSyncMeta = {
  lastSyncMs: number | null
  scanning: boolean
  scannedFiles: number
  totalEvents: number
  remoteHosts: UsageRemoteHostMeta[]
}

export type UsageStatsResponse = {
  period: UsagePeriod
  startDate: string | null
  endDate: string | null
  selectedDate: string | null
  summary: UsageSummary
  byDate: UsageDailyBucket[]
  byHour?: UsageHourlyBucket[]
  activityData: UsageActivityDay[]
  byEngine: UsageEngineBreakdown[]
  byProject: UsageProjectBreakdown[]
  byMachine: UsageMachineBreakdown[]
  byModel: UsageModelBreakdown[]
  filters: UsageFilterOptions
  syncMeta: UsageSyncMeta
}

export type UsageQuotaWindow = {
  id: string
  label: string
  remainingPercent: number
  usedPercent: number
  windowMinutes?: number
  resetsAt?: string
}

export type UsageQuotaCard = {
  engine: UsageQuotaEngine
  label: string
  planLabel?: string
  source: UsageQuotaSource
  fetchedAtMs: number
  windows: UsageQuotaWindow[]
}

export type UsageQuotasResponse = {
  fetchedAtMs: number
  cards: UsageQuotaCard[]
}

export type UsageRefreshResult = {
  syncedAtMs: number
  scannedFiles: number
  addedEvents: number
  velaAddedEvents: number
  remoteHosts: UsageRemoteHostMeta[]
  durationMs: number
}

export type UsagePreferences = {
  includedEngines: Record<string, boolean>
}

export type UsageRequest = UsageContractRequest

export interface UsageBridge {
  getStats(query?: UsageStatsQuery): Promise<UsageStatsResponse>
  getQuotas(input?: { force?: boolean }): Promise<UsageQuotasResponse>
  refresh(input?: {
    includeRemote?: boolean
    forceRemote?: boolean
  }): Promise<UsageRefreshResult>
  getPreferences(): Promise<UsagePreferences>
  setIncludedEngines(
    includedEngines: Record<string, boolean>,
  ): Promise<UsagePreferences>
}
