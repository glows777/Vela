/**
 * Pure multi-engine rate/usage-limit detector and timezone-aware reset-time parser
 * for Herdr `Snoozed` auto-resume across `claude`, `codex`, `agy`, `pi`, and `vela`.
 *
 * Strictly zero Electron or filesystem imports so main services and Bun tests
 * share one deterministic parsing surface.
 */

import type { HerdrUsageLimitWindow } from '../../shared/herdr.ts'
import { stripAnsi } from './ansi.ts'
import { isClaudeLimitMenuOn } from './screen-state/engine-rules.ts'
import { type PreparedScreen, prepareScreen } from './screen-state/prepared.ts'

export type ParsedRateLimit = {
  message: string
  resetText?: string
  resetAtMs: number | null
  windowKind?: HerdrUsageLimitWindow
  billingQuotaWithoutReset: boolean
  incidentKey: string
}

const MAX_MESSAGE_CHARS = 280
const MAX_ASSISTANT_PROSE_CHARS = 480
const MONTH_DAY_PAST_WINDOW_MS = 45 * 24 * 60 * 60_000
const MONTH_DAY_FUTURE_WINDOW_MS = 180 * 24 * 60 * 60_000
const CLOCK_SKEW_PAST_TOLERANCE_MS = 2 * 60_000

const USAGE_LIMIT_STRONG_RE =
  /(?:^|[\s■⚠✕✗•·│:(])(?:you(?:['’]ve|\s+have)\s+(?:hit|reached)\s+your\s+(?:(?:(?:monthly|weekly|daily|\d+-hour|session)\s+)?(?:(?:usage|quota)\s+)?|(?:[a-z0-9][a-z0-9.-]*\s+){1,4}(?:usage|quota)\s+)limit\b|(?:claude\s+|codex\s+|agy\s+|antigravity\s+)?(?:\d+-hour\s+)?usage limit (?:reached|exceeded)\b|\d+-hour limit (?:reached|exceeded)\b|(?:monthly|weekly|daily) limit (?:reached|exceeded)\b|usage_limit_reached\b|(?:(?:individual|model|daily|weekly|monthly|\d+-hour|session|usage)\s+quota\s+(?:reached|exceeded)|quota exceeded)\b|too many requests\b|http\s*429\b|out of (?:its|your) allowance\b)/i

const USAGE_LIMIT_ERROR_RE =
  /(?:usage_limit_reached|rate_limit_exceeded|rate_limit_error|usage limit (?:reached|exceeded)|(?:hit|reached) your (?:(?:(?:monthly|weekly|daily|\d+-hour|session)\s+)?(?:(?:usage|quota)\s+)?|(?:[a-z0-9][a-z0-9.-]*\s+){1,4}(?:usage|quota)\s+)limit\b|(?:monthly|weekly|daily) limit (?:reached|exceeded)|out of (?:its|your) allowance|quota (?:exceeded|reached)\b|insufficient_quota|resource_exhausted|too many requests|rate limit(?:ed|ing)?(?:\s+(?:exceeded|reached|hit|error))?|429\b.*(?:rate|limit|quota|rejected|too many|allowance|exhausted)|(?:rate|limit|quota|too many|exhausted).*\b429\b)/i

const SCREEN_LIMIT_MARK_RE =
  /^(?:[■⚠✕✗!]\s*|(?:api\s+)?error:\s*)(?:.*(?:rate limit|usage limit|quota (?:exceeded|reached|limit)|resource_exhausted|too many requests|out of (?:its|your) allowance|429\b|(?:hit|reached) your (?:(?:(?:monthly|weekly|daily|\d+-hour|session)\s+)?(?:(?:usage|quota)\s+)?|(?:[a-z0-9][a-z0-9.-]*\s+){1,4}(?:usage|quota)\s+)limit\b).*)/i

const BILLING_QUOTA_RE =
  /(?:insufficient[_\s]quota|out of credits|credit balance is too low|insufficient (?:balance|credits?)|billing hard limit|check your (?:plan and )?billing)/i

const WINDOW_MONTHLY_RE =
  /\b(?:monthly|30[- ]?days?\s+(?:usage\s+|rate\s+)?(?:limit|quota|allowance|window)|per[- ]?month)\b/i
const WINDOW_WEEKLY_RE =
  /\b(?:weekly|7[- ]?days?\s+(?:usage\s+|rate\s+)?(?:limit|quota|allowance|window)|per[- ]?week)\b/i
const WINDOW_DAILY_RE =
  /\b(?:daily|24[- ]?(?:hours?|hrs?)\s+(?:usage\s+|rate\s+)?(?:limit|quota|allowance|window)|per[- ]?day)\b/i
const WINDOW_5H_RE =
  /\b(?:5[- ]?(?:hours?|hrs?)|5h\s+(?:usage\s+|rate\s+)?(?:limit|quota|allowance|window))\b/i
const WINDOW_SESSION_RE =
  /\b(?:session\s+(?:usage\s+|rate\s+)?(?:limit|quota|allowance|window)|\d+[- ]?(?:hours?|hrs?)\s+(?:usage\s+|rate\s+)?(?:limit|quota|allowance|window))\b/i

const RETRY_AFTER_HTTP_RE =
  /\bretry[-_\s]?after\s*[:=]\s*([A-Z][a-z]{2},\s+\d{1,2}\s+[A-Z][a-z]{2}\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+GMT)/gi
const RETRY_AFTER_DUR_RE =
  /\bretry[-_\s]?after\s*[:=]\s*(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?|d|days?)?\b/gi
const JSON_RESETS_AT_NUM_RE = /"resets_?at"\s*:\s*(\d{9,13})\b/gi
const JSON_RESETS_AT_ISO_RE = /"resets_?at"\s*:\s*"([^"]+)"/gi
const JSON_RESETS_IN_SEC_RE =
  /"(?:resets_in_seconds|retry_after_seconds)"\s*:\s*(\d+(?:\.\d+)?)\b/gi
const RESET_IN_RE =
  /\b(?:try again|resets?|available again|retry)\s+in\s+(?:(\d+)\s*(?:days?|d)(?=\b|\d)(?:\s*(?:,\s*and\b|,|\band\b)\s*|\s+)?)?(?:(\d+)\s*(?:hours?|hrs?|h)(?=\b|\d)(?:\s*(?:,\s*and\b|,|\band\b)\s*|\s+)?)?(?:(\d+)\s*(?:minutes?|mins?|m)(?=\b|\d)(?:\s*(?:,\s*and\b|,|\band\b)\s*|\s+)?)?(?:(\d+)\s*(?:seconds?|secs?|s)\b)?/gi

const RESET_AT_RE =
  /\b(?:try again\s+(?:at|on|before|after)|not asked again\s+(?:before|until|after|at)|available again\s+(?:at|on|after|before)|resets?(?:\s+(?:at|on))?)\s+(\d{4}-\d{2}-\d{2}[T ]\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?|[A-Za-z]{3,9}\s+\d{1,2}(?:st|nd|rd|th)?(?:,\s*\d{4})?(?:,?\s+at)?,?\s+(?:\d{1,2}:\d{2}(?:\s*(?:am|pm))?|\d{1,2}\s*(?:am|pm))|\d{1,2}(?::\d{2})?\s*(?:am|pm)|\d{1,2}:\d{2})(?:\s*(?:\(([^)]+)\)|((?:UTC|GMT)(?:[+-]\d{1,2}(?::?\d{2})?)?|Z)\b))?/gi

const FIXED_ZONE_RE = /^(?:UTC|GMT)(?:\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?)?$/i
const HEALTH_RULE_RE = /^[─━═\-_╭╮╰╯┌┐└┘│]{4,}$/
const LIVE_PROMPT_ROW_RE = /^[>❯›]\s*$/
const MENU_OPTION_ROW_RE = /^[>❯›]\s+\d+[.)]\s/
const SENT_PROMPT_ROW_RE = /^[>❯›]\s+\S/
const MODEL_SWITCH_ROW_RE =
  /^(?:(?:default\s+|session-only\s+)?model:\s+\S|model\s+changed\s+to\b|set\s+model\s+to\b)/i

const MONTHS: Readonly<Record<string, number>> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
}

type WallParts = {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}

type ResolvedZone =
  | { kind: 'local' }
  | { kind: 'offset'; offsetMinutes: number; label: string }
  | { kind: 'iana'; timeZone: string }

function parseZoneSpec(rawTz: string | undefined): ResolvedZone | null {
  const tz = rawTz?.trim() ?? ''
  if (!tz) return null
  if (/^(?:Z|UTC|GMT)$/i.test(tz)) {
    return { kind: 'offset', offsetMinutes: 0, label: tz.toUpperCase() }
  }
  const fixed = FIXED_ZONE_RE.exec(tz)
  if (fixed) {
    if (!fixed[1]) {
      return { kind: 'offset', offsetMinutes: 0, label: tz.toUpperCase() }
    }
    const hours = Number(fixed[2])
    const mins = fixed[3] ? Number(fixed[3]) : 0
    if (hours > 14 || mins >= 60) return null
    const sign = fixed[1] === '-' ? -1 : 1
    return {
      kind: 'offset',
      offsetMinutes: sign * (hours * 60 + mins),
      label: tz,
    }
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(0)
    return { kind: 'iana', timeZone: tz }
  } catch {
    return null
  }
}

function getZonedWallParts(
  epochMs: number,
  zone: ResolvedZone,
): WallParts | null {
  if (zone.kind === 'local') {
    const d = new Date(epochMs)
    return {
      year: d.getFullYear(),
      month: d.getMonth() + 1,
      day: d.getDate(),
      hour: d.getHours(),
      minute: d.getMinutes(),
      second: d.getSeconds(),
    }
  }
  if (zone.kind === 'offset') {
    const d = new Date(epochMs + zone.offsetMinutes * 60_000)
    return {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
      second: d.getUTCSeconds(),
    }
  }
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: zone.timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
    const map: Record<string, number> = {}
    for (const part of fmt.formatToParts(new Date(epochMs))) {
      if (part.type !== 'literal') map[part.type] = Number(part.value)
    }
    if (
      !Number.isFinite(map.year) ||
      !Number.isFinite(map.month) ||
      !Number.isFinite(map.day)
    ) {
      return null
    }
    return {
      year: map.year!,
      month: map.month!,
      day: map.day!,
      hour: (map.hour ?? 0) % 24,
      minute: map.minute ?? 0,
      second: map.second ?? 0,
    }
  } catch {
    return null
  }
}

function wallPartsToEpochMs(
  parts: WallParts,
  zone: ResolvedZone,
): number | null {
  const norm = new Date(
    Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second,
    ),
  )
  const y = norm.getUTCFullYear()
  const m = norm.getUTCMonth() + 1
  const d = norm.getUTCDate()
  const h = norm.getUTCHours()
  const min = norm.getUTCMinutes()
  const s = norm.getUTCSeconds()

  if (zone.kind === 'local') {
    return new Date(y, m - 1, d, h, min, s, 0).getTime()
  }
  if (zone.kind === 'offset') {
    return Date.UTC(y, m - 1, d, h, min, s) - zone.offsetMinutes * 60_000
  }

  const targetAsUtc = Date.UTC(y, m - 1, d, h, min, s)
  let guess = targetAsUtc
  for (let i = 0; i < 3; i++) {
    const actual = getZonedWallParts(guess, zone)
    if (!actual) return null
    const actualAsUtc = Date.UTC(
      actual.year,
      actual.month - 1,
      actual.day,
      actual.hour,
      actual.minute,
      actual.second,
    )
    const diff = targetAsUtc - actualAsUtc
    if (diff === 0) return guess
    guess += diff
  }
  return guess
}

function parseClockTo24h(
  hourRaw: number,
  minuteRaw: number,
  ampmRaw?: string,
): { hour: number; minute: number } | null {
  if (minuteRaw < 0 || minuteRaw > 59) return null
  if (ampmRaw) {
    if (hourRaw < 1 || hourRaw > 12) return null
    const isPm = ampmRaw.toLowerCase() === 'pm'
    const hour = isPm ? (hourRaw % 12) + 12 : hourRaw % 12
    return { hour, minute: minuteRaw }
  }
  if (hourRaw < 0 || hourRaw > 23) return null
  return { hour: hourRaw, minute: minuteRaw }
}

function parseResetAtMatch(
  rawMatch: string,
  tzRaw: string | undefined,
  nowMs: number,
): { text: string; atMs: number | null } {
  const raw = rawMatch.trim()
  const tzName = tzRaw?.trim() || ''
  const parsedZone = parseZoneSpec(tzName)
  const zone: ResolvedZone = parsedZone ?? { kind: 'local' }
  const display = parsedZone ? `${raw} (${tzName})` : raw

  // 1. Full ISO-8601 with explicit offset or trailing Z
  if (
    /^\d{4}-\d{2}-\d{2}[T ]\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(
      raw,
    )
  ) {
    const iso = raw.replace(' ', 'T')
    const parsed = Date.parse(iso)
    if (Number.isFinite(parsed)) return { text: display, atMs: parsed }
  }

  // 2. ISO-like date+time without embedded offset
  const isoLocal =
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(raw)
  if (isoLocal) {
    const atMs = wallPartsToEpochMs(
      {
        year: Number(isoLocal[1]),
        month: Number(isoLocal[2]),
        day: Number(isoLocal[3]),
        hour: Number(isoLocal[4]),
        minute: Number(isoLocal[5]),
        second: isoLocal[6] ? Number(isoLocal[6]) : 0,
      },
      zone,
    )
    return { text: display, atMs }
  }

  const cleaned = raw
    .replace(/(\d+)(?:st|nd|rd|th)\b/gi, '$1')
    .replace(/,?\s+at\s+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  // 3. Month Day [, Year] Clock (e.g. "Dec 19 3pm", "Dec 19, 2026 3:06 PM")
  const mdMatch =
    /^([A-Za-z]{3,9})\s+(\d{1,2})(?:,?\s*(\d{4}))?,?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i.exec(
      cleaned,
    )
  if (mdMatch) {
    const month = MONTHS[mdMatch[1]!.toLowerCase()]
    const day = Number(mdMatch[2])
    const explicitYear = mdMatch[3] ? Number(mdMatch[3]) : null
    const clock = parseClockTo24h(
      Number(mdMatch[4]),
      mdMatch[5] ? Number(mdMatch[5]) : 0,
      mdMatch[6],
    )
    if (month && day >= 1 && day <= 31 && clock) {
      const ref = getZonedWallParts(nowMs, zone)
      if (!ref) return { text: display, atMs: null }
      if (explicitYear !== null) {
        return {
          text: display,
          atMs: wallPartsToEpochMs(
            {
              year: explicitYear,
              month,
              day,
              hour: clock.hour,
              minute: clock.minute,
              second: 0,
            },
            zone,
          ),
        }
      }
      let year = ref.year
      let cand = wallPartsToEpochMs(
        { year, month, day, hour: clock.hour, minute: clock.minute, second: 0 },
        zone,
      )
      if (cand !== null) {
        if (cand < nowMs - MONTH_DAY_PAST_WINDOW_MS) {
          year += 1
          cand = wallPartsToEpochMs(
            {
              year,
              month,
              day,
              hour: clock.hour,
              minute: clock.minute,
              second: 0,
            },
            zone,
          )
        } else if (cand > nowMs + MONTH_DAY_FUTURE_WINDOW_MS) {
          year -= 1
          cand = wallPartsToEpochMs(
            {
              year,
              month,
              day,
              hour: clock.hour,
              minute: clock.minute,
              second: 0,
            },
            zone,
          )
        }
      }
      return { text: display, atMs: cand }
    }
  }

  // 4. Clock-only (e.g. "5pm", "3:06 PM", "17:30")
  const clockMatch = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i.exec(cleaned)
  if (
    clockMatch &&
    (clockMatch[2] !== undefined || clockMatch[3] !== undefined)
  ) {
    const clock = parseClockTo24h(
      Number(clockMatch[1]),
      clockMatch[2] ? Number(clockMatch[2]) : 0,
      clockMatch[3],
    )
    const ref = clock ? getZonedWallParts(nowMs, zone) : null
    if (clock && ref) {
      let cand = wallPartsToEpochMs(
        {
          year: ref.year,
          month: ref.month,
          day: ref.day,
          hour: clock.hour,
          minute: clock.minute,
          second: 0,
        },
        zone,
      )
      if (cand !== null && cand <= nowMs - CLOCK_SKEW_PAST_TOLERANCE_MS) {
        cand = wallPartsToEpochMs(
          {
            year: ref.year,
            month: ref.month,
            day: ref.day + 1,
            hour: clock.hour,
            minute: clock.minute,
            second: 0,
          },
          zone,
        )
      }
      return { text: display, atMs: cand }
    }
  }

  return { text: display, atMs: null }
}

/** Extracts canonical quota window kind (`monthly > weekly > daily > 5h > session`). */
function parseUsageLimitWindowKind(
  text: string,
): HerdrUsageLimitWindow | undefined {
  if (!text) return undefined
  if (WINDOW_MONTHLY_RE.test(text)) return 'monthly'
  if (WINDOW_WEEKLY_RE.test(text)) return 'weekly'
  if (WINDOW_DAILY_RE.test(text)) return 'daily'
  if (WINDOW_5H_RE.test(text)) return 'five_hour'
  if (WINDOW_SESSION_RE.test(text)) return 'session'
  return undefined
}

/**
 * Parses reset timestamp and human-readable reset text from a rate-limit notice.
 * Supports clock + IANA/UTC/GMT timezone, Month-Day + clock, ISO 8601, relative
 * durations (`resets in 2h 15m`), HTTP `Retry-After`, and JSON `resets_at` /
 * `resets_in_seconds`. When multiple valid timestamps appear, chooses the latest.
 */
function parseResetTime(
  text: string,
  nowMs = Date.now(),
): { resetText?: string; resetAtMs: number | null } {
  let bestAt: number | null = null
  let bestText: string | undefined
  let fallbackText: string | undefined

  const consider = (label: string | undefined, atMs: number | null) => {
    if (atMs !== null && Number.isFinite(atMs) && atMs > 0) {
      if (bestAt === null || atMs > bestAt) {
        bestAt = Math.round(atMs)
        bestText = label
      }
      return
    }
    if (!fallbackText && label) fallbackText = label
  }

  let hasExactJsonAt = false
  for (const m of text.matchAll(JSON_RESETS_AT_NUM_RE)) {
    const raw = Number(m[1])
    if (Number.isFinite(raw) && raw > 0) {
      const ms = raw >= 1e12 ? raw : raw * 1000
      consider(new Date(ms).toISOString(), ms)
      hasExactJsonAt = true
    }
  }
  for (const m of text.matchAll(JSON_RESETS_AT_ISO_RE)) {
    const ms = Date.parse(m[1]!.trim())
    if (Number.isFinite(ms) && ms > 0) {
      consider(m[1]!.trim(), ms)
      hasExactJsonAt = true
    }
  }
  if (!hasExactJsonAt) {
    for (const m of text.matchAll(JSON_RESETS_IN_SEC_RE)) {
      const sec = Number(m[1])
      if (Number.isFinite(sec) && sec > 0) {
        consider(`${Math.round(sec)}s`, nowMs + Math.round(sec * 1000))
      }
    }
  }
  for (const m of text.matchAll(RETRY_AFTER_HTTP_RE)) {
    const ms = Date.parse(m[1]!.trim())
    if (Number.isFinite(ms) && ms > 0) {
      consider(m[1]!.trim(), ms)
    }
  }
  for (const m of text.matchAll(RETRY_AFTER_DUR_RE)) {
    const n = Number(m[1])
    if (!Number.isFinite(n) || n <= 0) continue
    const unit = (m[2] ?? 's').toLowerCase()
    let deltaMs = 0
    if (unit === 'ms') deltaMs = Math.round(n)
    else if (unit.startsWith('d')) deltaMs = Math.round(n * 86_400_000)
    else if (unit.startsWith('h')) deltaMs = Math.round(n * 3_600_000)
    else if (unit.startsWith('m')) deltaMs = Math.round(n * 60_000)
    else deltaMs = Math.round(n * 1_000)
    if (deltaMs > 0) consider(`${m[1]}${m[2] ?? 's'}`, nowMs + deltaMs)
  }
  for (const m of text.matchAll(RESET_IN_RE)) {
    const d = m[1] ? Number(m[1]) : 0
    const h = m[2] ? Number(m[2]) : 0
    const min = m[3] ? Number(m[3]) : 0
    const s = m[4] ? Number(m[4]) : 0
    const deltaMs = d * 86_400_000 + h * 3_600_000 + min * 60_000 + s * 1_000
    if (deltaMs > 0) {
      consider(m[0].trim(), nowMs + deltaMs)
    }
  }
  for (const m of text.matchAll(RESET_AT_RE)) {
    const tzRaw = m[2] || m[3]
    const parsed = parseResetAtMatch(m[1]!, tzRaw, nowMs)
    consider(parsed.text, parsed.atMs)
  }

  if (bestAt !== null) return { resetText: bestText, resetAtMs: bestAt }
  return {
    ...(fallbackText ? { resetText: fallbackText } : {}),
    resetAtMs: null,
  }
}

function normalizeIncidentPart(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim().toLowerCase()
}

function buildRateLimitIncidentKey(input: {
  resetAtMs: number | null
  resetText?: string
  message: string
}): string {
  if (input.resetAtMs !== null && input.resetAtMs > 0) {
    return `at:${Math.floor(input.resetAtMs / 60_000)}`
  }
  if (input.resetText?.trim()) {
    return `txt:${normalizeIncidentPart(input.resetText)}`
  }
  return `msg:${normalizeIncidentPart(input.message).slice(0, 160)}`
}

/**
 * Parses a single error or trailing assistant notice for rate/usage limit info.
 * When `knownError` is false (ordinary assistant text), requires strong limit
 * phrasing and skips long / fenced-code responses to avoid false positives.
 */
export function parseRateLimitText(
  rawText: string,
  nowMs = Date.now(),
  knownError = false,
): ParsedRateLimit | null {
  const clean = stripAnsi(rawText, 'screen').replace(/\s+/g, ' ').trim()
  if (!clean) return null
  if (!knownError) {
    if (clean.length > MAX_ASSISTANT_PROSE_CHARS || clean.includes('```')) {
      return null
    }
    if (!USAGE_LIMIT_STRONG_RE.test(clean)) return null
  } else if (
    !USAGE_LIMIT_ERROR_RE.test(clean) &&
    !USAGE_LIMIT_STRONG_RE.test(clean) &&
    !BILLING_QUOTA_RE.test(clean)
  ) {
    return null
  }

  const message =
    clean.length > MAX_MESSAGE_CHARS
      ? `${clean.slice(0, MAX_MESSAGE_CHARS).trim()}…`
      : clean
  const { resetText, resetAtMs } = parseResetTime(clean, nowMs)
  const windowKind = parseUsageLimitWindowKind(clean)
  const billingQuotaWithoutReset =
    resetAtMs === null && BILLING_QUOTA_RE.test(clean)
  const incidentKey = buildRateLimitIncidentKey({
    resetAtMs,
    resetText,
    message,
  })
  return {
    message,
    ...(resetText ? { resetText } : {}),
    resetAtMs,
    ...(windowKind ? { windowKind } : {}),
    billingQuotaWithoutReset,
    incidentKey,
  }
}

/**
 * Inspects an already-prepared PTY screen tail (above any live composer prompt
 * and below the last echoed user message) for an engine rate/usage-limit banner
 * or Claude's interactive post-limit menu without redundant ANSI stripping.
 */
export function parseScreenRateLimitPrepared(
  prepared: PreparedScreen,
  nowMs = Date.now(),
  claudeLimitMenuOpen?: boolean,
): ParsedRateLimit | null {
  if (prepared.cleanRows.length === 0) return null
  const lines = prepared.cleanRows.map((line) => line.trim())

  let end = lines.length
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 10); i--) {
    if (LIVE_PROMPT_ROW_RE.test(lines[i]!)) {
      end = i
      break
    }
  }

  const tail: string[] = []
  for (let i = end - 1; i >= 0 && tail.length < 14; i--) {
    const line = lines[i]!
    if (!line || HEALTH_RULE_RE.test(line)) continue
    if (
      (SENT_PROMPT_ROW_RE.test(line) && !MENU_OPTION_ROW_RE.test(line)) ||
      MODEL_SWITCH_ROW_RE.test(line)
    ) {
      break
    }
    tail.push(line)
  }
  tail.reverse()

  for (let i = tail.length - 1; i >= 0; i--) {
    const line = tail[i]!
    const isStrong = USAGE_LIMIT_STRONG_RE.test(line)
    const isMarkedError = SCREEN_LIMIT_MARK_RE.test(line)
    if (!isStrong && !isMarkedError) continue

    const parts = [line.replace(/^[■⚠✕✗•·│\s]+/, '')]
    for (let j = i + 1; j < tail.length && j <= i + 3; j++) {
      const next = tail[j]!
      if (
        (SENT_PROMPT_ROW_RE.test(next) && !MENU_OPTION_ROW_RE.test(next)) ||
        next.startsWith('Tip:')
      ) {
        break
      }
      parts.push(next)
    }
    const parsed = parseRateLimitText(parts.join(' '), nowMs, isMarkedError)
    if (parsed) return parsed
  }

  // Fallback: Claude's interactive limit menu is open even if the banner wrapped above.
  const limitMenuOpen = claudeLimitMenuOpen ?? isClaudeLimitMenuOn(prepared)
  if (limitMenuOpen) {
    const joinedTail = lines.slice(Math.max(0, end - 14), end).join(' ')
    const parsed = parseRateLimitText(joinedTail, nowMs, true)
    if (parsed) return parsed
    const { resetText, resetAtMs } = parseResetTime(joinedTail, nowMs)
    const message = 'Usage limit reached'
    return {
      message,
      ...(resetText ? { resetText } : {}),
      resetAtMs,
      windowKind: parseUsageLimitWindowKind(joinedTail),
      billingQuotaWithoutReset: false,
      incidentKey: buildRateLimitIncidentKey({
        resetAtMs,
        resetText,
        message,
      }),
    }
  }

  return null
}

/**
 * Inspects a live PTY screen tail (above any live composer prompt and below the
 * last echoed user message) for an engine rate/usage-limit banner or Claude's
 * interactive post-limit menu.
 */
export function parseScreenRateLimit(
  screen: string,
  nowMs = Date.now(),
): ParsedRateLimit | null {
  if (!screen) return null
  return parseScreenRateLimitPrepared(prepareScreen(screen), nowMs)
}

/** Fast synchronous rate-limit parse over a terminal's OSC 7501 `status.msg` / `status.title`. */
export function parseTerminalStatusRateLimit(
  status: { state?: string; msg?: string; title?: string } | null | undefined,
  nowMs = Date.now(),
): ParsedRateLimit | null {
  if (!status) return null
  const text = [status.msg, status.title]
    .filter((part): part is string => Boolean(part?.trim()))
    .join(' — ')
  if (!text) return null
  return parseRateLimitText(
    text,
    nowMs,
    status.state === 'error' || status.state === 'blocked',
  )
}

const RELATIVE_DURATION_UNIT =
  '\\d+\\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?=\\b|\\d)'
const RELATIVE_DURATION_PHRASE_RE = new RegExp(
  `\\b(try again|resets?|available again|retry)\\s+in\\s+${RELATIVE_DURATION_UNIT}(?:(?:\\s*,\\s*(?:and\\s+)?|\\s+and\\s+|\\s*)${RELATIVE_DURATION_UNIT})*`,
  'gi',
)

/**
 * Normalizes whitespace, casing, and ticking relative countdown phrases
 * (e.g. `Resets in 1h54m5s` -> `resets in <duration>`) for stable incident deduplication.
 */
export function normalizeRelativeResetText(raw: string): string {
  return raw
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .replace(RELATIVE_DURATION_PHRASE_RE, '$1 in <duration>')
}
