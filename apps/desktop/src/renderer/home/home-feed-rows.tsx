/**
 * Extracted `Needs you` and `Active & recent` row components for `Home`
 * (Projects v2 + Herdr Single-Core feed rows).
 */

import type { ReactNode } from 'react'
import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import {
  AgentIcon,
  agentDisplayName,
  stripAgentTitlePrefix,
} from '../components/agent-icon.tsx'
import {
  formatApprovalAge,
  formatFullTime,
  formatShortTime,
} from '../format.ts'
import {
  herdrDisplayTitle,
  herdrEngineTag,
  herdrTerminalTone,
} from '../herdr/herdr-sidebar-model.ts'
import { useI18n } from '../i18n.tsx'
import { herdrAgentStatusLabel } from './home-helpers.ts'
import { styles } from './home-styles.ts'

export function HomeAttentionRow({
  icon,
  title,
  badge,
  meta,
  timestampMs,
  actionLabel,
  dataAttr,
  onClick,
}: {
  icon: ReactNode
  title: string
  badge?: ReactNode
  meta: string
  timestampMs?: number
  actionLabel: string
  dataAttr?: Record<string, string>
  onClick: () => void
}) {
  const { locale } = useI18n()
  const stampIso = timestampMs ? new Date(timestampMs).toISOString() : ''
  const when = stampIso ? formatApprovalAge(stampIso, undefined, locale) : ''
  return (
    <li className={styles.groupItem}>
      <button
        type="button"
        className={styles.attention}
        {...dataAttr}
        onClick={onClick}
      >
        <span className={styles.agentBadge} aria-hidden="true">
          {icon}
        </span>
        <span className={styles.what}>
          {badge ? (
            <span className="flex items-center gap-1.5 min-w-0">
              <span className={styles.attentionTitle}>{title}</span>
              {badge}
            </span>
          ) : (
            <span className={styles.attentionTitle}>{title}</span>
          )}
          <span className={styles.attentionMeta}>{meta}</span>
        </span>
        {when ? (
          <time
            className={styles.time}
            dateTime={stampIso}
            title={formatFullTime(stampIso, locale)}
          >
            {when}
          </time>
        ) : null}
        <span className={styles.go}>{actionLabel}</span>
      </button>
    </li>
  )
}

export function HomeHerdrNeedsRow({
  terminal,
  herdrSnapshot,
  onOpenAgent,
}: {
  terminal: HerdrTerminal
  herdrSnapshot?: HerdrSnapshot
  onOpenAgent?: (address: string) => void
}) {
  const { t } = useI18n()
  const disconnected = herdrSnapshot?.disconnected?.[terminal.address]
  const isError = !disconnected && terminal.status?.state === 'error'
  const stampMs =
    disconnected?.detectedAtMs ?? terminal.status_ms ?? terminal.created_ms
  const displayTitle = herdrDisplayTitle(terminal, herdrSnapshot)
  const rawStatusTitle = terminal.status?.title?.trim() ?? ''
  const cleanStatusTitle = rawStatusTitle
    ? stripAgentTitlePrefix(rawStatusTitle)
    : ''
  const title =
    disconnected?.reason ||
    terminal.status?.msg ||
    cleanStatusTitle ||
    displayTitle
  const engineTag = disconnected?.agent || herdrEngineTag(terminal)
  const meta = [
    displayTitle,
    agentDisplayName(engineTag),
    terminal.machine ?? t('common.channel.local'),
    disconnected
      ? t('herdr.sidebar.disconnected')
      : isError
        ? t('common.status.error')
        : t('nav.home.needsInput'),
  ]
    .filter(Boolean)
    .join(' · ')
  const actionLabel = disconnected
    ? t('herdr.disconnected.reconnect')
    : isError
      ? t('nav.home.approvalActionInspect')
      : t('nav.home.approvalActionReview')
  return (
    <HomeAttentionRow
      icon={<AgentIcon engine={engineTag} size={15} />}
      title={title}
      meta={meta}
      timestampMs={stampMs}
      actionLabel={actionLabel}
      onClick={() => onOpenAgent?.(terminal.address)}
    />
  )
}

function toneDotClass(tone: 'waiting' | 'running' | 'unread' | 'idle'): string {
  const toneClass =
    tone === 'waiting'
      ? styles.dotWaiting
      : tone === 'running'
        ? styles.dotRunning
        : tone === 'unread'
          ? styles.dotUnread
          : styles.dotIdle
  return `${styles.dot} ${toneClass}`
}

export function HomeRecentRowItem({
  tone,
  icon,
  title,
  meta,
  when,
  dataRecentKey,
  onClick,
}: {
  tone: 'waiting' | 'running' | 'unread' | 'idle'
  icon?: ReactNode
  title: string
  meta: string
  when?: string
  dataRecentKey?: string
  onClick: () => void
}) {
  return (
    <li className={styles.groupItem}>
      <button
        type="button"
        className={styles.row}
        data-home-project-v2-recent={dataRecentKey}
        onClick={onClick}
      >
        <span className={toneDotClass(tone)} aria-hidden="true" />
        {icon}
        <span className={styles.rowBody}>
          <span className={styles.rowTitle}>{title}</span>
          <span className={styles.meta}>{meta}</span>
        </span>
        {when ? <span className={styles.time}>{when}</span> : null}
      </button>
    </li>
  )
}

export function HomeHerdrRecentRow({
  terminal,
  timestampMs,
  herdrSnapshot,
  onOpenAgent,
}: {
  terminal: HerdrTerminal
  timestampMs: number
  herdrSnapshot?: HerdrSnapshot
  onOpenAgent?: (address: string) => void
}) {
  const { locale, t } = useI18n()
  const stampIso = timestampMs ? new Date(timestampMs).toISOString() : ''
  const when = stampIso ? formatShortTime(stampIso, undefined, locale) : ''
  const engineTag = herdrEngineTag(terminal)
  const meta = [
    agentDisplayName(engineTag),
    terminal.machine ?? t('common.channel.local'),
    herdrAgentStatusLabel(terminal, t),
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <HomeRecentRowItem
      tone={herdrTerminalTone(terminal)}
      icon={<AgentIcon engine={engineTag} size={14} />}
      title={herdrDisplayTitle(terminal, herdrSnapshot)}
      meta={meta}
      when={when}
      onClick={() => onOpenAgent?.(terminal.address)}
    />
  )
}
