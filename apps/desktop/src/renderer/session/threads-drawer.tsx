import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Maximize2,
  MessageSquareDashed,
  Plus,
  RotateCcw,
  X,
} from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react'
import type { Project, Session } from '../../shared/bridge.ts'
import { StateMark } from '../components/state-mark.tsx'
import { formatShortTime, groupThreads, stateWord } from '../format.ts'
import type { Snapshot } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { velaMotion } from '../ui/motion.ts'
import { vela } from '../vela.ts'
import { CheckoutBadge } from './checkout-controls.tsx'
import {
  loadSavedRailWidth,
  maxRailWidth,
  RAIL_MIN_WIDTH,
  RAIL_OVERLAY_BREAKPOINT,
  resolveRailWidth,
  saveRailWidth,
} from './panel-width.ts'
import { SessionView } from './session-view.tsx'
import styles from './threads-drawer.module.css'
import type { SessionBranches } from './use-session-branches.ts'

const groupHeading = (label: string) =>
  `thread-group-${label.toLowerCase().replaceAll(' ', '-')}`

const groupTone = (label: string) => {
  if (label === 'Waiting on you') return styles.labelWaiting
  if (label === 'Working') return styles.labelWorking
  return styles.labelDone
}

/**
 * Pure v10 right `Threads` drawer for Local and Lark Projects:
 * List mode (`Waiting on you`, `Working`, `Ready for review`, collapsed `Resolved`)
 * with push/pop drill-in transitions, optional `Resolve` / `Reopen`, and `Full view`.
 */
export function ThreadsDrawer({
  snapshot,
  project,
  threads,
  open,
  activeThreadId,
  branches,
  hint,
  emptyCopy,
  onSelectThread,
  onBackToList,
  onNewThread,
  onToggleArchive,
  onOpenFullView,
  onClose,
  onUpdateKey,
  onNewSession,
  onOpenPalette,
  onOpenModelsSettings,
  onOpenLarkSettings,
}: {
  snapshot: Snapshot
  project: Project
  threads: readonly Session[]
  open: boolean
  activeThreadId?: string
  branches?: SessionBranches
  hint?: ReactNode
  emptyCopy?: string
  onSelectThread: (sessionId: string) => void
  onBackToList: () => void
  onNewThread?: () => void
  onToggleArchive?: (sessionId: string, archived: boolean) => void
  onOpenFullView: (sessionId: string) => void
  onClose: () => void
  onUpdateKey?: () => void
  onNewSession?: () => void
  onOpenPalette?: () => void
  onOpenModelsSettings?: () => void
  onOpenLarkSettings?: () => void
}) {
  const reduced = useReducedMotion()
  const drawerId = useId()
  const [resolvedOpen, setResolvedOpen] = useState(false)
  const { activeCount, activeGroups, resolved } = groupThreads(threads)
  const activeThread = activeThreadId
    ? threads.find((s) => s.sessionId === activeThreadId)
    : undefined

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
  const asideRef = useRef<HTMLElement>(null)
  const dragCleanupRef = useRef<(() => void) | undefined>(undefined)

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing)
        return
      if (
        document.querySelector(
          '[role="dialog"][data-state="open"], [popover]:popover-open',
        )
      )
        return
      const target = event.target as HTMLElement | null
      const insideDrawer = Boolean(target && asideRef.current?.contains(target))
      const inOtherInput =
        !insideDrawer &&
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT')
      if (inOtherInput) return
      event.preventDefault()
      if (activeThread) {
        onBackToList()
      } else {
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, activeThread, onBackToList, onClose])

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

  const handleThreadContextMenu = async (thread: Session) => {
    const title = thread.task || 'New thread'
    const action = await vela.showContextMenu([
      { id: 'open', label: 'Open thread' },
      { id: 'full', label: 'Open full view' },
      ...(onToggleArchive
        ? [
            {
              id: 'archive',
              label: thread.archived ? 'Reopen thread' : 'Resolve thread',
            },
          ]
        : []),
      { type: 'separator' },
      { id: 'copy-title', label: 'Copy title' },
    ])
    if (action === 'open') onSelectThread(thread.sessionId)
    else if (action === 'full') onOpenFullView(thread.sessionId)
    else if (action === 'archive') {
      onToggleArchive?.(thread.sessionId, !thread.archived)
    } else if (action === 'copy-title') {
      void vela.copyMessageCode(title)
    }
  }

  const renderThreadRow = (thread: Session, isResolved = false) => {
    const when = formatShortTime(thread.updatedAt)
    const metaId = `${drawerId}-${thread.sessionId}`
    return (
      <li
        key={thread.sessionId}
        className={
          isResolved ? `${styles.row} ${styles.rowResolved}` : styles.row
        }
      >
        <button
          type="button"
          className={styles.rowOpen}
          aria-describedby={metaId}
          aria-current={
            thread.sessionId === activeThread?.sessionId ? 'true' : undefined
          }
          onClick={() => onSelectThread(thread.sessionId)}
          onContextMenu={(event) => {
            event.preventDefault()
            void handleThreadContextMenu(thread)
          }}
        >
          <span className={styles.rowTop}>
            <StateMark state={thread.state} />
            <span className={styles.rowTitle}>
              {thread.task || 'New thread'}
            </span>
            <ChevronRight
              size={14}
              className={styles.chevron}
              aria-hidden="true"
            />
          </span>
        </button>
        <span id={metaId} className={styles.rowMeta}>
          <span>{isResolved ? 'Resolved' : stateWord[thread.state]}</span>
          <CheckoutBadge session={thread} />
          {when ? (
            <>
              <span aria-hidden="true">·</span>
              <span>{when}</span>
            </>
          ) : null}
        </span>
      </li>
    )
  }

  return (
    <AnimatePresence>
      {open ? (
        <motion.aside
          ref={asideRef}
          className={styles.panel}
          style={isOverlay ? undefined : { width: resolvedWidth }}
          aria-label="Threads"
          initial={reduced ? { opacity: 0 } : { opacity: 0, x: 24 }}
          animate={{ opacity: 1, x: 0 }}
          exit={{
            opacity: 0,
            transition: { duration: reduced ? 0 : velaMotion.duration.quick },
          }}
          transition={
            reduced
              ? { duration: 0 }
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
              aria-label="Resize threads panel"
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

          {activeThread ? (
            <header className={styles.head}>
              <div className={styles.headLeft}>
                <button
                  type="button"
                  className={styles.backBtn}
                  aria-label="Back to threads"
                  onClick={onBackToList}
                >
                  <ArrowLeft size={14} aria-hidden="true" />
                  <span>Threads</span>
                </button>
                <span className={styles.detailTitle} title={activeThread.task}>
                  {activeThread.task || 'New thread'}
                </span>
                <CheckoutBadge session={activeThread} />
              </div>
              <div className={styles.actions}>
                {onToggleArchive ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-label={
                      activeThread.archived ? 'Reopen thread' : 'Resolve thread'
                    }
                    title={activeThread.archived ? 'Reopen' : 'Resolve'}
                    onClick={() =>
                      onToggleArchive(
                        activeThread.sessionId,
                        !activeThread.archived,
                      )
                    }
                  >
                    {activeThread.archived ? (
                      <RotateCcw size={13} aria-hidden="true" />
                    ) : (
                      <Check size={13} aria-hidden="true" />
                    )}
                    <span>{activeThread.archived ? 'Reopen' : 'Resolve'}</span>
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label="Full view"
                  title="Open in full view"
                  onClick={() => onOpenFullView(activeThread.sessionId)}
                >
                  <Maximize2 size={13} aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label="Close threads"
                  onClick={onClose}
                >
                  <X size={15} aria-hidden="true" />
                </Button>
              </div>
            </header>
          ) : (
            <header className={styles.head}>
              <div className={styles.headLeft}>
                <h2 className={styles.title}>Threads</h2>
                <span className={styles.count}>{activeCount}</span>
              </div>
              <div className={styles.actions}>
                {onNewThread ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-label="New thread"
                    title="New thread"
                    onClick={onNewThread}
                  >
                    <Plus size={15} aria-hidden="true" />
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label="Close threads"
                  onClick={onClose}
                >
                  <X size={15} aria-hidden="true" />
                </Button>
              </div>
            </header>
          )}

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

          <AnimatePresence mode="wait" initial={false}>
            {activeThread ? (
              <motion.div
                key={`detail-${activeThread.sessionId}`}
                className={styles.detailBody}
                initial={reduced ? { opacity: 0 } : { opacity: 0, x: 16 }}
                animate={{ opacity: 1, x: 0 }}
                exit={
                  reduced
                    ? { opacity: 0 }
                    : {
                        opacity: 0,
                        x: 16,
                        transition: { duration: 0.12 },
                      }
                }
                transition={
                  reduced
                    ? { duration: 0 }
                    : {
                        duration: 0.16,
                        ease: [...velaMotion.ease.out],
                      }
                }
              >
                <SessionView
                  key={activeThread.sessionId}
                  compact
                  hideTitle
                  snapshot={snapshot}
                  place={`project:${project.id}`}
                  session={activeThread}
                  project={project}
                  branches={branches}
                  hint={hint}
                  emptyCopy="Ask Vela in this thread. Progress updates sync live."
                  onDeleted={onBackToList}
                  onOpenSession={onSelectThread}
                  onUpdateKey={onUpdateKey}
                  onNewSession={onNewSession}
                  onOpenPalette={onOpenPalette}
                  onOpenModelsSettings={onOpenModelsSettings}
                  onOpenLarkSettings={onOpenLarkSettings}
                />
              </motion.div>
            ) : (
              <motion.div
                key="thread-list"
                className={styles.body}
                initial={reduced ? { opacity: 0 } : { opacity: 0, x: -12 }}
                animate={{ opacity: 1, x: 0 }}
                exit={
                  reduced
                    ? { opacity: 0 }
                    : {
                        opacity: 0,
                        x: -12,
                        transition: { duration: 0.12 },
                      }
                }
                transition={
                  reduced
                    ? { duration: 0 }
                    : {
                        duration: 0.16,
                        ease: [...velaMotion.ease.out],
                      }
                }
              >
                {activeGroups.length === 0 && resolved.length === 0 ? (
                  <div className={styles.emptyState}>
                    <span className={styles.emptyIcon} aria-hidden="true">
                      <MessageSquareDashed size={20} />
                    </span>
                    <p className={styles.emptyHeading}>No threads yet</p>
                    <p className={styles.emptySubtle}>
                      {emptyCopy ??
                        'Ask the coordinator to split work or click + to start a thread.'}
                    </p>
                  </div>
                ) : (
                  <>
                    {activeGroups.map((group) => (
                      <section
                        key={group.label}
                        className={styles.group}
                        aria-labelledby={groupHeading(group.label)}
                      >
                        <h3
                          id={groupHeading(group.label)}
                          className={[
                            styles.label,
                            groupTone(group.label),
                          ].join(' ')}
                        >
                          {group.label}
                        </h3>
                        <ul className={styles.list}>
                          {group.sessions.map((thread) =>
                            renderThreadRow(thread),
                          )}
                        </ul>
                      </section>
                    ))}
                    {resolved.length > 0 ? (
                      <section className={styles.group} aria-label="Resolved">
                        <button
                          type="button"
                          className={styles.resolvedToggle}
                          aria-expanded={resolvedOpen}
                          onClick={() => setResolvedOpen((v) => !v)}
                        >
                          {resolvedOpen ? (
                            <ChevronDown size={12} aria-hidden="true" />
                          ) : (
                            <ChevronRight size={12} aria-hidden="true" />
                          )}
                          <span>Resolved</span>
                          <span className={styles.resolvedCount}>
                            {resolved.length}
                          </span>
                        </button>
                        {resolvedOpen ? (
                          <ul className={styles.list}>
                            {resolved.map((thread) =>
                              renderThreadRow(thread, true),
                            )}
                          </ul>
                        ) : null}
                      </section>
                    ) : null}
                  </>
                )}
              </motion.div>
            )}
          </AnimatePresence>
        </motion.aside>
      ) : null}
    </AnimatePresence>
  )
}
