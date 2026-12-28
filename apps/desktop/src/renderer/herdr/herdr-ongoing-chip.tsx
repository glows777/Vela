/**
 * Subtle `/goal` & `/loop` ongoing autonomous work indicators:
 * - `HerdrOngoingChip`: calm topbar pill + anchored details popover explaining
 *   active objective/schedule and auto-sleep protection.
 * - `SidebarOngoingMark`: subtle muted sidebar row mark with tooltip.
 */

import { ChevronDown, RefreshCw, ShieldCheck, Target } from 'lucide-react'
import { useEffect, useState } from 'react'
import type {
  HerdrOngoingGoalStatus,
  HerdrOngoingState,
} from '../../shared/herdr.ts'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { useAnchoredPopover } from '../ui/dialog.tsx'
import { chatStyles } from './herdr-chat-styles.ts'

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function formatHerdrOngoingClock(epochMs: number): string {
  const d = new Date(epochMs)
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

export function formatHerdrOngoingElapsed(
  sinceMs: number,
  nowMs: number,
  t: TranslateFn,
): string {
  const mins = Math.floor(Math.max(0, nowMs - sinceMs) / 60_000)
  if (mins < 1) return t('herdr.ongoing.elapsedUnderMinute')
  if (mins < 60) return t('herdr.ongoing.elapsedMinutes', { minutes: mins })
  const hours = Math.floor(mins / 60)
  if (hours < 24) {
    return t('herdr.ongoing.elapsedHoursMinutes', {
      hours,
      minutes: mins % 60,
    })
  }
  return t('herdr.ongoing.elapsedDaysHours', {
    days: Math.floor(hours / 24),
    hours: hours % 24,
  })
}

function formatHerdrOngoingInterval(seconds: number, t: TranslateFn): string {
  if (seconds >= 60 && seconds % 60 === 0) {
    return t('herdr.ongoing.everyMinutes', { count: Math.round(seconds / 60) })
  }
  return t('herdr.ongoing.everySeconds', { count: Math.max(1, seconds) })
}

function ongoingGoalStatusLabel(
  status: HerdrOngoingGoalStatus,
  t: TranslateFn,
): string {
  switch (status) {
    case 'active':
      return t('herdr.ongoing.status.active')
    case 'met':
      return t('herdr.ongoing.status.met')
    case 'failed':
      return t('herdr.ongoing.status.failed')
    case 'paused':
      return t('herdr.ongoing.status.paused')
    case 'blocked':
      return t('herdr.ongoing.status.blocked')
    case 'usage_limited':
      return t('herdr.ongoing.status.usage_limited')
    case 'budget_limited':
      return t('herdr.ongoing.status.budget_limited')
    case 'complete':
      return t('herdr.ongoing.status.complete')
  }
}

export function HerdrOngoingChip({
  ongoing,
}: {
  ongoing: HerdrOngoingState | undefined
}) {
  const { t } = useI18n()
  const { open, setOpen, wrapRef, present, contentRef } = useAnchoredPopover()
  const [nowMs, setNowMs] = useState(Date.now)

  const hasActive = Boolean(
    ongoing &&
      (ongoing.blocksAutoSleep ||
        ongoing.goal?.status === 'active' ||
        ongoing.loop),
  )

  useEffect(() => {
    if (!hasActive) return
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [hasActive])

  if (!ongoing || (!ongoing.goal && !ongoing.loop)) return null

  const goal = ongoing.goal
  const loop = ongoing.loop
  const now = Math.max(nowMs, Date.now())

  let label: string
  let kind: 'goal' | 'loop' = 'loop'
  if (goal) {
    kind = 'goal'
    label =
      goal.status === 'active'
        ? t('herdr.ongoing.goalChipActive', {
            elapsed: formatHerdrOngoingElapsed(goal.sinceMs, now, t),
          })
        : t('herdr.ongoing.goalChipStatus', {
            status: ongoingGoalStatusLabel(goal.status, t),
          })
  } else if (loop?.nextAtMs) {
    label = t('herdr.ongoing.loopChipNext', {
      when: formatHerdrOngoingClock(loop.nextAtMs),
    })
  } else if (loop?.everySeconds) {
    label = t('herdr.ongoing.loopChipEvery', {
      interval: formatHerdrOngoingInterval(loop.everySeconds, t),
    })
  } else {
    label = t('herdr.ongoing.loopHeader')
  }

  return (
    <div ref={wrapRef} className={chatStyles.bgTasksWrap}>
      <button
        type="button"
        className={cn(chatStyles.bgTasksBtn, 'tabular-nums')}
        aria-expanded={open}
        data-herdr-ongoing-chip={kind}
        data-blocks-auto-sleep={ongoing.blocksAutoSleep ? 'true' : 'false'}
        title={
          ongoing.blocksAutoSleep
            ? `${label} · ${t('herdr.ongoing.autoSleepProtected')}`
            : label
        }
        onClick={() => setOpen((prev) => !prev)}
      >
        {kind === 'goal' ? (
          <Target size={11} className="text-muted" aria-hidden="true" />
        ) : (
          <RefreshCw size={11} className="text-muted" aria-hidden="true" />
        )}
        <span>{label}</span>
        <ChevronDown size={11} className="opacity-65" aria-hidden="true" />
      </button>

      {present ? (
        <div
          ref={contentRef}
          data-overlay-layer="popover"
          data-state={open ? 'open' : 'closed'}
          data-herdr-ongoing-popover="true"
          aria-hidden={!open || undefined}
          inert={!open}
          className={cn(
            'vela-dropdown origin-top-left',
            chatStyles.bgTasksPopover,
          )}
          role="dialog"
          aria-label={t('herdr.ongoing.popoverAria')}
        >
          {goal ? (
            <div className="flex flex-col gap-1 px-2 py-1.5">
              <div className="flex items-center justify-between gap-2 text-[11px] font-semibold text-muted">
                <span className="inline-flex items-center gap-1">
                  <Target size={11} aria-hidden="true" />
                  <span>{t('herdr.ongoing.goalHeader')}</span>
                </span>
                <span className="font-mono text-[10.5px] font-medium text-subtle">
                  {ongoingGoalStatusLabel(goal.status, t)}
                </span>
              </div>
              {goal.objective ? (
                <p className="m-0 text-[12px] leading-[1.4] text-ink">
                  {goal.objective}
                </p>
              ) : null}
              <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 font-mono text-[10.5px] tabular-nums text-subtle">
                {goal.checks ? (
                  <span>
                    {t('herdr.ongoing.checks', { count: goal.checks })}
                  </span>
                ) : null}
                {goal.checks && goal.tokenBudget ? (
                  <span aria-hidden="true">·</span>
                ) : null}
                {goal.tokenBudget ? (
                  <span>
                    {t('herdr.ongoing.budget', {
                      used: (goal.tokensUsed ?? 0).toLocaleString(),
                      budget: goal.tokenBudget.toLocaleString(),
                    })}
                  </span>
                ) : null}
              </div>
              {goal.lastCheck?.reason ? (
                <p className="m-0 text-[11px] leading-[1.35] text-muted">
                  {goal.lastCheck.reason}
                </p>
              ) : null}
            </div>
          ) : null}

          {loop ? (
            <div
              className={cn(
                'flex flex-col gap-1 px-2 py-1.5',
                goal && 'border-t border-t-hairline mt-1 pt-2',
              )}
            >
              <div className="flex items-center justify-between gap-2 text-[11px] font-semibold text-muted">
                <span className="inline-flex items-center gap-1">
                  <RefreshCw size={11} aria-hidden="true" />
                  <span>{t('herdr.ongoing.loopHeader')}</span>
                </span>
                {loop.nextAtMs ? (
                  <span className="font-mono text-[10.5px] font-medium tabular-nums text-subtle">
                    {t('herdr.ongoing.nextAt', {
                      when: formatHerdrOngoingClock(loop.nextAtMs),
                    })}
                  </span>
                ) : null}
              </div>
              {loop.prompt ? (
                <p className="m-0 text-[12px] leading-[1.4] text-ink">
                  {loop.prompt}
                </p>
              ) : null}
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[10.5px] tabular-nums text-subtle">
                {loop.cron ? (
                  <span>
                    {t('herdr.ongoing.cronLabel', { cron: loop.cron })}
                  </span>
                ) : loop.everySeconds ? (
                  <span>
                    {formatHerdrOngoingInterval(loop.everySeconds, t)}
                  </span>
                ) : null}
                {loop.runs ? (
                  <span>{t('herdr.ongoing.runs', { count: loop.runs })}</span>
                ) : null}
              </div>
            </div>
          ) : null}

          {ongoing.blocksAutoSleep ? (
            <div
              className="mt-1 flex items-center gap-1.5 border-t border-t-hairline px-2 pt-2 pb-1 text-[11px] text-muted"
              data-ongoing-autosleep-note="true"
            >
              <ShieldCheck
                size={12}
                className="flex-none text-subtle"
                aria-hidden="true"
              />
              <span>{t('herdr.ongoing.autoSleepProtected')}</span>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

export function SidebarOngoingMark({
  ongoing,
}: {
  ongoing: HerdrOngoingState | undefined
}) {
  const { t } = useI18n()
  if (!ongoing?.blocksAutoSleep) return null

  const isGoal = Boolean(ongoing.goal && ongoing.goal.status === 'active')
  const title = isGoal
    ? ongoing.goal?.objective
      ? t('herdr.ongoing.sidebarTooltipGoalObjective', {
          objective: ongoing.goal.objective.slice(0, 80),
        })
      : t('herdr.ongoing.sidebarTooltipGoal')
    : ongoing.loop?.nextAtMs
      ? t('herdr.ongoing.sidebarTooltipLoopNext', {
          when: formatHerdrOngoingClock(ongoing.loop.nextAtMs),
        })
      : t('herdr.ongoing.sidebarTooltipLoop')

  return (
    <span
      className="relative z-[1] inline-flex flex-none items-center text-subtle group-aria-[current=page]/nav-row:text-on-nav-selected-hint"
      data-sidebar-ongoing-mark={isGoal ? 'goal' : 'loop'}
      title={title}
    >
      {isGoal ? (
        <Target size={11} aria-label={title} />
      ) : (
        <RefreshCw size={11} aria-label={title} />
      )}
    </span>
  )
}
