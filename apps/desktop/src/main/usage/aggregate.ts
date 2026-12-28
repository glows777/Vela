/**
 * Pure local-timezone usage aggregation engine.
 *
 * Computes DST-safe local calendar days from raw `tsMs` timestamps (never
 * baking UTC dates into storage), builds 52-week activity heatmaps, and
 * aggregates summary, daily, engine, project, machine, and model breakdowns.
 */

import type {
  UsageActivityDay,
  UsageCostStatus,
  UsageDailyBucket,
  UsageDailyEngineSlice,
  UsageEngine,
  UsageEngineBreakdown,
  UsageFilterOptions,
  UsageMachineBreakdown,
  UsageModelBreakdown,
  UsagePeriod,
  UsageProjectBreakdown,
  UsageRemoteHostMeta,
  UsageStatsQuery,
  UsageStatsResponse,
  UsageSummary,
  UsageSyncMeta,
  UsageTokenMetrics,
} from '../../shared/usage.ts'
import { inferModelProvider, type UsagePricer } from './pricing.ts'
import type { ProjectSlugResolver, UsageEventRow } from './types.ts'

const DAY_MS = 24 * 60 * 60 * 1000
const TIMEZONE_PAD_MS = 26 * 60 * 60 * 1000
const HEATMAP_DAYS = 365

const formatterCache = new Map<string, Intl.DateTimeFormat>()

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

/** Formats a UTC epoch millisecond timestamp as local `YYYY-MM-DD`. */
export function formatLocalDay(tsMs: number, timeZone?: string): string {
  const date = new Date(tsMs)
  if (!timeZone) {
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
  }
  let fmt = formatterCache.get(timeZone)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
    formatterCache.set(timeZone, fmt)
  }
  return fmt.format(date)
}

/** Shifts a `YYYY-MM-DD` calendar date by `deltaDays` without DST drift. */
function shiftIsoDay(isoDay: string, deltaDays: number): string {
  const [y, m, d] = isoDay.split('-').map(Number)
  const utc = Date.UTC(y!, m! - 1, d! + deltaDays)
  const next = new Date(utc)
  return `${next.getUTCFullYear()}-${pad2(next.getUTCMonth() + 1)}-${pad2(next.getUTCDate())}`
}

function listIsoDays(startDay: string, endDay: string): string[] {
  const days: string[] = []
  let cur = startDay
  while (cur <= endDay) {
    days.push(cur)
    cur = shiftIsoDay(cur, 1)
  }
  return days
}

export function resolvePeriodWindow(
  period: UsagePeriod,
  date: string | undefined,
  nowMs: number,
  timeZone?: string,
): {
  startDate: string | null
  endDate: string | null
  selectedDate: string | null
  queryStartTsMs?: number
  queryEndTsMs?: number
} {
  const today = formatLocalDay(nowMs, timeZone)
  const anchor = date ?? today

  if (period === 'all') {
    return {
      startDate: null,
      endDate: null,
      selectedDate: date ?? null,
    }
  }

  let startDate: string
  const endDate = anchor
  if (period === 'day') {
    startDate = anchor
  } else if (period === 'week') {
    startDate = shiftIsoDay(anchor, -6)
  } else if (period === 'month') {
    startDate = shiftIsoDay(anchor, -29)
  } else {
    startDate = shiftIsoDay(anchor, -364)
  }

  const startUtcMs = Date.parse(`${startDate}T00:00:00Z`)
  const endUtcMs = Date.parse(`${endDate}T23:59:59.999Z`)

  return {
    startDate,
    endDate,
    selectedDate: date ?? null,
    queryStartTsMs: startUtcMs - TIMEZONE_PAD_MS,
    queryEndTsMs: endUtcMs + TIMEZONE_PAD_MS,
  }
}

type MutableMetrics = {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  turns: number
  costUsd: number
  pricedTurns: number
  includedTurns: number
  unknownTurns: number
}

function createMutableMetrics(): MutableMetrics {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    turns: 0,
    costUsd: 0,
    pricedTurns: 0,
    includedTurns: 0,
    unknownTurns: 0,
  }
}

function addEventToMetrics(
  target: MutableMetrics,
  row: UsageEventRow,
  costUsd: number,
  status: UsageCostStatus,
): void {
  target.inputTokens += row.inputTokens
  target.outputTokens += row.outputTokens
  target.cacheReadTokens += row.cacheReadTokens
  target.cacheWriteTokens += row.cacheWriteTokens
  target.reasoningTokens += row.reasoningTokens
  target.turns += 1
  target.costUsd += costUsd
  if (status === 'priced') target.pricedTurns += 1
  else if (status === 'included') target.includedTurns += 1
  else target.unknownTurns += 1
}

function deriveCostStatus(m: MutableMetrics): UsageCostStatus {
  if (m.pricedTurns > 0) return 'priced'
  if (m.includedTurns > 0) return 'included'
  return m.turns > 0 ? 'unknown' : 'priced'
}

function finalizeMetrics(m: MutableMetrics): UsageTokenMetrics {
  const totalTokens =
    m.inputTokens + m.outputTokens + m.cacheReadTokens + m.cacheWriteTokens
  const cacheDenom = m.inputTokens + m.cacheReadTokens + m.cacheWriteTokens
  const cacheHitRate =
    cacheDenom > 0
      ? Math.min(1, Math.max(0, m.cacheReadTokens / cacheDenom))
      : 0
  return {
    inputTokens: m.inputTokens,
    outputTokens: m.outputTokens,
    cacheReadTokens: m.cacheReadTokens,
    cacheWriteTokens: m.cacheWriteTokens,
    reasoningTokens: m.reasoningTokens,
    totalTokens,
    cacheHitRate: Math.round(cacheHitRate * 10_000) / 10_000,
    turns: m.turns,
    costUsd: Math.round(m.costUsd * 1_000_000) / 1_000_000,
    pricedTurns: m.pricedTurns,
    includedTurns: m.includedTurns,
    unknownTurns: m.unknownTurns,
    costStatus: deriveCostStatus(m),
  }
}

function computeActivityLevels(
  days: ReadonlyArray<{
    date: string
    totalTokens: number
    turns: number
    costUsd: number
  }>,
): UsageActivityDay[] {
  const nonZero = days
    .map((d) => d.totalTokens)
    .filter((v) => v > 0)
    .sort((a, b) => a - b)

  const percentile = (p: number): number => {
    if (nonZero.length === 0) return 0
    const idx = Math.min(
      nonZero.length - 1,
      Math.floor((nonZero.length - 1) * p),
    )
    return nonZero[idx]!
  }

  const q1 = percentile(0.25)
  const q2 = percentile(0.5)
  const q3 = percentile(0.75)

  return days.map((d) => {
    let level = 0
    if (d.totalTokens > 0) {
      if (d.totalTokens <= q1) level = 1
      else if (d.totalTokens <= q2) level = 2
      else if (d.totalTokens <= q3) level = 3
      else level = 4
    }
    return {
      date: d.date,
      totalTokens: d.totalTokens,
      turns: d.turns,
      costUsd: Math.round(d.costUsd * 1_000_000) / 1_000_000,
      level,
    }
  })
}

export function buildUsageStatsResponse(input: {
  query: UsageStatsQuery
  periodEvents: readonly UsageEventRow[]
  heatmapEvents: readonly UsageEventRow[]
  includedEngines: Readonly<Record<string, boolean>>
  pricer: UsagePricer
  filters: UsageFilterOptions
  syncMeta: UsageSyncMeta
  remoteHosts: readonly UsageRemoteHostMeta[]
  resolveProjectSlug?: ProjectSlugResolver
  nowMs: number
  timeZone?: string
}): UsageStatsResponse {
  const period: UsagePeriod = input.query.period ?? 'month'
  const window = resolvePeriodWindow(
    period,
    input.query.date,
    input.nowMs,
    input.timeZone,
  )
  const remoteStatusByHost = new Map(
    input.remoteHosts.map((h) => [h.host, h.status]),
  )

  const summaryAcc = createMutableMetrics()
  const activeDaySet = new Set<string>()
  const unpricedModelSet = new Set<string>()
  const byDateMap = new Map<
    string,
    {
      metrics: MutableMetrics
      byEngine: Record<string, UsageDailyEngineSlice>
    }
  >()
  const byEngineMap = new Map<UsageEngine, MutableMetrics>()
  const byProjectMap = new Map<string, MutableMetrics>()
  const byMachineMap = new Map<string, MutableMetrics>()
  const byModelMap = new Map<
    string,
    { engine: UsageEngine; model: string; metrics: MutableMetrics }
  >()

  for (const row of input.periodEvents) {
    const day = formatLocalDay(row.tsMs, input.timeZone)
    if (window.startDate && day < window.startDate) continue
    if (window.endDate && day > window.endDate) continue

    const priced = input.pricer.priceEvent(row, input.includedEngines)
    addEventToMetrics(summaryAcc, row, priced.costUsd, priced.status)
    activeDaySet.add(day)
    if (priced.status === 'unknown') {
      unpricedModelSet.add(row.model)
    }

    let dayEntry = byDateMap.get(day)
    if (!dayEntry) {
      dayEntry = { metrics: createMutableMetrics(), byEngine: {} }
      byDateMap.set(day, dayEntry)
    }
    addEventToMetrics(dayEntry.metrics, row, priced.costUsd, priced.status)

    const slice = dayEntry.byEngine[row.engine] ?? {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      tokens: 0,
      turns: 0,
      costUsd: 0,
    }
    slice.inputTokens += row.inputTokens
    slice.outputTokens += row.outputTokens
    slice.cacheReadTokens += row.cacheReadTokens
    slice.cacheWriteTokens += row.cacheWriteTokens
    slice.tokens +=
      row.inputTokens +
      row.outputTokens +
      row.cacheReadTokens +
      row.cacheWriteTokens
    slice.turns += 1
    slice.costUsd += priced.costUsd
    dayEntry.byEngine[row.engine] = slice

    let engAcc = byEngineMap.get(row.engine)
    if (!engAcc) {
      engAcc = createMutableMetrics()
      byEngineMap.set(row.engine, engAcc)
    }
    addEventToMetrics(engAcc, row, priced.costUsd, priced.status)

    const projectSlug =
      input.resolveProjectSlug?.(row.cwd, row.host) ??
      row.projectSlug ??
      'standalone'
    let projAcc = byProjectMap.get(projectSlug)
    if (!projAcc) {
      projAcc = createMutableMetrics()
      byProjectMap.set(projectSlug, projAcc)
    }
    addEventToMetrics(projAcc, row, priced.costUsd, priced.status)

    let machAcc = byMachineMap.get(row.host)
    if (!machAcc) {
      machAcc = createMutableMetrics()
      byMachineMap.set(row.host, machAcc)
    }
    addEventToMetrics(machAcc, row, priced.costUsd, priced.status)

    const modelKey = `${row.engine}\0${row.model}`
    let modelEntry = byModelMap.get(modelKey)
    if (!modelEntry) {
      modelEntry = {
        engine: row.engine,
        model: row.model,
        metrics: createMutableMetrics(),
      }
      byModelMap.set(modelKey, modelEntry)
    }
    addEventToMetrics(modelEntry.metrics, row, priced.costUsd, priced.status)
  }

  const baseSummary = finalizeMetrics(summaryAcc)
  const totalTokens = baseSummary.totalTokens
  const shareOf = (tokens: number): number =>
    totalTokens > 0 ? Math.round((tokens / totalTokens) * 10_000) / 10_000 : 0

  const summary: UsageSummary = {
    ...baseSummary,
    unpricedModelCount: unpricedModelSet.size,
    activeDays: activeDaySet.size,
    engineCount: byEngineMap.size,
    hostCount: byMachineMap.size,
  }

  // Contiguous daily buckets for day/week/month; active days sorted ascending for year/all.
  const dateKeys =
    (period === 'day' || period === 'week' || period === 'month') &&
    window.startDate &&
    window.endDate
      ? listIsoDays(window.startDate, window.endDate)
      : [...byDateMap.keys()].sort()

  const byDate: UsageDailyBucket[] = dateKeys.map((date) => {
    const entry = byDateMap.get(date)
    if (!entry) {
      return {
        date,
        ...finalizeMetrics(createMutableMetrics()),
        byEngine: {},
      }
    }
    const roundedByEngine: Record<string, UsageDailyEngineSlice> = {}
    for (const [eng, slice] of Object.entries(entry.byEngine)) {
      roundedByEngine[eng] = {
        ...slice,
        costUsd: Math.round(slice.costUsd * 1_000_000) / 1_000_000,
      }
    }
    return {
      date,
      ...finalizeMetrics(entry.metrics),
      byEngine: roundedByEngine,
    }
  })

  // 52-week heatmap ending today in local timezone.
  const today = formatLocalDay(input.nowMs, input.timeZone)
  const heatmapStart = shiftIsoDay(today, -(HEATMAP_DAYS - 1))
  const heatmapMap = new Map<
    string,
    { totalTokens: number; turns: number; costUsd: number }
  >()
  for (const row of input.heatmapEvents) {
    const day = formatLocalDay(row.tsMs, input.timeZone)
    if (day < heatmapStart || day > today) continue
    const priced = input.pricer.priceEvent(row, input.includedEngines)
    const bucket = heatmapMap.get(day) ?? {
      totalTokens: 0,
      turns: 0,
      costUsd: 0,
    }
    bucket.totalTokens +=
      row.inputTokens +
      row.outputTokens +
      row.cacheReadTokens +
      row.cacheWriteTokens
    bucket.turns += 1
    bucket.costUsd += priced.costUsd
    heatmapMap.set(day, bucket)
  }
  const heatmapDays = listIsoDays(heatmapStart, today).map((date) => {
    const found = heatmapMap.get(date)
    return {
      date,
      totalTokens: found?.totalTokens ?? 0,
      turns: found?.turns ?? 0,
      costUsd: found?.costUsd ?? 0,
    }
  })
  const activityData = computeActivityLevels(heatmapDays)

  const byEngine: UsageEngineBreakdown[] = [...byEngineMap.entries()]
    .map(([engine, m]) => {
      const fin = finalizeMetrics(m)
      return {
        engine,
        included: input.includedEngines[engine] === true,
        share: shareOf(fin.totalTokens),
        ...fin,
      }
    })
    .sort((a, b) => b.totalTokens - a.totalTokens)

  const byProject: UsageProjectBreakdown[] = [...byProjectMap.entries()]
    .map(([projectSlug, m]) => {
      const fin = finalizeMetrics(m)
      return { projectSlug, share: shareOf(fin.totalTokens), ...fin }
    })
    .sort((a, b) => b.totalTokens - a.totalTokens)

  const byMachine: UsageMachineBreakdown[] = [...byMachineMap.entries()]
    .map(([host, m]) => {
      const fin = finalizeMetrics(m)
      const remoteStatus =
        host === 'local' ? undefined : remoteStatusByHost.get(host)
      return {
        host,
        share: shareOf(fin.totalTokens),
        ...(remoteStatus ? { remoteStatus } : {}),
        ...fin,
      }
    })
    .sort((a, b) => b.totalTokens - a.totalTokens)

  const byModel: UsageModelBreakdown[] = [...byModelMap.values()]
    .map(({ engine, model, metrics }) => {
      const fin = finalizeMetrics(metrics)
      return {
        model,
        engine,
        provider: inferModelProvider(model, engine),
        share: shareOf(fin.totalTokens),
        ...fin,
      }
    })
    .sort((a, b) => b.totalTokens - a.totalTokens)

  return {
    period,
    startDate: window.startDate,
    endDate: window.endDate,
    selectedDate: window.selectedDate,
    summary,
    byDate,
    activityData,
    byEngine,
    byProject,
    byMachine,
    byModel,
    filters: input.filters,
    syncMeta: input.syncMeta,
  }
}

export function heatmapQueryStartTsMs(nowMs: number): number {
  return nowMs - HEATMAP_DAYS * DAY_MS - TIMEZONE_PAD_MS
}
