/**
 * Rate-limit `Snoozed` auto-resume UI components:
 * - `HerdrSnoozedShelf`: collapsible sidebar shelf rendered ONLY when at least
 *   one agent is snoozed, with calm muted styling (zero alarmist red badges),
 *   live `tabular-nums` countdowns, and inline `Resume now` / `Cancel` actions.
 * - `HerdrSnoozeBanner`: quiet Paper & Ink banner above `<Composer />` showing
 *   the active snooze countdown with inline `Resume now` and `Cancel`.
 */

import { ChevronRight, Moon, Play, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import type {
  HerdrSnapshot,
  HerdrSnoozeState,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import {
  snoozeCountdownTickMs,
  splitSnoozeCountdown,
} from '../../shared/herdr-snooze-ongoing.ts'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import { PROJECT_LABEL_KEY } from '../../shared/projects.ts'
import { AgentIcon } from '../components/agent-icon.tsx'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { herdrDisplayTitle, herdrEngineTag } from './herdr-sidebar-model.ts'
import { getHerdrBridge } from './herdr-store.ts'
import { agentSidebarStyles as styles } from './sidebar-agents-styles.ts'

const SNOOZE_SHELF_KEY = 'vela:herdr-snoozed-shelf-open'
const SNOOZE_COLLAPSIBLE = {
  className: styles.collapsible,
  innerClassName: styles.collapsibleInner,
} as const

function loadSnoozeShelfOpen(): boolean {
  try {
    const raw = localStorage.getItem(SNOOZE_SHELF_KEY)
    return raw === null ? true : raw === '1'
  } catch {
    return true
  }
}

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

function useLiveCountdownNow(targetMsList: readonly number[]): number {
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

type SnoozedShelfEntry = {
  snooze: HerdrSnoozeState
  terminal: HerdrTerminal | undefined
  title: string
  engineTag: string
}

function selectVisibleSnoozedEntries(
  snapshot: HerdrSnapshot,
): SnoozedShelfEntry[] {
  if (snapshot.connection !== 'connected' || !snapshot.snoozed) return []
  const byAddr = new Map<string, HerdrTerminal>()
  for (const term of snapshot.terminals) byAddr.set(term.address, term)

  const entries: SnoozedShelfEntry[] = []
  for (const snooze of Object.values(snapshot.snoozed)) {
    const terminal = byAddr.get(snooze.terminal)
    if (terminal?.labels[PROJECT_LABEL_KEY]?.trim()) continue
    if (
      terminal &&
      terminal.state !== 'live' &&
      !snapshot.sleeping?.[snooze.terminal]
    ) {
      continue
    }
    entries.push({
      snooze,
      terminal,
      title: terminal
        ? herdrDisplayTitle(terminal, snapshot)
        : snapshot.sessionTitles[snooze.terminal] || snooze.terminal,
      engineTag: terminal ? herdrEngineTag(terminal) : 'agent',
    })
  }
  entries.sort((a, b) =>
    a.snooze.resumeAtMs !== b.snooze.resumeAtMs
      ? a.snooze.resumeAtMs - b.snooze.resumeAtMs
      : a.snooze.terminal.localeCompare(b.snooze.terminal),
  )
  return entries
}

export function HerdrSnoozedShelf({
  snapshot,
  current,
  onSelectAgent,
  onError,
}: {
  snapshot: HerdrSnapshot
  current: string
  onSelectAgent: (address: string) => void
  onError?: (message: string) => void
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(loadSnoozeShelfOpen)
  const [busyAddr, setBusyAddr] = useState<string | null>(null)
  const [optimisticHidden, setOptimisticHidden] = useState<Set<string>>(
    () => new Set(),
  )

  const allEntries = useMemo(
    () => selectVisibleSnoozedEntries(snapshot),
    [snapshot],
  )
  const visible = useMemo(
    () => allEntries.filter((e) => !optimisticHidden.has(e.snooze.terminal)),
    [allEntries, optimisticHidden],
  )
  const resumeTargets = useMemo(
    () =>
      visible
        .filter((e) => !e.snooze.lastError?.trim())
        .map((e) => e.snooze.resumeAtMs),
    [visible],
  )
  const nowMs = useLiveCountdownNow(resumeTargets)

  // Clear optimistic hides once snapshot drops the entry.
  useEffect(() => {
    if (optimisticHidden.size === 0) return
    const present = new Set(allEntries.map((e) => e.snooze.terminal))
    setOptimisticHidden((prev) => {
      let changed = false
      const next = new Set<string>()
      for (const addr of prev) {
        if (present.has(addr)) next.add(addr)
        else changed = true
      }
      return changed ? next : prev
    })
  }, [allEntries, optimisticHidden.size])

  if (visible.length === 0) return null

  const toggle = () => {
    setOpen((prev) => {
      const next = !prev
      try {
        localStorage.setItem(SNOOZE_SHELF_KEY, next ? '1' : '0')
      } catch {}
      return next
    })
  }

  const runSnoozeAction = async (addr: string, action: 'resume' | 'cancel') => {
    const bridge = getHerdrBridge()
    if (!bridge || busyAddr) return
    const fn =
      action === 'resume' ? bridge.resumeSnoozedNow : bridge.cancelSnooze
    if (!fn) return
    setBusyAddr(addr)
    setOptimisticHidden((prev) => new Set(prev).add(addr))
    try {
      await fn(addr)
    } catch (cause) {
      setOptimisticHidden((prev) => {
        const next = new Set(prev)
        next.delete(addr)
        return next
      })
      onError?.(errorMessage(cause))
    } finally {
      setBusyAddr(null)
    }
  }

  return (
    <section
      className={styles.groupSection}
      data-herdr-snoozed-shelf="true"
      aria-label={t('herdr.snooze.shelfAria')}
    >
      <button
        type="button"
        className={styles.bucketBtn}
        aria-expanded={open}
        data-herdr-snoozed-toggle="true"
        onClick={toggle}
      >
        <ChevronRight
          size={12}
          className={styles.chevron}
          data-open={open}
          aria-hidden="true"
        />
        <span className="inline-flex min-w-0 items-center gap-[6px]">
          <Moon
            size={12}
            className="flex-none text-subtle"
            aria-hidden="true"
          />
          <span className="truncate">{t('herdr.snooze.shelfTitle')}</span>
        </span>
        <span className={styles.bucketCount}>{visible.length}</span>
      </button>
      <Collapsible open={open} {...SNOOZE_COLLAPSIBLE}>
        <ul className={styles.treeList}>
          {visible.map((entry) => (
            <SnoozedShelfRow
              key={entry.snooze.terminal}
              entry={entry}
              current={current}
              nowMs={nowMs}
              busy={busyAddr === entry.snooze.terminal}
              onSelect={onSelectAgent}
              onResume={() =>
                void runSnoozeAction(entry.snooze.terminal, 'resume')
              }
              onCancel={() =>
                void runSnoozeAction(entry.snooze.terminal, 'cancel')
              }
            />
          ))}
        </ul>
      </Collapsible>
    </section>
  )
}

function SnoozedShelfRow({
  entry,
  current,
  nowMs,
  busy,
  onSelect,
  onResume,
  onCancel,
}: {
  entry: SnoozedShelfEntry
  current: string
  nowMs: number
  busy: boolean
  onSelect: (address: string) => void
  onResume: () => void
  onCancel: () => void
}) {
  const { t } = useI18n()
  const { snooze, title, engineTag } = entry
  const addr = snooze.terminal
  const isCurrent = current === `agent:${addr}`
  const failedError = snooze.lastError?.trim() || null
  const parts = splitSnoozeCountdown(snooze.resumeAtMs, nowMs)
  const countdownLabel = failedError
    ? `${t('herdr.snooze.autoResumeFailed')} · ${failedError}`
    : parts.kind === 'soon'
      ? t('herdr.snooze.resumingSoon')
      : t('herdr.snooze.resumesIn', {
          countdown: formatHerdrSnoozeCountdown(snooze.resumeAtMs, nowMs, t),
        })
  const tooltip = [title, countdownLabel, snooze.detail]
    .filter(Boolean)
    .join(' · ')

  return (
    <li
      className={styles.rowItem}
      data-herdr-snoozed-item={addr}
      data-snooze-failed={failedError ? 'true' : undefined}
    >
      <button
        type="button"
        className={cn(
          'group/snooze-row relative flex w-full min-w-0 items-start gap-[7px] rounded-[7px] border-0 bg-transparent py-[5px] pr-[48px] pl-[8px] text-left text-[12.5px] text-muted cursor-default [transition:background-color_120ms_var(--vela-ease-standard),color_120ms_var(--vela-ease-standard)] hover:bg-sidebar-hover hover:text-ink',
          isCurrent && 'bg-sidebar-selected text-ink font-medium',
        )}
        aria-current={isCurrent ? 'page' : undefined}
        title={tooltip}
        onClick={() => onSelect(addr)}
      >
        <AgentIcon
          engine={engineTag}
          size={13}
          inactiveMuted
          className={cn(styles.engineIcon, 'mt-[2px]')}
        />
        <span className="flex min-w-0 flex-1 flex-col gap-[1px]">
          <span className="truncate leading-[1.3]">{title}</span>
          <span
            className={cn(
              'truncate font-mono text-[10.5px] leading-[1.25] tabular-nums',
              failedError ? 'text-muted' : 'text-subtle',
            )}
            data-snooze-countdown={addr}
          >
            {countdownLabel}
          </span>
        </span>
      </button>
      <span className="absolute right-[4px] top-1/2 z-[2] flex -translate-y-1/2 items-center gap-[2px] opacity-75 group-hover/row:opacity-100 group-focus-within/row:opacity-100 [transition:opacity_100ms_var(--vela-ease-standard)]">
        <button
          type="button"
          className={styles.rowHoverActionBtn}
          disabled={busy}
          aria-label={t('herdr.snooze.resumeNowAria', { title })}
          title={t('herdr.snooze.resumeNow')}
          data-snooze-action="resume-now"
          onClick={(event) => {
            event.stopPropagation()
            onResume()
          }}
        >
          <Play size={11} aria-hidden="true" />
        </button>
        <button
          type="button"
          className={styles.rowHoverActionBtn}
          disabled={busy}
          aria-label={t('herdr.snooze.cancelAria')}
          title={t('herdr.snooze.cancel')}
          data-snooze-action="cancel"
          onClick={(event) => {
            event.stopPropagation()
            onCancel()
          }}
        >
          <X size={12} aria-hidden="true" />
        </button>
      </span>
    </li>
  )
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
