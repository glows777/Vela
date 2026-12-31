/**
 * Center Main Conversation pane for Vela Projects v3 (`1A`):
 * - Minimal `52px` topbar: project name (`15px/600`), primary repo monospace
 *   subtitle (auto-hidden narrow), restrained `[ Messages | Session ]` switcher
 *   (defaulting to `Messages`), conditional `[ Chat | Terminal ]` in `Session`
 *   mode, `Overview` pill toggle (quiet vermilion dot when collapsed &
 *   `Waiting on you > 0`), `⚙` Settings button, and `⋯` menu.
 * - `Messages` mode (default): renders ONLY the pure `Channel Message Log`
 *   (`ProjectMessageStream`) with clean composer wired to `sendMessage` and
 *   draft presence sync for `Quiet Wake`.
 * - `Session` mode: mounts REAL `<HerdrChatView />` directly for live Main
 *   debugging / terminal access.
 */

import { Folder } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import type {
  P2PApprovalRequest,
  ProjectRecord,
  ProjectThreadProposal,
} from '../../shared/projects.ts'
import {
  isBridgeTerminalAddress,
  isLocalProjectHostId,
  type ProjectKey,
  type RemoteHostSummary,
} from '../../shared/remote-hosts.ts'
import {
  SessionArtifactsContext,
  type SessionArtifactsContextValue,
} from '../artifacts/artifact-context.tsx'
import type { SessionArtifactItem } from '../artifacts/artifact-types.ts'
import { useHerdrApprovalSlot } from '../herdr/herdr-approval.tsx'
import { HerdrChatView } from '../herdr/herdr-chat-view.tsx'
import { formatHerdrCwd, type HerdrViewMode } from '../herdr/view-helpers.ts'
import { useI18n } from '../i18n.tsx'
import { P2PApprovalCard } from './p2p-approval-card.tsx'
import {
  ProjectArtifactModal,
  type ProjectArtifactModalPayload,
} from './project-artifact-modal.tsx'
import {
  createProjectMessageFeedbackSender,
  mergeProjectArtifactsWithExtras,
  resolveProjectActiveArtifactId,
  useProjectMessageArtifacts,
} from './project-artifacts-hook.ts'
import type { ProjectCardCallbacks } from './project-inline-context.tsx'
import { ProjectMainTopbar } from './project-main-topbar.tsx'
import {
  type ProjectConversationViewMode,
  ProjectMessageComposer,
} from './project-message-controls.tsx'
import { collectProjectMessagesInlineCardIds } from './project-message-helpers.ts'
import { ProjectMessageStream } from './project-message-stream.tsx'
import {
  EMPTY_MESSAGE_FEED,
  loadProjectMessages,
  projectMessageFeedKey,
  useProjectMessagesSelector,
} from './project-messages-store.ts'
import { projectStyles as styles } from './project-styles.ts'
import {
  isProjectStreamWorking,
  useOptionalHerdrTranscript,
} from './project-turn-status-bar.tsx'
import { projectRecordKey } from './projects-store.ts'
import { ProposeThreadsCard } from './propose-threads-card.tsx'
import { RemoteHostStrip } from './remote-host-strip.tsx'
import { useProjectMessageInteractions } from './use-project-message-interactions.tsx'

const NOOP_NOTICE = () => {}

function ProjectMainApprovalSlot({
  projectSlug,
  terminal,
  queue,
  onOpenSessionTerminal,
  onFocusComposer,
}: {
  projectSlug: string
  terminal: HerdrTerminal
  queue?: { paused?: boolean; pausedReason?: string | null }
  onOpenSessionTerminal: () => void
  onFocusComposer: () => void
}) {
  const approval = useHerdrApprovalSlot({
    approvalSlot: undefined,
    terminal,
    isAgent: true,
    isGuiChat: true,
    isTerminalMode: false,
    queue,
    setNotice: NOOP_NOTICE,
    onExpandTerminal: onOpenSessionTerminal,
    onFocusComposer,
  })
  if (!approval.node) return null
  return (
    <div
      className="flex-none max-w-[720px] w-full mx-auto px-6 pb-2 max-h-[45%] overflow-y-auto"
      data-project-main-approval={projectSlug}
    >
      {approval.node}
    </div>
  )
}

export function ProjectMainPane({
  project,
  remoteHost,
  hostRefreshError,
  onRetryRemoteRefresh,
  mainTerminal,
  herdrSnapshot,
  proposals,
  p2pApprovals,
  projectNameBySlug,
  sidebarCollapsed,
  isMac,
  overviewOpen,
  waitingCount,
  hasOtherProjects,
  shortcutsDisabled,
  handoffBusy,
  bannerError,
  onToggleSidebar,
  onToggleOverview,
  onOpenSettings,
  onOpenRemoteHostsSettings,
  onHandoffMain,
  onOpenPreviousMains,
  onOpenSendP2P,
  onMainDraftChange,
  requestedLibraryArtifact = null,
  onOpenThread,
  onStartProposalItem,
  onDismissProposalItem,
  onStartAllProposal,
  onResolveP2P,
}: ProjectCardCallbacks & {
  project: ProjectRecord
  remoteHost?: RemoteHostSummary
  hostRefreshError?: string | null
  onRetryRemoteRefresh?: () => Promise<unknown>
  mainTerminal?: HerdrTerminal
  herdrSnapshot?: HerdrSnapshot
  proposals: readonly ProjectThreadProposal[]
  p2pApprovals: readonly P2PApprovalRequest[]
  projectNameBySlug: ReadonlyMap<string, string>
  sidebarCollapsed: boolean
  isMac: boolean
  overviewOpen: boolean
  waitingCount: number
  hasOtherProjects: boolean
  shortcutsDisabled: boolean
  handoffBusy: boolean
  bannerError: string | null
  onToggleSidebar?: () => void
  onToggleOverview: () => void
  onOpenSettings?: (projectKey: ProjectKey) => void
  onOpenRemoteHostsSettings?: () => void
  onHandoffMain: () => void
  onOpenPreviousMains: () => void
  onOpenSendP2P: () => void
  onMainDraftChange?: (hasDraft: boolean) => void
  requestedLibraryArtifact?: { item: SessionArtifactItem; seq: number } | null
}) {
  const { t } = useI18n()
  const mainRef = useRef<HTMLElement | null>(null)
  const projectKey = projectRecordKey(project)
  const isRemote = !isLocalProjectHostId(project.hostId)
  const isRemoteOffline = Boolean(
    isRemote && remoteHost && remoteHost.status.state !== 'connected',
  )
  const [paneMode, setPaneMode] =
    useState<ProjectConversationViewMode>('messages')
  const [sessionInitialView, setSessionInitialView] =
    useState<HerdrViewMode>('chat')
  const [artifactModalOpen, setArtifactModalOpen] = useState(false)
  const [modalActiveArtifactId, setModalActiveArtifactId] = useState<
    string | null
  >(null)
  const [extraLibraryArtifact, setExtraLibraryArtifact] =
    useState<SessionArtifactItem | null>(null)
  const [sessionArtifactsCtx, setSessionArtifactsCtx] =
    useState<SessionArtifactsContextValue | null>(null)
  const appliedLibrarySeqRef = useRef(0)
  const [trackedKey, setTrackedKey] = useState(projectKey)
  if (trackedKey !== projectKey) {
    setTrackedKey(projectKey)
    setPaneMode('messages')
    setSessionInitialView('chat')
    setArtifactModalOpen(false)
    setModalActiveArtifactId(null)
    setExtraLibraryArtifact(null)
    setSessionArtifactsCtx(null)
  }

  useEffect(() => {
    if (!requestedLibraryArtifact) return
    if (requestedLibraryArtifact.seq === appliedLibrarySeqRef.current) return
    appliedLibrarySeqRef.current = requestedLibraryArtifact.seq
    setExtraLibraryArtifact(requestedLibraryArtifact.item)
    setModalActiveArtifactId(requestedLibraryArtifact.item.id)
    setArtifactModalOpen(true)
  }, [requestedLibraryArtifact])

  const handleCloseArtifactModal = useCallback(() => {
    setArtifactModalOpen(false)
    setExtraLibraryArtifact(null)
  }, [])

  const handleChangePaneMode = useCallback(
    (next: ProjectConversationViewMode) => {
      if (next === 'session') setSessionInitialView('chat')
      setPaneMode(next)
    },
    [],
  )

  const handleOpenSessionTerminal = useCallback(() => {
    setSessionInitialView('terminal')
    setPaneMode('session')
  }, [])

  const handleFocusMainComposer = useCallback(() => {
    mainRef.current
      ?.querySelector<HTMLTextAreaElement>('[data-project-msg-input]')
      ?.focus()
  }, [])

  const feedKey = projectMessageFeedKey(projectKey, 'channel')
  const { feed, turnStatus, queue } = useProjectMessagesSelector((snap) => ({
    feed: snap.feedsByKey[feedKey] ?? EMPTY_MESSAGE_FEED,
    turnStatus: snap.turnStatusByKey[feedKey] ?? null,
    queue: snap.queueByKey[feedKey] ?? null,
  }))

  useEffect(() => {
    void loadProjectMessages(projectKey, 'channel')
  }, [projectKey])

  const interactions = useProjectMessageInteractions({
    projectKey,
    target: 'channel',
    messages: feed.messages,
    turnStatus,
    queue,
    terminal: mainTerminal,
    draftKey: `${projectKey}:channel`,
    disabled: isRemoteOffline,
    isMac,
    onFocusComposer: handleFocusMainComposer,
  })

  const effectivePaneMode: ProjectConversationViewMode =
    paneMode === 'session' && mainTerminal ? 'session' : 'messages'
  const previousMainCount = project.previousMainSessions?.length ?? 0
  const mainTranscript = useOptionalHerdrTranscript(
    mainTerminal,
    !isRemoteOffline && effectivePaneMode === 'messages',
  )

  const extraMainArtifacts = useMemo(
    () => (extraLibraryArtifact ? [extraLibraryArtifact] : undefined),
    [extraLibraryArtifact],
  )
  const sendMainFeedback = useMemo(
    () =>
      createProjectMessageFeedbackSender({
        projectKey,
        target: 'channel',
        disabled: isRemoteOffline,
      }),
    [projectKey, isRemoteOffline],
  )
  const handleOpenMessagesArtifact = useCallback((artifactId: string) => {
    setModalActiveArtifactId(artifactId || null)
    setArtifactModalOpen(true)
  }, [])
  const mainMessagesArtifacts = useProjectMessageArtifacts({
    scope: `project-main:${projectKey}`,
    projectKey,
    isRemote,
    messages: feed.messages,
    terminal: mainTerminal,
    herdrTerminals: herdrSnapshot?.terminals,
    transcript: mainTranscript,
    workspaceCwd: mainTerminal?.cwd ?? project.repos[0]?.path,
    title: project.name,
    attachOpenArtifacts: effectivePaneMode === 'messages',
    ownsScopeLifecycle: true,
    extraArtifacts: extraMainArtifacts,
    panelOpen: artifactModalOpen && effectivePaneMode === 'messages',
    onOpenArtifact: handleOpenMessagesArtifact,
    onClosePanel: handleCloseArtifactModal,
    onSendFeedback: sendMainFeedback,
  })
  const sessionArtifactsCtxRef = useRef(sessionArtifactsCtx)
  sessionArtifactsCtxRef.current = sessionArtifactsCtx
  const handleOpenSessionArtifact = useCallback((artifactId: string) => {
    if (artifactId) sessionArtifactsCtxRef.current?.selectArtifact(artifactId)
    setModalActiveArtifactId(artifactId || null)
    setArtifactModalOpen(true)
  }, [])

  const useSessionModalSource =
    effectivePaneMode === 'session' && sessionArtifactsCtx !== null
  const modalArtifacts = useMemo(
    () =>
      useSessionModalSource
        ? mergeProjectArtifactsWithExtras(
            sessionArtifactsCtx.artifacts,
            extraMainArtifacts,
          )
        : mainMessagesArtifacts.artifacts,
    [
      useSessionModalSource,
      sessionArtifactsCtx,
      extraMainArtifacts,
      mainMessagesArtifacts.artifacts,
    ],
  )
  const resolvedModalArtifactId = useMemo(
    () =>
      resolveProjectActiveArtifactId(
        modalArtifacts,
        modalActiveArtifactId,
        extraLibraryArtifact,
        useSessionModalSource
          ? sessionArtifactsCtx.activeArtifactId
          : mainMessagesArtifacts.activeArtifactId,
      ),
    [
      modalArtifacts,
      modalActiveArtifactId,
      extraLibraryArtifact,
      useSessionModalSource,
      sessionArtifactsCtx,
      mainMessagesArtifacts.activeArtifactId,
    ],
  )
  const activeModalArtifact = useMemo(
    () =>
      modalArtifacts.find((item) => item.id === resolvedModalArtifactId) ??
      null,
    [modalArtifacts, resolvedModalArtifactId],
  )
  const handleSelectModalArtifact = useCallback(
    (artifactId: string) => {
      setModalActiveArtifactId(artifactId)
      if (useSessionModalSource) {
        sessionArtifactsCtx.selectArtifact(artifactId)
      } else {
        mainMessagesArtifacts.selectArtifact(artifactId)
      }
    },
    [useSessionModalSource, sessionArtifactsCtx, mainMessagesArtifacts],
  )
  const topbarArtifactCount = useSessionModalSource
    ? sessionArtifactsCtx.artifacts.length
    : mainMessagesArtifacts.discoveredCount
  const handleToggleMainArtifacts = useCallback(() => {
    if (artifactModalOpen) {
      handleCloseArtifactModal()
      return
    }
    setModalActiveArtifactId(null)
    setArtifactModalOpen(true)
  }, [artifactModalOpen, handleCloseArtifactModal])

  const artifactModalPayload = useMemo<ProjectArtifactModalPayload | null>(
    () =>
      artifactModalOpen && modalArtifacts.length > 0
        ? {
            projectKey,
            scope:
              useSessionModalSource &&
              activeModalArtifact?.source.kind !== 'project-library'
                ? sessionArtifactsCtx.scope
                : mainMessagesArtifacts.contextValue.scope,
            artifacts: modalArtifacts,
            activeArtifactId: resolvedModalArtifactId,
            onSendFeedback: useSessionModalSource
              ? sessionArtifactsCtx.sendFeedbackToChat
              : mainMessagesArtifacts.contextValue.sendFeedbackToChat,
          }
        : null,
    [
      artifactModalOpen,
      modalArtifacts,
      projectKey,
      useSessionModalSource,
      activeModalArtifact?.source.kind,
      sessionArtifactsCtx,
      mainMessagesArtifacts.contextValue.scope,
      mainMessagesArtifacts.contextValue.sendFeedbackToChat,
      resolvedModalArtifactId,
    ],
  )

  const artifactModalNode = (
    <ProjectArtifactModal
      payload={artifactModalPayload}
      onSelectArtifact={handleSelectModalArtifact}
      onClose={handleCloseArtifactModal}
    />
  )

  const handleLoadEarlier = useCallback(() => {
    const first = feed.messages[0]
    if (!first || feed.loadingEarlier) return
    void loadProjectMessages(projectKey, 'channel', {
      beforeMessageId: first.id,
    })
  }, [feed.messages, feed.loadingEarlier, projectKey])

  const inlineCardIds = useMemo(
    () => collectProjectMessagesInlineCardIds(feed.messages),
    [feed.messages],
  )

  const renderLiveCards = useCallback(
    (
      excludeProposalIds?: ReadonlySet<string>,
      excludeP2PIds?: ReadonlySet<string>,
    ) => {
      const extraProposals = proposals.filter(
        (p) =>
          !excludeProposalIds?.has(p.id) &&
          (p.status === 'pending' ||
            p.items.some((item) => item.status === 'failed')),
      )
      const extraP2P = excludeP2PIds
        ? p2pApprovals.filter((r) => !excludeP2PIds.has(r.id))
        : p2pApprovals
      if (extraProposals.length === 0 && extraP2P.length === 0) return null
      return (
        <div
          className="w-full flex flex-none flex-col gap-2"
          data-project-main-cards="true"
        >
          {extraProposals.map((proposal) => (
            <ProposeThreadsCard
              key={proposal.id}
              proposal={proposal}
              defaultEngine={project.engineDefaults.defaultThread.engine}
              onStartItem={onStartProposalItem}
              onDismissItem={onDismissProposalItem}
              onStartAll={onStartAllProposal}
              onOpenThread={onOpenThread}
            />
          ))}
          {extraP2P.map((req) => (
            <P2PApprovalCard
              key={req.id}
              request={req}
              fromName={
                projectNameBySlug.get(req.fromProjectSlug) ??
                req.fromProjectSlug
              }
              toName={
                projectNameBySlug.get(req.toProjectSlug) ?? req.toProjectSlug
              }
              onResolve={onResolveP2P}
            />
          ))}
        </div>
      )
    },
    [
      proposals,
      p2pApprovals,
      project.engineDefaults.defaultThread.engine,
      projectNameBySlug,
      onStartProposalItem,
      onDismissProposalItem,
      onStartAllProposal,
      onOpenThread,
      onResolveP2P,
    ],
  )

  const sharedTopbarProps = {
    project,
    projectKey,
    remoteHost,
    isRemoteOffline,
    sidebarCollapsed,
    isMac,
    paneMode: effectivePaneMode,
    onChangePaneMode: handleChangePaneMode,
    canInspectSession: Boolean(mainTerminal),
    artifactCount: topbarArtifactCount,
    artifactsOpen: artifactModalOpen,
    onOpenArtifacts: handleToggleMainArtifacts,
    overviewOpen,
    waitingCount,
    previousMainCount,
    hasOtherProjects,
    handoffBusy,
    onToggleSidebar,
    onToggleOverview,
    onOpenSettings,
    onHandoffMain,
    onOpenPreviousMains,
    onOpenSendP2P,
  }

  const remoteStrip = isRemote ? (
    <RemoteHostStrip
      host={remoteHost}
      refreshError={hostRefreshError}
      onRetryRefresh={onRetryRemoteRefresh}
      onOpenSettings={onOpenRemoteHostsSettings}
    />
  ) : null

  if (effectivePaneMode === 'session' && mainTerminal) {
    const canOpenInHerdr =
      isRemote || isBridgeTerminalAddress(mainTerminal.address)
        ? false
        : herdrSnapshot?.herdrAppAvailable
    return (
      <>
        <div
          className={styles.mainCol}
          data-project-main-pane={projectKey}
          data-project-main-mode="session"
        >
          <HerdrChatView
            terminal={mainTerminal}
            snapshot={herdrSnapshot}
            herdrAppAvailable={canOpenInHerdr}
            sidebarCollapsed={sidebarCollapsed}
            isMac={isMac}
            onToggleSidebar={onToggleSidebar}
            initialViewMode={sessionInitialView}
            disableDrawer
            onOpenArtifactExternal={handleOpenSessionArtifact}
            onCloseArtifactExternal={handleCloseArtifactModal}
            externalArtifactPanelOpen={artifactModalOpen}
            onSessionArtifactsChange={setSessionArtifactsCtx}
            shortcutsDisabled={shortcutsDisabled || artifactModalOpen}
            bannerSlot={
              remoteStrip || bannerError ? (
                <div className="flex flex-col gap-2">
                  {remoteStrip}
                  {bannerError ? (
                    <div
                      className="px-3 py-2 rounded-[10px] border border-need-ring bg-need-soft text-accent-ink text-[12px]"
                      role="alert"
                    >
                      {bannerError}
                    </div>
                  ) : null}
                </div>
              ) : undefined
            }
            topbarSlot={({ viewMode, setViewMode, isLive, isGuiChat }) => (
              <ProjectMainTopbar
                {...sharedTopbarProps}
                canToggleViewMode={isLive && isGuiChat}
                viewMode={viewMode}
                onChangeViewMode={setViewMode}
              />
            )}
            streamFooterSlot={({ inlineProposalIds, inlineP2PIds }) =>
              renderLiveCards(inlineProposalIds, inlineP2PIds)
            }
          />
        </div>
        {artifactModalNode}
      </>
    )
  }

  const coordEngine = project.engineDefaults.coordinator.engine
  const hasMainSession = Boolean(
    mainTerminal ||
      project.mainTerminalAddress ||
      (project.previousMainSessions?.length ?? 0) > 0,
  )
  const isMainWorking = isProjectStreamWorking({
    turnStatus,
    terminal: mainTerminal,
  })
  const isFreshEmptyProject =
    feed.loaded &&
    feed.messages.length === 0 &&
    !hasMainSession &&
    !isMainWorking
  const liveCards = renderLiveCards(
    inlineCardIds.inlineProposalIds,
    inlineCardIds.inlineP2PIds,
  )

  return (
    <>
      <main
        ref={mainRef}
        className={styles.mainCol}
        data-project-main-pane={projectKey}
        data-project-main-mode="messages"
      >
        <ProjectMainTopbar
          {...sharedTopbarProps}
          canToggleViewMode={false}
          viewMode="chat"
          onChangeViewMode={() => {}}
        />

        {remoteStrip}

        {isFreshEmptyProject ? (
          <div className="flex-1 min-h-0 overflow-y-auto px-6 py-4 flex flex-col">
            <div className="w-full max-w-[720px] mx-auto my-auto flex flex-col gap-5">
              {bannerError || feed.error ? (
                <div
                  className="px-3 py-2 rounded-[10px] border border-need-ring bg-need-soft text-accent-ink text-[12px]"
                  role="alert"
                >
                  {bannerError || feed.error}
                </div>
              ) : null}

              <div className="flex flex-col gap-2">
                <h2 className="m-0 text-[20px] font-semibold tracking-[-0.02em] text-ink">
                  {project.name}
                </h2>
                <p className="m-0 text-[13.5px] text-muted leading-[1.55]">
                  {project.goal || t('projects.main.emptySubtitle')}
                </p>
                {project.repos.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-1.5 pt-1">
                    {project.repos.map((repo) => (
                      <span
                        key={repo.id}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[8px] bg-fill-quiet text-muted font-mono text-[11.5px]"
                      >
                        <Folder size={12} aria-hidden="true" />
                        <span>{formatHerdrCwd(repo.path)}</span>
                        {repo.machine ? (
                          <span className="text-subtle">
                            {t('projects.main.sshRepoTag', {
                              machine: repo.machine,
                            })}
                          </span>
                        ) : null}
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>

              {liveCards}
            </div>
          </div>
        ) : (
          <SessionArtifactsContext.Provider
            value={mainMessagesArtifacts.contextValue}
          >
            <ProjectMessageStream
              projectSlug={projectKey}
              target="channel"
              messages={feed.messages}
              hasMore={feed.hasMore}
              loading={feed.loading}
              loadingEarlier={feed.loadingEarlier}
              loaded={feed.loaded}
              error={isRemoteOffline ? null : bannerError || feed.error}
              terminalAddress={
                mainTerminal?.address ??
                project.mainTerminalAddress ??
                undefined
              }
              composerDraftKey={
                isRemoteOffline ? undefined : `${projectKey}:channel`
              }
              isWorking={isMainWorking}
              onLoadEarlier={handleLoadEarlier}
              onSendFollowUp={
                isRemoteOffline ? undefined : interactions.handleSend
              }
              getHumanMessageActions={interactions.getHumanMessageActions}
              footerSlot={liveCards}
            />
          </SessionArtifactsContext.Provider>
        )}

        {mainTerminal && mainTerminal.state === 'live' && !isRemoteOffline ? (
          <ProjectMainApprovalSlot
            projectSlug={projectKey}
            terminal={mainTerminal}
            queue={herdrSnapshot?.queues?.[mainTerminal.address]}
            onOpenSessionTerminal={handleOpenSessionTerminal}
            onFocusComposer={handleFocusMainComposer}
          />
        ) : null}

        <ProjectMessageComposer
          key={`channel:${projectKey}`}
          draftKey={`${projectKey}:channel`}
          target="channel"
          messages={feed.messages}
          turnStatus={turnStatus}
          herdrSnapshot={herdrSnapshot}
          placeholder={t('projects.v3.messages.sendPlaceholderChannel')}
          sendAria={t('projects.v3.messages.sendAria')}
          disabled={isRemoteOffline}
          terminal={mainTerminal}
          boundTranscript={mainTranscript}
          fallbackEngine={coordEngine}
          fallbackModel={project.engineDefaults.coordinator.model}
          typeFocusContainerRef={mainRef}
          inputDataAttr={`channel:${projectKey}`}
          sendDataAttr={`channel:${projectKey}`}
          statusSlot={
            interactions.interactionError ? (
              <p
                className="m-0 px-1 text-[11.5px] text-accent-ink"
                role="alert"
              >
                {interactions.interactionError}
              </p>
            ) : undefined
          }
          queueSlot={interactions.queueDockNode}
          editBannerSlot={interactions.editBannerNode}
          onSend={interactions.handleSend}
          onSteer={interactions.handleSteer}
          onStop={interactions.handleStop}
          onQueuePopLast={interactions.handleQueuePopLast}
          onQueueSteerFirst={interactions.handleQueueSteerFirst}
          onDraftChange={onMainDraftChange}
          onOpenSession={
            mainTerminal ? () => handleChangePaneMode('session') : undefined
          }
          onOpenTerminal={mainTerminal ? handleOpenSessionTerminal : undefined}
          onOpenSettings={
            onOpenSettings ? () => onOpenSettings(projectKey) : undefined
          }
          hint={!mainTerminal ? t('projects.main.startHint') : undefined}
        />
      </main>
      {artifactModalNode}
      {interactions.rewindDialogNode}
    </>
  )
}
