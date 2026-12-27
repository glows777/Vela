import { createFormatters, type SupportedLocale } from '../shared/i18n/index.ts'
import { getLocaleState } from './i18n.tsx'

export const providerOf = (ref?: string) =>
  ref?.includes('/') ? ref.slice(0, ref.indexOf('/')) : ''

export const fileName = (path: string) => path.split(/[\\/]/).pop() ?? path

export function shortHomePath(path: string, homeDir?: string): string {
  if (!homeDir) return path
  const normalized = homeDir.replace(/\/+$/, '')
  if (!normalized) return path
  if (path === normalized) return '~'
  return path.startsWith(`${normalized}/`)
    ? `~${path.slice(normalized.length)}`
    : path
}

export function formatClock(
  iso: string,
  locale: SupportedLocale = getLocaleState().locale,
): string {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ''
  return createFormatters(locale).dateTime(ts, {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
}

function calendarDayDiff(ts: number, now: number): number {
  const startOf = (ms: number) => {
    const date = new Date(ms)
    return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())
  }
  return Math.round((startOf(now) - startOf(ts)) / 86_400_000)
}

export function formatShortTime(
  iso: string,
  now = Date.now(),
  locale: SupportedLocale = getLocaleState().locale,
): string {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ''
  if (calendarDayDiff(ts, now) === 0) return formatClock(iso, locale)
  return createFormatters(locale).shortDate(ts)
}

export function formatApprovalAge(
  iso: string,
  now = Date.now(),
  locale: SupportedLocale = getLocaleState().locale,
): string {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ''
  const dayDiff = calendarDayDiff(ts, now)
  if (dayDiff === 0) return formatClock(iso, locale)
  const fmt = createFormatters(locale)
  if (dayDiff === 1) {
    const yesterday = fmt.relativeTime(-1, 'day')
    return yesterday.charAt(0).toUpperCase() + yesterday.slice(1)
  }
  if (dayDiff > 1) {
    return `${formatShortTime(iso, now, locale)} · ${fmt.relativeTime(-dayDiff, 'day', { style: 'narrow' })}`
  }
  return formatShortTime(iso, now, locale)
}

export function formatFullTime(
  iso: string,
  locale: SupportedLocale = getLocaleState().locale,
): string | undefined {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return undefined
  return createFormatters(locale).dateTime(ts, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
}

export function isKeyError(message: string, errorKind?: string): boolean {
  if (errorKind === 'auth') return true
  if (errorKind && errorKind !== 'failed' && errorKind !== 'unknown') {
    return false
  }
  return /(api[\s_-]?key|unauthorized|authentication|invalid[\s_-]?credential|invalid.*key|\b401\b)/i.test(
    message,
  )
}

const COUNT_WORDS = [
  'No',
  'One',
  'Two',
  'Three',
  'Four',
  'Five',
  'Six',
  'Seven',
  'Eight',
  'Nine',
]

/** A small count as a capitalised word for headlines ("Two things need you"). */
export function countWord(count: number): string {
  return COUNT_WORDS[count] ?? String(count)
}
