/**
 * Shared constants, JSON helpers, and zero-dependency 5-field POSIX cron
 * next-fire math for Herdr `/goal` & `/loop` ongoing work detectors.
 */

import type { HerdrOngoingGoalStatus } from '../../shared/herdr.ts'

export const GOAL_STALE_MS = 7 * 24 * 60 * 60_000
export const GOAL_ENDED_SHOWN_MS = 24 * 60 * 60_000
export const CODEX_COMPLETE_SHOWN_MS = 30 * 60_000
export const CRON_RECURRING_MAX_MS = 7 * 24 * 60 * 60_000
export const CRON_ONE_SHOT_MAX_MS = 6 * 60 * 60_000
export const WAKEUP_MAX_MS = 60 * 60_000
export const WAKEUP_SLACK_MS = 10 * 60_000
export const LOOP_ROUND_MAX_MS = 6 * 60 * 60_000
/** Maximum JSONL line length scanned for `/goal` & `/loop` markers (skip >2 MiB lines cleanly). */
export const MAX_ONGOING_LINE_BYTES = 2 * 1024 * 1024

const VALID_GOAL_STATUSES = new Set<HerdrOngoingGoalStatus>([
  'active',
  'met',
  'failed',
  'paused',
  'blocked',
  'usage_limited',
  'budget_limited',
  'complete',
])

const CRON_SHORTHANDS: Readonly<Record<string, string>> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
}

function parseCronField(
  token: string,
  min: number,
  max: number,
  wrapSunday = false,
): Set<number> | null {
  const out = new Set<number>()
  for (const rawPart of token.split(',')) {
    const part = rawPart.trim()
    if (!part) return null
    const slashIdx = part.indexOf('/')
    const rangePart = slashIdx >= 0 ? part.slice(0, slashIdx) : part
    const step = slashIdx >= 0 ? Number(part.slice(slashIdx + 1)) : 1
    if (!Number.isInteger(step) || step <= 0) return null

    let start = min
    let end = max
    if (rangePart !== '*') {
      const dashIdx = rangePart.indexOf('-')
      if (dashIdx >= 0) {
        start = Number(rangePart.slice(0, dashIdx))
        end = Number(rangePart.slice(dashIdx + 1))
      } else {
        start = Number(rangePart)
        end = slashIdx >= 0 ? max : start
      }
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < min ||
        end > max ||
        start > end
      ) {
        return null
      }
    }
    for (let v = start; v <= end; v += step) {
      out.add(wrapSunday && v === 7 ? 0 : v)
    }
  }
  return out.size > 0 ? out : null
}

/**
 * Computes the next local-time epoch ms when a standard 5-field POSIX cron
 * expression (or `@hourly` / `@daily` / `@weekly`) fires strictly after `afterMs`.
 */
export function computeNextCronMs(
  rawExpr: string,
  afterMs: number,
): number | null {
  const trimmed = rawExpr.trim()
  if (!trimmed) return null
  const normalized = CRON_SHORTHANDS[trimmed.toLowerCase()] ?? trimmed
  const fields = normalized.split(/\s+/)
  if (fields.length !== 5) return null

  const minutes = parseCronField(fields[0]!, 0, 59)
  const hours = parseCronField(fields[1]!, 0, 23)
  const doms = parseCronField(fields[2]!, 1, 31)
  const months = parseCronField(fields[3]!, 1, 12)
  const dows = parseCronField(fields[4]!, 0, 7, true)
  if (!minutes || !hours || !doms || !months || !dows) return null

  const domWild = fields[2]!.trim() === '*'
  const dowWild = fields[4]!.trim() === '*'
  const cur = new Date(Math.floor(afterMs / 60_000) * 60_000 + 60_000)
  const deadline = afterMs + 366 * 24 * 60 * 60_000

  while (cur.getTime() <= deadline) {
    if (!months.has(cur.getMonth() + 1)) {
      cur.setMonth(cur.getMonth() + 1, 1)
      cur.setHours(0, 0, 0, 0)
      continue
    }
    const domMatch = doms.has(cur.getDate())
    const dowMatch = dows.has(cur.getDay())
    const dayOk =
      domWild && dowWild
        ? true
        : domWild
          ? dowMatch
          : dowWild
            ? domMatch
            : domMatch || dowMatch
    if (!dayOk) {
      cur.setDate(cur.getDate() + 1)
      cur.setHours(0, 0, 0, 0)
      continue
    }
    if (!hours.has(cur.getHours())) {
      cur.setHours(cur.getHours() + 1, 0, 0, 0)
      continue
    }
    if (!minutes.has(cur.getMinutes())) {
      cur.setMinutes(cur.getMinutes() + 1, 0, 0)
      continue
    }
    return cur.getTime()
  }
  return null
}

export function asObj(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

export function parseTimestampMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.round(value)
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return null
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed)
      return Number.isFinite(num) && num > 0 ? Math.round(num) : null
    }
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : null
  }
  return null
}

export function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => {
      const rec = asObj(part)
      return typeof rec?.text === 'string' ? rec.text : ''
    })
    .filter(Boolean)
    .join('\n')
}

export function normalizeGoalStatus(raw: unknown): HerdrOngoingGoalStatus {
  if (
    typeof raw === 'string' &&
    VALID_GOAL_STATUSES.has(raw as HerdrOngoingGoalStatus)
  ) {
    return raw as HerdrOngoingGoalStatus
  }
  return 'active'
}

export function toFiniteInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.round(value)
  }
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value)
    if (Number.isFinite(n)) return Math.round(n)
  }
  return undefined
}
