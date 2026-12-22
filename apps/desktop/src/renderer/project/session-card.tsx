import { ArrowRight } from 'lucide-react'
import type { Session } from '../../shared/bridge.ts'
import type { I18nFormatters, TranslateFn } from '../../shared/i18n/index.ts'
import { StateMark } from '../components/state-mark.tsx'
import { displayState } from '../format.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { styles } from './session-card-styles.ts'

function localizedStateLabel(
  state: ReturnType<typeof displayState>,
  t: TranslateFn,
): string {
  switch (state) {
    case 'running':
    case 'queued':
      return t('common.status.working')
    case 'unstarted':
      return t('common.status.notStarted')
    case 'waiting':
      return t('common.status.needsYou')
    case 'stopped':
      return t('common.status.stopped')
    default:
      return t('common.status.done')
  }
}

function formatCardTimestamp(iso: string, fmt: I18nFormatters): string {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ''
  const date = new Date(ts)
  const now = new Date()
  if (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  ) {
    return fmt.dateTime(ts, {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
  }
  return fmt.shortDate(ts)
}

/**
 * A session's place in the project conversation. Local anchors it on the session's
 * recorded title message; in a Lark group the topic's root message takes its place.
 */
export function SessionCard({
  session,
  kind = 'topic',
  active = false,
  onOpen,
}: {
  session: Session
  kind?: 'topic' | 'thread'
  active?: boolean
  onOpen: () => void
}) {
  const { t, fmt } = useI18n()
  const state = displayState(session)
  const stateLabel = localizedStateLabel(state, t)
  const waiting = session.state === 'waiting' && session.waitingReason
  const when = formatCardTimestamp(session.updatedAt, fmt)
  const fallbackTitle =
    kind === 'thread'
      ? t('projects.sessionCard.fallbackThread')
      : t('projects.sessionCard.fallbackSession')
  const noun =
    kind === 'thread'
      ? t('projects.sessionCard.nounThread')
      : t('projects.sessionCard.nounSession')
  const actionLabel = active
    ? kind === 'thread'
      ? t('projects.sessionCard.actionViewingThread')
      : t('projects.sessionCard.actionViewingTopic')
    : kind === 'thread'
      ? waiting
        ? t('projects.sessionCard.actionAnswerThread')
        : t('projects.sessionCard.actionOpenThread')
      : waiting
        ? t('projects.sessionCard.actionAnswerTopic')
        : t('projects.sessionCard.actionOpenTopic')
  const name = [
    noun,
    session.task,
    stateLabel,
    waiting ? session.waitingReason : undefined,
  ]
    .filter(Boolean)
    .join(', ')
  return (
    <button
      type="button"
      className={cn(styles.card, active && styles.active)}
      aria-current={active ? 'true' : undefined}
      aria-label={name}
      onClick={onOpen}
    >
      <span className={styles.head}>
        <StateMark state={state} quiet={state === 'waiting'} />
        <span className={styles.title}>{session.task || fallbackTitle}</span>
        <span className={styles.pill} data-state={state}>
          {stateLabel}
        </span>
      </span>
      {waiting ? (
        <span className={styles.question}>{session.waitingReason}</span>
      ) : null}
      <span className={styles.foot}>
        <span className={styles.action}>
          {actionLabel}
          <ArrowRight size={13} aria-hidden="true" />
        </span>
        {when ? <span className={styles.time}>{when}</span> : null}
      </span>
    </button>
  )
}
