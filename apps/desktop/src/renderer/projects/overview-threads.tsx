/**
 * `Threads` 4-state status rail inside the right floating `Overview` card.
 *
 * Strictly adheres to Anti-Regression #1 & #5 (Projects design §2.3A & §4):
 * - ZERO `Welcome back, …` greeting or summary hero block!
 * - Straight to compact sort/filter bar (`Priority ▾` / `Engine ▾`, toggleable
 *   inline search) + 4 collapsible groups: `Waiting on you`, `Working`,
 *   `Ready for review`, and `Done` (collapsed by default).
 * - Clickable `○ N/M` native Todo pill + floating frosted `Tasks` popover ONLY
 *   when `todoSummary !== null && todoSummary.total > 0` — ZERO placeholder when null!
 */

import { ChevronDown, ChevronRight, GitPullRequest, Trash2 } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { HerdrTerminal } from '../../shared/herdr.ts'
import type {
  ProjectThreadRef,
  ProjectThreadStatus,
  ProjectThreadTodoSummary,
} from '../../shared/projects.ts'
import type { ProjectActiveWorkProjection } from '../../shared/projects-bridge.ts'
import { AgentIcon } from '../components/agent-icon.tsx'
import { formatHerdrRelativeTime } from '../conversation-chrome/helpers.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { useDialogPresence, usePopoverDismiss } from '../ui/dialog.tsx'
import { velaFadeSlide } from '../ui/motion.ts'
import { StatusMark } from '../ui/status-mark.tsx'
import { OverviewActiveWork } from './overview-active-work.tsx'
import {
  type OverviewDecisionProps,
  OverviewPendingDecisions,
} from './overview-pending-decisions.tsx'
import { OverviewWorktreeCleanupBanner } from './overview-worktree-cleanup-banner.tsx'
import { projectStyles as styles } from './project-styles.ts'
import {
  type ProjectHerdrStatusContext,
  resolveEffectiveThreadStatus,
  resolveThreadStatusMark,
} from './projects-store.ts'
import type { ProjectThreadWorktreeMeta } from './projects-worktree-meta.ts'
import { NativeTodoList } from './thread-drilldown.tsx'
import type { ProjectWorktreeCleanupBannerState } from './use-project-maintenance.ts'

type ThreadsSortMode = 'priority' | 'engine'

function ProgressRing({ done, total }: { done: number; total: number }) {
  const pct = total > 0 ? done / total : 0
  const r = 5.5
  const c = 2 * Math.PI * r
  const off = c * (1 - pct)
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <circle
        cx="8"
        cy="8"
        r={r}
        fill="none"
        stroke="var(--vela-hairline)"
        strokeWidth="1.8"
      />
      <circle
        cx="8"
        cy="8"
        r={r}
        fill="none"
        stroke="var(--vela-ink)"
        strokeWidth="1.8"
        strokeDasharray={c.toFixed(1)}
        strokeDashoffset={off.toFixed(1)}
        strokeLinecap="round"
        transform="rotate(-90 8 8)"
        className="[transition:stroke-dashoffset_180ms_var(--vela-ease-out)]"
      />
    </svg>
  )
}

function TasksPopover({
  open,
  threadId,
  todo,
  onClose,
}: {
  open: boolean
  threadId: string
  todo: ProjectThreadTodoSummary
  onClose: () => void
}) {
  const { t } = useI18n()
  const ref = useRef<HTMLDivElement>(null)
  const { present, contentRef } = useDialogPresence(open, 105)
  usePopoverDismiss(open, ref, onClose)

  if (!present) return null

  return (
    <div
      ref={(node) => {
        ref.current = node
        contentRef(node)
      }}
      className={cn('vela-dropdown origin-top-right', styles.tasksPopover)}
      data-state={open ? 'open' : 'closed'}
      aria-hidden={!open || undefined}
      inert={!open}
      data-tasks-popover={threadId}
      data-overlay-layer="popover"
      role="dialog"
      aria-label={t('projects.threads.tasksAria')}
    >
      <div className={styles.tasksPopHead}>
        <span>{t('projects.threads.tasksHeading')}</span>
        <span className="tabular-nums">
          {todo.completed}/{todo.total}
        </span>
      </div>
      <NativeTodoList todo={todo} />
    </div>
  )
}

function resolveThreadStepText(
  thread: ProjectThreadRef,
  effectiveStatus: ProjectThreadStatus,
  terminal: HerdrTerminal | undefined,
  t: ReturnType<typeof useI18n>['t'],
): string {
  const liveMsg = terminal?.status?.msg?.trim()
  if (liveMsg) return liveMsg
  const liveTitle = terminal?.status?.title?.trim()
  if (liveTitle && liveTitle !== thread.title) return liveTitle
  if (effectiveStatus === 'waiting_human') {
    return t('projects.threads.stepWaiting')
  }
  if (effectiveStatus === 'working') {
    return thread.branch || t('projects.threads.stepWorking')
  }
  if (effectiveStatus === 'ready_for_review') {
    return thread.branch || t('projects.threads.stepReady')
  }
  if (thread.worktreeCleanedAt) {
    return t('projects.threads.stepWorktreeCleaned')
  }
  return thread.branch || t('projects.threads.stepDone')
}

export function OverviewThreadsTab(
  props: OverviewDecisionProps & {
    threads: readonly ProjectThreadRef[]
    terminalsByAddress: ReadonlyMap<string, HerdrTerminal>
    herdrContext?: ProjectHerdrStatusContext
    todosByThreadId: Readonly<Record<string, ProjectThreadTodoSummary | null>>
    worktreeMetaById: ReadonlyMap<string, ProjectThreadWorktreeMeta>
    searchOpen: boolean
    searchQuery: string
    onSearchQueryChange: (next: string) => void
    onOpenThread: (threadId: string) => void
    onCleanupWorktree?: (thread: ProjectThreadRef) => void
    worktreeCleanupBanner?: ProjectWorktreeCleanupBannerState
    activeWork?: ProjectActiveWorkProjection
    activeWorkError?: string
    onOpenMemory?: () => void
  },
) {
  const {
    threads,
    terminalsByAddress,
    herdrContext,
    todosByThreadId,
    worktreeMetaById,
    searchOpen,
    searchQuery,
    onSearchQueryChange,
    onOpenThread,
    onCleanupWorktree,
    worktreeCleanupBanner,
    activeWork,
    activeWorkError,
    onOpenMemory,
    ...decisionProps
  } = props
  const {
    pendingDecisionMessages = [],
    pendingProposals = [],
    pendingP2PApprovals = [],
  } = decisionProps
  const { t } = useI18n()
  const reduced = useReducedMotion() ?? false
  const [sortMode, setSortMode] = useState<ThreadsSortMode>('priority')
  const [collapsedGroups, setCollapsedGroups] = useState<
    Record<ProjectThreadStatus, boolean>
  >({
    waiting_human: false,
    working: false,
    ready_for_review: false,
    done: true,
  })
  const [openTasksPopId, setOpenTasksPopId] = useState<string | null>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const now = Date.now()

  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus()
  }, [searchOpen])

  const grouped = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    const entries = threads
      .map((thread) => {
        const terminal = terminalsByAddress.get(thread.terminalAddress)
        const effectiveStatus = resolveEffectiveThreadStatus(thread, terminal)
        const statusMark = resolveThreadStatusMark(
          thread,
          terminal,
          herdrContext,
        )
        const step = resolveThreadStepText(thread, effectiveStatus, terminal, t)
        return { thread, terminal, effectiveStatus, statusMark, step }
      })
      .filter(({ thread, step }) => {
        if (!q) return true
        return (
          thread.title.toLowerCase().includes(q) ||
          step.toLowerCase().includes(q) ||
          thread.engine.toLowerCase().includes(q) ||
          (thread.branch?.toLowerCase().includes(q) ?? false)
        )
      })
      .sort((a, b) => {
        if (a.thread.pinned !== b.thread.pinned) {
          return a.thread.pinned ? -1 : 1
        }
        if (sortMode === 'engine') {
          const engDiff = a.thread.engine.localeCompare(b.thread.engine)
          if (engDiff !== 0) return engDiff
        }
        return b.thread.updatedAt - a.thread.updatedAt
      })

    const buckets: Record<ProjectThreadStatus, typeof entries> = {
      waiting_human: [],
      working: [],
      ready_for_review: [],
      done: [],
    }
    for (const entry of entries) buckets[entry.effectiveStatus].push(entry)
    return buckets
  }, [threads, terminalsByAddress, herdrContext, searchQuery, sortMode, t])

  const groups = (
    [
      ['waiting_human', t('projects.threads.groupWaiting'), true],
      ['working', t('projects.threads.groupWorking'), false],
      ['ready_for_review', t('projects.threads.groupReady'), false],
      ['done', t('projects.threads.groupDone'), false],
    ] as const
  ).map(([status, label, waitingTone]) => ({
    status,
    label,
    items: grouped[status],
    waitingTone,
  }))

  const totalMatches =
    grouped.waiting_human.length +
    grouped.working.length +
    grouped.ready_for_review.length +
    grouped.done.length
  const hasPendingDecisions =
    pendingDecisionMessages.some(
      (m) => (m.decisions?.length ?? 0) > 0 && !m.decisionResolution,
    ) ||
    pendingProposals.some(
      (p) =>
        p.status === 'pending' &&
        p.items.some((item) => item.status === 'pending'),
    ) ||
    pendingP2PApprovals.some((r) => r.status === 'pending') ||
    grouped.waiting_human.length > 0

  return (
    <div className="flex flex-col gap-3" data-overview-threads-list="true">
      <div className={styles.threadsToolbar}>
        <div className="flex-1 min-w-0">
          <AnimatePresence initial={false}>
            {searchOpen ? (
              <motion.input
                key="threads-inline-search"
                ref={searchInputRef}
                type="text"
                className={cn(styles.inlineSearch, 'w-full')}
                value={searchQuery}
                placeholder={t('projects.threads.searchPlaceholder')}
                aria-label={t('projects.threads.searchPlaceholder')}
                {...velaFadeSlide(reduced, {
                  x: -6,
                  exitX: -4,
                  withExit: true,
                })}
                onChange={(e) => onSearchQueryChange(e.target.value)}
              />
            ) : null}
          </AnimatePresence>
        </div>
        <button
          type="button"
          className={styles.quietChip}
          data-threads-sort-toggle="true"
          onClick={() =>
            setSortMode((prev) => (prev === 'priority' ? 'engine' : 'priority'))
          }
        >
          <span>
            {sortMode === 'priority'
              ? t('projects.threads.sortPriority')
              : t('projects.threads.sortEngine')}
          </span>
          <ChevronDown size={12} aria-hidden="true" />
        </button>
      </div>

      <OverviewWorktreeCleanupBanner state={worktreeCleanupBanner} />

      <OverviewActiveWork
        activeWork={activeWork}
        activeWorkError={activeWorkError}
        onOpenMemory={onOpenMemory}
      />

      <OverviewPendingDecisions
        {...decisionProps}
        waitingThreads={grouped.waiting_human.map(({ thread, step }) => ({
          thread,
          step,
        }))}
        onOpenThread={onOpenThread}
      />

      {totalMatches === 0 && !hasPendingDecisions ? (
        <p className="m-0 py-8 px-2 text-center text-[12.5px] text-subtle">
          {searchQuery.trim()
            ? t('projects.threads.noMatches')
            : t('projects.threads.empty')}
        </p>
      ) : (
        groups.map((group) => {
          if (group.items.length === 0) return null
          const isCollapsed = collapsedGroups[group.status]
          return (
            <section
              key={group.status}
              className={styles.statusGroup}
              data-thread-group={group.status}
            >
              <button
                type="button"
                className={cn(
                  styles.groupBar,
                  group.waitingTone && styles.groupBarWaiting,
                )}
                aria-expanded={!isCollapsed}
                data-thread-group-toggle={group.status}
                onClick={() =>
                  setCollapsedGroups((prev) => ({
                    ...prev,
                    [group.status]: !prev[group.status],
                  }))
                }
              >
                <ChevronRight
                  size={13}
                  className={cn(
                    'flex-none transition-transform duration-[180ms] ease-vela-spring',
                    !isCollapsed && 'rotate-90',
                  )}
                  aria-hidden="true"
                />
                <span>{group.label}</span>
                <span className={styles.groupCount}>{group.items.length}</span>
              </button>

              <Collapsible open={!isCollapsed}>
                <div className="flex flex-col gap-[3px]">
                  {group.items.map(
                    ({
                      thread,
                      terminal,
                      effectiveStatus,
                      statusMark,
                      step,
                    }) => {
                      const todo = todosByThreadId[thread.id] ?? null
                      const hasNativeTodo = Boolean(todo && todo.total > 0)
                      const popOpen =
                        hasNativeTodo && openTasksPopId === thread.id
                      const pr = worktreeMetaById.get(thread.id)?.pr ?? null
                      const canCleanupRow = Boolean(
                        effectiveStatus === 'done' &&
                          thread.worktreePath?.trim() &&
                          !thread.worktreeCleanedAt &&
                          onCleanupWorktree,
                      )
                      const activityMs =
                        terminal?.status_ms ??
                        thread.updatedAt ??
                        thread.createdAt
                      const relTime = formatHerdrRelativeTime(
                        activityMs,
                        now,
                        t,
                      )

                      return (
                        <div key={thread.id} className={styles.threadRowWrap}>
                          <div className={styles.threadRow}>
                            <button
                              type="button"
                              className={styles.threadRowBtn}
                              data-thread-row={thread.id}
                              data-thread-status-mark={statusMark ?? 'idle'}
                              onClick={() => onOpenThread(thread.id)}
                            >
                              <AgentIcon engine={thread.engine} size={14} />
                              <div className={styles.threadRowMain}>
                                <span className={styles.threadRowTitle}>
                                  {thread.title}
                                </span>
                                <span className={styles.threadRowStep}>
                                  {step}
                                </span>
                              </div>
                            </button>
                            <div className={styles.threadRowRight}>
                              {hasNativeTodo && todo ? (
                                <button
                                  type="button"
                                  className={styles.progressPill}
                                  data-open={popOpen ? 'true' : undefined}
                                  data-no-tactile="true"
                                  data-thread-todo-pill={thread.id}
                                  aria-expanded={popOpen}
                                  title={t('projects.threads.todoPillTitle', {
                                    done: todo.completed,
                                    total: todo.total,
                                  })}
                                  onClick={() =>
                                    setOpenTasksPopId((cur) =>
                                      cur === thread.id ? null : thread.id,
                                    )
                                  }
                                >
                                  <ProgressRing
                                    done={todo.completed}
                                    total={todo.total}
                                  />
                                  <span>
                                    {todo.completed}/{todo.total}
                                  </span>
                                </button>
                              ) : pr ? (
                                <>
                                  <span
                                    className={styles.prPill}
                                    data-thread-pr-pill={pr.number}
                                    title={`#${pr.number} · ${pr.state}`}
                                  >
                                    <GitPullRequest
                                      size={11}
                                      aria-hidden="true"
                                    />
                                    <span>#{pr.number}</span>
                                    <span
                                      className={cn(
                                        'size-[6px] rounded-full',
                                        pr.ci === 'failing'
                                          ? 'bg-accent'
                                          : pr.ci === 'passing' ||
                                              pr.state === 'MERGED'
                                            ? 'bg-done'
                                            : 'bg-subtle',
                                      )}
                                      aria-hidden="true"
                                    />
                                  </span>
                                  <span className={styles.threadRowTime}>
                                    {relTime}
                                  </span>
                                </>
                              ) : (
                                <span className={styles.threadRowTime}>
                                  {relTime}
                                </span>
                              )}
                              {statusMark ? (
                                <StatusMark
                                  state={statusMark}
                                  size={statusMark === 'thinking' ? 11 : 12}
                                  tone={
                                    statusMark === 'blocked' ? 'accent' : 'live'
                                  }
                                  className="flex-none"
                                />
                              ) : null}
                              {canCleanupRow && onCleanupWorktree ? (
                                <button
                                  type="button"
                                  className="vela-tactile inline-flex items-center justify-center w-0 h-6 p-0 border-0 rounded-[6px] overflow-hidden bg-transparent text-subtle opacity-0 group-hover/row:w-6 group-hover/row:opacity-100 focus-visible:w-6 focus-visible:opacity-100 hover:bg-fill-quiet hover:text-ink cursor-default [transition:opacity_110ms_var(--vela-ease-standard),width_110ms_var(--vela-ease-standard),background-color_110ms_var(--vela-ease-standard),transform_90ms_var(--vela-ease-out)]"
                                  aria-label={t(
                                    'projects.thread.cleanupWorktree',
                                  )}
                                  title={t('projects.thread.cleanupWorktree')}
                                  data-thread-row-cleanup={thread.id}
                                  onClick={(event) => {
                                    event.stopPropagation()
                                    onCleanupWorktree(thread)
                                  }}
                                >
                                  <Trash2 size={12.5} aria-hidden="true" />
                                </button>
                              ) : null}
                            </div>
                          </div>
                          {hasNativeTodo && todo ? (
                            <TasksPopover
                              open={popOpen}
                              threadId={thread.id}
                              todo={todo}
                              onClose={() => setOpenTasksPopId(null)}
                            />
                          ) : null}
                        </div>
                      )
                    },
                  )}
                </div>
              </Collapsible>
            </section>
          )
        })
      )}
    </div>
  )
}
