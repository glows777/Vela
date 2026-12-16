import {
  CalendarClock,
  CalendarDays,
  CalendarRange,
  ChevronLeft,
  ChevronRight,
  CircleDot,
  History,
} from 'lucide-react'
import { type KeyboardEvent, useRef, useState } from 'react'
import '../../styles/primitives-pages.css'
import { styles } from './history-styles.ts'
import {
  countLabel,
  dotCount,
  inPeriod,
  labelMonth,
  localDay,
  parseDay,
  shiftDay,
  startMonth,
} from './model.ts'

export function Calendar({
  now,
  month,
  period,
  days,
  count,
  onChange,
}: {
  now: Date
  month: Date
  period: string
  days: Map<string, Set<string>>
  count: (period: string) => number
  onChange: (month: Date, period: string) => void
}) {
  const today = localDay(now)
  const yesterday = localDay(shiftDay(now, -1))
  const first = localDay(month)
  const last = shiftDay(startMonth(month, 1), -1)
  const leading = (month.getDay() + 6) % 7
  const length = Math.ceil((leading + last.getDate()) / 7) * 7
  const [focus, setFocus] = useState(today)
  const grid = useRef<HTMLDivElement>(null)
  const tabDay = focus >= first && focus <= localDay(last) ? focus : first
  const keyboard = (e: KeyboardEvent<HTMLButtonElement>, d: Date) => {
    const step: Record<string, number> = {
      ArrowLeft: -1,
      ArrowRight: 1,
      ArrowDown: 7,
      ArrowUp: -7,
    }
    if (!step[e.key]) return
    e.preventDefault()
    e.stopPropagation()
    const target = shiftDay(d, step[e.key]!)
    const day = localDay(target)
    if (day > today) return
    if (target.getMonth() !== month.getMonth())
      onChange(startMonth(target), 'month')
    setFocus(day)
    requestAnimationFrame(() =>
      grid.current
        ?.querySelector<HTMLButtonElement>(`[data-day="${day}"]`)
        ?.focus(),
    )
  }
  const choices = [
    ['month', 'Full month', CalendarDays],
    [today, 'Today', CircleDot],
    [yesterday, 'Yesterday', History],
    ['7d', 'Last 7 days', CalendarRange],
    ['30d', 'Last 30 days', CalendarClock],
  ] as const
  return (
    <section className={styles.calendar} aria-label="Browse by activity date">
      <div className={styles.monthHead}>
        <h3 aria-live="polite">{labelMonth(month)}</h3>
        <button
          type="button"
          aria-label="Previous month"
          onClick={() => onChange(startMonth(month, -1), 'month')}
        >
          <ChevronLeft size={15} />
        </button>
        <button
          type="button"
          aria-label="Next month"
          disabled={first >= localDay(startMonth(now))}
          onClick={() => onChange(startMonth(month, 1), 'month')}
        >
          <ChevronRight size={15} />
        </button>
      </div>
      <div className={styles.grid} ref={grid}>
        {['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'].map((d) => (
          <span key={d} className={styles.weekday}>
            {d}
          </span>
        ))}
        {Array.from({ length }, (_, i) => {
          const d = shiftDay(month, i - leading),
            day = localDay(d)
          if (d.getMonth() !== month.getMonth())
            return (
              <span key={day} className={styles.outside} aria-hidden="true">
                {d.getDate()}
              </span>
            )
          const n = days.get(day)?.size ?? 0
          const label =
            d.toLocaleDateString('en-US', {
              weekday: 'long',
              month: 'long',
              day: 'numeric',
              year: 'numeric',
            }) +
            ' · ' +
            countLabel(n)
          return (
            <button
              key={day}
              type="button"
              className={styles.date}
              aria-label={label}
              title={label}
              aria-current={day === today ? 'date' : undefined}
              data-day={day}
              data-active={n > 0 || undefined}
              data-range={
                (period !== 'month' && inPeriod(day, period, month, now)) ||
                undefined
              }
              aria-pressed={day === period}
              disabled={day > today}
              tabIndex={tabDay === day ? 0 : -1}
              onKeyDown={(e) => keyboard(e, d)}
              onClick={() => {
                setFocus(day)
                onChange(month, period === day ? 'month' : day)
              }}
            >
              {d.getDate()}
              <span className={styles.dots} aria-hidden="true">
                {[1, 2, 3].slice(0, dotCount(n)).map((n) => (
                  <i key={n} />
                ))}
              </span>
            </button>
          )
        })}
      </div>
      <div className={styles.ranges}>
        {choices.map(([id, title, Icon]) => (
          <button
            key={id}
            type="button"
            aria-pressed={period === id}
            onClick={() => {
              const target = id === yesterday ? yesterday : today
              setFocus(target)
              onChange(
                id === 'month' ? month : startMonth(parseDay(target)),
                id,
              )
            }}
          >
            <Icon size={15} />
            {title}
            <span>{count(id)}</span>
          </button>
        ))}
      </div>
    </section>
  )
}
