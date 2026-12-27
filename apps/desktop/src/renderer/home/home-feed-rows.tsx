/**
 * Extracted `Needs you` and `Active & recent` row components for `Home`
 * (keeps `home.tsx` comfortably below 800 lines while integrating Projects v2).
 */

import type { ReactNode } from 'react'
import velaFaceUrl from '../../assets/vela-icon-180.png'
import type { Session } from '../../shared/bridge.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import {
  AgentIcon,
  agentDisplayName,
  stripAgentTitlePrefix,
} from '../components/agent-icon.tsx'
import {
  displayState,
  formatApprovalAge,
  formatFullTime,
  formatShortTime,
  formatStateWord,
  projectName,
  projectOf,
  projectTag,
  sessionProjectId,
} from '../format.ts'
import {
  herdrDisplayTitle,
  herdrEngineTag,
  herdrTerminalTone,
} from '../herdr/herdr-sidebar-model.ts'
import { useI18n } from '../i18n.tsx'
import type { Snapshot } from '../store.ts'
import { herdrAgentStatusLabel } from './home-helpers.ts'
import { styles } from './home-styles.ts'

type LegacySessionRowProps = {
  snapshot: Snapshot
  session: Session
  onOpenSession: (projectId: string | null, sessionId: string) => void
}

export function HomeLegacyNeedsRow({
  snapshot,
  session,
  onOpenSession,
}: LegacySessionRowProps) {
  const { locale, t } = useI18n()
  const owner = projectOf(snapshot, session)
  const approvalTime = session.pendingApproval?.createdAt ?? session.updatedAt
  const when = formatApprovalAge(approvalTime, undefined, locale)
  return (
    <li className={styles.groupItem}>
      <button
        type="button"
        className={styles.attention}
        onClick={() =>
          onOpenSession(sessionProjectId(session), session.sessionId)
        }
      >
        <img
          className={styles.face}
          src={velaFaceUrl}
          alt=""
          draggable={false}
        />
        <span className={styles.what}>
          <span className={styles.attentionTitle}>
            {session.pendingApproval?.question ||
              session.pendingApproval?.summary ||
              session.waitingReason ||
              t('nav.home.needsYouDefault')}
          </span>
          <span className={styles.attentionMeta}>
            {[
              session.isHub
                ? t('common.session.main')
                : session.task || t('common.session.new'),
              owner
                ? `${projectName(owner, locale)} · ${projectTag(owner, locale)}`
                : undefined,
              session.pendingApproval?.kind === 'tool_approval'
                ? session.pendingApproval.replyMode === 'choice'
                  ? t('nav.home.approvalKindTool')
                  : t('nav.home.approvalForTool', {
                      tool: session.pendingApproval.toolName,
                    })
                : session.pendingApproval?.kind === 'question'
                  ? t('nav.home.approvalKindQuestion')
                  : t('common.status.needsYou'),
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
        </span>
        {when ? (
          <time
            className={styles.time}
            dateTime={approvalTime}
            title={formatFullTime(approvalTime, locale)}
          >
            {when}
          </time>
        ) : null}
        <span className={styles.go}>
          {session.pendingApproval?.kind === 'question'
            ? t('nav.home.approvalActionAnswer')
            : t('nav.home.approvalActionReview')}
        </span>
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
  const { locale, t } = useI18n()
  const isError = terminal.status?.state === 'error'
  const stampMs = terminal.status_ms ?? terminal.created_ms
  const stampIso = stampMs ? new Date(stampMs).toISOString() : ''
  const when = stampIso ? formatApprovalAge(stampIso, undefined, locale) : ''
  const displayTitle = herdrDisplayTitle(terminal, herdrSnapshot)
  const rawStatusTitle = terminal.status?.title?.trim() ?? ''
  const cleanStatusTitle = rawStatusTitle
    ? stripAgentTitlePrefix(rawStatusTitle)
    : ''
  const title = terminal.status?.msg || cleanStatusTitle || displayTitle
  const engineTag = herdrEngineTag(terminal)
  const meta = [
    displayTitle,
    agentDisplayName(engineTag),
    terminal.machine ?? t('common.channel.local'),
    isError ? t('common.status.error') : t('nav.home.needsInput'),
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <li className={styles.groupItem}>
      <button
        type="button"
        className={styles.attention}
        onClick={() => onOpenAgent?.(terminal.address)}
      >
        <span className={styles.agentBadge} aria-hidden="true">
          <AgentIcon engine={engineTag} size={15} />
        </span>
        <span className={styles.what}>
          <span className={styles.attentionTitle}>{title}</span>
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
        <span className={styles.go}>
          {isError
            ? t('nav.home.approvalActionInspect')
            : t('nav.home.approvalActionReview')}
        </span>
      </button>
    </li>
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

export function HomeLegacyRecentRow({
  snapshot,
  session,
  onOpenSession,
}: LegacySessionRowProps) {
  const { locale, t } = useI18n()
  const owner = projectOf(snapshot, session)
  const dotTone =
    session.state === 'waiting'
      ? 'waiting'
      : session.state === 'running' || session.state === 'queued'
        ? 'running'
        : 'idle'
  const ownerLabel = owner
    ? `${projectName(owner, locale)} · ${projectTag(owner, locale)}`
    : undefined
  const subtitle = [ownerLabel, formatStateWord(displayState(session), locale)]
    .filter(Boolean)
    .join(' · ')
  return (
    <HomeRecentRowItem
      tone={dotTone}
      title={
        session.isHub
          ? t('common.session.main')
          : session.task || t('common.session.new')
      }
      meta={subtitle}
      when={formatShortTime(session.updatedAt, undefined, locale)}
      onClick={() =>
        onOpenSession(sessionProjectId(session), session.sessionId)
      }
    />
  )
}
