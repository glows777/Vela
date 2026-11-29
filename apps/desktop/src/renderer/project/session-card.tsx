import { ArrowRight } from 'lucide-react'
import type { Session } from '../../shared/bridge.ts'
import { StateMark } from '../components/state-mark.tsx'
import { formatShortTime, stateWord } from '../format.ts'
import styles from './session-card.module.css'

/**
 * A session's place in the project conversation. Local anchors it on the session's
 * recorded title message; in a Lark group the topic's root message takes its place.
 */
export function SessionCard({
  session,
  onOpen,
}: {
  session: Session
  onOpen: () => void
}) {
  const waiting = session.state === 'waiting' && session.waitingReason
  const when = formatShortTime(session.updatedAt)
  const name = [
    'Session',
    session.task,
    stateWord[session.state],
    waiting ? session.waitingReason : undefined,
  ]
    .filter(Boolean)
    .join(', ')
  return (
    <button
      type="button"
      className={[styles.card, waiting ? styles.waiting : ''].join(' ')}
      aria-label={name}
      onClick={onOpen}
    >
      <span className={styles.head}>
        <StateMark state={session.state} />
        <span className={styles.title}>{session.task || 'New session'}</span>
        <span className={styles.pill} data-state={session.state}>
          {stateWord[session.state]}
        </span>
      </span>
      {waiting ? (
        <span className={styles.question}>{session.waitingReason}</span>
      ) : null}
      <span className={styles.foot}>
        <span className={styles.action}>
          {waiting ? 'Answer in the topic' : 'Open topic'}
          <ArrowRight size={13} aria-hidden="true" />
        </span>
        {when ? <span className={styles.time}>{when}</span> : null}
      </span>
    </button>
  )
}
