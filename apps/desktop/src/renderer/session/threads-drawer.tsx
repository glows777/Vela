import { ChevronRight, MessageSquareDashed, Plus, X } from 'lucide-react'
import {
  AnimatePresence,
  type HTMLMotionProps,
  motion,
  useReducedMotion,
} from 'motion/react'
import { type ReactNode, useId, useState } from 'react'
import type { Project, Session } from '../../shared/bridge.ts'
import {
  ResizableRightDrawer,
  useResizableRightDrawer,
} from '../components/resizable-right-drawer.tsx'
import { StateMark } from '../components/state-mark.tsx'
import {
  displayState,
  formatShortTime,
  formatStateWord,
  groupThreads,
} from '../format.ts'
import { useI18n } from '../i18n.tsx'
import type { Snapshot } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { velaMotion } from '../ui/motion.ts'
import { hasUnmanagedOpenDialog, useOverlayLayer } from '../ui/overlay-stack.ts'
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
import { styles } from './threads-drawer-styles.ts'
import type { SessionBranches } from './use-session-branches.ts'

const THREADS_STANDARD_DEFAULT = 416
const THREADS_STANDARD_BREAKPOINT = 1280
const THREADS_WIDE_DEFAULT = 456
const THREADS_WIDE_BREAKPOINT = 1680

const defaultThreadsWidth = (viewportWidth: number): number | null =>
  viewportWidth >= THREADS_WIDE_BREAKPOINT
    ? THREADS_WIDE_DEFAULT
    : viewportWidth >= THREADS_STANDARD_BREAKPOINT
      ? THREADS_STANDARD_DEFAULT
      : null

const groupHeading = (index: number) => `thread-group-${index}`

const groupTone = (sessions: readonly Session[]) => {
  const first = sessions[0]
  if (first?.state === 'waiting') return styles.labelWaiting
  if (first?.state === 'running' || first?.state === 'queued')
    return styles.labelWorking
  return styles.labelDone
}

function slidePanelMotion(
  reduced: boolean | null,
  xOffset: number,
): Pick<HTMLMotionProps<'div'>, 'initial' | 'animate' | 'exit' | 'transition'> {
  return {
    initial: reduced ? { opacity: 0 } : { opacity: 0, x: xOffset },
    animate: { opacity: 1, x: 0, pointerEvents: 'unset' },
    exit: reduced
      ? {
          opacity: 0,
          pointerEvents: 'none',
          transition: velaMotion.instant,
        }
      : {
          opacity: 0,
          x: xOffset,
          pointerEvents: 'none',
          transition: {
            duration: velaMotion.duration.exit,
            ease: [...velaMotion.ease.standard],
          },
        },
    transition: reduced
      ? velaMotion.instant
      : {
          duration: velaMotion.duration.fast,
          ease: [...velaMotion.ease.standard],
        },
  }
}

/**
 * Pure v10 right `Threads` drawer for Local and Lark Projects:
 * List mode (`Needs you`, `Working`, `Ready for review`, collapsed `Resolved`)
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
  const { locale, t } = useI18n()
  const reduced = useReducedMotion()
  const drawerId = useId()
  const [resolvedOpen, setResolvedOpen] = useState(false)
  const { activeCount, activeGroups, resolved } = groupThreads(threads, locale)
  const activeThread = activeThreadId
    ? threads.find((s) => s.sessionId === activeThreadId)
    : undefined

  const drawer = useResizableRightDrawer({
    overlayBreakpoint: RAIL_OVERLAY_BREAKPOINT,
    active: open,
    keyStep: 24,
    loadWidth: loadSavedRailWidth,
    saveWidth: saveRailWidth,
    resolveWidth: (saved, vw) => {
      const width = vw ?? 1280
      return resolveRailWidth(saved ?? defaultThreadsWidth(width), width)
    },
    maxWidth: (vw) => maxRailWidth(vw ?? 1280),
    minWidth: RAIL_MIN_WIDTH,
  })

  useOverlayLayer({
    id: `threads-drawer-${drawerId}`,
    kind: 'sheet',
    active: open,
    blocksAppShortcuts: false,
    canDismiss: (event) => {
      if (hasUnmanagedOpenDialog()) return false
      const target = event.target as HTMLElement | null
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT')
      ) {
        return false
      }
      if (
        document.querySelector(
          'aside[data-vela-threads-drawer="true"] [data-slash-open="true"], aside[aria-label="Threads"] [data-slash-open="true"]',
        )
      ) {
        return false
      }
      return true
    },
    onDismiss: () => {
      if (activeThread) {
        onBackToList()
      } else {
        onClose()
      }
    },
  })

  const handleThreadContextMenu = async (thread: Session) => {
    const title = thread.task || t('common.session.newThread')
    const action = await vela.showContextMenu([
      { id: 'open', label: t('chat.threads.contextOpen') },
      { id: 'full', label: t('chat.threads.contextExpand') },
      ...(onToggleArchive &&
      (displayState(thread) !== 'unstarted' || thread.archived)
        ? [
            {
              id: 'archive',
              label: thread.archived
                ? t('chat.threads.reopenThread')
                : t('chat.threads.resolveThread'),
            },
          ]
        : []),
      { type: 'separator' },
      { id: 'copy-title', label: t('chat.threads.contextCopyTitle') },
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
    const state = displayState(thread)
    const when = formatShortTime(thread.updatedAt, undefined, locale)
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
            <StateMark state={state} />
            <span className={styles.rowTitle}>
              {thread.task || t('common.session.newThread')}
            </span>
            <ChevronRight
              size={14}
              className={styles.chevron}
              aria-hidden="true"
            />
          </span>
        </button>
        <span id={metaId} className={styles.rowMeta}>
          <span>
            {isResolved
              ? t('common.status.resolved')
              : formatStateWord(state, locale)}
          </span>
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
        <ResizableRightDrawer
          animated
          className={styles.panel}
          width={drawer.isOverlay ? undefined : drawer.width}
          data-vela-threads-drawer="true"
          aria-label={t('chat.threads.aria')}
          resizerHidden={drawer.resizerHidden}
          resizerLabel={t('chat.threads.resizeAria')}
          resizerClassName={styles.resizer}
          resizerDraggingClassName={styles.dragging}
          dragging={drawer.dragging}
          resizerProps={drawer.resizerProps}
        >
          {drawer.storageError ? (
            <div role="alert" className={styles.storageError}>
              <span className={styles.storageErrorText}>
                {drawer.storageError}
              </span>
              <button
                type="button"
                className={styles.storageErrorDismiss}
                aria-label={t('chat.threads.dismissWidthError')}
                onClick={drawer.dismissStorageError}
              >
                <X size={13} aria-hidden="true" />
              </button>
            </div>
          ) : null}

          <div className={styles.stage}>
            <AnimatePresence mode="wait" initial={false}>
              {activeThread ? (
                <motion.div
                  key={`detail-${activeThread.sessionId}`}
                  className={styles.detailBody}
                  {...slidePanelMotion(reduced, 14)}
                >
                  <SessionView
                    key={activeThread.sessionId}
                    compact
                    threadChrome={{
                      onBack: onBackToList,
                      onToggleArchive: onToggleArchive
                        ? (archived) =>
                            onToggleArchive(activeThread.sessionId, archived)
                        : undefined,
                      onExpand: () => onOpenFullView(activeThread.sessionId),
                      onClose,
                      closeLabel: t('chat.threads.closeThreads'),
                    }}
                    snapshot={snapshot}
                    place={`project:${project.id}`}
                    session={activeThread}
                    project={project}
                    branches={branches}
                    hint={hint}
                    emptyCopy={t('chat.threads.threadEmptyCopy')}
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
                  className="flex flex-1 flex-col min-h-0"
                  {...slidePanelMotion(reduced, -14)}
                >
                  <header className={styles.head}>
                    <div className={styles.headLeft}>
                      <h2 className={styles.title}>
                        {t('chat.threads.title')}
                      </h2>
                      <span className={styles.count}>{activeCount}</span>
                    </div>
                    <div className={styles.actions}>
                      {onNewThread ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          aria-label={t('chat.threads.newThread')}
                          title={t('chat.threads.newThread')}
                          onClick={onNewThread}
                        >
                          <Plus size={15} aria-hidden="true" />
                        </Button>
                      ) : null}
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-label={t('chat.threads.closeThreads')}
                        onClick={onClose}
                      >
                        <X size={15} aria-hidden="true" />
                      </Button>
                    </div>
                  </header>
                  <div className={styles.body}>
                    {activeGroups.length === 0 && resolved.length === 0 ? (
                      <div className={styles.emptyState}>
                        <span className={styles.emptyIcon} aria-hidden="true">
                          <MessageSquareDashed size={20} />
                        </span>
                        <p className={styles.emptyHeading}>
                          {t('chat.threads.emptyHeading')}
                        </p>
                        <p className={styles.emptySubtle}>
                          {emptyCopy ?? t('chat.threads.emptyCopy')}
                        </p>
                      </div>
                    ) : (
                      <>
                        {activeGroups.map((group, idx) => (
                          <section
                            key={group.label}
                            className={styles.group}
                            aria-labelledby={groupHeading(idx)}
                          >
                            <h3
                              id={groupHeading(idx)}
                              className={[
                                styles.label,
                                groupTone(group.sessions),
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
                          <section
                            className={styles.group}
                            aria-label={t('common.status.resolved')}
                          >
                            <button
                              type="button"
                              className={styles.resolvedToggle}
                              aria-expanded={resolvedOpen}
                              onClick={() => setResolvedOpen((v) => !v)}
                            >
                              <ChevronRight
                                size={12}
                                aria-hidden="true"
                                className={cn(
                                  styles.resolvedChevron,
                                  resolvedOpen && styles.resolvedChevronOpen,
                                )}
                              />
                              <span>{t('common.status.resolved')}</span>
                              <span className={styles.resolvedCount}>
                                {resolved.length}
                              </span>
                            </button>
                            <Collapsible open={resolvedOpen}>
                              <ul className={styles.list}>
                                {resolved.map((thread) =>
                                  renderThreadRow(thread, true),
                                )}
                              </ul>
                            </Collapsible>
                          </section>
                        ) : null}
                      </>
                    )}
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        </ResizableRightDrawer>
      ) : null}
    </AnimatePresence>
  )
}
