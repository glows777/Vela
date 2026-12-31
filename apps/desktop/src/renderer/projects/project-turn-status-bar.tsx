/**
 * Quiet, Paper & Ink live turn lifecycle indicator, completion note, and
 * zero-swallow error / usage-limit / snooze / disconnected banner for Projects
 * v3 `Messages` mode (`ProjectMainPane`, `ThreadDrilldown`, `ThreadFullscreenDialog`).
 */

import { AlertCircle, RotateCcw, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import {
  isProjectInterAgentMessage,
  type ProjectMessage,
  type ProjectThreadRef,
  type ProjectTurnStatus,
  STARTUP_BLOCKED_RECOVERING_REASON,
} from '../../shared/projects.ts'
import { stripAgentTitlePrefix } from '../components/agent-icon.tsx'
import { chatStyles } from '../herdr/herdr-chat-styles.ts'
import { HerdrDisconnectedBanner } from '../herdr/herdr-disconnected-banner.tsx'
import { HerdrSnoozeBanner } from '../herdr/herdr-snooze-shelf.tsx'
import { useHerdrTranscript } from '../herdr/herdr-transcript.tsx'
import {
  detectHerdrStatusError,
  detectHerdrUsageLimit,
  HerdrErrorBanner,
  HerdrUsageLimitBanner,
} from '../herdr/herdr-usage-limit.tsx'
import { formatWorkedDividerLabel } from '../herdr/herdr-worked-divider.tsx'
import { formatHerdrElapsed } from '../herdr/view-helpers.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { resolveHerdrLiveStatus, StatusMark } from '../ui/status-mark.tsx'
import { StatusShimmer } from '../ui/status-shimmer.tsx'
import { buildFallbackThreadTerminal } from './project-message-helpers.ts'

const INACTIVE_TERMINAL_STUB = buildFallbackThreadTerminal({
  terminalAddress: '',
  machine: null,
  title: '',
  engine: 'claude',
  createdAt: 0,
})

export function useOptionalHerdrTranscript(
  terminal: HerdrTerminal | undefined,
  enabled: boolean,
) {
  const active = Boolean(terminal && terminal.state === 'live' && enabled)
  const ctrl = useHerdrTranscript(terminal ?? INACTIVE_TERMINAL_STUB, active)
  return active ? ctrl.state : null
}

export function findRetryableHumanPrompt(
  target: 'channel' | string,
  messages: readonly ProjectMessage[],
  turnStatus: ProjectTurnStatus | null | undefined,
): string | null {
  // Suppress Retry for non-human wakes and `startup_blocked_recovering`, where
  // BlockedWakeRecoveryManager still holds the stashed wake for automatic
  // single delivery once Terminal confirmation finishes.
  if (
    turnStatus?.phase !== 'error' ||
    (turnStatus.reason && turnStatus.reason !== 'user_message')
  ) {
    return null
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!
    if (isProjectInterAgentMessage(target, msg.author)) continue
    if (msg.author.kind !== 'human') return null
    return msg.content.trim() ? msg.content : null
  }
  return null
}

function isTerminalWorkingAfterTurnStatus(
  turnStatus: ProjectTurnStatus | null | undefined,
  terminal?: HerdrTerminal,
): boolean {
  if (terminal?.state !== 'live' || terminal.status?.state !== 'working') {
    return false
  }
  if (
    turnStatus?.phase === 'stopped' &&
    terminal.status_ms != null &&
    terminal.status_ms <= turnStatus.updatedAt
  ) {
    return false
  }
  return true
}

export function isProjectTurnActive(
  turnStatus: ProjectTurnStatus | null | undefined,
  terminal?: HerdrTerminal,
): boolean {
  if (
    turnStatus?.phase === 'waking' ||
    turnStatus?.phase === 'working' ||
    turnStatus?.phase === 'nudging'
  ) {
    return true
  }
  return isTerminalWorkingAfterTurnStatus(turnStatus, terminal)
}

/**
 * Returns true when an empty Projects v3 message stream should stay cleanly blank
 * because Main or the Thread is actively starting/working and `ProjectTurnStatusBar`
 * already communicates live progress above the composer.
 */
export function isProjectStreamWorking({
  turnStatus,
  terminal,
  thread,
  waking = false,
}: {
  turnStatus: ProjectTurnStatus | null | undefined
  terminal?: HerdrTerminal
  thread?: Pick<ProjectThreadRef, 'status'> | null
  waking?: boolean
}): boolean {
  if (waking) return true
  if (isProjectTurnActive(turnStatus, terminal)) return true
  if (turnStatus) return false
  if (!thread) return false
  if (terminal?.state === 'live') {
    const state = terminal.status?.state
    if (state === 'blocked' || state === 'error') return false
    if ((state === 'idle' || state === 'done') && terminal.turn > 0) {
      return false
    }
  }
  return thread.status === 'working'
}

export function ProjectTurnStatusBar({
  target,
  turnStatus,
  terminal,
  herdrSnapshot,
  boundTranscript,
  lastMessageIsAgent = false,
  compact = false,
  disabled = false,
  onRetry,
  onSwitchModel,
  onOpenSession,
  onOpenTerminal,
}: {
  target: 'channel' | string
  turnStatus: ProjectTurnStatus | null
  terminal?: HerdrTerminal
  herdrSnapshot?: HerdrSnapshot
  boundTranscript?: HerdrTranscriptState<Message> | null
  lastMessageIsAgent?: boolean
  compact?: boolean
  disabled?: boolean
  onRetry?: () => void
  onSwitchModel?: () => void
  onOpenSession?: () => void
  onOpenTerminal?: () => void
}) {
  const { t, locale } = useI18n()
  const [now, setNow] = useState(() => Date.now())
  const [dismissedTurnErrKey, setDismissedTurnErrKey] = useState<string | null>(
    null,
  )
  const [dismissedTermErrSig, setDismissedTermErrSig] = useState<string | null>(
    null,
  )
  const [dismissedUsageSig, setDismissedUsageSig] = useState<string | null>(
    null,
  )

  const liveTerminalWorking = isTerminalWorkingAfterTurnStatus(
    turnStatus,
    terminal,
  )
  const turnActivePhase: 'waking' | 'working' | 'nudging' | null =
    turnStatus?.phase === 'waking' ||
    turnStatus?.phase === 'working' ||
    turnStatus?.phase === 'nudging'
      ? turnStatus.phase
      : null
  const activePhase =
    turnActivePhase ?? (liveTerminalWorking ? 'working' : null)
  const isActive = activePhase !== null
  const startedAt = turnActivePhase
    ? (turnStatus?.startedAt ??
      (liveTerminalWorking ? (terminal?.status_ms ?? undefined) : undefined))
    : liveTerminalWorking
      ? (terminal?.status_ms ?? undefined)
      : undefined

  useEffect(() => {
    if (!isActive || !startedAt) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [isActive, startedAt])

  const lastScopeRef = useRef('')
  const lastActiveRef = useRef<{
    phase: 'waking' | 'working' | 'nudging'
    label: string
    elapsed: string
  } | null>(null)
  const scopeKey = `${target}:${terminal?.address ?? ''}`
  if (lastScopeRef.current !== scopeKey) {
    lastScopeRef.current = scopeKey
    lastActiveRef.current = null
  }

  if (isActive && activePhase) {
    let label: string
    if (activePhase === 'waking') {
      label =
        target === 'channel'
          ? t('projects.v3.status.wakingCoordinator')
          : t('projects.v3.status.wakingThread')
    } else if (activePhase === 'nudging') {
      label = t('projects.v3.status.nudging')
    } else if (liveTerminalWorking && terminal?.status) {
      const recordCount = Object.keys(terminal.records).length
      const rawTitle = terminal.status.title
        ? stripAgentTitlePrefix(terminal.status.title)
        : ''
      label =
        resolveHerdrLiveStatus(terminal.status, recordCount, rawTitle).label ||
        t('projects.v3.status.working')
    } else {
      label = t('projects.v3.status.working')
    }
    const elapsed = startedAt
      ? formatHerdrElapsed(Math.max(0, now - startedAt), t)
      : ''
    lastActiveRef.current = { phase: activePhase, label, elapsed }
  }

  const snooze = terminal
    ? herdrSnapshot?.snoozed?.[terminal.address]
    : undefined
  const isSleeping = Boolean(
    terminal && herdrSnapshot?.sleeping?.[terminal.address],
  )
  const disconnected =
    terminal && !isSleeping
      ? herdrSnapshot?.disconnected?.[terminal.address]
      : undefined
  const usageLimit =
    terminal && !snooze
      ? detectHerdrUsageLimit(terminal, boundTranscript ?? null)
      : null
  const showUsageLimit = Boolean(
    usageLimit &&
      dismissedUsageSig !==
        `${terminal?.address ?? ''}:${usageLimit.signature}`,
  )

  const turnErrorKey =
    turnStatus?.phase === 'error'
      ? `${turnStatus.projectSlug}:${turnStatus.target}:${turnStatus.updatedAt}:${turnStatus.error ?? ''}`
      : null
  const showTurnError = Boolean(
    !isActive &&
      !showUsageLimit &&
      turnErrorKey &&
      dismissedTurnErrKey !== turnErrorKey,
  )

  const termStatusError =
    terminal && !snooze && !showUsageLimit && !showTurnError
      ? detectHerdrStatusError(terminal)
      : null
  const showTermStatusError = Boolean(
    termStatusError &&
      dismissedTermErrSig !==
        `${terminal?.address ?? ''}:${termStatusError.signature}`,
  )

  const showHolding =
    !isActive &&
    !showTurnError &&
    !showUsageLimit &&
    !showTermStatusError &&
    turnStatus?.phase === 'holding'
  const showSilent =
    !isActive &&
    !showTurnError &&
    !showUsageLimit &&
    !showTermStatusError &&
    turnStatus?.phase === 'silent'
  const showCompletedDivider =
    !isActive &&
    !showTurnError &&
    !showUsageLimit &&
    !showTermStatusError &&
    lastMessageIsAgent &&
    turnStatus?.phase === 'completed' &&
    turnStatus.durationMs !== undefined &&
    turnStatus.durationMs >= 1_000

  const hasAnyContent = Boolean(
    lastActiveRef.current ||
      showHolding ||
      showSilent ||
      showCompletedDivider ||
      showUsageLimit ||
      showTurnError ||
      showTermStatusError ||
      snooze ||
      disconnected,
  )
  if (!hasAnyContent) return null

  const activeContent = lastActiveRef.current

  return (
    <div
      className={cn(
        'flex flex-col gap-1.5',
        compact ? 'px-0.5' : 'max-w-[720px] mx-auto w-full',
      )}
    >
      {activeContent ? (
        <Collapsible open={isActive} animateOnMount>
          <div
            className={cn(
              chatStyles.liveRow,
              compact && 'px-0.5 py-0.5 text-[12px]',
            )}
            role="status"
            data-project-turn-status={activeContent.phase}
          >
            <StatusMark
              state={activeContent.phase === 'waking' ? 'thinking' : 'working'}
              size={14}
            />
            <StatusShimmer
              label={activeContent.label}
              active={isActive}
              truncate
            />
            {activeContent.elapsed ? (
              <span className="font-mono tabular-nums text-subtle flex-none">
                · {activeContent.elapsed}
              </span>
            ) : null}
          </div>
        </Collapsible>
      ) : null}

      {showHolding ? (
        <div
          className="flex items-center gap-2 px-1 py-0.5 text-[11.5px] text-subtle"
          role="status"
          data-project-turn-status="holding"
        >
          <StatusMark state="thought" size={11} />
          <span className="truncate">{t('projects.v3.status.holding')}</span>
        </div>
      ) : null}

      {showSilent ? (
        <div
          className="flex items-center justify-between gap-2 px-1 py-0.5 text-[11.5px] text-subtle"
          role="status"
          data-project-turn-status="silent"
        >
          <span className="inline-flex items-center gap-1.5 min-w-0">
            <span className="truncate">{t('projects.v3.status.silent')}</span>
            {turnStatus?.durationMs !== undefined &&
            turnStatus.durationMs >= 1_000 ? (
              <span className="font-mono tabular-nums flex-none">
                · {formatHerdrElapsed(turnStatus.durationMs, t)}
              </span>
            ) : null}
          </span>
          {onOpenSession ? (
            <button
              type="button"
              className="vela-tactile flex-none border-0 bg-transparent px-1.5 py-0.5 rounded-[5px] text-[11px] font-medium text-muted cursor-default hover:bg-fill-quiet hover:text-ink"
              data-project-turn-open-session="true"
              onClick={onOpenSession}
            >
              {t('projects.v3.messages.openSession')}
            </button>
          ) : null}
        </div>
      ) : null}

      {showCompletedDivider && turnStatus?.durationMs !== undefined ? (
        <div
          className="flex items-center gap-2.5 px-1 py-0.5 text-[11.5px] text-subtle select-none"
          data-project-turn-status="completed"
        >
          <span className="h-px flex-1 bg-hairline" aria-hidden="true" />
          <span className="tabular-nums">
            {formatWorkedDividerLabel(turnStatus.durationMs, locale)}
          </span>
          <span className="h-px flex-1 bg-hairline" aria-hidden="true" />
        </div>
      ) : null}

      {!disabled && disconnected && terminal ? (
        <HerdrDisconnectedBanner
          terminal={terminal}
          disconnected={disconnected}
          compact={compact}
          onOpenTerminal={onOpenTerminal ?? onOpenSession}
        />
      ) : null}

      {showUsageLimit && usageLimit ? (
        <HerdrUsageLimitBanner
          detail={usageLimit.detail}
          disabled={disabled || isActive}
          onSwitchAndContinue={() => {
            if (disabled) return
            if (onSwitchModel) onSwitchModel()
            else onOpenSession?.()
          }}
          onDismiss={() =>
            setDismissedUsageSig(
              `${terminal?.address ?? ''}:${usageLimit.signature}`,
            )
          }
        />
      ) : null}

      {showTurnError && turnStatus ? (
        <div
          role="alert"
          data-project-turn-status="error"
          data-project-turn-error="true"
          className="flex flex-wrap items-center justify-between gap-2 rounded-[12px] border border-accent/30 bg-accent-soft px-3 py-2 text-[length:var(--vela-text-xs)] text-accent-ink"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <AlertCircle
              size={14}
              className="mt-[2px] flex-none"
              aria-hidden="true"
            />
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="font-semibold leading-[1.3]">
                {t('projects.v3.status.errorTitle')}
              </span>
              <span
                className="line-clamp-2 break-words text-[11.5px] opacity-90"
                title={
                  turnStatus.error || t('projects.v3.status.errorFallback')
                }
              >
                {turnStatus.error || t('projects.v3.status.errorFallback')}
              </span>
            </div>
          </div>
          <div className="flex flex-none items-center gap-1.5">
            {onRetry &&
            turnStatus.reason !== STARTUP_BLOCKED_RECOVERING_REASON ? (
              <Button
                size="sm"
                variant="secondary"
                data-project-turn-retry="true"
                onClick={onRetry}
              >
                <RotateCcw size={11.5} aria-hidden="true" />
                <span>{t('projects.v3.status.retry')}</span>
              </Button>
            ) : null}
            {onOpenSession ? (
              <Button
                size="sm"
                variant="ghost"
                data-project-turn-open-session="true"
                onClick={onOpenSession}
              >
                <span>{t('projects.v3.messages.openSession')}</span>
              </Button>
            ) : null}
            <button
              type="button"
              className="grid size-6 flex-none place-items-center rounded-[var(--vela-radius-sm)] border-0 bg-transparent p-0 text-accent-ink/80 cursor-default hover:bg-paper/60 hover:text-accent-ink"
              aria-label={t('common.action.dismiss')}
              data-project-turn-error-dismiss="true"
              onClick={() => setDismissedTurnErrKey(turnErrorKey)}
            >
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        </div>
      ) : null}

      {showTermStatusError && termStatusError ? (
        <HerdrErrorBanner
          detail={termStatusError.detail}
          onOpenTerminal={onOpenTerminal ?? onOpenSession}
          onDismiss={() =>
            setDismissedTermErrSig(
              `${terminal?.address ?? ''}:${termStatusError.signature}`,
            )
          }
        />
      ) : null}

      {!disabled ? <HerdrSnoozeBanner snooze={snooze} /> : null}
    </div>
  )
}
