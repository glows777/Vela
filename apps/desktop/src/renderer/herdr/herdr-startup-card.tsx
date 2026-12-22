/**
 * Staged startup progress card (`<HerdrStartupCard />`), conversation-spine startup body,
 * and pre-address launching shell (`<HerdrLaunchingView />`) for newly launched Herdr agents.
 * Driven exclusively by real launch/readiness/transcript lifecycle transitions (`--vela-*` tokens only).
 */

import {
  AlertCircle,
  Check,
  PanelLeft,
  RotateCcw,
  Terminal as TerminalIcon,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrTerminal,
  HerdrTranscriptBinding,
} from '../../shared/herdr.ts'
import { createTranslator, type TranslateFn } from '../../shared/i18n/index.ts'
import { styles as messageStyles } from '../components/message-styles.ts'
import { getLocaleState, useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { chatStyles } from './herdr-chat-styles.ts'
import { formatHerdrCwd, formatHerdrElapsed } from './view-helpers.ts'

export const HERDR_STARTUP_STALL_MS = 8_000

type HerdrStartupStage =
  | 'opening'
  | 'starting'
  | 'sending'
  | 'waiting'
  | 'failed'

type HerdrStartupStepState = 'pending' | 'active' | 'done' | 'failed'

type HerdrStartupStep = {
  id: 'opening' | 'starting' | 'sending'
  label: string
  state: HerdrStartupStepState
}

export type HerdrStartupState = {
  stage: HerdrStartupStage
  headline: string
  progressPct: number
  steps: HerdrStartupStep[]
  canEscapeToTerminal: boolean
}

/** Formats elapsed startup duration (`0s`, `1s`, …, `1m 5s`). */
export function formatStartupElapsed(
  ms: number,
  t: TranslateFn = createTranslator(getLocaleState().locale),
): string {
  return formatHerdrElapsed(ms, t)
}

/**
 * Pure lifecycle reducer deriving the active `<HerdrStartupCard />` state from real
 * launch phase, live `HerdrTerminal` readiness, and bound transcript messages.
 * Returns `null` as soon as startup is complete (ready with no prompt, first assistant
 * message arrived, blocked approval, finished, or trust-prompt failure).
 */
export function deriveHerdrStartupState({
  phase,
  engineLabel,
  hasFirstMessage,
  terminal,
  bindingKind,
  transcriptMessages,
  t = createTranslator(getLocaleState().locale),
}: {
  phase: 'opening' | 'running' | 'failed'
  engineLabel: string
  hasFirstMessage: boolean
  terminal: HerdrTerminal | null
  bindingKind: HerdrTranscriptBinding['kind'] | null
  transcriptMessages: readonly Message[]
  t?: TranslateFn
}): HerdrStartupState | null {
  const openingLabel = t('herdr.startup.step.opening')
  const startingLabel = t('herdr.startup.step.starting', {
    engine: engineLabel,
  })
  const sendingLabel = t('herdr.startup.step.sending')
  const initialSteps = (
    openingState: 'active' | 'failed',
  ): HerdrStartupStep[] => [
    { id: 'opening', label: openingLabel, state: openingState },
    { id: 'starting', label: startingLabel, state: 'pending' },
    ...(hasFirstMessage
      ? [
          {
            id: 'sending' as const,
            label: sendingLabel,
            state: 'pending' as const,
          },
        ]
      : []),
  ]

  if (phase === 'failed') {
    return {
      stage: 'failed',
      headline: t('herdr.startup.headline.failed', { engine: engineLabel }),
      progressPct: 25,
      steps: initialSteps('failed'),
      canEscapeToTerminal: false,
    }
  }

  if (phase === 'opening' || !terminal) {
    return {
      stage: 'opening',
      headline: t('herdr.startup.headline.opening'),
      progressPct: 25,
      steps: initialSteps('active'),
      canEscapeToTerminal: false,
    }
  }

  if (
    terminal.state === 'finished' ||
    terminal.first_message?.sent === false ||
    bindingKind === 'unbound'
  ) {
    return null
  }

  const statusState = terminal.status?.state
  if (statusState === 'blocked' || statusState === 'error') {
    return null
  }

  const hasAssistantMessage = transcriptMessages.some(
    (msg) => msg.role === 'assistant',
  )
  const hasUserMessage = transcriptMessages.some((msg) => msg.role === 'user')
  const isBound = bindingKind === 'file' || bindingKind === 'vela-rpc'
  const isStatusReady =
    statusState === 'idle' ||
    statusState === 'done' ||
    statusState === 'ready' ||
    statusState === 'working'
  const isTerminalReady =
    isBound ||
    isStatusReady ||
    terminal.turn > 0 ||
    terminal.first_message?.sent === true

  if (!hasFirstMessage) {
    if (isTerminalReady || transcriptMessages.length > 0) return null
    return {
      stage: 'starting',
      headline: t('herdr.startup.headline.starting', { engine: engineLabel }),
      progressPct: 62,
      steps: [
        { id: 'opening', label: openingLabel, state: 'done' },
        { id: 'starting', label: startingLabel, state: 'active' },
      ],
      canEscapeToTerminal: true,
    }
  }

  if (hasAssistantMessage) return null

  if (!isTerminalReady) {
    return {
      stage: 'starting',
      headline: t('herdr.startup.headline.starting', { engine: engineLabel }),
      progressPct: 56,
      steps: [
        { id: 'opening', label: openingLabel, state: 'done' },
        { id: 'starting', label: startingLabel, state: 'active' },
        { id: 'sending', label: sendingLabel, state: 'pending' },
      ],
      canEscapeToTerminal: true,
    }
  }

  const messageDelivered =
    terminal.first_message?.sent === true ||
    hasUserMessage ||
    statusState === 'working' ||
    terminal.turn > 0

  if (!messageDelivered) {
    return {
      stage: 'sending',
      headline: t('herdr.startup.headline.sending'),
      progressPct: 82,
      steps: [
        { id: 'opening', label: openingLabel, state: 'done' },
        { id: 'starting', label: startingLabel, state: 'done' },
        { id: 'sending', label: sendingLabel, state: 'active' },
      ],
      canEscapeToTerminal: true,
    }
  }

  return {
    stage: 'waiting',
    headline: t('herdr.startup.headline.waiting', { engine: engineLabel }),
    progressPct: 92,
    steps: [
      { id: 'opening', label: openingLabel, state: 'done' },
      { id: 'starting', label: startingLabel, state: 'done' },
      { id: 'sending', label: sendingLabel, state: 'done' },
    ],
    canEscapeToTerminal: true,
  }
}

export type HerdrStartupCardProps = {
  state: HerdrStartupState
  startedAtMs: number
  error?: string | null
  stallThresholdMs?: number
  onRetry?: () => void
  onDismiss?: () => void
  onOpenTerminal?: () => void
}

const cardStyles = {
  body: 'flex-1 min-h-0 overflow-y-auto px-[max(24px,calc((100%-var(--vela-chat-max))/2))] py-6',
  stack: 'flex flex-col gap-4 w-full min-w-0',
  card: 'w-full max-w-[460px] min-w-0 rounded-paper border border-paper-edge bg-paper shadow-paper px-4 py-3.5 text-ink',
  header: 'flex items-center justify-between gap-2.5 min-w-0',
  headerLeft: 'flex items-center gap-2 min-w-0',
  iconBox:
    'grid flex-none place-items-center size-6 rounded-[var(--vela-radius-sm)] bg-fill-quiet text-muted',
  headline:
    'm-0 text-ink text-[length:var(--vela-text-sm)] font-semibold tracking-[-0.01em] truncate',
  elapsed: 'flex-none font-mono text-[11px] tabular-nums text-subtle',
  track:
    'h-[2px] w-full overflow-hidden rounded-[var(--vela-radius-pill)] bg-progress-track mt-2.5',
  fill: 'h-full rounded-[var(--vela-radius-pill)] bg-teal transition-[width] duration-base ease-calm motion-reduce:transition-none',
  fillFailed: 'bg-accent',
  list: 'flex flex-col gap-1.5 mt-3 mb-0 p-0 list-none',
  step: 'flex items-center gap-2 text-[length:var(--vela-text-xs)] leading-[1.4]',
  stepIcon: 'grid flex-none place-items-center size-3.5',
  activeDot:
    'size-[6px] rounded-[var(--vela-radius-round)] bg-live-dot animate-[vela-live-pulse_var(--vela-duration-pulse)_var(--vela-ease-in-out)_infinite] motion-reduce:animate-none',
  pendingDot: 'size-[5px] rounded-[var(--vela-radius-round)] bg-line',
  stepDone: 'text-muted',
  stepActive: 'text-ink font-medium',
  stepPending: 'text-subtle',
  stepFailed: 'text-accent-ink font-medium',
  errorBox:
    'mt-3 px-2.5 py-2 rounded-[var(--vela-radius-md)] bg-accent-soft text-accent-ink text-[length:var(--vela-text-xs)] leading-[1.45] break-words',
  actions: 'flex flex-wrap items-center gap-2 mt-3',
  escapeRow:
    'flex flex-wrap items-center justify-between gap-2 mt-3 pt-2.5 border-t border-t-hairline',
  escapeHint: 'text-[11px] text-subtle',
  escapeBtn:
    'inline-flex items-center gap-1.5 h-[26px] px-2.5 rounded-[var(--vela-radius-md)] border border-hairline bg-canvas text-ink text-[11.5px] font-medium hover:bg-menu-hover [transition:background-color_120ms_var(--vela-ease-standard)]',
} as const

export function HerdrStartupCard({
  state,
  startedAtMs,
  error,
  stallThresholdMs = HERDR_STARTUP_STALL_MS,
  onRetry,
  onDismiss,
  onOpenTerminal,
}: HerdrStartupCardProps) {
  const { t } = useI18n()
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    setNowMs(Math.max(startedAtMs, Date.now()))
    if (state.stage === 'failed') return
    const timer = setInterval(() => {
      setNowMs(Math.max(startedAtMs, Date.now()))
    }, 1000)
    return () => clearInterval(timer)
  }, [startedAtMs, state.stage])

  const elapsedMs = Math.max(0, nowMs - startedAtMs)
  const elapsedLabel = formatStartupElapsed(elapsedMs, t)
  const showEscapeHatch =
    state.canEscapeToTerminal &&
    Boolean(onOpenTerminal) &&
    elapsedMs >= stallThresholdMs

  return (
    <section
      className={cardStyles.card}
      aria-label={t('herdr.startup.cardAria')}
      data-herdr-startup-card={state.stage}
    >
      <div className={cardStyles.header}>
        <div className={cardStyles.headerLeft}>
          <span className={cardStyles.iconBox} aria-hidden="true">
            <TerminalIcon size={13} />
          </span>
          <p className={cardStyles.headline}>{state.headline}</p>
        </div>
        <time
          className={cardStyles.elapsed}
          data-startup-elapsed=""
          title={t('herdr.startup.elapsedTitle', { elapsed: elapsedLabel })}
        >
          {elapsedLabel}
        </time>
      </div>

      <div
        className={cardStyles.track}
        role="progressbar"
        aria-label={state.headline}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={state.progressPct}
      >
        <div
          className={cn(
            cardStyles.fill,
            state.stage === 'failed' && cardStyles.fillFailed,
          )}
          style={{ width: `${state.progressPct}%` }}
        />
      </div>

      <ol className={cardStyles.list}>
        {state.steps.map((step) => (
          <li
            key={step.id}
            className={cardStyles.step}
            data-step-id={step.id}
            data-step-state={step.state}
          >
            <span className={cardStyles.stepIcon} aria-hidden="true">
              {step.state === 'done' ? (
                <Check size={12} className="text-subtle" />
              ) : step.state === 'active' ? (
                <span className={cardStyles.activeDot} />
              ) : step.state === 'failed' ? (
                <AlertCircle size={12} className="text-accent-ink" />
              ) : (
                <span className={cardStyles.pendingDot} />
              )}
            </span>
            <span
              className={
                step.state === 'done'
                  ? cardStyles.stepDone
                  : step.state === 'active'
                    ? cardStyles.stepActive
                    : step.state === 'failed'
                      ? cardStyles.stepFailed
                      : cardStyles.stepPending
              }
            >
              {step.label}
            </span>
          </li>
        ))}
      </ol>

      {state.stage === 'failed' ? (
        <>
          {error ? (
            <div className={cardStyles.errorBox} role="alert">
              {error}
            </div>
          ) : null}
          <div className={cardStyles.actions}>
            {onRetry ? (
              <Button
                type="button"
                variant="primary"
                size="sm"
                onClick={onRetry}
              >
                <RotateCcw size={12} aria-hidden="true" />
                <span>{t('common.action.retry')}</span>
              </Button>
            ) : null}
            {onDismiss ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={onDismiss}
              >
                {t('herdr.startup.dismiss')}
              </Button>
            ) : null}
          </div>
        </>
      ) : null}

      {showEscapeHatch && onOpenTerminal ? (
        <div className={cardStyles.escapeRow}>
          <span className={cardStyles.escapeHint}>
            {t('herdr.startup.escapeHint')}
          </span>
          <button
            type="button"
            className={cardStyles.escapeBtn}
            onClick={onOpenTerminal}
          >
            <TerminalIcon size={12} aria-hidden="true" />
            <span>{t('herdr.startup.openTerminal')}</span>
          </button>
        </div>
      ) : null}
    </section>
  )
}

/** Conversation-spine startup body showing optional right-aligned initial prompt bubble + `<HerdrStartupCard />`. */
export function HerdrStartupBody({
  firstMessage,
  state,
  startedAtMs,
  error,
  stallThresholdMs,
  onRetry,
  onDismiss,
  onOpenTerminal,
}: {
  firstMessage?: string
  state: HerdrStartupState
  startedAtMs: number
  error?: string | null
  stallThresholdMs?: number
  onRetry?: () => void
  onDismiss?: () => void
  onOpenTerminal?: () => void
}) {
  const trimmedPrompt = firstMessage?.trim()
  return (
    <div className={cardStyles.body}>
      <div className={cardStyles.stack}>
        {trimmedPrompt ? (
          <div className={messageStyles.user} data-startup-prompt="true">
            <p className={messageStyles.bubble}>{trimmedPrompt}</p>
          </div>
        ) : null}
        <HerdrStartupCard
          state={state}
          startedAtMs={startedAtMs}
          error={error}
          stallThresholdMs={stallThresholdMs}
          onRetry={onRetry}
          onDismiss={onDismiss}
          onOpenTerminal={onOpenTerminal}
        />
      </div>
    </div>
  )
}

/** Pre-address conversation view shown immediately on Frame 0 after submitting `NewAgentDialog`. */
export function HerdrLaunchingView({
  title,
  cwd,
  machine,
  firstMessage,
  state,
  startedAtMs,
  error,
  sidebarCollapsed = false,
  isMac = false,
  onToggleSidebar,
  onRetry,
  onDismiss,
}: {
  title: string
  cwd: string
  machine: string | null
  firstMessage?: string
  state: HerdrStartupState
  startedAtMs: number
  error?: string | null
  sidebarCollapsed?: boolean
  isMac?: boolean
  onToggleSidebar?: () => void
  onRetry: () => void
  onDismiss: () => void
}) {
  const { t } = useI18n()
  const subtitle = formatHerdrCwd(cwd)
  return (
    <div className={chatStyles.shell} data-herdr-launching="true">
      <main className={chatStyles.main} aria-label={title}>
        <header
          className={chatStyles.topbar}
          data-sidebar-collapsed={sidebarCollapsed ? 'true' : undefined}
          data-mac={isMac ? 'true' : undefined}
        >
          <div className={chatStyles.topbarLeft}>
            {sidebarCollapsed && onToggleSidebar ? (
              <button
                type="button"
                className={chatStyles.sidebarToggle}
                aria-label={t('herdr.startup.showSidebar')}
                title={t('herdr.startup.showSidebarTitle', {
                  shortcut: isMac ? '⌘\\' : 'Ctrl+\\',
                })}
                onClick={onToggleSidebar}
              >
                <PanelLeft size={15} aria-hidden="true" />
              </button>
            ) : null}
            <div className={chatStyles.titleGroup}>
              <div className={chatStyles.titleRow}>
                <h1 className={chatStyles.title}>{title}</h1>
                {machine !== null ? (
                  <span
                    className={chatStyles.machinePill}
                    title={t('herdr.startup.remoteMachineTitle', { machine })}
                  >
                    {machine}
                  </span>
                ) : null}
              </div>
              {subtitle ? (
                <p className={chatStyles.subtitle} title={cwd}>
                  {subtitle}
                </p>
              ) : null}
            </div>
          </div>
        </header>

        <div className={chatStyles.body}>
          <HerdrStartupBody
            firstMessage={firstMessage}
            state={state}
            startedAtMs={startedAtMs}
            error={error}
            onRetry={onRetry}
            onDismiss={onDismiss}
          />
        </div>
      </main>
    </div>
  )
}
