/**
 * Zod v4 RPC contract and wire schemas for cross-engine Usage stats and Live
 * Quotas (`scope: 'usage'`).
 *
 * Mounted once onto `HostServiceRouter` to drive both Electron IPC
 * (`window.vela.usage`) and Mobile Bridge WebSocket (`scope: 'usage'`) plus
 * generated Swift `UsageProtocol.generated.swift`.
 */

import { z } from 'zod'
import { PROTOCOL_CONTROL_CHARS_RE, timestampMs } from './common.ts'
import { defineRpcContract, type InferContractParamsUnion } from './contract.ts'
import { USAGE_REQUEST } from './methods.ts'

const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/
const USAGE_ENGINE_IDS = [
  'claude',
  'codex',
  'agy',
  'pi',
  'vela',
  'aux',
] as const
const VALID_USAGE_ENGINES = new Set<string>(USAGE_ENGINE_IDS)

function isValidIsoCalendarDay(value: string): boolean {
  if (!ISO_DAY_RE.test(value)) return false
  const [y, m, d] = value.split('-').map(Number)
  if (!y || !m || !d) return false
  const dt = new Date(Date.UTC(y, m - 1, d))
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  )
}

const UsageEngineSchema = z.enum(USAGE_ENGINE_IDS).meta({ id: 'UsageEngine' })

const UsagePeriodSchema = z
  .enum(['day', 'week', 'month', 'year', 'all'])
  .meta({ id: 'UsagePeriod' })

const UsageCostStatusSchema = z
  .enum(['priced', 'included', 'unknown'])
  .meta({ id: 'UsageCostStatus' })

const UsageRemoteSyncStatusSchema = z
  .enum(['ok', 'syncing', 'timeout', 'offline', 'no_python', 'error'])
  .meta({ id: 'UsageRemoteSyncStatus' })

const UsageQuotaEngineSchema = z
  .enum(['agy', 'codex', 'claude'])
  .meta({ id: 'UsageQuotaEngine' })

const UsageQuotaSourceSchema = z
  .enum(['cli', 'transcript', 'oauth'])
  .meta({ id: 'UsageQuotaSource' })

const SafeFilterTextSchema = (field: string, maxLength = 256) =>
  z
    .string({ error: `${field} must be a string` })
    .trim()
    .min(1, `${field} must not be empty`)
    .max(maxLength, `${field} must be <= ${maxLength} characters`)
    .refine(
      (value) => !PROTOCOL_CONTROL_CHARS_RE.test(value),
      `${field} must not contain control characters`,
    )

const IsoDayFilterSchema = z
  .string({ error: 'date must be YYYY-MM-DD' })
  .regex(ISO_DAY_RE, 'date must be formatted as YYYY-MM-DD')
  .refine(
    isValidIsoCalendarDay,
    'date must be a valid YYYY-MM-DD calendar date',
  )

const TOKEN_METRICS_FIELDS = {
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  cacheReadTokens: z.number().int(),
  cacheWriteTokens: z.number().int(),
  reasoningTokens: z.number().int(),
  totalTokens: z.number().int(),
  cacheHitRate: z.number(),
  turns: z.number().int(),
  costUsd: z.number(),
  pricedTurns: z.number().int(),
  includedTurns: z.number().int(),
  unknownTurns: z.number().int(),
  costStatus: UsageCostStatusSchema,
}

const UsageSummarySchema = z
  .object({
    ...TOKEN_METRICS_FIELDS,
    unpricedModelCount: z.number().int(),
    activeDays: z.number().int(),
    engineCount: z.number().int(),
    hostCount: z.number().int(),
  })
  .meta({ id: 'UsageSummary' })

const UsageDailyEngineSliceSchema = z
  .object({
    inputTokens: z.number().int(),
    outputTokens: z.number().int(),
    cacheReadTokens: z.number().int(),
    cacheWriteTokens: z.number().int(),
    tokens: z.number().int(),
    turns: z.number().int(),
    costUsd: z.number(),
  })
  .meta({ id: 'UsageDailyEngineSlice' })

const UsageDailyBucketSchema = z
  .object({
    date: z.string(),
    ...TOKEN_METRICS_FIELDS,
    byEngine: z.record(z.string(), UsageDailyEngineSliceSchema),
  })
  .meta({ id: 'UsageDailyBucket' })

const UsageHourlyBucketSchema = z
  .object({
    hour: z.number().int().min(0).max(23),
    ...TOKEN_METRICS_FIELDS,
    byEngine: z.record(z.string(), UsageDailyEngineSliceSchema),
  })
  .meta({ id: 'UsageHourlyBucket' })

const UsageActivityDaySchema = z
  .object({
    date: z.string(),
    totalTokens: z.number().int(),
    turns: z.number().int(),
    costUsd: z.number(),
    level: z.number().int(),
  })
  .meta({ id: 'UsageActivityDay' })

const UsageEngineBreakdownSchema = z
  .object({
    engine: UsageEngineSchema,
    included: z.boolean(),
    share: z.number(),
    ...TOKEN_METRICS_FIELDS,
  })
  .meta({ id: 'UsageEngineBreakdown' })

const UsageProjectBreakdownSchema = z
  .object({
    projectSlug: z.string(),
    share: z.number(),
    ...TOKEN_METRICS_FIELDS,
  })
  .meta({ id: 'UsageProjectBreakdown' })

const UsageMachineBreakdownSchema = z
  .object({
    host: z.string(),
    share: z.number(),
    remoteStatus: UsageRemoteSyncStatusSchema.optional(),
    ...TOKEN_METRICS_FIELDS,
  })
  .meta({ id: 'UsageMachineBreakdown' })

const UsageModelBreakdownSchema = z
  .object({
    model: z.string(),
    engine: UsageEngineSchema,
    provider: z.string(),
    share: z.number(),
    ...TOKEN_METRICS_FIELDS,
  })
  .meta({ id: 'UsageModelBreakdown' })

const UsageFilterOptionsSchema = z
  .object({
    engines: z.array(UsageEngineSchema),
    hosts: z.array(z.string()),
    models: z.array(z.string()),
  })
  .meta({ id: 'UsageFilterOptions' })

const UsageRemoteHostMetaSchema = z
  .object({
    host: z.string(),
    status: UsageRemoteSyncStatusSchema,
    syncedAtMs: timestampMs().nullable(),
    error: z.string().optional(),
  })
  .meta({ id: 'UsageRemoteHostMeta' })

const UsageSyncMetaSchema = z
  .object({
    lastSyncMs: timestampMs().nullable(),
    scanning: z.boolean(),
    scannedFiles: z.number().int(),
    totalEvents: z.number().int(),
    remoteHosts: z.array(UsageRemoteHostMetaSchema),
  })
  .meta({ id: 'UsageSyncMeta' })

const UsageStatsResponseSchema = z
  .object({
    period: UsagePeriodSchema,
    startDate: z.string().nullable(),
    endDate: z.string().nullable(),
    selectedDate: z.string().nullable(),
    summary: UsageSummarySchema,
    byDate: z.array(UsageDailyBucketSchema),
    byHour: z.array(UsageHourlyBucketSchema).optional(),
    activityData: z.array(UsageActivityDaySchema),
    byEngine: z.array(UsageEngineBreakdownSchema),
    byProject: z.array(UsageProjectBreakdownSchema),
    byMachine: z.array(UsageMachineBreakdownSchema),
    byModel: z.array(UsageModelBreakdownSchema),
    filters: UsageFilterOptionsSchema,
    syncMeta: UsageSyncMetaSchema,
  })
  .meta({ id: 'UsageStatsResponse' })

const UsageQuotaWindowSchema = z
  .object({
    id: z.string(),
    label: z.string(),
    remainingPercent: z.number().int(),
    usedPercent: z.number().int(),
    windowMinutes: z.number().int().optional(),
    resetsAt: z.string().optional(),
  })
  .meta({ id: 'UsageQuotaWindow' })

const UsageQuotaCardSchema = z
  .object({
    engine: UsageQuotaEngineSchema,
    label: z.string(),
    planLabel: z.string().optional(),
    source: UsageQuotaSourceSchema,
    fetchedAtMs: timestampMs(),
    windows: z.array(UsageQuotaWindowSchema),
  })
  .meta({ id: 'UsageQuotaCard' })

const UsageQuotasResponseSchema = z
  .object({
    fetchedAtMs: timestampMs(),
    cards: z.array(UsageQuotaCardSchema),
  })
  .meta({ id: 'UsageQuotasResponse' })

const UsageRefreshResultSchema = z
  .object({
    syncedAtMs: timestampMs(),
    scannedFiles: z.number().int(),
    addedEvents: z.number().int(),
    velaAddedEvents: z.number().int(),
    remoteHosts: z.array(UsageRemoteHostMetaSchema),
    durationMs: z.number().int(),
  })
  .meta({ id: 'UsageRefreshResult' })

const UsagePreferencesSchema = z
  .object({
    includedEngines: z.record(z.string(), z.boolean()),
  })
  .meta({ id: 'UsagePreferences' })

const IncludedEnginesInputSchema = z
  .record(z.string(), z.boolean(), {
    error: 'includedEngines must be a map of engine ids to booleans',
  })
  .refine(
    (map) =>
      Object.keys(map).length <= 16 &&
      Object.keys(map).every((key) => VALID_USAGE_ENGINES.has(key)),
    'includedEngines keys must be valid usage engine ids',
  )

export const usageRpcContract = defineRpcContract({
  scope: 'usage',
  channel: USAGE_REQUEST,
  label: 'Usage RPC',
  methods: {
    getStats: {
      exposure: 'bridge' as const,
      preload: 'forward-object' as const,
      swift: { timeoutSeconds: 30 },
      params: z.object({
        method: z.literal('getStats'),
        period: UsagePeriodSchema.optional(),
        date: IsoDayFilterSchema.optional().meta({
          'x-swift-omit-empty': 'trimmed',
        }),
        engine: UsageEngineSchema.optional(),
        host: SafeFilterTextSchema('host', 128)
          .optional()
          .meta({ 'x-swift-omit-empty': 'trimmed' }),
        model: SafeFilterTextSchema('model', 256)
          .optional()
          .meta({ 'x-swift-omit-empty': 'trimmed' }),
      }),
      result: UsageStatsResponseSchema,
    },
    getQuotas: {
      exposure: 'bridge' as const,
      preload: 'forward-object' as const,
      params: z.object({
        method: z.literal('getQuotas'),
        force: z.boolean().optional(),
      }),
      result: UsageQuotasResponseSchema,
    },
    refresh: {
      exposure: 'bridge' as const,
      preload: 'forward-object' as const,
      swift: { timeoutSeconds: 45 },
      params: z.object({
        method: z.literal('refresh'),
        includeRemote: z.boolean().optional(),
        forceRemote: z.boolean().optional(),
      }),
      result: UsageRefreshResultSchema,
    },
    getPreferences: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('getPreferences'),
      }),
      result: UsagePreferencesSchema,
    },
    setIncludedEngines: {
      exposure: 'bridge' as const,
      swift: { unlabeledFirstParam: true },
      params: z.object({
        method: z.literal('setIncludedEngines'),
        includedEngines: IncludedEnginesInputSchema,
      }),
      result: UsagePreferencesSchema,
    },
  },
  models: {
    UsageEngine: UsageEngineSchema,
    UsagePeriod: UsagePeriodSchema,
    UsageCostStatus: UsageCostStatusSchema,
    UsageRemoteSyncStatus: UsageRemoteSyncStatusSchema,
    UsageQuotaEngine: UsageQuotaEngineSchema,
    UsageQuotaSource: UsageQuotaSourceSchema,
    UsageSummary: UsageSummarySchema,
    UsageDailyEngineSlice: UsageDailyEngineSliceSchema,
    UsageDailyBucket: UsageDailyBucketSchema,
    UsageHourlyBucket: UsageHourlyBucketSchema,
    UsageActivityDay: UsageActivityDaySchema,
    UsageEngineBreakdown: UsageEngineBreakdownSchema,
    UsageProjectBreakdown: UsageProjectBreakdownSchema,
    UsageMachineBreakdown: UsageMachineBreakdownSchema,
    UsageModelBreakdown: UsageModelBreakdownSchema,
    UsageFilterOptions: UsageFilterOptionsSchema,
    UsageRemoteHostMeta: UsageRemoteHostMetaSchema,
    UsageSyncMeta: UsageSyncMetaSchema,
    UsageStatsResponse: UsageStatsResponseSchema,
    UsageQuotaWindow: UsageQuotaWindowSchema,
    UsageQuotaCard: UsageQuotaCardSchema,
    UsageQuotasResponse: UsageQuotasResponseSchema,
    UsageRefreshResult: UsageRefreshResultSchema,
    UsagePreferences: UsagePreferencesSchema,
  },
})

export type UsageContractRequest = InferContractParamsUnion<
  typeof usageRpcContract.methods
>
