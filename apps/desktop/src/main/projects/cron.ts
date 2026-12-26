/**
 * Pure standard 5-field Cron parser & matcher (`minute hour dom month dow`)
 * with optional IANA timezone evaluation and POSIX dom/dow union semantics.
 */

const MONTH_NAMES: Readonly<Record<string, number>> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
}

const DOW_NAMES: Readonly<Record<string, number>> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
}

const WEEKDAY_SHORT_TO_DOW: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
}

type ParsedCronField = {
  readonly wildcard: boolean
  readonly values: ReadonlySet<number>
}

type ParsedCronSchedule = {
  readonly expression: string
  readonly minute: ParsedCronField
  readonly hour: ParsedCronField
  readonly dayOfMonth: ParsedCronField
  readonly month: ParsedCronField
  readonly dayOfWeek: ParsedCronField
}

function parseCronToken(
  token: string,
  min: number,
  max: number,
  names?: Readonly<Record<string, number>>,
  normalizeDow = false,
): number {
  const lower = token.trim().toLowerCase()
  if (names && Object.hasOwn(names, lower)) {
    return names[lower]!
  }
  if (!/^\d+$/.test(lower)) {
    throw new Error(`Invalid cron value "${token}".`)
  }
  const value = Number.parseInt(lower, 10)
  const upper = normalizeDow ? 7 : max
  if (value < min || value > upper) {
    throw new Error(`Cron value ${value} out of range (${min}-${upper}).`)
  }
  return normalizeDow && value === 7 ? 0 : value
}

function parseCronField(
  raw: string,
  label: string,
  min: number,
  max: number,
  names?: Readonly<Record<string, number>>,
  normalizeDow = false,
): ParsedCronField {
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new Error(`Empty cron ${label} field.`)
  }
  const values = new Set<number>()
  const wildcard = trimmed === '*'
  for (const part of trimmed.split(',')) {
    const piece = part.trim()
    if (!piece) {
      throw new Error(
        `Invalid empty list entry in cron ${label} field "${raw}".`,
      )
    }
    const [rangePart, stepPart, extra] = piece.split('/')
    if (extra !== undefined) {
      throw new Error(`Invalid step syntax "${piece}" in cron ${label} field.`)
    }
    let step = 1
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) {
        throw new Error(`Invalid cron step "${stepPart}" in ${label} field.`)
      }
      step = Number.parseInt(stepPart, 10)
      if (step <= 0) {
        throw new Error(`Cron step must be positive in ${label} field.`)
      }
    }

    if (rangePart === '*') {
      for (let v = min; v <= max; v += step) values.add(v)
      continue
    }

    if (rangePart!.includes('-')) {
      const [startRaw, endRaw, extraDash] = rangePart!.split('-')
      if (extraDash !== undefined || !startRaw || !endRaw) {
        throw new Error(`Invalid cron range "${rangePart}" in ${label} field.`)
      }
      const start = parseCronToken(startRaw, min, max, names, normalizeDow)
      const endValRaw = endRaw.trim().toLowerCase()
      const endNum =
        normalizeDow && endValRaw === '7'
          ? 7
          : parseCronToken(endRaw, min, max, names, false)
      if (start > endNum) {
        throw new Error(
          `Cron range start (${start}) exceeds end (${endNum}) in ${label} field.`,
        )
      }
      for (let v = start; v <= endNum; v += step) {
        values.add(normalizeDow && v === 7 ? 0 : v)
      }
      continue
    }

    const single = parseCronToken(rangePart!, min, max, names, normalizeDow)
    if (stepPart !== undefined) {
      for (let v = single; v <= max; v += step) values.add(v)
    } else {
      values.add(single)
    }
  }
  return { wildcard, values }
}

/** Parses and validates a standard 5-field cron expression (`min hour dom month dow`). */
export function parseCronExpression(expression: string): ParsedCronSchedule {
  const fields = expression.trim().split(/\s+/)
  if (fields.length !== 5) {
    throw new Error(
      `Invalid cron expression "${expression}": expected 5 fields (minute hour day-of-month month day-of-week).`,
    )
  }
  return {
    expression: expression.trim(),
    minute: parseCronField(fields[0]!, 'minute', 0, 59),
    hour: parseCronField(fields[1]!, 'hour', 0, 23),
    dayOfMonth: parseCronField(fields[2]!, 'day-of-month', 1, 31),
    month: parseCronField(fields[3]!, 'month', 1, 12, MONTH_NAMES),
    dayOfWeek: parseCronField(fields[4]!, 'day-of-week', 0, 6, DOW_NAMES, true),
  }
}

function extractDateParts(
  date: Date,
  timezone?: string,
): {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  dow: number
} {
  if (!timezone?.trim()) {
    return {
      year: date.getFullYear(),
      month: date.getMonth() + 1,
      day: date.getDate(),
      hour: date.getHours(),
      minute: date.getMinutes(),
      dow: date.getDay(),
    }
  }
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone.trim(),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  })
  const parts = formatter.formatToParts(date)
  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? ''
  const rawHour = Number.parseInt(get('hour'), 10)
  return {
    year: Number.parseInt(get('year'), 10),
    month: Number.parseInt(get('month'), 10),
    day: Number.parseInt(get('day'), 10),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: Number.parseInt(get('minute'), 10),
    dow: WEEKDAY_SHORT_TO_DOW[get('weekday')] ?? 0,
  }
}

/** Matches a parsed 5-field cron schedule against `date` (optionally in an IANA timezone). */
export function matchesCronSchedule(
  schedule: ParsedCronSchedule,
  date: Date,
  timezone?: string,
): { matched: boolean; minuteKey: string } {
  const parts = extractDateParts(date, timezone)
  const pad2 = (n: number) => String(n).padStart(2, '0')
  const minuteKey = `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}T${pad2(parts.hour)}:${pad2(parts.minute)}@${timezone?.trim() || 'local'}`

  if (
    !schedule.minute.values.has(parts.minute) ||
    !schedule.hour.values.has(parts.hour) ||
    !schedule.month.values.has(parts.month)
  ) {
    return { matched: false, minuteKey }
  }

  const domMatch = schedule.dayOfMonth.values.has(parts.day)
  const dowMatch = schedule.dayOfWeek.values.has(parts.dow)
  const dayMatches =
    !schedule.dayOfMonth.wildcard && !schedule.dayOfWeek.wildcard
      ? domMatch || dowMatch
      : domMatch && dowMatch

  return { matched: dayMatches, minuteKey }
}
