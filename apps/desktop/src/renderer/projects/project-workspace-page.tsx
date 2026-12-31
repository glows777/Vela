/**
 * Main Projects workspace page composing:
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
import {
  isLocalProjectHostId,
  LOCAL_PROJECT_HOST_ID,
  type ProjectKey,
} from '../../shared/remote-hosts.ts'
import type { SessionArtifactItem } from '../artifacts/artifact-types.ts'
import { buildProjectLibraryArtifactItem } from '../artifacts/project-message-artifacts.ts'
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
import type { ProjectConversationViewMode } from './project-message-controls.tsx'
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
  dismissProposedThread,
  handoffProjectMain,
  resolveP2PApproval,
  startAllProposedThreads,
  startProposedThread,
} from './projects-actions.ts'
import {
  computeProjectThreadCounts,
  getProjectsStoreSnapshot,
  loadProjectDetail,
  type ProjectSidebarStatusMark,
  projectHostIdOf,
  projectRecordKey,
  refreshProjectsList,
  refreshRemoteHostProjects,
  resolveEffectiveThreadStatus,
  resolveThreadStatusMark,
  setProjectOverviewOpen,
  shallowEqual,
  splitProjectKey,
  useProjectsSelector,
} from './projects-store.ts'
import { useProjectThreadsWorktreeMeta } from './projects-worktree-meta.ts'
import { RemoteHostStrip } from './remote-host-strip.tsx'
import { useRemoteHostsSelector } from './remote-hosts-store.ts'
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
  onOpenRemoteHostsSettings,
}: {
  slug: ProjectKey
  initialThreadId?: string | null
  initialThreadRequest?: { threadId: string | null; seq: number } | null
  herdrSnapshot?: HerdrSnapshot
  sidebarCollapsed: boolean
  isMac: boolean
  librarySlot?: ReactNode
  routinesSlot?: ReactNode
  onToggleSidebar?: () => void
  onOpenProjectSettings?: (projectKey: ProjectKey) => void
  onOpenRemoteHostsSettings?: () => void
}) {
  const { t } = useI18n()
  const parsedKey = splitProjectKey(slug)
  const projectKey = parsedKey.key
  const isRemote = parsedKey.isRemote
  const remoteHost = useRemoteHostsSelector((snap) =>
    isRemote && parsedKey.hostId
      ? snap.hosts.find((h) => h.id === parsedKey.hostId)
      : undefined,
  )
  const storeSlice = useProjectsSelector(
    (snap) => ({
      projects: snap.projects,
      detail: snap.detailsByKey[projectKey],
      listError: snap.error,
      detailError:
        snap.detailErrorsByKey[projectKey] ??
        snap.detailsByKey[projectKey]?.error ??
        null,
      hostRefreshError:
        isRemote && parsedKey.hostId
          ? (snap.hostErrorsByHostId[parsedKey.hostId] ?? null)
          : null,
      overviewOpen: snap.overviewOpenByKey[projectKey],
      resolvedProposals: snap.resolvedProposalsByKey[projectKey],
      resolvedP2P: snap.resolvedP2PByKey[projectKey],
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
  const threadModalSeqRef = useRef(0)
  const mainLibraryArtifactSeqRef = useRef(0)
  const [threadModal, setThreadModal] = useState<{
    threadId: string
    initialViewMode: ProjectConversationViewMode
    initialArtifactId: string | null
    extraArtifact: SessionArtifactItem | null
    openedForArtifact: boolean
    requestSeq: number
  } | null>(null)
  const [requestedMainLibraryArtifact, setRequestedMainLibraryArtifact] =
    useState<{ item: SessionArtifactItem; seq: number } | null>(null)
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
    setThreadModal(null)
    setRequestedMainLibraryArtifact(null)
    setNewThreadOpen(false)
    setPrevMainsOpen(false)
    setSendP2POpen(false)
    setBannerError(null)
    setHasMainDraft(false)
    setPreviewArtifactNode(null)
  }
  const fullscreenThreadId = threadModal?.threadId ?? null

  useEffect(() => {
    if (initialThreadRequest) {
      if (initialThreadRequest.seq === appliedJumpSeqRef.current) return
      appliedJumpSeqRef.current = initialThreadRequest.seq
      if (initialThreadRequest.threadId) {
        setActiveThreadId(initialThreadRequest.threadId)
        setOverviewTab('threads')
        setProjectOverviewOpen(projectKey, true)
      }
      return
    }
    if (initialThreadId) {
      setActiveThreadId(initialThreadId)
      setOverviewTab('threads')
      setProjectOverviewOpen(projectKey, true)
    }
  }, [projectKey, initialThreadId, initialThreadRequest])

  const remoteHostState = remoteHost?.status.state
  const isRemoteOffline = Boolean(
    isRemote && remoteHost && remoteHost.status.state !== 'connected',
  )
  const prevRemoteHostStateRef = useRef<string | undefined>(remoteHostState)

  useEffect(() => {
    if (isRemoteOffline) return
    void loadProjectDetail(projectKey)
    void loadProjectMessages(projectKey, 'channel')
    void loadProjectSubscriptions(projectKey)
  }, [projectKey, isRemoteOffline])

  const project =
    storeSlice.detail?.project ??
    storeSlice.projects.find((item) => projectRecordKey(item) === projectKey)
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
    setProjectMainMessagesDraft(
      projectKey,
      mainTerminalAddress,
      effectiveMainDraft,
    )
    return () => {
      setProjectMainMessagesDraft(projectKey, null, false)
    }
  }, [projectKey, mainTerminalAddress, effectiveMainDraft])

  // Report live presence view on project entry, thread drill-in/out, draft
  // changes, focus transitions, and remote host connect/reconnect.
  useEffect(() => {
    const prevRemoteState = prevRemoteHostStateRef.current
    prevRemoteHostStateRef.current = remoteHostState
    if (isRemoteOffline) return
    const justConnected =
      isRemote &&
      remoteHostState === 'connected' &&
      prevRemoteState !== 'connected'
    reportProjectPresenceView(
      projectKey,
      {
        view: windowFocused ? presenceView : 'none',
        threadId: windowFocused ? presenceThreadId : null,
        hasMainDraft: effectiveMainDraft,
      },
      justConnected ? { force: true } : undefined,
    )
  }, [
    projectKey,
    isRemote,
    isRemoteOffline,
    remoteHostState,
    windowFocused,
    presenceView,
    presenceThreadId,
    effectiveMainDraft,
  ])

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
        projectKey,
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
  }, [
    projectKey,
    presenceView,
    presenceThreadId,
    fullscreenThreadId,
    hasMainDraft,
  ])

  useEffect(
    () => () => {
      setProjectMainMessagesDraft(projectKey, null, false)
      reportProjectPresenceView(projectKey, {
        view: 'none',
        threadId: null,
        hasMainDraft: false,
      })
    },
    [projectKey],
  )

  const terminalsByAddress = useMemo(() => {
    const map = new Map<string, HerdrTerminal>()
    for (const term of herdrSnapshot?.terminals ?? []) {
      map.set(term.address, term)
    }
    return map
  }, [herdrSnapshot?.terminals])

  const worktreeMetaById = useProjectThreadsWorktreeMeta(
    threads,
    herdrSnapshot,
    isRemote,
  )

  const mainTerminal = project?.mainTerminalAddress
    ? terminalsByAddress.get(project.mainTerminalAddress)
    : undefined

  const allProposals = useMemo<ProjectThreadProposal[]>(() => {
    const map = new Map<string, ProjectThreadProposal>()
    for (const p of storeSlice.detail?.pendingProposals ?? []) {
      map.set(p.id, p)
    }
    for (const p of Object.values(storeSlice.resolvedProposals ?? {})) {
      if (!map.has(p.id)) map.set(p.id, p)
    }
    return [...map.values()].sort((a, b) => a.createdAt - b.createdAt)
  }, [storeSlice.detail?.pendingProposals, storeSlice.resolvedProposals])

  const allP2PApprovals = useMemo<P2PApprovalRequest[]>(() => {
    const map = new Map<string, P2PApprovalRequest>()
    for (const req of storeSlice.detail?.pendingP2PApprovals ?? []) {
      map.set(req.id, req)
    }
    for (const req of Object.values(storeSlice.resolvedP2P ?? {})) {
      if (!map.has(req.id)) map.set(req.id, req)
    }
    return [...map.values()].sort((a, b) => a.createdAt - b.createdAt)
  }, [storeSlice.detail?.pendingP2PApprovals, storeSlice.resolvedP2P])

  const currentHostId = parsedKey.hostId ?? LOCAL_PROJECT_HOST_ID
  const projectNameBySlug = useMemo(() => {
    const map = new Map<string, string>()
    for (const p of storeSlice.projects) {
      if (projectHostIdOf(p) === currentHostId) map.set(p.slug, p.name)
    }
    if (project) map.set(project.slug, project.name)
    return map
  }, [storeSlice.projects, project, currentHostId])

  const openThread = useCallback(
    (threadId: string) => {
      setProjectOverviewOpen(projectKey, true)
      setOverviewTab('threads')
      setActiveThreadId(threadId)
      if (isRemoteOffline) return
      const loadedThreads =
        getProjectsStoreSnapshot().detailsByKey[projectKey]?.threads
      if (!loadedThreads?.some((item) => item.id === threadId)) {
        void loadProjectDetail(projectKey, { force: true })
      }
    },
    [projectKey, isRemoteOffline],
  )

  const handleStartProposalItem = useCallback(
    async (proposalId: string, itemId: string) => {
      await startProposedThread(projectKey, proposalId, itemId)
    },
    [projectKey],
  )

  const handleDismissProposalItem = useCallback(
    async (proposalId: string, itemId: string) => {
      await dismissProposedThread(projectKey, proposalId, itemId)
    },
    [projectKey],
  )

  const handleStartAllProposal = useCallback(
    async (proposalId: string) => {
      await startAllProposedThreads(projectKey, proposalId)
    },
    [projectKey],
  )

  const handleResolveP2P = useCallback(
    async (approvalId: string, decision: P2PApprovalDecision) => {
      await resolveP2PApproval(approvalId, decision, projectKey)
    },
    [projectKey],
  )

  const handleOpenFullscreenThread = useCallback((threadId: string) => {
    threadModalSeqRef.current += 1
    setThreadModal({
      threadId,
      initialViewMode: 'messages',
      initialArtifactId: null,
      extraArtifact: null,
      openedForArtifact: false,
      requestSeq: threadModalSeqRef.current,
    })
  }, [])

  const handleOpenThreadArtifact = useCallback(
    (
      threadId: string,
      opts: {
        artifactId: string
        viewMode: ProjectConversationViewMode
        item?: SessionArtifactItem
      },
    ) => {
      threadModalSeqRef.current += 1
      setThreadModal({
        threadId,
        initialViewMode: opts.viewMode,
        initialArtifactId: opts.artifactId || opts.item?.id || null,
        extraArtifact: opts.item ?? null,
        openedForArtifact: true,
        requestSeq: threadModalSeqRef.current,
      })
    },
    [],
  )

  const handleOpenLibraryNode = useCallback(
    (node: LibraryNode, revealPath?: string | null): boolean => {
      const artifactItem = buildProjectLibraryArtifactItem(
        projectKey,
        node,
        revealPath,
      )
      if (!artifactItem) return false
      if (
        node.sourceThreadId &&
        threads.some((item) => item.id === node.sourceThreadId)
      ) {
        threadModalSeqRef.current += 1
        setThreadModal({
          threadId: node.sourceThreadId,
          initialViewMode: 'messages',
          initialArtifactId: artifactItem.id,
          extraArtifact: artifactItem,
          openedForArtifact: true,
          requestSeq: threadModalSeqRef.current,
        })
        return true
      }
      mainLibraryArtifactSeqRef.current += 1
      setRequestedMainLibraryArtifact({
        item: artifactItem,
        seq: mainLibraryArtifactSeqRef.current,
      })
      return true
    },
    [projectKey, threads],
  )

  const handleOpenArtifact = useCallback(
    (output: ProjectAttachedOutput, sourceThreadId?: string) => {
      const node = buildLibraryNodeForAttachedArtifact(output, sourceThreadId)
      if (!node) return
      if (handleOpenLibraryNode(node)) return
      setPreviewArtifactNode(node)
    },
    [handleOpenLibraryNode],
  )

  const handleHandoffMain = useCallback(async () => {
    if (handoffBusy) return
    setHandoffBusy(true)
    setBannerError(null)
    try {
      await handoffProjectMain(projectKey)
    } catch (cause) {
      setBannerError(errorMessage(cause))
    } finally {
      setHandoffBusy(false)
    }
  }, [handoffBusy, projectKey])

  const inlineContextValue = useMemo<ProjectInlineContextValue>(() => {
    const threadsById = new Map<string, ProjectThreadRef>()
    const effectiveStatusById = new Map<string, ProjectThreadStatus>()
    const statusMarkById = new Map<string, ProjectSidebarStatusMark | null>()
    for (const thread of threads) {
      const terminal = terminalsByAddress.get(thread.terminalAddress)
      threadsById.set(thread.id, thread)
      effectiveStatusById.set(
        thread.id,
        resolveEffectiveThreadStatus(thread, terminal),
      )
      statusMarkById.set(
        thread.id,
        resolveThreadStatusMark(thread, terminal, herdrSnapshot),
      )
    }
    const proposalsById = new Map(allProposals.map((p) => [p.id, p]))
    const p2pById = new Map(allP2PApprovals.map((r) => [r.id, r]))
    return {
      projectSlug: parsedKey.projectSlug,
      projectName: project?.name ?? parsedKey.projectSlug,
      isRemote,
      projectNameBySlug,
      defaultThreadEngine:
        project?.engineDefaults.defaultThread.engine ?? 'codex',
      activeThreadId: overviewOpen ? activeThreadId : null,
      threadsById,
      effectiveStatusById,
      statusMarkById,
      proposalsById,
      p2pById,
      libraryRootPath: storeSlice.detail?.libraryRootPath,
      linkedFolders: storeSlice.detail?.linkedFolders,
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
    herdrSnapshot,
    allProposals,
    allP2PApprovals,
    parsedKey.projectSlug,
    isRemote,
    project,
    storeSlice.detail?.libraryRootPath,
    storeSlice.detail?.linkedFolders,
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
  const retryRemoteRefresh =
    isRemote && parsedKey.hostId
      ? () => refreshRemoteHostProjects(parsedKey.hostId!)
      : undefined

  if (!project) {
    return (
      <div
        className={styles.shell}
        data-project-workspace-fallback={projectKey}
      >
        <div className="flex flex-1 flex-col min-w-0 min-h-0">
          {remoteHost &&
          (remoteHost.status.state !== 'connected' ||
            remoteHost.status.projectsError ||
            storeSlice.hostRefreshError) ? (
            <RemoteHostStrip
              host={remoteHost}
              refreshError={storeSlice.hostRefreshError}
              onRetryRefresh={retryRemoteRefresh}
              onOpenSettings={onOpenRemoteHostsSettings}
            />
          ) : null}
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-muted text-[13px]">
            {loadError ? (
              <>
                <p
                  className="m-0 max-w-[420px] text-accent-ink"
                  role="alert"
                  data-project-load-error={projectKey}
                >
                  {loadError}
                </p>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  data-project-retry-btn={projectKey}
                  onClick={() => {
                    void refreshProjectsList()
                    void loadProjectDetail(projectKey)
                  }}
                >
                  {t('common.action.retry')}
                </Button>
              </>
            ) : (
              <span>{t('projects.workspace.loading')}</span>
            )}
          </div>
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
    (p) =>
      projectRecordKey(p) !== projectKey &&
      projectHostIdOf(p) === currentHostId,
  )
  const fullscreenThread = fullscreenThreadId
    ? (threads.find((item) => item.id === fullscreenThreadId) ?? null)
    : null
  const isRemoteProject = !isLocalProjectHostId(project.hostId)

  return (
    <ProjectInlineContext.Provider value={inlineContextValue}>
      <div
        ref={shellRef}
        className={styles.shell}
        data-project-workspace={projectKey}
      >
        <ProjectMainPane
          project={project}
          remoteHost={remoteHost}
          hostRefreshError={storeSlice.hostRefreshError}
          onRetryRemoteRefresh={retryRemoteRefresh}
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
          onToggleOverview={() =>
            setProjectOverviewOpen(projectKey, !overviewOpen)
          }
          onOpenSettings={onOpenProjectSettings}
          onOpenRemoteHostsSettings={onOpenRemoteHostsSettings}
          onHandoffMain={() => void handleHandoffMain()}
          onOpenPreviousMains={() => setPrevMainsOpen(true)}
          onOpenSendP2P={() => setSendP2POpen(true)}
          onMainDraftChange={setHasMainDraft}
          requestedLibraryArtifact={requestedMainLibraryArtifact}
          onOpenThread={openThread}
          onStartProposalItem={handleStartProposalItem}
          onDismissProposalItem={handleDismissProposalItem}
          onStartAllProposal={handleStartAllProposal}
          onResolveP2P={handleResolveP2P}
        />

        <OverviewCard
          key={projectKey}
          project={project}
          isRemoteOffline={isRemoteOffline}
          open={overviewOpen}
          activeTab={overviewTab}
          onTabChange={setOverviewTab}
          threads={threads}
          activeThreadId={activeThreadId}
          fullscreenThreadId={fullscreenThreadId}
          terminalsByAddress={terminalsByAddress}
          herdrSnapshot={herdrSnapshot}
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
                onOpenLibraryNode={handleOpenLibraryNode}
              />
            )
          }
          routinesSlot={
            routinesSlot ?? <OverviewRoutinesTab project={project} />
          }
          onSelectThread={openThread}
          onBackToThreads={() => setActiveThreadId(null)}
          onOpenNewThread={() => setNewThreadOpen(true)}
          onOpenFullscreen={handleOpenFullscreenThread}
          onOpenThreadArtifact={handleOpenThreadArtifact}
          onClose={() => setProjectOverviewOpen(projectKey, false)}
          onStartProposalItem={handleStartProposalItem}
          onDismissProposalItem={handleDismissProposalItem}
          onStartAllProposal={handleStartAllProposal}
          onResolveP2P={handleResolveP2P}
        />

        <LibraryPreviewDialog
          projectSlug={projectKey}
          node={previewArtifactNode}
          threads={threads}
          onClose={() => setPreviewArtifactNode(null)}
          onOpenThread={openThread}
        />

        <ThreadFullscreenDialog
          projectSlug={projectKey}
          isRemoteProject={isRemoteProject}
          isRemoteOffline={isRemoteOffline}
          thread={fullscreenThread}
          terminal={
            fullscreenThread
              ? terminalsByAddress.get(fullscreenThread.terminalAddress)
              : undefined
          }
          herdrSnapshot={herdrSnapshot}
          isMac={isMac}
          initialViewMode={threadModal?.initialViewMode}
          initialArtifactId={threadModal?.initialArtifactId}
          extraArtifact={threadModal?.extraArtifact}
          openedForArtifact={threadModal?.openedForArtifact}
          requestSeq={threadModal?.requestSeq}
          onClose={() => setThreadModal(null)}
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
