import { ChevronRight, MessageSquareDashed, Plus, X } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { useId } from 'react'
import type { Session } from '../../shared/bridge.ts'
import { StateMark } from '../components/state-mark.tsx'
import { formatShortTime, groupSessions, stateWord } from '../format.ts'
import { Button } from '../ui/button.tsx'
import { velaMotion } from '../ui/motion.ts'
import styles from './session-panel.module.css'

const groupHeading = (label: string) =>
  `group-${label.toLowerCase().replaceAll(' ', '-')}`

const groupTone = (label: string) => {
  if (label === 'Needs you') return styles.labelWaiting
  if (label === 'Working') return styles.labelWorking
  return styles.labelDone
}

/** Full-height docked right Sessions panel for Local projects, Quick chat, and Lark topics. */
export function SessionPanel({
  sessions,
  open,
  activeSessionId,
  subtitle,
  emptyCopy,
  onNewSession,
  onSelect,
  onClose,
}: {
  sessions: Session[]
  open: boolean
  activeSessionId?: string
  subtitle: string
  emptyCopy: string
  onNewSession?: () => void
  onSelect: (sessionId: string) => void
  onClose: () => void
}) {
  const reduced = useReducedMotion()
  const panelId = useId()
  const groups = groupSessions(sessions)

  return (
    <AnimatePresence>
      {open ? (
        <motion.aside
          className={styles.panel}
          aria-label="Sessions"
          initial={reduced ? { opacity: 0 } : { opacity: 0, x: 24 }}
          animate={{ opacity: 1, x: 0 }}
          exit={{
            opacity: 0,
            transition: { duration: velaMotion.duration.quick },
          }}
          transition={
            reduced
              ? { duration: velaMotion.duration.quick }
              : {
                  duration: velaMotion.duration.base,
                  ease: [...velaMotion.ease.out],
                }
          }
        >
          <header className={styles.head}>
            <div>
              <h2 className={styles.title}>Sessions</h2>
              <p className={styles.subtle}>{subtitle}</p>
            </div>
            <div className={styles.actions}>
              {onNewSession ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label="New session in list"
                  onClick={onNewSession}
                >
                  <Plus size={15} aria-hidden="true" />
                </Button>
              ) : null}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label="Close sessions"
                onClick={onClose}
              >
                <X size={15} aria-hidden="true" />
              </Button>
            </div>
          </header>
          <div className={styles.body}>
            {groups.length === 0 ? (
              <div className={styles.emptyState}>
                <span className={styles.emptyIcon} aria-hidden="true">
                  <MessageSquareDashed size={20} />
                </span>
                <p className={styles.emptyHeading}>No sessions yet</p>
                <p className={styles.emptySubtle}>{emptyCopy}</p>
              </div>
            ) : (
              groups.map((group) => (
                <section
                  key={group.label}
                  className={styles.group}
                  aria-labelledby={groupHeading(group.label)}
                >
                  <h3
                    id={groupHeading(group.label)}
                    className={[styles.label, groupTone(group.label)].join(' ')}
                  >
                    {group.label}
                  </h3>
                  <ul className={styles.list}>
                    {group.sessions.map((session) => {
                      const when = formatShortTime(session.updatedAt)
                      const metaId = `${panelId}-${session.sessionId}`
                      return (
                        <li key={session.sessionId}>
                          <button
                            type="button"
                            className={styles.row}
                            aria-describedby={metaId}
                            aria-current={
                              session.sessionId === activeSessionId
                                ? 'true'
                                : undefined
                            }
                            onClick={() => onSelect(session.sessionId)}
                          >
                            <span className={styles.rowTop}>
                              <StateMark state={session.state} />
                              <span className={styles.rowTitle}>
                                {session.task || 'New session'}
                              </span>
                              <ChevronRight
                                size={14}
                                className={styles.chevron}
                                aria-hidden="true"
                              />
                            </span>
                            <span
                              id={metaId}
                              className={styles.rowMeta}
                              aria-hidden="true"
                            >
                              {when
                                ? `${stateWord[session.state]} · ${when}`
                                : stateWord[session.state]}
                            </span>
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                </section>
              ))
            )}
          </div>
        </motion.aside>
      ) : null}
    </AnimatePresence>
  )
}
