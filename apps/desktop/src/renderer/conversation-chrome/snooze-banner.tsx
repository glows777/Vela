/**
 * Quiet Paper & Ink rate-limit snooze countdown banner & timer helpers shared
 * across Herdr Chat, Projects v3, and the Herdr sidebar snooze shelf.
 */

import { Moon, Play, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { HerdrSnoozeState } from '../../shared/herdr.ts'
import {
  snoozeCountdownTickMs,
  splitSnoozeCountdown,
} from '../../shared/herdr-snooze-ongoing.ts'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { getHerdrBridge } from './bridge.ts'

/** Formats the remaining time until `resumeAtMs` into a localized concise countdown. */
export function formatHerdrSnoozeCountdown(
  resumeAtMs: number,
  nowMs: number,
  t: TranslateFn,
): string {
  const parts = splitSnoozeCountdown(resumeAtMs, nowMs)
  switch (parts.kind) {
    case 'soon':
      return t('herdr.snooze.countdown.soon')
    case 'days':
      return t('herdr.snooze.countdown.daysHours', {
        days: parts.days,
        hours: parts.hours,
      })
    case 'hours':
      return parts.minutes > 0
        ? t('herdr.snooze.countdown.hoursMinutes', {
            hours: parts.hours,
            minutes: parts.minutes,
          })
        : t('herdr.snooze.countdown.hours', { hours: parts.hours })
    case 'minutes':
      return t('herdr.snooze.countdown.minutes', { minutes: parts.minutes })
    case 'seconds':
      return t('herdr.snooze.countdown.seconds', { seconds: parts.seconds })
  }
}

export function useLiveCountdownNow(targetMsList: readonly number[]): number {
  const [nowMs, setNowMs] = useState(Date.now)
  const earliest = useMemo(() => {
    let min = Number.POSITIVE_INFINITY
    for (const ts of targetMsList) {
      if (ts < min) min = ts
    }
    return min
  }, [targetMsList])

  useEffect(() => {
    if (!Number.isFinite(earliest)) return
    const tickMs = snoozeCountdownTickMs(earliest, Date.now())
    const timer = window.setInterval(() => setNowMs(Date.now()), tickMs)
    return () => window.clearInterval(timer)
  }, [earliest])

  return Math.max(nowMs, Date.now())
}

const snoozeBannerStyles = {
  root: 'mb-2 flex items-center gap-2 rounded-[12px] border border-hairline bg-paper px-3 py-1.5 text-[12px] text-ink shadow-[0_1px_2px_rgba(0,0,0,0.03)] hc:border-border-strong select-none',
  icon: 'flex-none text-muted',
  label: 'min-w-0 flex-1 truncate font-medium text-muted tabular-nums',
  meta: 'hidden sm:inline font-mono text-[11px] text-subtle tabular-nums',
  actionBtn:
    'inline-flex flex-none items-center gap-1 h-[22px] px-2 border-0 rounded-[var(--vela-radius-pill)] bg-fill-quiet text-ink text-[11px] font-medium leading-none cursor-default transition-colors duration-micro ease-standard hover:not-disabled:bg-sidebar-selected disabled:opacity-45',
  cancelBtn:
    'grid flex-none place-items-center size-[22px] p-0 border-0 rounded-[var(--vela-radius-sm)] bg-transparent text-muted cursor-default transition-colors duration-micro ease-standard hover:bg-menu-hover hover:text-ink disabled:opacity-45',
} as const

export function HerdrSnoozeBanner({
  snooze,
  onError,
}: {
  snooze: HerdrSnoozeState | undefined
  onError?: (message: string) => void
}) {
  const { t } = useI18n()
  const [busy, setBusy] = useState(false)
  const targets = useMemo(
    () => (snooze && !snooze.lastError?.trim() ? [snooze.resumeAtMs] : []),
    [snooze],
  )
  const nowMs = useLiveCountdownNow(targets)

  const handleResumeNow = useCallback(async () => {
    if (!snooze || busy) return
    const bridge = getHerdrBridge()
    if (!bridge?.resumeSnoozedNow) return
    setBusy(true)
    try {
      await bridge.resumeSnoozedNow(snooze.terminal)
    } catch (cause) {
      onError?.(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }, [snooze, busy, onError])

  const handleCancel = useCallback(async () => {
    if (!snooze || busy) return
    const bridge = getHerdrBridge()
    if (!bridge?.cancelSnooze) return
    setBusy(true)
    try {
      await bridge.cancelSnooze(snooze.terminal)
    } catch (cause) {
      onError?.(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }, [snooze, busy, onError])

  if (!snooze) return null

  const failedError = snooze.lastError?.trim() || null
  const parts = splitSnoozeCountdown(snooze.resumeAtMs, nowMs)
  const summary = failedError
    ? t('herdr.snooze.bannerAutoResumeFailed')
    : parts.kind === 'soon'
      ? t('herdr.snooze.bannerResumingSoon')
      : t('herdr.snooze.bannerResumesIn', {
          countdown: formatHerdrSnoozeCountdown(snooze.resumeAtMs, nowMs, t),
        })
  const attemptNote =
    snooze.attempt && snooze.maxAttempts
      ? t('herdr.snooze.attempt', {
          attempt: snooze.attempt,
          max: snooze.maxAttempts,
        })
      : null
  const tooltip = [summary, attemptNote, failedError, snooze.detail]
    .filter(Boolean)
    .join(' — ')

  return (
    <div
      className={snoozeBannerStyles.root}
      data-herdr-snooze-banner="true"
      data-snooze-resume-at={snooze.resumeAtMs}
      data-snooze-failed={failedError ? 'true' : undefined}
      role="status"
      title={tooltip}
    >
      <Moon size={13} className={snoozeBannerStyles.icon} aria-hidden="true" />
      <span className={snoozeBannerStyles.label}>
        {summary}
        {failedError ? (
          <span
            className="font-normal text-subtle"
            data-snooze-banner-error="true"
          >
            {' — '}
            {failedError}
          </span>
        ) : attemptNote ? (
          <span className={snoozeBannerStyles.meta}> · {attemptNote}</span>
        ) : null}
      </span>
      <button
        type="button"
        className={snoozeBannerStyles.actionBtn}
        disabled={busy}
        data-snooze-banner-action="resume-now"
        onClick={() => void handleResumeNow()}
      >
        <Play size={10} aria-hidden="true" />
        <span>{t('herdr.snooze.resumeNow')}</span>
      </button>
      <button
        type="button"
        className={snoozeBannerStyles.cancelBtn}
        disabled={busy}
        aria-label={t('herdr.snooze.cancelAria')}
        title={t('herdr.snooze.cancel')}
        data-snooze-banner-action="cancel"
        onClick={() => void handleCancel()}
      >
        <X size={12} aria-hidden="true" />
      </button>
    </div>
  )
}
