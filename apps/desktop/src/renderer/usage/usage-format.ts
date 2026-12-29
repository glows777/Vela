/**
 * Pure formatting, period-delta, and table-sorting helpers for the Usage page.
 */

import type { SupportedLocale, TranslateFn } from '../../shared/i18n/index.ts'
import type {
  UsageActivityDay,
  UsageCostStatus,
  UsageEngine,
  UsageModelBreakdown,
  UsagePeriod,
  UsageRemoteHostMeta,
  UsageTrackedEngine,
} from '../../shared/usage.ts'
import { agentDisplayName } from '../components/agent-icon.tsx'

export const TRACKED_ENGINES: readonly UsageTrackedEngine[] = [
  'claude',
  'codex',
  'agy',
  'vela',
  'pi',
]

export const USAGE_PERIODS: readonly UsagePeriod[] = [
  'day',
  'week',
  'month',
  'year',
  'all',
]

export type UsageModelSortKey =
  | 'model'
  | 'engine'
  | 'turns'
  | 'inputTokens'
  | 'outputTokens'
  | 'cacheReadTokens'
  | 'cacheWriteTokens'
  | 'cacheHitRate'
  | 'costUsd'

export type SortDirection = 'asc' | 'desc'

const ENGINE_COLOR_VAR: Readonly<Record<UsageEngine, string>> = {
  claude: '--vela-usage-eng-claude',
  codex: '--vela-usage-eng-codex',
  agy: '--vela-usage-eng-agy',
  vela: '--vela-usage-eng-vela',
  pi: '--vela-usage-eng-pi',
  aux: '--vela-usage-eng-aux',
}

export function engineColorVar(engine: UsageEngine): string {
  return ENGINE_COLOR_VAR[engine] ?? '--vela-usage-eng-aux'
}

export function engineDisplayLabel(
  engine: UsageEngine,
  t: TranslateFn,
): string {
  if (engine === 'aux') return t('nav.usage.engineAux')
  return agentDisplayName(engine)
}

export function formatCompactTokens(value: number): string {
  const n = Number.isFinite(value) ? Math.max(0, value) : 0
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(n >= 100_000_000 ? 1 : 2)}M`
  }
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}K`
  return String(Math.round(n))
}

export function formatCount(value: number): string {
  const n = Number.isFinite(value) ? Math.round(Math.max(0, value)) : 0
  return n.toLocaleString('en-US')
}

export function formatCostUsd(value: number): string {
  const c = Number.isFinite(value) ? Math.max(0, value) : 0
  if (c <= 0) return '$0.00'
  if (c < 0.01) return `$${c.toFixed(4)}`
  if (c < 1) return `$${c.toFixed(3)}`
  if (c >= 1000) {
    return `$${c.toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`
  }
  return `$${c.toFixed(2)}`
}

export function formatCostByStatus(
  costUsd: number,
  costStatus: UsageCostStatus,
  turns: number,
  t: TranslateFn,
): string {
  if (turns > 0 && costStatus === 'included') return t('nav.usage.included')
  if (turns > 0 && costStatus === 'unknown') return '—'
  return formatCostUsd(costUsd)
}

export function formatPercent(ratio: number, digits = 1): string {
  const clamped = Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0
  return `${(clamped * 100).toFixed(digits)}%`
}

export function formatMachineLabel(host: string, t: TranslateFn): string {
  if (host === 'local') return t('nav.usage.localMachine')
  return host
}

export function formatProjectLabel(slug: string, t: TranslateFn): string {
  if (slug === 'standalone') return t('nav.usage.standaloneProject')
  return slug
}

export function formatRelativeSync(
  lastSyncMs: number | null,
  nowMs: number,
  t: TranslateFn,
): string {
  if (!lastSyncMs || !Number.isFinite(lastSyncMs)) {
    return t('nav.usage.syncing')
  }
  const diffSec = Math.max(0, Math.floor((nowMs - lastSyncMs) / 1000))
  if (diffSec < 5) return t('nav.usage.syncedJustNow')
  if (diffSec < 60) {
    return t('nav.usage.syncedSecondsAgo', { count: diffSec })
  }
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) {
    return t('nav.usage.syncedMinutesAgo', { count: diffMin })
  }
  const diffHours = Math.floor(diffMin / 60)
  return t('nav.usage.syncedHoursAgo', { count: diffHours })
}

export function formatQuotaReset(
  resetsAt: string | undefined,
  nowMs: number,
  locale: SupportedLocale,
  t: TranslateFn,
): string | null {
  if (!resetsAt) return null
  const ts = Date.parse(resetsAt)
  if (!Number.isFinite(ts)) return resetsAt
  const diffMs = ts - nowMs
  if (diffMs <= 0) return null
  const totalMin = Math.max(1, Math.ceil(diffMs / 60_000))
  if (totalMin < 60) {
    return t('nav.usage.resetInMinutes', { minutes: totalMin })
  }
  if (totalMin < 24 * 60) {
    const hours = Math.floor(totalMin / 60)
    const minutes = totalMin % 60
    return t('nav.usage.resetInHoursMinutes', { hours, minutes })
  }
  try {
    return new Intl.DateTimeFormat(locale === 'zh-Hans' ? 'zh-CN' : 'en-US', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(ts))
  } catch {
    return resetsAt
  }
}

function shiftIsoDay(isoDay: string, deltaDays: number): string {
  const parts = isoDay.split('-').map(Number)
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
    return isoDay
  }
  const utc = Date.UTC(parts[0]!, parts[1]! - 1, parts[2]! + deltaDays)
  const d = new Date(utc)
  const m = String(d.getUTCMonth() + 1).padStart(2, '0')
  const day = String(d.getUTCDate()).padStart(2, '0')
  return `${d.getUTCFullYear()}-${m}-${day}`
}

/** Computes previous-window token delta using the 365-day filtered activity array. */
export function computePreviousPeriodDelta(
  period: UsagePeriod,
  startDate: string | null,
  currentTokens: number,
  activityData: readonly UsageActivityDay[],
): number | null {
  if (
    !startDate ||
    (period !== 'day' && period !== 'week' && period !== 'month')
  ) {
    return null
  }
  const spanDays = period === 'day' ? 1 : period === 'week' ? 7 : 30
  const prevEnd = shiftIsoDay(startDate, -1)
  const prevStart = shiftIsoDay(startDate, -spanDays)
  let prevTotal = 0
  for (const day of activityData) {
    if (day.date >= prevStart && day.date <= prevEnd) {
      prevTotal += day.totalTokens
    }
  }
  if (prevTotal <= 0) return null
  return (currentTokens - prevTotal) / prevTotal
}

export function formatPeriodDelta(
  delta: number,
  currentTokens: number,
): string {
  const rawPct = Math.round(delta * 100)
  // Avoid displaying misleading `-100%` when current activity is non-zero (e.g. partial morning vs full yesterday).
  const pct = currentTokens > 0 && rawPct <= -100 ? -99 : rawPct
  return `${pct >= 0 ? '+' : ''}${pct}%`
}

export function formatRemoteStatusLabel(
  status: UsageRemoteHostMeta['status'],
  t: TranslateFn,
): string {
  if (status === 'ok') return t('nav.usage.remoteOnline')
  if (status === 'syncing') return t('nav.usage.remoteSyncing')
  if (status === 'timeout') return t('nav.usage.remoteTimeout')
  if (status === 'no_python') return t('nav.usage.remoteNoPython')
  if (status === 'error') return t('nav.usage.remoteError')
  return t('nav.usage.remoteOffline')
}

export function summarizeRemoteHosts(
  remoteHosts: readonly UsageRemoteHostMeta[],
): {
  syncingCount: number
  offlineCount: number
  timeoutCount: number
  issueCount: number
} {
  let syncingCount = 0
  let offlineCount = 0
  let timeoutCount = 0
  let issueCount = 0
  for (const h of remoteHosts) {
    if (h.status === 'syncing') syncingCount++
    else if (h.status === 'offline') offlineCount++
    else if (h.status === 'timeout') timeoutCount++
    else if (h.status === 'error' || h.status === 'no_python') issueCount++
  }
  return { syncingCount, offlineCount, timeoutCount, issueCount }
}

export function sortModelRows(
  rows: readonly UsageModelBreakdown[],
  sortKey: UsageModelSortKey,
  sortDir: SortDirection,
): UsageModelBreakdown[] {
  const dir = sortDir === 'asc' ? 1 : -1
  return [...rows].sort((a, b) => {
    if (sortKey === 'model' || sortKey === 'engine') {
      const cmp = a[sortKey].localeCompare(b[sortKey]) * dir
      return cmp !== 0 ? cmp : b.totalTokens - a.totalTokens
    }
    const diff = (a[sortKey] - b[sortKey]) * dir
    return diff !== 0 ? diff : b.totalTokens - a.totalTokens
  })
}
