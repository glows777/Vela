import {
  localRoutineInstant,
  routineLocalTime,
} from '../../shared/routine-time.ts'

export function defaultRoutineDateTime(timezone: string, now = Date.now()) {
  let next = now + 3_600_000
  let local = routineLocalTime(next, timezone)
  while (
    Date.parse(localRoutineInstant(local.replace(' ', 'T'), timezone)) <= now
  ) {
    next += 3_600_000
    local = routineLocalTime(next, timezone)
  }
  return { date: local.slice(0, 10), time: local.slice(11, 16) }
}

export function oneOffRoutineError(
  date: string,
  time: string,
  timezone: string,
  now = Date.now(),
): string {
  if (!date || !time) return ''
  try {
    if (Date.parse(localRoutineInstant(`${date}T${time}`, timezone)) > now)
      return ''
  } catch {}
  return 'Choose a future date and time.'
}
