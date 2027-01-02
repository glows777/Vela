/**
 * Main Projects workspace page composing:
 * - Center Main Coordinator (`ProjectMainPane`)
 * - Right floating `Overview` card (`OverviewCard`)
 * - Fullscreen Thread Session Dialog (`ThreadFullscreenDialog`)
 * - `ProjectInlineContext` provider for H1 host-projected inline segments.
 */

import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { HerdrSnapshot } from '../../shared/herdr.ts'
import type {
  LibraryNode,
  P2PApprovalDecision,
  ProjectAttachedOutput,
  ProjectDecisionSelection,
  ProjectPresenceView,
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
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { LibraryPreviewDialog } from './library-preview-dialog.tsx'
import {
  OverviewCard,
  type OverviewTabId,
  PROJECT_OVERVIEW_OVERLAY_BREAKPOINT,
} from './overview-card.tsx'
import { OverviewLibraryTab } from './overview-library.tsx'
import { OverviewRoutinesTab } from './overview-routines.tsx'
import { useProjectDialogAsync } from './project-dialog-footer.tsx'
import {
  ProjectInlineContext,
  type ProjectInlineContextValue,
} from './project-inline-context.tsx'
import { ProjectMainPane } from './project-main-pane.tsx'
import type { ProjectConversationViewMode } from './project-message-controls.tsx'
import { buildLibraryNodeForAttachedArtifact } from './project-message-helpers.ts'
import {
  EMPTY_MESSAGE_FEED,
  loadProjectMessages,
  loadProjectSubscriptions,
  projectDecisionBusyKey,
  projectMessageFeedKey,
  reportProjectPresenceView,
  setProjectMainMessagesDraft,
  submitProjectDecisionV3,
  useProjectMessagesSelector,
} from './project-messages-store.ts'
import { mergePendingDecisionMessages } from './project-store-reducers.ts'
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

function mergeUniqueByCreatedAt<T extends { id: string; createdAt: number }>(
  pending: readonly T[] | undefined,
  resolved: Readonly<Record<string, T>> | undefined,
): T[] {
  const map = new Map<string, T>()
  for (const item of pending ?? []) map.set(item.id, item)
  for (const item of Object.values(resolved ?? {})) {
    if (!map.has(item.id)) map.set(item.id, item)
  }
  return [...map.values()].sort((a, b) => a.createdAt - b.createdAt)
}

type ThreadModalState = {
  threadId: string
  initialViewMode: ProjectConversationViewMode
  initialArtifactId: string | null
  extraArtifact: SessionArtifactItem | null
  openedForArtifact: boolean
  requestSeq: number
}

export function ProjectWorkspacePage(props: {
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
  const {
    slug,
    initialThreadId = null,
    initialThreadRequest = null,
    herdrSnapshot,
  } = props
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
  const jumpMessageSeqRef = useRef(0)
  const [threadModal, setThreadModal] = useState<ThreadModalState | null>(null)
  const [requestedMainLibraryArtifact, setRequestedMainLibraryArtifact] =
    useState<{ item: SessionArtifactItem; seq: number } | null>(null)
  const [jumpMessageRequest, setJumpMessageRequest] = useState<{
    messageId: string
    seq: number
  } | null>(null)
  const [auxDialog, setAuxDialog] = useState<
    'new-thread' | 'prev-mains' | 'send-p2p' | null
  >(null)
  const handoffAction = useProjectDialogAsync()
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
    setJumpMessageRequest(null)
    setAuxDialog(null)
    handoffAction.setError('')
    setHasMainDraft(false)
    setPreviewArtifactNode(null)
  }
  const fullscreenThreadId = threadModal?.threadId ?? null

  useEffect(() => {
    let targetId = initialThreadId
    if (initialThreadRequest) {
      if (initialThreadRequest.seq === appliedJumpSeqRef.current) return
      appliedJumpSeqRef.current = initialThreadRequest.seq
      targetId = initialThreadRequest.threadId
    }
    if (!targetId) return
    setActiveThreadId(targetId)
    setOverviewTab('threads')
    setProjectOverviewOpen(projectKey, true)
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
  const channelFeedKey = projectMessageFeedKey(projectKey, 'channel')
  const { channelMessages, pagePendingDecisions, submittingDecisionKeys } =
    useProjectMessagesSelector((snap) => ({
      channelMessages: (snap.feedsByKey[channelFeedKey] ?? EMPTY_MESSAGE_FEED)
        .messages,
      pagePendingDecisions: snap.pendingDecisionsByProjectKey[projectKey],
      submittingDecisionKeys: snap.submittingDecisionKeys,
    }))
  const infoPendingDecisions = storeSlice.detail?.pendingDecisions
  const pendingDecisionMessages = useMemo(
    () =>
      mergePendingDecisionMessages(
        mergePendingDecisionMessages(
          infoPendingDecisions ?? [],
          pagePendingDecisions ?? [],
        ),
        channelMessages,
      ),
    [infoPendingDecisions, pagePendingDecisions, channelMessages],
  )
  const isDecisionSubmitting = useCallback(
    (messageId: string) =>
      Boolean(
        submittingDecisionKeys[projectDecisionBusyKey(projectKey, messageId)],
      ),
    [projectKey, submittingDecisionKeys],
  )
  const handleSubmitDecision = useCallback(
    async (messageId: string, selections: ProjectDecisionSelection[]) => {
      await submitProjectDecisionV3(projectKey, messageId, selections)
    },
    [projectKey],
  )
  const handleJumpToMessage = useCallback(
    (messageId: string) => {
      if (
        typeof window !== 'undefined' &&
        window.innerWidth <= PROJECT_OVERVIEW_OVERLAY_BREAKPOINT
      ) {
        setProjectOverviewOpen(projectKey, false)
      }
      jumpMessageSeqRef.current += 1
      setJumpMessageRequest({ messageId, seq: jumpMessageSeqRef.current })
    },
    [projectKey],
  )

  const overviewOpen =
    storeSlice.overviewOpen ??
    (threads.length > 0 ||
      (storeSlice.detail?.pendingProposals.length ?? 0) > 0 ||
      pendingDecisionMessages.length > 0)

  const presenceThreadId =
    fullscreenThreadId ?? (overviewOpen ? activeThreadId : null)
  const presenceView: ProjectPresenceView = presenceThreadId
    ? 'thread'
    : 'channel'
  const effectiveMainDraft =
    windowFocused && !fullscreenThreadId && hasMainDraft
  const mainTerminalAddress = project?.mainTerminalAddress ?? null

  useEffect(() => {
    setProjectMainMessagesDraft(
      projectKey,
      mainTerminalAddress,
      effectiveMainDraft,
    )
    return () => setProjectMainMessagesDraft(projectKey, null, false)
  }, [projectKey, mainTerminalAddress, effectiveMainDraft])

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

  const terminalsByAddress = useMemo(
    () =>
      new Map(
        (herdrSnapshot?.terminals ?? []).map((term) => [term.address, term]),
      ),
    [herdrSnapshot?.terminals],
  )
  const worktreeMetaById = useProjectThreadsWorktreeMeta(
    threads,
    herdrSnapshot,
    isRemote,
  )
  const mainTerminal = project?.mainTerminalAddress
    ? terminalsByAddress.get(project.mainTerminalAddress)
    : undefined

  const allProposals = useMemo(
    () =>
      mergeUniqueByCreatedAt(
        storeSlice.detail?.pendingProposals,
        storeSlice.resolvedProposals,
      ),
    [storeSlice.detail?.pendingProposals, storeSlice.resolvedProposals],
  )
  const allP2PApprovals = useMemo(
    () =>
      mergeUniqueByCreatedAt(
        storeSlice.detail?.pendingP2PApprovals,
        storeSlice.resolvedP2P,
      ),
    [storeSlice.detail?.pendingP2PApprovals, storeSlice.resolvedP2P],
  )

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

  const cardActions = useMemo(
    () => ({
      onStartProposalItem: (proposalId: string, itemId: string) =>
        startProposedThread(projectKey, proposalId, itemId).then(() => {}),
      onDismissProposalItem: (proposalId: string, itemId: string) =>
        dismissProposedThread(projectKey, proposalId, itemId).then(() => {}),
      onStartAllProposal: (proposalId: string) =>
        startAllProposedThreads(projectKey, proposalId).then(() => {}),
      onResolveP2P: (approvalId: string, decision: P2PApprovalDecision) =>
        resolveP2PApproval(approvalId, decision, projectKey).then(() => {}),
    }),
    [projectKey],
  )

  const openThreadModal = useCallback(
    (
      threadId: string,
      opts: Partial<Omit<ThreadModalState, 'threadId' | 'requestSeq'>> = {},
    ) => {
      threadModalSeqRef.current += 1
      setThreadModal({
        threadId,
        initialViewMode: opts.initialViewMode ?? 'messages',
        initialArtifactId: opts.initialArtifactId ?? null,
        extraArtifact: opts.extraArtifact ?? null,
        openedForArtifact: opts.openedForArtifact ?? false,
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
        openThreadModal(node.sourceThreadId, {
          initialArtifactId: artifactItem.id,
          extraArtifact: artifactItem,
          openedForArtifact: true,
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
    [projectKey, threads, openThreadModal],
  )

  const handleOpenArtifact = useCallback(
    (output: ProjectAttachedOutput, sourceThreadId?: string) => {
      const node = buildLibraryNodeForAttachedArtifact(output, sourceThreadId)
      if (!node) return
      if (!handleOpenLibraryNode(node)) setPreviewArtifactNode(node)
    },
    [handleOpenLibraryNode],
  )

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
      proposalsById: new Map(allProposals.map((p) => [p.id, p])),
      p2pById: new Map(allP2PApprovals.map((r) => [r.id, r])),
      libraryRootPath: storeSlice.detail?.libraryRootPath,
      linkedFolders: storeSlice.detail?.linkedFolders,
      onOpenThread: openThread,
      ...cardActions,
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
    cardActions,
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
              onOpenSettings={props.onOpenRemoteHostsSettings}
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
          sidebarCollapsed={props.sidebarCollapsed}
          isMac={props.isMac}
          overviewOpen={overviewOpen}
          waitingCount={counts.waiting + pendingDecisionMessages.length}
          hasOtherProjects={otherProjects.length > 0}
          shortcutsDisabled={fullscreenThread !== null}
          handoffBusy={handoffAction.pending}
          bannerError={handoffAction.error || loadError}
          onToggleSidebar={props.onToggleSidebar}
          onToggleOverview={() =>
            setProjectOverviewOpen(projectKey, !overviewOpen)
          }
          onOpenSettings={props.onOpenProjectSettings}
          onOpenRemoteHostsSettings={props.onOpenRemoteHostsSettings}
          onHandoffMain={() =>
            void handoffAction.run(() => handoffProjectMain(projectKey))
          }
          onOpenPreviousMains={() => setAuxDialog('prev-mains')}
          onOpenSendP2P={() => setAuxDialog('send-p2p')}
          onMainDraftChange={setHasMainDraft}
          isDecisionSubmitting={isDecisionSubmitting}
          onSubmitDecision={handleSubmitDecision}
          jumpMessageRequest={jumpMessageRequest}
          requestedLibraryArtifact={requestedMainLibraryArtifact}
          onOpenThread={openThread}
          {...cardActions}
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
          pendingDecisionMessages={pendingDecisionMessages}
          decisionDisabled={isRemoteOffline}
          isDecisionSubmitting={isDecisionSubmitting}
          onSubmitDecision={handleSubmitDecision}
          onJumpToMessage={handleJumpToMessage}
          pendingProposals={storeSlice.detail?.pendingProposals ?? []}
          pendingP2PApprovals={storeSlice.detail?.pendingP2PApprovals ?? []}
          projectNameBySlug={projectNameBySlug}
          shellRef={shellRef}
          librarySlot={
            props.librarySlot ?? (
              <OverviewLibraryTab
                project={project}
                threads={threads}
                onOpenThread={openThread}
                onOpenLibraryNode={handleOpenLibraryNode}
              />
            )
          }
          routinesSlot={
            props.routinesSlot ?? <OverviewRoutinesTab project={project} />
          }
          onSelectThread={openThread}
          onBackToThreads={() => setActiveThreadId(null)}
          onOpenNewThread={() => setAuxDialog('new-thread')}
          onOpenFullscreen={(id) => openThreadModal(id)}
          onOpenThreadArtifact={(id, opts) =>
            openThreadModal(id, {
              initialViewMode: opts.viewMode,
              initialArtifactId: opts.artifactId || opts.item?.id || null,
              extraArtifact: opts.item ?? null,
              openedForArtifact: true,
            })
          }
          onClose={() => setProjectOverviewOpen(projectKey, false)}
          {...cardActions}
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
          isRemoteProject={!isLocalProjectHostId(project.hostId)}
          isRemoteOffline={isRemoteOffline}
          thread={fullscreenThread}
          terminal={
            fullscreenThread
              ? terminalsByAddress.get(fullscreenThread.terminalAddress)
              : undefined
          }
          herdrSnapshot={herdrSnapshot}
          isMac={props.isMac}
          initialViewMode={threadModal?.initialViewMode}
          initialArtifactId={threadModal?.initialArtifactId}
          extraArtifact={threadModal?.extraArtifact}
          openedForArtifact={threadModal?.openedForArtifact}
          requestSeq={threadModal?.requestSeq}
          onClose={() => setThreadModal(null)}
        />

        <NewThreadDialog
          open={auxDialog === 'new-thread'}
          project={project}
          onOpenChange={(open) => setAuxDialog(open ? 'new-thread' : null)}
          onCreated={(created) => openThread(created.id)}
        />
        <PreviousMainSessionsDialog
          open={auxDialog === 'prev-mains'}
          sessions={project.previousMainSessions ?? []}
          onOpenChange={(open) => setAuxDialog(open ? 'prev-mains' : null)}
        />
        <SendP2PMessageDialog
          open={auxDialog === 'send-p2p'}
          fromProject={project}
          otherProjects={otherProjects}
          onOpenChange={(open) => setAuxDialog(open ? 'send-p2p' : null)}
        />
      </div>
    </ProjectInlineContext.Provider>
  )
}
