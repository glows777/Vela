import { ChevronRight, MessageSquareDashed, Plus, X } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react'
import type { Session } from '../../shared/bridge.ts'
import { StateMark } from '../components/state-mark.tsx'
import { formatShortTime, groupSessions, stateWord } from '../format.ts'
import { Button } from '../ui/button.tsx'
import { velaMotion } from '../ui/motion.ts'
import { vela } from '../vela.ts'
import {
  loadSavedRailWidth,
  maxRailWidth,
  RAIL_MIN_WIDTH,
  RAIL_OVERLAY_BREAKPOINT,
  resolveRailWidth,
  saveRailWidth,
} from './panel-width.ts'
import styles from './session-panel.module.css'

const groupHeading = (label: string) =>
  `group-${label.toLowerCase().replaceAll(' ', '-')}`

const groupTone = (label: string) => {
  if (label === 'Needs you') return styles.labelWaiting
  if (label === 'Working') return styles.labelWorking
  return styles.labelDone
}

/** Responsive, draggable right Sessions drawer for Local projects, Quick chat, and Lark topics. */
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

  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1280,
  )
  const [initialSaved] = useState(() => loadSavedRailWidth())
  const [savedWidth, setSavedWidth] = useState<number | null>(
    initialSaved.width,
  )
  const [storageError, setStorageError] = useState<string | null>(
    initialSaved.error,
  )
  const [dragging, setDragging] = useState(false)
  const dragCleanupRef = useRef<(() => void) | undefined>(undefined)

  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth)
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
      dragCleanupRef.current?.()
    }
  }, [])

  const isOverlay = viewportWidth <= RAIL_OVERLAY_BREAKPOINT
  const resolvedWidth = resolveRailWidth(savedWidth, viewportWidth)
  const upperWidth = maxRailWidth(viewportWidth)

  const beginDrag = (event: ReactPointerEvent<HTMLHRElement>) => {
    if (isOverlay || event.button !== 0) return
    event.preventDefault()
    dragCleanupRef.current?.()
    const startX = event.clientX
    const startWidth = resolvedWidth
    let latestWidth = startWidth
    setDragging(true)

    const onMove = (moveEvent: PointerEvent) => {
      latestWidth = resolveRailWidth(
        startWidth + (startX - moveEvent.clientX),
        window.innerWidth,
      )
      setSavedWidth(latestWidth)
    }

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      dragCleanupRef.current = undefined
    }

    const onUp = () => {
      cleanup()
      setDragging(false)
      setStorageError(saveRailWidth(latestWidth))
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    dragCleanupRef.current = cleanup
  }

  const resetWidth = () => {
    setSavedWidth(null)
    setStorageError(saveRailWidth(null))
  }

  const handleResizerKeyDown = (event: ReactKeyboardEvent<HTMLHRElement>) => {
    if (isOverlay) return
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      const delta = event.key === 'ArrowLeft' ? 24 : -24
      const next = resolveRailWidth(resolvedWidth + delta, viewportWidth)
      setSavedWidth(next)
      setStorageError(saveRailWidth(next))
    } else if (event.key === 'Home') {
      event.preventDefault()
      resetWidth()
    }
  }

  const handleSessionContextMenu = async (session: Session) => {
    const title = session.task || 'New session'
    const action = await vela.showContextMenu([
      { id: 'open', label: 'Open session' },
      { id: 'copy-title', label: 'Copy title' },
    ])
    if (action === 'open') onSelect(session.sessionId)
    else if (action === 'copy-title') void vela.copyMessageCode(title)
  }

  return (
    <AnimatePresence>
      {open ? (
        <motion.aside
          className={styles.panel}
          style={isOverlay ? undefined : { width: resolvedWidth }}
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
                  duration: velaMotion.duration.quick,
                  ease: [...velaMotion.ease.out],
                }
          }
        >
          {!isOverlay ? (
            <hr
              tabIndex={0}
              aria-orientation="vertical"
              aria-label="Resize sessions panel"
              aria-valuemin={RAIL_MIN_WIDTH}
              aria-valuemax={upperWidth}
              aria-valuenow={resolvedWidth}
              title="Drag to resize · Double-click to reset"
              className={
                dragging
                  ? `${styles.resizer} ${styles.dragging}`
                  : styles.resizer
              }
              onPointerDown={beginDrag}
              onDoubleClick={resetWidth}
              onKeyDown={handleResizerKeyDown}
            />
          ) : null}
          <header className={styles.head} title={subtitle}>
            <div className={styles.headLeft}>
              <h2 className={styles.title}>Sessions</h2>
              <span className={styles.count}>{sessions.length}</span>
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
          {storageError ? (
            <div role="alert" className={styles.storageError}>
              <span className={styles.storageErrorText}>{storageError}</span>
              <button
                type="button"
                className={styles.storageErrorDismiss}
                aria-label="Dismiss drawer width error"
                onClick={() => setStorageError(null)}
              >
                <X size={13} aria-hidden="true" />
              </button>
            </div>
          ) : null}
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
                            onContextMenu={(event) => {
                              event.preventDefault()
                              void handleSessionContextMenu(session)
                            }}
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
