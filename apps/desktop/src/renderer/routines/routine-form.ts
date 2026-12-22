import type { Routine, Weekday } from '../../shared/bridge.ts'
import { createTranslator, type TranslateFn } from '../../shared/i18n/index.ts'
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
  t: TranslateFn = createTranslator('en'),
): string {
  if (!date || !time) return ''
  try {
    if (Date.parse(localRoutineInstant(`${date}T${time}`, timezone)) > now)
      return ''
  } catch {}
  return t('projects.routines.errorFutureTime')
}

export function formatWeekdayLabel(day: Weekday, t: TranslateFn): string {
  return t(`projects.routines.weekday.${day}`)
}

export function formatRoutineSchedule(
  routine: Pick<Routine, 'schedule' | 'scheduleText'>,
  t: TranslateFn,
): string {
  if ('at' in routine.schedule) return routine.scheduleText
  if (routine.schedule.days?.length) {
    const days = routine.schedule.days
      .map((day) => formatWeekdayLabel(day, t))
      .join(', ')
    return t('projects.routines.scheduleDaysAt', {
      days,
      time: routine.schedule.time,
    })
  }
  return t('projects.routines.scheduleDailyAt', {
    time: routine.schedule.time,
  })
}

export function formatRoutineTargetLabel(
  target: string,
  t: TranslateFn,
): string {
  if (target === 'Project default')
    return t('projects.routines.targetProjectDefault')
  if (target === 'Group channel')
    return t('projects.routines.targetGroupChannel')
  if (target.startsWith('Topic: '))
    return t('projects.routines.targetTopic', { name: target.slice(7) })
  if (target.startsWith('Session: '))
    return t('projects.routines.targetSession', { name: target.slice(9) })
  return target
}
