/** Locale-aware Intl formatters for dates, relative times, numbers, and sorting. */

import type { SupportedLocale } from './locales.ts'

type DateLike = Date | number | string

export interface I18nFormatters {
  readonly locale: SupportedLocale
  readonly collator: Intl.Collator
  clock(value: DateLike): string
  shortDate(value: DateLike): string
  fullDate(value: DateLike): string
  dateTime(value: DateLike, options?: Intl.DateTimeFormatOptions): string
  relativeTime(
    value: number,
    unit: Intl.RelativeTimeFormatUnit,
    options?: Intl.RelativeTimeFormatOptions,
  ): string
  number(value: number, options?: Intl.NumberFormatOptions): string
  percent(ratio: number, options?: Intl.NumberFormatOptions): string
  compare(a: string, b: string): number
}

const formatterCache = new Map<SupportedLocale, I18nFormatters>()

function toValidDate(value: DateLike): Date | undefined {
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? undefined : date
}

/** Returns memoized `Intl.*` formatters bound to `locale`. */
export function createFormatters(locale: SupportedLocale): I18nFormatters {
  const cached = formatterCache.get(locale)
  if (cached) return cached

  const clockFmt = new Intl.DateTimeFormat(locale, {
    hour: 'numeric',
    minute: '2-digit',
  })
  const shortDateFmt = new Intl.DateTimeFormat(locale, {
    month: 'short',
    day: 'numeric',
  })
  const fullDateFmt = new Intl.DateTimeFormat(locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
  })
  const relFmt = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' })
  const numFmt = new Intl.NumberFormat(locale)
  const pctFmt = new Intl.NumberFormat(locale, { style: 'percent' })
  const collator = new Intl.Collator(locale, {
    numeric: true,
    sensitivity: 'base',
  })

  const instance: I18nFormatters = {
    locale,
    collator,
    clock(value) {
      const date = toValidDate(value)
      return date ? clockFmt.format(date) : ''
    },
    shortDate(value) {
      const date = toValidDate(value)
      return date ? shortDateFmt.format(date) : ''
    },
    fullDate(value) {
      const date = toValidDate(value)
      return date ? fullDateFmt.format(date) : ''
    },
    dateTime(value, options) {
      const date = toValidDate(value)
      if (!date) return ''
      return options
        ? new Intl.DateTimeFormat(locale, options).format(date)
        : fullDateFmt.format(date)
    },
    relativeTime(value, unit, options) {
      return options
        ? new Intl.RelativeTimeFormat(locale, {
            numeric: 'auto',
            ...options,
          }).format(value, unit)
        : relFmt.format(value, unit)
    },
    number(value, options) {
      return options
        ? new Intl.NumberFormat(locale, options).format(value)
        : numFmt.format(value)
    },
    percent(ratio, options) {
      return options
        ? new Intl.NumberFormat(locale, {
            style: 'percent',
            ...options,
          }).format(ratio)
        : pctFmt.format(ratio)
    },
    compare(a, b) {
      return collator.compare(a, b)
    },
  }

  formatterCache.set(locale, instance)
  return instance
}
