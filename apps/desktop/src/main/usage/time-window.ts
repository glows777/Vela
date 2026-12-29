/**
 * Pure local-timezone calendar window helpers for Usage aggregation.
 *
 * Computes DST-safe local `YYYY-MM-DD` days and `0..23` hours from UTC epoch ms
 * without ever baking UTC calendar dates into SQLite storage.
 */

import type { UsagePeriod } from '../../shared/usage.ts'

const DAY_MS = 24 * 60 * 60 * 1000
const TIMEZONE_PAD_MS = 26 * 60 * 60 * 1000
export const HEATMAP_DAYS = 365

const formatterCache = new Map<string, Intl.DateTimeFormat>()
const hourFormatterCache = new Map<string, Intl.DateTimeFormat>()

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

/** Formats a UTC epoch millisecond timestamp as local hour `0..23`. */
export function formatLocalHour(tsMs: number, timeZone?: string): number {
  const date = new Date(tsMs)
  if (!timeZone) return date.getHours()
  let fmt = hourFormatterCache.get(timeZone)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour: '2-digit',
      hourCycle: 'h23',
    })
    hourFormatterCache.set(timeZone, fmt)
  }
  const h = Number(fmt.format(date))
  return Number.isFinite(h) ? Math.min(23, Math.max(0, h % 24)) : 0
}

/** Shifts a `YYYY-MM-DD` calendar date by `deltaDays` without DST drift. */
export function shiftIsoDay(isoDay: string, deltaDays: number): string {
  const [y, m, d] = isoDay.split('-').map(Number)
  const utc = Date.UTC(y!, m! - 1, d! + deltaDays)
  const next = new Date(utc)
  return `${next.getUTCFullYear()}-${pad2(next.getUTCMonth() + 1)}-${pad2(next.getUTCDate())}`
}

export function listIsoDays(startDay: string, endDay: string): string[] {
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

export function heatmapQueryStartTsMs(nowMs: number): number {
  return nowMs - HEATMAP_DAYS * DAY_MS - TIMEZONE_PAD_MS
}
