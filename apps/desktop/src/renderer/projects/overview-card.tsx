/**
 * Symmetric right floating `Overview` card (`440px` default, `14px` radius paper
 * surface, freely drag-resizable `340–760px` while preserving center `>= 360px`;
 * `<= 980px` drawer overlay) with strictly 3 underline tabs (`Threads`, `Library`,
 * `Routines`) and in-place pure-conversation drill-down.
 */

import { Plus, Search, X } from 'lucide-react'
import {
  AnimatePresence,
  LayoutGroup,
  motion,
  useReducedMotion,
} from 'motion/react'
import {
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from 'react'
import type {
  HerdrSleepState,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import {
  createTranslator,
  type TranslateFn,
} from '../../shared/i18n/translate.ts'
import type {
  ProjectRecord,
  ProjectThreadRef,
  ProjectThreadTodoSummary,
} from '../../shared/projects.ts'
import { isLocalProjectHostId } from '../../shared/remote-hosts.ts'
import type { SessionArtifactItem } from '../artifacts/artifact-types.ts'
import {
  ResizableRightDrawer,
  useResizableRightDrawer,
} from '../components/resizable-right-drawer.tsx'
import { errorMessage } from '../errors.ts'
import { getLocaleState, useI18n } from '../i18n.tsx'
import { velaFadeSlide, velaMotion } from '../ui/motion.ts'
import type { OverviewDecisionProps } from './overview-pending-decisions.tsx'
import { OverviewThreadsTab } from './overview-threads.tsx'
import type { ProjectConversationViewMode } from './project-message-controls.tsx'
import { projectStyles as styles } from './project-styles.ts'
import { ProjectThreadWorktreeCleanupDialog } from './project-worktree-cleanup-dialog.tsx'
import { projectRecordKey } from './projects-store.ts'
import type { ProjectThreadWorktreeMeta } from './projects-worktree-meta.ts'
import { ThreadDrilldown } from './thread-drilldown.tsx'

export const PROJECT_OVERVIEW_DEFAULT_WIDTH = 440
export const PROJECT_OVERVIEW_MIN_WIDTH = 340
export const PROJECT_OVERVIEW_MAX_WIDTH = 760
export const PROJECT_OVERVIEW_MAIN_MIN_WIDTH = 360
export const PROJECT_OVERVIEW_OVERLAY_BREAKPOINT = 980
export const PROJECT_OVERVIEW_WIDTH_STORAGE_KEY = 'vela.projects.overviewWidth'
const STRICT_INT_RE = /^\d+$/

export function maxProjectOverviewWidth(containerWidth?: number): number {
  if (
    typeof containerWidth !== 'number' ||
    !Number.isFinite(containerWidth) ||
    containerWidth <= 0
  ) {
    return PROJECT_OVERVIEW_MAX_WIDTH
  }
  const roomForOverview = Math.round(
    containerWidth - PROJECT_OVERVIEW_MAIN_MIN_WIDTH,
  )
  const bounded = Math.min(PROJECT_OVERVIEW_MAX_WIDTH, roomForOverview)
  return bounded > 0 ? bounded : PROJECT_OVERVIEW_MIN_WIDTH
}

export function clampProjectOverviewWidth(
  width: number,
  containerWidth?: number,
): number {
  const finite = Number.isFinite(width)
    ? Math.round(width)
    : PROJECT_OVERVIEW_DEFAULT_WIDTH
  const max = maxProjectOverviewWidth(containerWidth)
  const min = Math.min(PROJECT_OVERVIEW_MIN_WIDTH, max)
  return Math.max(min, Math.min(finite, max))
}

export function loadProjectOverviewWidth(
  t: TranslateFn = createTranslator(getLocaleState().locale),
): { width: number | null; error: string | null } {
  if (typeof localStorage === 'undefined') return { width: null, error: null }
  try {
    const raw = localStorage.getItem(PROJECT_OVERVIEW_WIDTH_STORAGE_KEY)
    if (!raw) return { width: null, error: null }
    const trimmed = raw.trim()
    if (!STRICT_INT_RE.test(trimmed)) {
      localStorage.removeItem(PROJECT_OVERVIEW_WIDTH_STORAGE_KEY)
      return { width: null, error: null }
    }
    const parsed = Number.parseInt(trimmed, 10)
    if (
      !Number.isFinite(parsed) ||
      parsed < PROJECT_OVERVIEW_MIN_WIDTH ||
      parsed > PROJECT_OVERVIEW_MAX_WIDTH
    ) {
      localStorage.removeItem(PROJECT_OVERVIEW_WIDTH_STORAGE_KEY)
      return { width: null, error: null }
    }
    return { width: parsed, error: null }
  } catch (cause) {
    return {
      width: null,
      error: t('projects.overview.widthLoadFailed', {
        detail: errorMessage(cause),
      }),
    }
  }
}

export function saveProjectOverviewWidth(
  width: number | null,
  t: TranslateFn = createTranslator(getLocaleState().locale),
): string | null {
  if (typeof localStorage === 'undefined') return null
  try {
    if (width === null) {
      localStorage.removeItem(PROJECT_OVERVIEW_WIDTH_STORAGE_KEY)
    } else if (Number.isFinite(width)) {
      localStorage.setItem(
        PROJECT_OVERVIEW_WIDTH_STORAGE_KEY,
        String(
          Math.max(
            PROJECT_OVERVIEW_MIN_WIDTH,
            Math.min(PROJECT_OVERVIEW_MAX_WIDTH, Math.round(width)),
          ),
        ),
      )
    }
    return null
  } catch (cause) {
    return t('projects.overview.widthSaveFailed', {
      detail: errorMessage(cause),
    })
  }
}

export type OverviewTabId = 'threads' | 'library' | 'routines'

export function OverviewCard({
  project,
  isRemoteOffline = false,
  open,
  activeTab,
  onTabChange,
  threads,
  activeThreadId,
  fullscreenThreadId,
  terminalsByAddress,
  herdrSnapshot,
  sleepingByAddress,
  todosByThreadId,
  worktreeMetaById,
  pendingProposals = [],
  pendingP2PApprovals = [],
  projectNameBySlug,
  librarySlot,
  routinesSlot,
  shellRef,
  onSelectThread,
  onBackToThreads,
  onOpenNewThread,
  onOpenFullscreen,
  onOpenThreadArtifact,
  onClose,
  onStartProposalItem,
  onDismissProposalItem,
  onStartAllProposal,
  onResolveP2P,
}: OverviewDecisionProps & {
  project: ProjectRecord
  isRemoteOffline?: boolean
  open: boolean
  activeTab: OverviewTabId
  onTabChange: (tab: OverviewTabId) => void
  threads: readonly ProjectThreadRef[]
  activeThreadId: string | null
  fullscreenThreadId: string | null
  terminalsByAddress: ReadonlyMap<string, HerdrTerminal>
  herdrSnapshot?: HerdrSnapshot
  sleepingByAddress?: Readonly<Record<string, HerdrSleepState>>
  todosByThreadId: Readonly<Record<string, ProjectThreadTodoSummary | null>>
  worktreeMetaById: ReadonlyMap<string, ProjectThreadWorktreeMeta>
  librarySlot?: ReactNode
  routinesSlot?: ReactNode
  shellRef?: RefObject<HTMLDivElement | null>
  onSelectThread: (threadId: string) => void
  onBackToThreads: () => void
  onOpenNewThread: () => void
  onOpenFullscreen: (threadId: string) => void
  onOpenThreadArtifact?: (
    threadId: string,
    opts: {
      artifactId: string
      viewMode: ProjectConversationViewMode
      item?: SessionArtifactItem
    },
  ) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const reduced = useReducedMotion() ?? false
  const projectKey = projectRecordKey(project)
  const isRemote = !isLocalProjectHostId(project.hostId)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [cleanupTargetThreadId, setCleanupTargetThreadId] = useState<
    string | null
  >(null)
  const prevStateRef = useRef<{
    slug: string
    open: boolean
    tab: OverviewTabId
    threadId: string | null
  }>({
    slug: projectKey,
    open,
    tab: activeTab,
    threadId: activeThreadId,
  })

  useEffect(() => {
    void projectKey
    if (!open || activeThreadId) {
      setCleanupTargetThreadId(null)
    }
  }, [projectKey, open, activeThreadId])

  useEffect(() => {
    void projectKey
    setCleanupTargetThreadId(null)
  }, [projectKey])

  const drawerResize = useResizableRightDrawer({
    containerRef: shellRef,
    overlayBreakpoint: PROJECT_OVERVIEW_OVERLAY_BREAKPOINT,
    active: open,
    keyStep: 24,
    saveOnlyOnMove: true,
    loadWidth: () => loadProjectOverviewWidth(t),
    saveWidth: (width) => saveProjectOverviewWidth(width, t),
    resolveWidth: (saved, containerWidth) =>
      clampProjectOverviewWidth(
        saved ?? PROJECT_OVERVIEW_DEFAULT_WIDTH,
        containerWidth,
      ),
    maxWidth: (containerWidth) => maxProjectOverviewWidth(containerWidth),
    minWidth: (maxWidth) => Math.min(PROJECT_OVERVIEW_MIN_WIDTH, maxWidth),
  })

  const activeThread = activeThreadId
    ? (threads.find((item) => item.id === activeThreadId) ?? null)
    : null
  const cleanupTargetThread =
    cleanupTargetThreadId && !activeThread
      ? (threads.find(
          (item) =>
            item.id === cleanupTargetThreadId && !item.worktreeCleanedAt,
        ) ?? null)
      : null

  const prevState = prevStateRef.current
  const sameOpenProject = prevState.slug === projectKey && prevState.open
  const shouldAnimateDrillSwap =
    !reduced &&
    open &&
    sameOpenProject &&
    prevState.threadId !== (activeThread?.id ?? null)
  const shouldAnimateTabSwap =
    !reduced &&
    open &&
    sameOpenProject &&
    !activeThread &&
    prevState.threadId === null &&
    prevState.tab !== activeTab

  useEffect(() => {
    prevStateRef.current = {
      slug: projectKey,
      open,
      tab: activeTab,
      threadId: activeThread?.id ?? null,
    }
  }, [projectKey, open, activeTab, activeThread?.id])

  return (
    <>
      <AnimatePresence initial={false}>
        {open ? (
          <motion.div
            key="project-overview-scrim"
            className={styles.rightScrim}
            aria-hidden="true"
            {...velaFadeSlide(reduced, {
              duration: velaMotion.duration.micro,
              ease: velaMotion.ease.calm,
              withExit: true,
            })}
            onClick={onClose}
          />
        ) : null}
        {open ? (
          <ResizableRightDrawer
            key="project-overview-drawer"
            animated
            className={styles.rightWrap}
            width={drawerResize.isOverlay ? undefined : drawerResize.width}
            data-project-overview="true"
            data-dragging={drawerResize.dragging ? 'true' : undefined}
            aria-label={t('projects.overview.aria')}
            resizerHidden={drawerResize.resizerHidden}
            resizerLabel={t('projects.overview.resizerLabel')}
            resizerClassName={styles.rightResizer}
            resizerDraggingClassName={styles.rightResizerDragging}
            dragging={drawerResize.dragging}
            resizerProps={drawerResize.resizerProps}
          >
            <div className={styles.rightCard}>
              {drawerResize.storageError ? (
                <div
                  className="flex flex-none items-center justify-between gap-2 px-3.5 py-1.5 border-b border-b-need-ring bg-need-soft text-accent-ink text-[11.5px]"
                  role="alert"
                  data-overview-storage-error="true"
                >
                  <span className="min-w-0 truncate">
                    {drawerResize.storageError}
                  </span>
                  <button
                    type="button"
                    className="vela-tactile grid flex-none place-items-center size-5 p-0 border-0 rounded-[5px] bg-transparent text-accent-ink hover:bg-accent-soft cursor-default"
                    aria-label={t('common.action.dismiss')}
                    title={t('common.action.dismiss')}
                    onClick={drawerResize.dismissStorageError}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                </div>
              ) : null}
              <motion.div
                key={activeThread ? `thread:${activeThread.id}` : 'overview'}
                className="flex flex-1 flex-col min-h-0"
                {...velaFadeSlide(reduced, {
                  x: activeThread ? 12 : -10,
                  animateEnter: shouldAnimateDrillSwap,
                })}
              >
                {activeThread ? (
                  <ThreadDrilldown
                    key={activeThread.id}
                    projectSlug={projectKey}
                    isRemoteProject={isRemote}
                    isRemoteOffline={isRemoteOffline}
                    thread={activeThread}
                    terminal={terminalsByAddress.get(
                      activeThread.terminalAddress,
                    )}
                    herdrSnapshot={herdrSnapshot}
                    sleeping={Boolean(
                      sleepingByAddress?.[activeThread.terminalAddress],
                    )}
                    todoSummary={todosByThreadId[activeThread.id] ?? null}
                    fullscreenOpen={fullscreenThreadId === activeThread.id}
                    onBack={onBackToThreads}
                    onCloseOverview={onClose}
                    onOpenFullscreen={() => onOpenFullscreen(activeThread.id)}
                    onOpenArtifact={
                      onOpenThreadArtifact
                        ? (opts) => onOpenThreadArtifact(activeThread.id, opts)
                        : undefined
                    }
                  />
                ) : (
                  <>
                    <header className={styles.rightHead}>
                      <LayoutGroup id={`overview-tabs-${projectKey}`}>
                        <div
                          className={styles.rightTabs}
                          role="tablist"
                          aria-label={t('projects.overview.tabsAria')}
                        >
                          {(
                            [
                              ['threads', t('projects.overview.tabThreads')],
                              ['library', t('projects.overview.tabLibrary')],
                              ['routines', t('projects.overview.tabRoutines')],
                            ] as const
                          ).map(([id, label]) => (
                            <button
                              key={id}
                              type="button"
                              role="tab"
                              aria-selected={activeTab === id}
                              data-active={
                                activeTab === id ? 'true' : undefined
                              }
                              data-overview-tab={id}
                              className={styles.rightTab}
                              onClick={() => onTabChange(id)}
                            >
                              <span>{label}</span>
                              {activeTab === id ? (
                                <motion.span
                                  layoutId="project-overview-tab-underline"
                                  layoutDependency={activeTab}
                                  transition={
                                    reduced
                                      ? velaMotion.instant
                                      : velaMotion.spring.morph
                                  }
                                  aria-hidden="true"
                                  data-overview-tab-indicator="true"
                                  className={styles.rightTabIndicator}
                                />
                              ) : null}
                            </button>
                          ))}
                        </div>
                      </LayoutGroup>
                      <div className={styles.rightHeadActions}>
                        {activeTab === 'threads' ? (
                          <>
                            <button
                              type="button"
                              className={styles.iconBtn}
                              data-active={searchOpen ? 'true' : undefined}
                              aria-label={t(
                                'projects.threads.searchToggleAria',
                              )}
                              title={t('projects.threads.searchToggleAria')}
                              data-overview-search-toggle="true"
                              onClick={() => {
                                setSearchOpen((prev) => {
                                  if (prev) setSearchQuery('')
                                  return !prev
                                })
                              }}
                            >
                              <Search size={14} aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              className={styles.iconBtn}
                              disabled={isRemoteOffline}
                              aria-label={t('projects.threads.newThreadAria')}
                              title={t('projects.threads.newThreadAria')}
                              data-overview-new-thread="true"
                              onClick={onOpenNewThread}
                            >
                              <Plus size={14} aria-hidden="true" />
                            </button>
                          </>
                        ) : null}
                        <button
                          type="button"
                          className={styles.iconBtn}
                          aria-label={t('projects.overview.closeAria')}
                          title={t('projects.overview.closeAria')}
                          data-overview-close="true"
                          onClick={onClose}
                        >
                          <X size={14} aria-hidden="true" />
                        </button>
                      </div>
                    </header>

                    <motion.div
                      key={activeTab}
                      className="flex flex-1 flex-col min-h-0"
                      {...velaFadeSlide(reduced, {
                        y: 4,
                        duration: 0.14,
                        animateEnter: shouldAnimateTabSwap,
                      })}
                    >
                      {activeTab === 'threads' ? (
                        <div
                          className={styles.rightBody}
                          data-overview-body="threads"
                        >
                          <OverviewThreadsTab
                            threads={threads}
                            terminalsByAddress={terminalsByAddress}
                            herdrContext={herdrSnapshot}
                            todosByThreadId={todosByThreadId}
                            worktreeMetaById={worktreeMetaById}
                            pendingProposals={pendingProposals}
                            pendingP2PApprovals={pendingP2PApprovals}
                            projectNameBySlug={projectNameBySlug}
                            searchOpen={searchOpen}
                            searchQuery={searchQuery}
                            onSearchQueryChange={setSearchQuery}
                            onOpenThread={onSelectThread}
                            onCleanupWorktree={
                              isRemote
                                ? undefined
                                : (thread) =>
                                    setCleanupTargetThreadId(thread.id)
                            }
                            onStartProposalItem={onStartProposalItem}
                            onDismissProposalItem={onDismissProposalItem}
                            onStartAllProposal={onStartAllProposal}
                            onResolveP2P={onResolveP2P}
                          />
                        </div>
                      ) : activeTab === 'library' ? (
                        (librarySlot ?? (
                          <div
                            className="flex flex-1 flex-col items-center justify-center p-6 text-center text-[12.5px] text-subtle"
                            data-overview-slot="library"
                          >
                            <p className="m-0">
                              {t('projects.overview.librarySlotEmpty', {
                                slug: project.slug,
                              })}
                            </p>
                          </div>
                        ))
                      ) : (
                        (routinesSlot ?? (
                          <div
                            className="flex flex-1 flex-col items-center justify-center p-6 text-center text-[12.5px] text-subtle"
                            data-overview-slot="routines"
                          >
                            <p className="m-0">
                              {t('projects.overview.routinesSlotEmpty')}
                            </p>
                          </div>
                        ))
                      )}
                    </motion.div>
                  </>
                )}
              </motion.div>
            </div>
          </ResizableRightDrawer>
        ) : null}
      </AnimatePresence>
      <ProjectThreadWorktreeCleanupDialog
        projectSlug={projectKey}
        thread={isRemote ? null : cleanupTargetThread}
        onClose={() => setCleanupTargetThreadId(null)}
      />
    </>
  )
}
