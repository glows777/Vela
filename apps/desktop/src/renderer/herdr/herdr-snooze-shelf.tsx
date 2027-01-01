/**
 * Rate-limit `Snoozed` collapsible sidebar shelf rendered ONLY when at least
 * one agent is snoozed, with calm muted styling (zero alarmist red badges),
 * live `tabular-nums` countdowns, and inline `Resume now` / `Cancel` actions.
 */

import { ChevronRight, Moon, Play, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type {
  HerdrSnapshot,
  HerdrSnoozeState,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { splitSnoozeCountdown } from '../../shared/herdr-snooze-ongoing.ts'
import { PROJECT_LABEL_KEY } from '../../shared/projects.ts'
import { AgentIcon } from '../components/agent-icon.tsx'
import {
  formatHerdrSnoozeCountdown,
  useLiveCountdownNow,
} from '../conversation-chrome/snooze-banner.tsx'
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
