/**
 * Main Projects v2 workspace page composing:
 * - Center Main Coordinator (`ProjectMainPane`)
 * - Right floating `Overview` card (`OverviewCard`: `Threads` 4-state rail,
 *   in-place pure-conversation drill-down, `Library` & `Routines` slots for E3)
 * - Fullscreen Thread Session Dialog (`ThreadFullscreenDialog` mounting REAL `<HerdrChatView />`)
 * - `ProjectInlineContext` provider for H1 host-projected `CanonicalDisplaySegment` pills/cards.
 */

import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import type {
  LibraryNode,
  P2PApprovalDecision,
  P2PApprovalRequest,
  ProjectAttachedOutput,
  ProjectPresenceView,
  ProjectThreadProposal,
  ProjectThreadRef,
  ProjectThreadStatus,
} from '../../shared/projects.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { LibraryPreviewDialog } from './library-preview-dialog.tsx'
import { OverviewCard, type OverviewTabId } from './overview-card.tsx'
import { OverviewLibraryTab } from './overview-library.tsx'
import { OverviewRoutinesTab } from './overview-routines.tsx'
import {
  ProjectInlineContext,
  type ProjectInlineContextValue,
} from './project-inline-context.tsx'
import { ProjectMainPane } from './project-main-pane.tsx'
import { buildLibraryNodeForAttachedArtifact } from './project-message-helpers.ts'
import {
  loadProjectMessages,
  loadProjectSubscriptions,
  reportProjectPresenceView,
  setProjectMainMessagesDraft,
} from './project-messages-store.ts'
import { projectStyles as styles } from './project-styles.ts'
import {
  NewThreadDialog,
  PreviousMainSessionsDialog,
  SendP2PMessageDialog,
} from './project-workspace-dialogs.tsx'
import {
  dismissProposedThreadV2,
  handoffProjectMain,
  resolveP2PApprovalV2,
  startAllProposedThreadsV2,
  startProposedThreadV2,
} from './projects-actions.ts'
import {
  computeProjectThreadCounts,
  loadProjectDetail,
  refreshProjectsList,
  resolveEffectiveThreadStatus,
  setProjectOverviewOpen,
  shallowEqual,
  useProjectsSelector,
} from './projects-store.ts'
import { useProjectThreadsWorktreeMeta } from './projects-worktree-meta.ts'
import { ThreadFullscreenDialog } from './thread-fullscreen-dialog.tsx'

export function ProjectWorkspacePage({
  slug,
  initialThreadId = null,
  initialThreadRequest = null,
  herdrSnapshot,
  sidebarCollapsed,
  isMac,
  librarySlot,
  routinesSlot,
  onToggleSidebar,
  onOpenProjectSettings,
}: {
  slug: string
  initialThreadId?: string | null
  initialThreadRequest?: { threadId: string | null; seq: number } | null
  herdrSnapshot?: HerdrSnapshot
  sidebarCollapsed: boolean
  isMac: boolean
  librarySlot?: ReactNode
  routinesSlot?: ReactNode
  onToggleSidebar?: () => void
  onOpenProjectSettings?: (slug: string) => void
}) {
  const { t } = useI18n()
  const storeSlice = useProjectsSelector(
    (snap) => ({
      projects: snap.projects,
      detail: snap.detailsBySlug[slug],
      listError: snap.error,
      detailError:
        snap.detailErrorsBySlug[slug] ??
        snap.detailsBySlug[slug]?.error ??
        null,
      overviewOpen: snap.overviewOpenBySlug[slug],
      resolvedProposalsById: snap.resolvedProposalsById,
      resolvedP2PById: snap.resolvedP2PById,
    }),
    shallowEqual,
  )

  const effectiveInitialThreadId =
    initialThreadRequest !== null
      ? initialThreadRequest.threadId
      : initialThreadId
  const [overviewTab, setOverviewTab] = useState<OverviewTabId>('threads')
  const [activeThreadId, setActiveThreadId] = useState<string | null>(
    effectiveInitialThreadId,
  )
  const appliedJumpSeqRef = useRef<number>(initialThreadRequest?.seq ?? 0)
  const shellRef = useRef<HTMLDivElement>(null)
  const [fullscreenThreadId, setFullscreenThreadId] = useState<string | null>(
    null,
  )
  const [newThreadOpen, setNewThreadOpen] = useState(false)
  const [prevMainsOpen, setPrevMainsOpen] = useState(false)
  const [sendP2POpen, setSendP2POpen] = useState(false)
  const [handoffBusy, setHandoffBusy] = useState(false)
  const [bannerError, setBannerError] = useState<string | null>(null)
  const [hasMainDraft, setHasMainDraft] = useState(false)
  const [windowFocused, setWindowFocused] = useState(() =>
    typeof document === 'undefined'
      ? true
      : document.visibilityState !== 'hidden',
  )
  const [previewArtifactNode, setPreviewArtifactNode] =
    useState<LibraryNode | null>(null)
  const [trackedSlug, setTrackedSlug] = useState(slug)

  if (trackedSlug !== slug) {
    setTrackedSlug(slug)
    setOverviewTab('threads')
    setActiveThreadId(effectiveInitialThreadId)
    appliedJumpSeqRef.current = initialThreadRequest?.seq ?? 0
    setFullscreenThreadId(null)
    setNewThreadOpen(false)
    setPrevMainsOpen(false)
    setSendP2POpen(false)
    setBannerError(null)
    setHasMainDraft(false)
    setPreviewArtifactNode(null)
  }

  useEffect(() => {
    if (initialThreadRequest) {
      if (initialThreadRequest.seq === appliedJumpSeqRef.current) return
      appliedJumpSeqRef.current = initialThreadRequest.seq
      if (initialThreadRequest.threadId) {
        setActiveThreadId(initialThreadRequest.threadId)
        setOverviewTab('threads')
        setProjectOverviewOpen(slug, true)
      }
      return
    }
    if (initialThreadId) {
      setActiveThreadId(initialThreadId)
      setOverviewTab('threads')
      setProjectOverviewOpen(slug, true)
    }
  }, [slug, initialThreadId, initialThreadRequest])

  useEffect(() => {
    void loadProjectDetail(slug)
    void loadProjectMessages(slug, 'channel')
    void loadProjectSubscriptions(slug)
  }, [slug])

  const project =
    storeSlice.detail?.project ??
    storeSlice.projects.find((item) => item.slug === slug)
  const threads = storeSlice.detail?.threads ?? []
  const todosByThreadId = storeSlice.detail?.todosByThreadId ?? {}
  const overviewOpen =
    storeSlice.overviewOpen ??
    (threads.length > 0 ||
      (storeSlice.detail?.pendingProposals.length ?? 0) > 0)

  const presenceThreadId =
    fullscreenThreadId ?? (overviewOpen ? activeThreadId : null)
  const presenceView: ProjectPresenceView = presenceThreadId
    ? 'thread'
    : 'channel'
  const effectiveMainDraft =
    windowFocused && !fullscreenThreadId && hasMainDraft

  // Sync Main Messages-mode composer draft with `HerdrClientPresence` (`setDraftTerminals`).
  const mainTerminalAddress = project?.mainTerminalAddress ?? null
  useEffect(() => {
    setProjectMainMessagesDraft(slug, mainTerminalAddress, effectiveMainDraft)
    return () => {
      setProjectMainMessagesDraft(slug, null, false)
    }
  }, [slug, mainTerminalAddress, effectiveMainDraft])

  // Report live presence view on project entry, thread drill-in/out, draft changes, and focus transitions.
  useEffect(() => {
    reportProjectPresenceView(slug, {
      view: windowFocused ? presenceView : 'none',
      threadId: windowFocused ? presenceThreadId : null,
      hasMainDraft: effectiveMainDraft,
    })
  }, [slug, windowFocused, presenceView, presenceThreadId, effectiveMainDraft])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onFocusReturn = () => {
      if (
        typeof document !== 'undefined' &&
        document.visibilityState === 'hidden'
      ) {
        setWindowFocused(false)
        return
      }
      setWindowFocused(true)
      reportProjectPresenceView(
        slug,
        {
          view: presenceView,
          threadId: presenceThreadId,
          hasMainDraft: !fullscreenThreadId && hasMainDraft,
        },
        { force: true },
      )
    }
    const onBlur = () => setWindowFocused(false)
    window.addEventListener('focus', onFocusReturn)
    window.addEventListener('blur', onBlur)
    document?.addEventListener('visibilitychange', onFocusReturn)
    return () => {
      window.removeEventListener('focus', onFocusReturn)
      window.removeEventListener('blur', onBlur)
      document?.removeEventListener('visibilitychange', onFocusReturn)
    }
  }, [slug, presenceView, presenceThreadId, fullscreenThreadId, hasMainDraft])

  useEffect(
    () => () => {
      setProjectMainMessagesDraft(slug, null, false)
      reportProjectPresenceView(slug, {
        view: 'none',
        threadId: null,
        hasMainDraft: false,
      })
    },
    [slug],
  )

  const terminalsByAddress = useMemo(() => {
    const map = new Map<string, HerdrTerminal>()
    for (const term of herdrSnapshot?.terminals ?? []) {
      map.set(term.address, term)
    }
    return map
  }, [herdrSnapshot?.terminals])

  const worktreeMetaById = useProjectThreadsWorktreeMeta(threads, herdrSnapshot)

  const mainTerminal = project?.mainTerminalAddress
    ? terminalsByAddress.get(project.mainTerminalAddress)
    : undefined

  const allProposals = useMemo<ProjectThreadProposal[]>(() => {
    const map = new Map<string, ProjectThreadProposal>()
    for (const p of storeSlice.detail?.pendingProposals ?? []) {
      map.set(p.id, p)
    }
    for (const p of Object.values(storeSlice.resolvedProposalsById)) {
      if (p.projectSlug === slug && !map.has(p.id)) {
        map.set(p.id, p)
      }
    }
    return [...map.values()].sort((a, b) => a.createdAt - b.createdAt)
  }, [
    storeSlice.detail?.pendingProposals,
    storeSlice.resolvedProposalsById,
    slug,
  ])

  const allP2PApprovals = useMemo<P2PApprovalRequest[]>(() => {
    const map = new Map<string, P2PApprovalRequest>()
    for (const req of storeSlice.detail?.pendingP2PApprovals ?? []) {
      map.set(req.id, req)
    }
    for (const req of Object.values(storeSlice.resolvedP2PById)) {
      if (req.fromProjectSlug === slug && !map.has(req.id)) {
        map.set(req.id, req)
      }
    }
    return [...map.values()].sort((a, b) => a.createdAt - b.createdAt)
  }, [storeSlice.detail?.pendingP2PApprovals, storeSlice.resolvedP2PById, slug])

  const projectNameBySlug = useMemo(() => {
    const map = new Map<string, string>()
    for (const p of storeSlice.projects) map.set(p.slug, p.name)
    if (project) map.set(project.slug, project.name)
    return map
  }, [storeSlice.projects, project])

  const openThread = useCallback(
    (threadId: string) => {
      setProjectOverviewOpen(slug, true)
      setOverviewTab('threads')
      setActiveThreadId(threadId)
    },
    [slug],
  )

  const handleStartProposalItem = useCallback(
    async (proposalId: string, itemId: string) => {
      await startProposedThreadV2(slug, proposalId, itemId)
    },
    [slug],
  )

  const handleDismissProposalItem = useCallback(
    async (proposalId: string, itemId: string) => {
      await dismissProposedThreadV2(slug, proposalId, itemId)
    },
    [slug],
  )

  const handleStartAllProposal = useCallback(
    async (proposalId: string) => {
      await startAllProposedThreadsV2(slug, proposalId)
    },
    [slug],
  )

  const handleResolveP2P = useCallback(
    async (approvalId: string, decision: P2PApprovalDecision) => {
      await resolveP2PApprovalV2(approvalId, decision, slug)
    },
    [slug],
  )

  const handleOpenArtifact = useCallback(
    (output: ProjectAttachedOutput, sourceThreadId?: string) => {
      const node = buildLibraryNodeForAttachedArtifact(output, sourceThreadId)
      if (node) setPreviewArtifactNode(node)
    },
    [],
  )

  const handleHandoffMain = useCallback(async () => {
    if (handoffBusy) return
    setHandoffBusy(true)
    setBannerError(null)
    try {
      await handoffProjectMain(slug)
    } catch (cause) {
      setBannerError(errorMessage(cause))
    } finally {
      setHandoffBusy(false)
    }
  }, [handoffBusy, slug])

  const inlineContextValue = useMemo<ProjectInlineContextValue>(() => {
    const threadsById = new Map<string, ProjectThreadRef>()
    const effectiveStatusById = new Map<string, ProjectThreadStatus>()
    for (const thread of threads) {
      threadsById.set(thread.id, thread)
      effectiveStatusById.set(
        thread.id,
        resolveEffectiveThreadStatus(
          thread,
          terminalsByAddress.get(thread.terminalAddress),
        ),
      )
    }
    const proposalsById = new Map(allProposals.map((p) => [p.id, p]))
    const p2pById = new Map(allP2PApprovals.map((r) => [r.id, r]))
    return {
      projectSlug: slug,
      projectName: project?.name ?? slug,
      projectNameBySlug,
      defaultThreadEngine:
        project?.engineDefaults.defaultThread.engine ?? 'codex',
      activeThreadId: overviewOpen ? activeThreadId : null,
      threadsById,
      effectiveStatusById,
      proposalsById,
      p2pById,
      onOpenThread: openThread,
      onStartProposalItem: handleStartProposalItem,
      onDismissProposalItem: handleDismissProposalItem,
      onStartAllProposal: handleStartAllProposal,
      onResolveP2P: handleResolveP2P,
      onOpenArtifact: handleOpenArtifact,
    }
  }, [
    threads,
    terminalsByAddress,
    allProposals,
    allP2PApprovals,
    slug,
    project,
    projectNameBySlug,
    overviewOpen,
    activeThreadId,
    openThread,
    handleStartProposalItem,
    handleDismissProposalItem,
    handleStartAllProposal,
    handleResolveP2P,
    handleOpenArtifact,
  ])

  const loadError = storeSlice.listError || storeSlice.detailError

  if (!project) {
    return (
      <div className={styles.shell} data-project-workspace-fallback={slug}>
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-muted text-[13px]">
          {loadError ? (
            <>
              <p
                className="m-0 max-w-[420px] text-accent-ink"
                role="alert"
                data-project-load-error={slug}
              >
                {loadError}
              </p>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-project-retry-btn={slug}
                onClick={() => {
                  void refreshProjectsList()
                  void loadProjectDetail(slug)
                }}
              >
                {t('common.action.retry')}
              </Button>
            </>
          ) : (
            <span>{t('projects.v2.workspace.loading')}</span>
          )}
        </div>
      </div>
    )
  }

  const pendingP2PCount = (storeSlice.detail?.pendingP2PApprovals ?? []).filter(
    (r) => r.status === 'pending',
  ).length
  const counts = computeProjectThreadCounts(
    threads,
    herdrSnapshot?.terminals,
    pendingP2PCount,
  )
  const otherProjects = storeSlice.projects.filter(
    (p) => p.slug !== project.slug,
  )
  const fullscreenThread = fullscreenThreadId
    ? (threads.find((item) => item.id === fullscreenThreadId) ?? null)
    : null

  return (
    <ProjectInlineContext.Provider value={inlineContextValue}>
      <div
        ref={shellRef}
        className={styles.shell}
        data-project-workspace={project.slug}
      >
        <ProjectMainPane
          project={project}
          mainTerminal={mainTerminal}
          herdrSnapshot={herdrSnapshot}
          proposals={allProposals}
          p2pApprovals={allP2PApprovals}
          projectNameBySlug={projectNameBySlug}
          sidebarCollapsed={sidebarCollapsed}
          isMac={isMac}
          overviewOpen={overviewOpen}
          waitingCount={counts.waiting}
          hasOtherProjects={otherProjects.length > 0}
          shortcutsDisabled={fullscreenThread !== null}
          handoffBusy={handoffBusy}
          bannerError={bannerError || loadError}
          onToggleSidebar={onToggleSidebar}
          onToggleOverview={() => setProjectOverviewOpen(slug, !overviewOpen)}
          onOpenSettings={onOpenProjectSettings}
          onHandoffMain={() => void handleHandoffMain()}
          onOpenPreviousMains={() => setPrevMainsOpen(true)}
          onOpenSendP2P={() => setSendP2POpen(true)}
          onMainDraftChange={setHasMainDraft}
          onOpenThread={openThread}
          onStartProposalItem={handleStartProposalItem}
          onDismissProposalItem={handleDismissProposalItem}
          onStartAllProposal={handleStartAllProposal}
          onResolveP2P={handleResolveP2P}
        />

        <OverviewCard
          key={project.slug}
          project={project}
          open={overviewOpen}
          activeTab={overviewTab}
          onTabChange={setOverviewTab}
          threads={threads}
          activeThreadId={activeThreadId}
          fullscreenThreadId={fullscreenThreadId}
          terminalsByAddress={terminalsByAddress}
          sleepingByAddress={herdrSnapshot?.sleeping}
          todosByThreadId={todosByThreadId}
          worktreeMetaById={worktreeMetaById}
          pendingProposals={storeSlice.detail?.pendingProposals ?? []}
          pendingP2PApprovals={storeSlice.detail?.pendingP2PApprovals ?? []}
          projectNameBySlug={projectNameBySlug}
          shellRef={shellRef}
          librarySlot={
            librarySlot ?? (
              <OverviewLibraryTab
                project={project}
                threads={threads}
                onOpenThread={openThread}
              />
            )
          }
          routinesSlot={
            routinesSlot ?? <OverviewRoutinesTab project={project} />
          }
          onSelectThread={openThread}
          onBackToThreads={() => setActiveThreadId(null)}
          onOpenNewThread={() => setNewThreadOpen(true)}
          onOpenFullscreen={(threadId) => setFullscreenThreadId(threadId)}
          onClose={() => setProjectOverviewOpen(slug, false)}
          onStartProposalItem={handleStartProposalItem}
          onDismissProposalItem={handleDismissProposalItem}
          onStartAllProposal={handleStartAllProposal}
          onResolveP2P={handleResolveP2P}
        />

        <LibraryPreviewDialog
          projectSlug={project.slug}
          node={previewArtifactNode}
          threads={threads}
          onClose={() => setPreviewArtifactNode(null)}
          onOpenThread={openThread}
        />

        <ThreadFullscreenDialog
          projectSlug={project.slug}
          thread={fullscreenThread}
          terminal={
            fullscreenThread
              ? terminalsByAddress.get(fullscreenThread.terminalAddress)
              : undefined
          }
          herdrSnapshot={herdrSnapshot}
          isMac={isMac}
          onClose={() => setFullscreenThreadId(null)}
        />

        <NewThreadDialog
          open={newThreadOpen}
          project={project}
          onOpenChange={setNewThreadOpen}
          onCreated={(created) => openThread(created.id)}
        />

        <PreviousMainSessionsDialog
          open={prevMainsOpen}
          sessions={project.previousMainSessions ?? []}
          onOpenChange={setPrevMainsOpen}
        />

        <SendP2PMessageDialog
          open={sendP2POpen}
          fromProject={project}
          otherProjects={otherProjects}
          onOpenChange={setSendP2POpen}
        />
      </div>
    </ProjectInlineContext.Provider>
  )
}
