import { ArrowRight } from 'lucide-react'
import type { Session } from '../../shared/bridge.ts'
import { StateMark } from '../components/state-mark.tsx'
import { displayState, formatShortTime, stateWord } from '../format.ts'
import styles from './session-card.module.css'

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
  const state = displayState(session)
  const waiting = session.state === 'waiting' && session.waitingReason
  const when = formatShortTime(session.updatedAt)
  const fallbackTitle = kind === 'thread' ? 'New thread' : 'New session'
  const noun = kind === 'thread' ? 'Thread' : 'Session'
  const actionLabel = active
    ? kind === 'thread'
      ? 'Viewing in thread'
      : 'Viewing in topic'
    : kind === 'thread'
      ? waiting
        ? 'Answer in thread'
        : 'Open thread'
      : waiting
        ? 'Answer in the topic'
        : 'Open topic'
  const name = [
    noun,
    session.task,
    stateWord[state],
    waiting ? session.waitingReason : undefined,
  ]
    .filter(Boolean)
    .join(', ')
  return (
    <button
      type="button"
      className={[styles.card, active ? styles.active : '']
        .filter(Boolean)
        .join(' ')}
      aria-current={active ? 'true' : undefined}
      aria-label={name}
      onClick={onOpen}
    >
      <span className={styles.head}>
        <StateMark state={state} quiet={state === 'waiting'} />
        <span className={styles.title}>{session.task || fallbackTitle}</span>
        <span className={styles.pill} data-state={state}>
          {stateWord[state]}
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
