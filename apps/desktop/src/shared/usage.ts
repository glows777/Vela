/**
 * Shared serializable IPC contract for cross-engine Usage stats & Live Quotas
 * (`window.vela.usage`).
 *
 * Strictly free of runtime `zod`, Node, Electron, and Bun imports so preload,
 * renderer, bridge, and main share one clean type boundary.
 */

import type { InferModelMap } from './protocol/contract.ts'
import { USAGE_METHODS, USAGE_REQUEST } from './protocol/methods.ts'
import type {
  UsageContractRequest,
  usageRpcContract,
} from './protocol/usage-contract.ts'

export { USAGE_METHODS, USAGE_REQUEST }

type M = InferModelMap<typeof usageRpcContract.models>

export type UsageEngine = M['UsageEngine']
export type UsageTrackedEngine = Exclude<UsageEngine, 'aux'>
export type UsagePeriod = M['UsagePeriod']
export type UsageCostStatus = M['UsageCostStatus']
export type UsageStatsQuery = Omit<
  Extract<UsageContractRequest, { method: 'getStats' }>,
  'method'
>
export type UsageSummary = M['UsageSummary']
export type UsageTokenMetrics = Omit<
  UsageSummary,
  'unpricedModelCount' | 'activeDays' | 'engineCount' | 'hostCount'
>
export type UsageDailyEngineSlice = M['UsageDailyEngineSlice']
export type UsageDailyBucket = M['UsageDailyBucket']
export type UsageHourlyBucket = M['UsageHourlyBucket']
export type UsageActivityDay = M['UsageActivityDay']
export type UsageEngineBreakdown = M['UsageEngineBreakdown']
export type UsageProjectBreakdown = M['UsageProjectBreakdown']
export type UsageMachineBreakdown = M['UsageMachineBreakdown']
export type UsageModelBreakdown = M['UsageModelBreakdown']
export type UsageFilterOptions = M['UsageFilterOptions']
export type UsageRemoteHostMeta = M['UsageRemoteHostMeta']
export type UsageSyncMeta = M['UsageSyncMeta']
export type UsageStatsResponse = M['UsageStatsResponse']
export type UsageQuotaWindow = M['UsageQuotaWindow']
export type UsageQuotaCard = M['UsageQuotaCard']
export type UsageQuotasResponse = M['UsageQuotasResponse']
export type UsageRefreshResult = M['UsageRefreshResult']
export type UsagePreferences = M['UsagePreferences']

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
