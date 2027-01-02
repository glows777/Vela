/**
 * Shared primitives, 5-engine chip visual state machine, motion feedback,
 * floating toast, and formatters for `Settings › Integrations`.
 */

import { AlertCircle, Check, ChevronRight, RefreshCw } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import type { ReactNode } from 'react'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import type {
  IntegrationsSnapshot,
  IntegrationsUpdateItemResult,
  IntelligentUiEngineId,
} from '../../shared/integrations.ts'
import type {
  OpenArtifactsInstallableAgentId,
  OpenArtifactsStatus,
} from '../../shared/open-artifacts.ts'
import { AgentIcon, type AgentIconEngine } from '../components/agent-icon.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { velaMotion } from '../ui/motion.ts'
import { hubStyles } from './settings-integrations-styles.ts'
import { styles } from './settings-page-styles.ts'

export const INTEGRATIONS_ENGINE_ORDER: readonly IntelligentUiEngineId[] = [
  'claude',
  'codex',
  'agy',
  'pi',
  'vela',
]

export const INTEGRATIONS_OA_ORDER: readonly OpenArtifactsInstallableAgentId[] =
  ['claude-code', 'codex', 'antigravity', 'pi', 'vela']

export const ENGINE_SHORT_LABELS: Readonly<
  Record<IntelligentUiEngineId, string>
> = {
  claude: 'Claude',
  codex: 'Codex',
  agy: 'Agy',
  pi: 'pi',
  vela: 'Vela',
}

export function orderById<T extends { id: string }>(
  items: readonly T[],
  order: readonly string[],
): T[] {
  const byId = new Map(items.map((item) => [item.id, item]))
  const ordered: T[] = []
  for (const id of order) {
    const found = byId.get(id)
    if (found) {
      ordered.push(found)
      byId.delete(id)
    }
  }
  for (const rest of byId.values()) ordered.push(rest)
  return ordered
}

export function DisclosureChevron({ open }: { open: boolean }) {
  return (
    <span
      className={styles.disclosureChevron}
      data-open={open ? 'true' : 'false'}
      aria-hidden="true"
    >
      <ChevronRight size={14} />
    </span>
  )
}

export function IntegrationsMissingBar({
  text,
  actionLabel,
  loading,
  disabled,
  onAction,
  barAttr,
  buttonAttr,
}: {
  text: string
  actionLabel: string
  loading: boolean
  disabled: boolean
  onAction: () => void
  barAttr: Record<string, string>
  buttonAttr: Record<string, string>
}) {
  return (
    <div {...barAttr} className={hubStyles.subRow}>
      <span className={styles.cardSub}>{text}</span>
      <Button
        variant="secondary"
        size="sm"
        loading={loading}
        disabled={disabled}
        onClick={onAction}
        {...buttonAttr}
      >
        {actionLabel}
      </Button>
    </div>
  )
}

export function IntegrationsDisclosureLead({
  open,
  onToggle,
  title,
  subtitle,
}: {
  open: boolean
  onToggle: () => void
  title: ReactNode
  subtitle: ReactNode
}) {
  return (
    <button
      type="button"
      className="flex flex-1 flex-col gap-[2px] min-w-0 border-0 bg-transparent p-0 text-left cursor-default"
      aria-expanded={open}
      onClick={onToggle}
    >
      <div className={styles.cardTitle}>{title}</div>
      <span className={styles.cardSub}>{subtitle}</span>
    </button>
  )
}

export function IntegrationsChipControls({
  ariaLabel,
  expandAriaLabel,
  open,
  onToggleOpen,
  children,
}: {
  ariaLabel: string
  expandAriaLabel: string
  open: boolean
  onToggleOpen: () => void
  children: ReactNode
}) {
  return (
    <div className={styles.rowActions}>
      <fieldset
        className={cn(hubStyles.chipStrip, 'm-0 p-0 border-0')}
        aria-label={ariaLabel}
      >
        {children}
      </fieldset>
      <button
        type="button"
        className={hubStyles.disclosureIconBtn}
        aria-expanded={open}
        aria-label={expandAriaLabel}
        onClick={onToggleOpen}
      >
        <DisclosureChevron open={open} />
      </button>
    </div>
  )
}

export function oaAgentToIconEngine(
  id: OpenArtifactsInstallableAgentId,
): AgentIconEngine {
  if (id === 'claude-code') return 'claude'
  if (id === 'antigravity') return 'agy'
  return id
}

export type EngineChipState =
  | 'active'
  | 'native'
  | 'off'
  | 'drifted'
  | 'uninstalled'

export function EngineChip({
  engine,
  state,
  title,
  disabled = false,
  pressed,
  dataAttr,
  onClick,
}: {
  engine: AgentIconEngine
  state: EngineChipState
  title: string
  disabled?: boolean
  pressed?: boolean
  dataAttr?: Record<string, string>
  onClick?: (trigger: HTMLButtonElement) => void
}) {
  const isDisabled =
    disabled || state === 'native' || state === 'uninstalled' || !onClick
  const stateClass =
    state === 'active'
      ? hubStyles.chipActive
      : state === 'native'
        ? hubStyles.chipNative
        : state === 'drifted'
          ? hubStyles.chipDrifted
          : state === 'uninstalled'
            ? hubStyles.chipUninstalled
            : hubStyles.chipOff

  return (
    <button
      type="button"
      className={cn(hubStyles.chipBase, stateClass)}
      data-engine-chip-state={state}
      title={title}
      aria-label={title}
      aria-pressed={
        state === 'native' || state === 'uninstalled' ? undefined : pressed
      }
      disabled={isDisabled}
      onClick={(event) => {
        event.stopPropagation()
        if (!isDisabled) onClick?.(event.currentTarget)
      }}
      {...dataAttr}
    >
      <AgentIcon engine={engine} size={14} />
      {state === 'native' ? (
        <span className={hubStyles.nativeDot} aria-hidden="true" />
      ) : state === 'drifted' ? (
        <span className={hubStyles.driftedDot} aria-hidden="true" />
      ) : null}
    </button>
  )
}

export function StatusDotText({
  live,
  children,
  className,
}: {
  live: boolean
  children: ReactNode
  className?: string
}) {
  return (
    <span className={cn(styles.statusInline, live && 'text-ink', className)}>
      <span
        className={cn(
          styles.statusDot,
          live ? 'bg-live-dot' : 'bg-border-strong',
        )}
        aria-hidden="true"
      />
      <span>{children}</span>
    </span>
  )
}

export type IntegrationBadgeTone = 'positive' | 'attention' | 'neutral'

export function integrationBadgeClass(tone: IntegrationBadgeTone): string {
  if (tone === 'positive') return cn(styles.badge, styles.badgeDefault)
  if (tone === 'attention') {
    return cn(styles.badge, 'bg-accent-soft text-accent-ink')
  }
  return styles.badge
}

/** Busy spinner (`vela-busy-spin`) that transitions into a self-drawing 180ms green checkmark. */
export function ActionFeedbackIcon({
  busy,
  done,
  idleIcon,
  size = 13,
}: {
  busy: boolean
  done: boolean
  idleIcon?: ReactNode
  size?: number
}) {
  const reduced = useReducedMotion() ?? false
  if (busy) {
    return (
      <span
        className="inline-flex flex-none animate-[vela-busy-spin_0.64s_linear_infinite] motion-reduce:[animation-duration:0.01ms] motion-reduce:[animation-iteration-count:1]"
        aria-hidden="true"
      >
        <RefreshCw size={size} />
      </span>
    )
  }
  if (done) {
    const ease: [number, number, number, number] = [...velaMotion.ease.calm]
    return (
      <motion.svg
        key="action-done"
        viewBox="0 0 24 24"
        width={size}
        height={size}
        fill="none"
        stroke="currentColor"
        strokeWidth={2.2}
        strokeLinecap="round"
        strokeLinejoin="round"
        className="flex-none text-live-dot"
        aria-hidden="true"
      >
        <motion.path
          d="M4.5 12.75l4.5 4.5 10.5-10.5"
          initial={{ pathLength: reduced ? 1 : 0 }}
          animate={{ pathLength: 1 }}
          transition={reduced ? velaMotion.instant : { duration: 0.18, ease }}
        />
      </motion.svg>
    )
  }
  return idleIcon ? (
    <span className="inline-flex flex-none" aria-hidden="true">
      {idleIcon}
    </span>
  ) : null
}

export type IntegrationsToast = {
  id: number
  kind: 'notice' | 'error'
  text: string
}

/** Zero-layout-shift bottom-right floating status toast (`220ms` spring enter / `125ms` exit). */
export function FloatingStatusToast({
  toast,
}: {
  toast: IntegrationsToast | null
}) {
  const reduced = useReducedMotion() ?? false
  return (
    <div className={hubStyles.toastHost} aria-live="polite">
      <AnimatePresence mode="wait">
        {toast ? (
          <motion.div
            key={toast.id}
            data-integrations-toast={toast.kind}
            role={toast.kind === 'error' ? 'alert' : 'status'}
            className={
              toast.kind === 'error'
                ? hubStyles.toastErrorPill
                : hubStyles.toastPill
            }
            initial={reduced ? false : { opacity: 0, y: 8, scale: 0.965 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={
              reduced
                ? { opacity: 0, transition: velaMotion.instant }
                : {
                    opacity: 0,
                    y: 4,
                    scale: 0.985,
                    transition: {
                      duration: 0.125,
                      ease: [...velaMotion.ease.standard],
                    },
                  }
            }
            transition={
              reduced
                ? velaMotion.instant
                : {
                    duration: 0.22,
                    ease: [...velaMotion.ease.calm],
                  }
            }
          >
            {toast.kind === 'error' ? (
              <AlertCircle
                size={14}
                className="flex-none text-accent-ink"
                aria-hidden="true"
              />
            ) : (
              <Check
                size={14}
                className="flex-none text-live-dot"
                aria-hidden="true"
              />
            )}
            <span>{toast.text}</span>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </div>
  )
}

/** Resolves an `updateAll` / batch result entry to a localized human label without leaking raw IDs. */
export function formatUpdateItemLabel(
  entry: IntegrationsUpdateItemResult,
  snapshot: IntegrationsSnapshot,
  t: TranslateFn,
): string {
  const sep = entry.id.indexOf(':')
  const suffix = sep >= 0 ? entry.id.slice(sep + 1) : entry.id
  if (entry.category === 'intelligent-ui') {
    if (suffix === 'shared') {
      return t('settings.integrations.skill.sharedTitle')
    }
    return (
      snapshot.intelligentUi.engines.find((item) => item.id === suffix)
        ?.title ?? suffix
    )
  }
  if (entry.category === 'hooks') {
    if (entry.id.startsWith('safety-guard:')) {
      const engineTitle =
        snapshot.safetyGuards?.engines.find((item) => item.id === suffix)
          ?.title ?? suffix
      return t('settings.integrations.safetyGuards.updateLabel', {
        engine: engineTitle,
      })
    }
    if (suffix === 'agy') {
      return t('settings.integrations.hooks.agyTitle', { agy: 'agy' })
    }
    if (suffix === 'claude') {
      return t('settings.integrations.hooks.claudeExternalTitle')
    }
    if (suffix === 'codex') {
      return t('settings.integrations.hooks.codexExternalTitle')
    }
    return suffix
  }
  return (
    snapshot.openArtifacts.agents.find((item) => item.id === suffix)?.title ??
    suffix
  )
}

export function describeArtifactsService(
  status: OpenArtifactsStatus,
  t: TranslateFn,
): {
  label: string
  detail: string
  connected: boolean
} {
  if (status.state === 'connected') {
    if (status.error) {
      return {
        label: status.version
          ? t('settings.artifacts.statusSyncIssueVersion', {
              version: status.version,
            })
          : t('settings.artifacts.statusSyncIssue'),
        detail: status.error,
        connected: false,
      }
    }
    return {
      label: status.version
        ? t('settings.artifacts.statusConnectedVersion', {
            version: status.version,
          })
        : t('settings.artifacts.statusConnected'),
      detail: t('settings.artifacts.statusConnectedDetail'),
      connected: true,
    }
  }
  if (status.state === 'disabled') {
    return {
      label: t('settings.artifacts.statusDisabled'),
      detail: t('settings.artifacts.statusDisabledDetail'),
      connected: false,
    }
  }
  if (status.state === 'error') {
    return {
      label: t('settings.artifacts.statusError'),
      detail: status.error || t('settings.artifacts.statusErrorDetail'),
      connected: false,
    }
  }
  if (status.canStart === false) {
    return {
      label: t('settings.artifacts.statusNotInstalled'),
      detail: t('settings.artifacts.statusNotInstalledDetail'),
      connected: false,
    }
  }
  return {
    label: t('settings.artifacts.statusNotRunning'),
    detail: t('settings.artifacts.statusNotRunningDetail'),
    connected: false,
  }
}
