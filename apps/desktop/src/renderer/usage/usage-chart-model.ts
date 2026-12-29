/**
 * Pure chart data bucketing, clamped stacked-bar geometry, and X-axis tick spacing
 * for `UsageDailyChart`.
 */

import type { SupportedLocale } from '../../shared/i18n/index.ts'
import type {
  UsageDailyBucket,
  UsageDailyEngineSlice,
  UsageEngine,
  UsageHourlyBucket,
  UsagePeriod,
  UsageStatsQuery,
  UsageStatsResponse,
  UsageSummary,
} from '../../shared/usage.ts'

export const ALL_USAGE_FILTER = '__all__'

export type UsageQuerySnapshot = {
  period: UsagePeriod
  engineFilter: string
  hostFilter: string
  modelFilter: string
  selectedDate: string | null
}

export function usageFilterSig(
  q: Omit<UsageQuerySnapshot, 'period' | 'selectedDate'>,
): string {
  return `${q.engineFilter}\0${q.hostFilter}\0${q.modelFilter}`
}

export function buildUsageQuery(
  q: UsageQuerySnapshot,
  override?: { period?: UsagePeriod; date?: string },
): UsageStatsQuery {
  return {
    period: override?.period ?? q.period,
    ...(override?.date ? { date: override.date } : {}),
    ...(q.engineFilter !== ALL_USAGE_FILTER
      ? { engine: q.engineFilter as UsageEngine }
      : {}),
    ...(q.hostFilter !== ALL_USAGE_FILTER ? { host: q.hostFilter } : {}),
    ...(q.modelFilter !== ALL_USAGE_FILTER ? { model: q.modelFilter } : {}),
  }
}

export function resolveDrillSummary(
  targetDate: string | null,
  currentFilterSig: string,
  dayStatsState: { filterSig: string; response: UsageStatsResponse } | null,
  periodStats: UsageStatsResponse | null,
): UsageSummary | null {
  if (!targetDate) return null
  if (
    dayStatsState?.filterSig === currentFilterSig &&
    dayStatsState.response.selectedDate === targetDate
  ) {
    return dayStatsState.response.summary
  }
  const bucket = periodStats?.byDate.find((b) => b.date === targetDate)
  if (bucket) {
    return {
      ...bucket,
      unpricedModelCount: 0,
      activeDays: bucket.turns > 0 ? 1 : 0,
      engineCount: Object.keys(bucket.byEngine).length,
      hostCount: 0,
    }
  }
  const activity = periodStats?.activityData.find((d) => d.date === targetDate)
  if (!activity) return null
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: activity.totalTokens,
    cacheHitRate: 0,
    turns: activity.turns,
    costUsd: activity.costUsd,
    pricedTurns: activity.turns,
    includedTurns: 0,
    unknownTurns: 0,
    costStatus: 'priced',
    unpricedModelCount: 0,
    activeDays: activity.turns > 0 ? 1 : 0,
    engineCount: 0,
    hostCount: 0,
  }
}

export const CHART_STACK_ORDER: readonly UsageEngine[] = [
  'claude',
  'codex',
  'agy',
  'vela',
  'pi',
  'aux',
]

export type UsageChartMetric = 'tokens' | 'cost' | 'turns'

export interface UsageChartBucket {
  readonly key: string
  readonly label: string
  readonly tooltipHeading?: string
  readonly isMonth: boolean
  readonly isHour?: boolean
  readonly totalTokens: number
  readonly costUsd: number
  readonly turns: number
  readonly cacheHitRate: number
  readonly byEngine: Readonly<Record<string, UsageDailyEngineSlice>>
}

function formatMonthLabel(ym: string, locale: SupportedLocale): string {
  const [y, m] = ym.split('-').map(Number)
  if (!y || !m) return ym
  try {
    return new Intl.DateTimeFormat(locale === 'zh-Hans' ? 'zh-CN' : 'en-US', {
      month: 'short',
    }).format(new Date(Date.UTC(y, m - 1, 15)))
  } catch {
    return ym
  }
}

function formatShortDayLabel(iso: string): string {
  const parts = iso.split('-').map(Number)
  if (parts.length !== 3 || !parts[1] || !parts[2]) return iso
  return `${parts[1]}/${parts[2]}`
}

function padHour(hour: number): string {
  return String(Math.max(0, Math.min(23, Math.trunc(hour)))).padStart(2, '0')
}

/**
 * Projects daily, monthly (>45 active days on year/all), or 24-hour local
 * (`period === 'day'` with `byHour`) series for `UsageDailyChart`.
 */
export function buildChartSeries(
  byDate: readonly UsageDailyBucket[],
  period: UsagePeriod,
  locale: SupportedLocale,
  byHour?: readonly UsageHourlyBucket[],
): UsageChartBucket[] {
  if (period === 'day' && byHour && byHour.length === 24) {
    return byHour.map((b) => {
      const hh = padHour(b.hour)
      return {
        key: `hour-${hh}`,
        label: `${hh}:00`,
        tooltipHeading: `${hh}:00–${hh}:59`,
        isMonth: false,
        isHour: true,
        totalTokens: b.totalTokens,
        costUsd: b.costUsd,
        turns: b.turns,
        cacheHitRate: b.cacheHitRate,
        byEngine: b.byEngine,
      }
    })
  }
  const groupMonthly =
    (period === 'year' || period === 'all') && byDate.length > 45
  if (!groupMonthly) {
    return byDate.map((b) => ({
      key: b.date,
      label: formatShortDayLabel(b.date),
      isMonth: false,
      totalTokens: b.totalTokens,
      costUsd: b.costUsd,
      turns: b.turns,
      cacheHitRate: b.cacheHitRate,
      byEngine: b.byEngine,
    }))
  }

  const byMonth = new Map<
    string,
    {
      inputTokens: number
      cacheReadTokens: number
      cacheWriteTokens: number
      totalTokens: number
      costUsd: number
      turns: number
      byEngine: Record<string, UsageDailyEngineSlice>
    }
  >()

  for (const b of byDate) {
    const ym = b.date.slice(0, 7)
    let acc = byMonth.get(ym)
    if (!acc) {
      acc = {
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        turns: 0,
        byEngine: {},
      }
      byMonth.set(ym, acc)
    }
    acc.inputTokens += b.inputTokens
    acc.cacheReadTokens += b.cacheReadTokens
    acc.cacheWriteTokens += b.cacheWriteTokens
    acc.totalTokens += b.totalTokens
    acc.costUsd += b.costUsd
    acc.turns += b.turns
    for (const [eng, slice] of Object.entries(b.byEngine)) {
      const prev = acc.byEngine[eng] ?? {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        tokens: 0,
        turns: 0,
        costUsd: 0,
      }
      prev.inputTokens += slice.inputTokens
      prev.outputTokens += slice.outputTokens
      prev.cacheReadTokens += slice.cacheReadTokens
      prev.cacheWriteTokens += slice.cacheWriteTokens
      prev.tokens += slice.tokens
      prev.turns += slice.turns
      prev.costUsd += slice.costUsd
      acc.byEngine[eng] = prev
    }
  }

  return [...byMonth.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([ym, acc]) => {
      const denom = acc.inputTokens + acc.cacheReadTokens + acc.cacheWriteTokens
      return {
        key: ym,
        label: formatMonthLabel(ym, locale),
        isMonth: true,
        totalTokens: acc.totalTokens,
        costUsd: acc.costUsd,
        turns: acc.turns,
        cacheHitRate: denom > 0 ? acc.cacheReadTokens / denom : 0,
        byEngine: acc.byEngine,
      }
    })
}

/**
 * Computes stacked SVG bar segment geometry strictly clamped inside `[padT, padT + plotH]`
 * even when multiple tiny slices receive the 2px visibility floor.
 */
export function computeStackedSegments(
  bucket: UsageChartBucket,
  metric: UsageChartMetric,
  maxVal: number,
  plotH: number,
  padT: number,
  highlightEngine: UsageEngine | null,
): Array<{
  engine: UsageEngine
  y: number
  height: number
  rx: number
  dim: boolean
}> {
  const sliceVal = (eng: UsageEngine): number => {
    const slice = bucket.byEngine[eng]
    if (!slice) return 0
    if (metric === 'cost') return slice.costUsd
    if (metric === 'turns') return slice.turns
    return slice.tokens
  }

  const rawHeights = CHART_STACK_ORDER.map((eng) => {
    const v = sliceVal(eng)
    return v > 0 ? Math.max(2, (v / maxVal) * plotH) : 0
  })
  const rawTotal = rawHeights.reduce((sum, h) => sum + h, 0)
  const scale = rawTotal > plotH && rawTotal > 0 ? plotH / rawTotal : 1

  let topEngine: UsageEngine | undefined
  for (let i = CHART_STACK_ORDER.length - 1; i >= 0; i--) {
    if (rawHeights[i]! > 0) {
      topEngine = CHART_STACK_ORDER[i]
      break
    }
  }

  let accH = 0
  return CHART_STACK_ORDER.map((engine, i) => {
    const segH = rawHeights[i]! * scale
    const y = Math.max(padT, padT + plotH - accH - segH)
    if (segH > 0) accH += segH
    const gap = segH > 1.2 ? 0.8 : 0
    return {
      engine,
      y,
      height: Math.max(0, segH - gap),
      rx: engine === topEngine ? 3 : 0.5,
      dim: Boolean(highlightEngine && highlightEngine !== engine),
    }
  })
}

/** Picks evenly spaced X-axis tick indices without colliding on the trailing label. */
export function computeVisibleLabelIndices(
  length: number,
  isHourly = false,
): Set<number> {
  const shown = new Set<number>()
  if (length <= 0) return shown
  if (isHourly && length === 24) {
    for (const idx of [0, 4, 8, 12, 16, 20, 23]) shown.add(idx)
    return shown
  }
  const labelEvery = length > 20 ? 5 : length > 12 ? 2 : 1
  let lastShown = -labelEvery
  for (let idx = 0; idx < length; idx++) {
    if (idx % labelEvery === 0) {
      shown.add(idx)
      lastShown = idx
    }
  }
  const lastIdx = length - 1
  const minGap = Math.max(2, Math.floor(labelEvery * 0.6))
  if (length <= 2 || lastIdx - lastShown >= minGap) {
    shown.add(lastIdx)
  }
  return shown
}
