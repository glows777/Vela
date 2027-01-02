/**
 * Center Main Conversation pane for Vela Projects v3 (`1A`):
 * - Minimal `52px` topbar (`ProjectMainTopbar`)
 * - `Messages` mode (default): pure `Channel Message Log` (`ProjectMessageStream`)
 *   + clean composer wired to `sendMessage` with draft presence sync for `Quiet Wake`.
 * - `Session` mode: mounts REAL `<HerdrChatView />` directly for live Main
 *   debugging / terminal access.
 */

import { Folder, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import type {
  P2PApprovalRequest,
  ProjectDecisionSelection,
  ProjectRecord,
  ProjectThreadProposal,
} from '../../shared/projects.ts'
import {
  isBridgeTerminalAddress,
  isLocalProjectHostId,
  type ProjectKey,
  type RemoteHostSummary,
} from '../../shared/remote-hosts.ts'
import { SessionArtifactsContext } from '../artifacts/artifact-context.tsx'
import type { SessionArtifactItem } from '../artifacts/artifact-types.ts'
import { ConversationChrome } from '../conversation-chrome/conversation-chrome.tsx'
import {
  formatHerdrCwd,
  type HerdrViewMode,
} from '../conversation-chrome/helpers.ts'
import { useHerdrInteractionState } from '../conversation-chrome/interaction-store.ts'
import { useHerdrApprovalSlot } from '../herdr/herdr-approval.tsx'
import { HerdrChatView } from '../herdr/herdr-chat-view.tsx'
import { useI18n } from '../i18n.tsx'
import { P2PApprovalCard } from './p2p-approval-card.tsx'
import { ProjectArtifactModal } from './project-artifact-modal.tsx'
import {
  createProjectMessageFeedbackSender,
  resolveDualModeArtifactsStage,
  useProjectDualArtifactsState,
  useProjectMessageArtifacts,
} from './project-artifacts-hook.ts'
import { ProjectErrorAlert } from './project-dialog-footer.tsx'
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
import type { ProjectFlushMemoryNotice } from './use-project-maintenance.ts'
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

export function ProjectMainPane(
  props: ProjectCardCallbacks & {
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
    flushMemoryBusy?: boolean
    flushMemoryNotice?: ProjectFlushMemoryNotice | null
    bannerError: string | null
    onToggleSidebar?: () => void
    onToggleOverview: () => void
    onOpenSettings?: (projectKey: ProjectKey) => void
    onOpenRemoteHostsSettings?: () => void
    onHandoffMain: () => void
    onFlushMemoryAndCompact?: () => void
    onDismissFlushMemoryNotice?: () => void
    onOpenPreviousMains: () => void
    onOpenSendP2P: () => void
    onMainDraftChange?: (hasDraft: boolean) => void
    isDecisionSubmitting?: (messageId: string) => boolean
    onSubmitDecision?: (
      messageId: string,
      selections: ProjectDecisionSelection[],
    ) => Promise<void>
    jumpMessageRequest?: { messageId: string; seq: number } | null
    requestedLibraryArtifact?: { item: SessionArtifactItem; seq: number } | null
  },
) {
  const {
    project,
    remoteHost,
    mainTerminal,
    herdrSnapshot,
    proposals,
    p2pApprovals,
    projectNameBySlug,
    bannerError,
    requestedLibraryArtifact = null,
    onOpenThread,
    onStartProposalItem,
    onDismissProposalItem,
    onStartAllProposal,
    onResolveP2P,
  } = props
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
  const modal = useProjectDualArtifactsState()
  const appliedLibrarySeqRef = useRef(0)
  const appliedJumpMsgSeqRef = useRef(0)
  const [pendingJumpMessage, setPendingJumpMessage] = useState<{
    messageId: string
    seq: number
  } | null>(null)
  const [trackedKey, setTrackedKey] = useState(projectKey)
  if (trackedKey !== projectKey) {
    setTrackedKey(projectKey)
    setPaneMode('messages')
    setSessionInitialView('chat')
    setPendingJumpMessage(null)
    modal.reset()
  }

  useEffect(() => {
    if (
      !requestedLibraryArtifact ||
      requestedLibraryArtifact.seq === appliedLibrarySeqRef.current
    ) {
      return
    }
    appliedLibrarySeqRef.current = requestedLibraryArtifact.seq
    modal.openPanel(
      requestedLibraryArtifact.item.id,
      requestedLibraryArtifact.item,
    )
  }, [requestedLibraryArtifact, modal])

  useEffect(() => {
    const req = props.jumpMessageRequest
    if (!req || req.seq === appliedJumpMsgSeqRef.current) return
    appliedJumpMsgSeqRef.current = req.seq
    setPaneMode('messages')
    setPendingJumpMessage(req)
  }, [props.jumpMessageRequest])

  const handleJumpMessageHandled = useCallback((seq: number) => {
    setPendingJumpMessage((cur) => (cur?.seq === seq ? null : cur))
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
    isMac: props.isMac,
    onFocusComposer: handleFocusMainComposer,
  })

  const effectivePaneMode: ProjectConversationViewMode =
    paneMode === 'session' && mainTerminal ? 'session' : 'messages'
  const mainInteraction = useHerdrInteractionState(mainTerminal?.address, {
    enabled:
      effectivePaneMode === 'messages' &&
      !isRemoteOffline &&
      mainTerminal?.state === 'live',
    probeUnreported: true,
  })
  const arbitratedMainTerminal = useMemo<HerdrTerminal | undefined>(() => {
    if (
      mainTerminal?.state !== 'live' ||
      mainTerminal.status?.state !== 'blocked'
    ) {
      return mainTerminal
    }
    const nextState = mainInteraction.state?.arbitratedState
    if (!nextState || nextState === 'blocked') return mainTerminal
    return {
      ...mainTerminal,
      status: { ...mainTerminal.status, state: nextState },
    }
  }, [mainTerminal, mainInteraction.state?.arbitratedState])
  const mainTranscript = useOptionalHerdrTranscript(
    mainTerminal,
    !isRemoteOffline && effectivePaneMode === 'messages',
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
    extraArtifacts: modal.extraArtifacts,
    panelOpen: modal.panelOpen && effectivePaneMode === 'messages',
    onOpenArtifact: modal.openMessagesArtifact,
    onClosePanel: modal.closePanel,
    onSendFeedback: sendMainFeedback,
  })

  const modalStage = useMemo(
    () =>
      resolveDualModeArtifactsStage({
        mode: effectivePaneMode,
        panelOpen: modal.panelOpen,
        requestedArtifactId: modal.requestedId,
        extraArtifact: modal.extraArtifact,
        messagesArtifacts: mainMessagesArtifacts,
        sessionArtifactsCtx: modal.sessionArtifactsCtx,
      }),
    [
      effectivePaneMode,
      modal.panelOpen,
      modal.requestedId,
      modal.extraArtifact,
      mainMessagesArtifacts,
      modal.sessionArtifactsCtx,
    ],
  )

  const handleSelectModalArtifact = useCallback(
    (artifactId: string) =>
      modal.selectArtifact(
        artifactId,
        modalStage.useSession,
        mainMessagesArtifacts.selectArtifact,
      ),
    [
      modal.selectArtifact,
      modalStage.useSession,
      mainMessagesArtifacts.selectArtifact,
    ],
  )
  const handleToggleMainArtifacts = useCallback(() => {
    if (modal.panelOpen) modal.closePanel()
    else modal.openPanel(null)
  }, [modal])

  const artifactModalNode = (
    <ProjectArtifactModal
      payload={
        modalStage.effectiveOpen
          ? {
              projectKey,
              scope: modalStage.scope,
              artifacts: modalStage.artifacts,
              activeArtifactId: modalStage.activeArtifactId,
              onSendFeedback: modalStage.onSendFeedback,
            }
          : null
      }
      onSelectArtifact={handleSelectModalArtifact}
      onClose={modal.closePanel}
    />
  )

  const handleLoadEarlier = useCallback(() => {
    const first = feed.messages[0]
    if (first && !feed.loadingEarlier) {
      void loadProjectMessages(projectKey, 'channel', {
        beforeMessageId: first.id,
      })
    }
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
    sidebarCollapsed: props.sidebarCollapsed,
    isMac: props.isMac,
    paneMode: effectivePaneMode,
    onChangePaneMode: handleChangePaneMode,
    canInspectSession: Boolean(mainTerminal),
    artifactCount: modalStage.useSession
      ? modal.sessionArtifactsCtx!.artifacts.length
      : mainMessagesArtifacts.discoveredCount,
    artifactsOpen: modal.panelOpen,
    onOpenArtifacts: handleToggleMainArtifacts,
    overviewOpen: props.overviewOpen,
    waitingCount: props.waitingCount,
    previousMainCount: project.previousMainSessions?.length ?? 0,
    hasOtherProjects: props.hasOtherProjects,
    handoffBusy: props.handoffBusy,
    flushMemoryBusy: props.flushMemoryBusy,
    onToggleSidebar: props.onToggleSidebar,
    onToggleOverview: props.onToggleOverview,
    onOpenSettings: props.onOpenSettings,
    onHandoffMain: props.onHandoffMain,
    onFlushMemoryAndCompact: props.onFlushMemoryAndCompact,
    onOpenPreviousMains: props.onOpenPreviousMains,
    onOpenSendP2P: props.onOpenSendP2P,
  }

  const remoteStrip = isRemote ? (
    <RemoteHostStrip
      host={remoteHost}
      refreshError={props.hostRefreshError}
      onRetryRefresh={props.onRetryRemoteRefresh}
      onOpenSettings={props.onOpenRemoteHostsSettings}
    />
  ) : null

  const flushNoticeNode = props.flushMemoryNotice ? (
    <div
      role={props.flushMemoryNotice.kind === 'error' ? 'alert' : 'status'}
      data-project-flush-memory-notice={props.flushMemoryNotice.kind}
      className={
        props.flushMemoryNotice.kind === 'error'
          ? 'fixed right-5 bottom-5 z-[95] max-w-[380px] rounded-[11px] bg-paper border border-need-ring shadow-popover px-3 py-2 flex items-center gap-2 text-[12px] text-accent-ink'
          : 'fixed right-5 bottom-5 z-[95] max-w-[380px] rounded-[11px] bg-paper border border-paper-edge shadow-popover px-3 py-2 flex items-center gap-2 text-[12px] text-ink'
      }
    >
      <span className="min-w-0 break-words leading-[1.4]">
        {props.flushMemoryNotice.message}
      </span>
      {props.onDismissFlushMemoryNotice ? (
        <button
          type="button"
          className="vela-tactile grid flex-none place-items-center size-[20px] p-0 border-0 rounded-[5px] bg-transparent text-subtle hover:bg-fill-quiet hover:text-ink cursor-default"
          aria-label={t('common.action.dismiss')}
          title={t('common.action.dismiss')}
          data-project-flush-notice-dismiss="true"
          onClick={props.onDismissFlushMemoryNotice}
        >
          <X size={12} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  ) : null

  if (effectivePaneMode === 'session' && mainTerminal) {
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
            herdrAppAvailable={
              isRemote || isBridgeTerminalAddress(mainTerminal.address)
                ? false
                : herdrSnapshot?.herdrAppAvailable
            }
            sidebarCollapsed={props.sidebarCollapsed}
            isMac={props.isMac}
            onToggleSidebar={props.onToggleSidebar}
            initialViewMode={sessionInitialView}
            disableDrawer
            onOpenArtifactExternal={modal.openSessionArtifact}
            onCloseArtifactExternal={modal.closePanel}
            externalArtifactPanelOpen={modal.panelOpen}
            onSessionArtifactsChange={modal.setSessionArtifactsCtx}
            shortcutsDisabled={props.shortcutsDisabled || modal.panelOpen}
            bannerSlot={
              remoteStrip || bannerError ? (
                <div className="flex flex-col gap-2">
                  {remoteStrip}
                  <ProjectErrorAlert
                    message={bannerError}
                    className="rounded-[10px]"
                  />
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
        {flushNoticeNode}
      </>
    )
  }

  const hasMainSession = Boolean(
    mainTerminal ||
      project.mainTerminalAddress ||
      (project.previousMainSessions?.length ?? 0) > 0,
  )
  const isMainWorking = isProjectStreamWorking({
    turnStatus,
    terminal: arbitratedMainTerminal,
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
      <ConversationChrome
        containerRef={mainRef}
        className={styles.mainCol}
        dataAttrs={{
          'data-project-main-pane': projectKey,
          'data-project-main-mode': 'messages',
        }}
        topbar={
          <ProjectMainTopbar
            {...sharedTopbarProps}
            canToggleViewMode={false}
            viewMode="chat"
            onChangeViewMode={() => {}}
          />
        }
        banners={remoteStrip}
        stream={
          isFreshEmptyProject ? (
            <div className="flex-1 min-h-0 overflow-y-auto px-6 py-4 flex flex-col">
              <div className="w-full max-w-[720px] mx-auto my-auto flex flex-col gap-5">
                <ProjectErrorAlert
                  message={bannerError || feed.error}
                  className="rounded-[10px]"
                />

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
                scrollScope="main"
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
                decisionDisabled={isRemoteOffline}
                isDecisionSubmitting={props.isDecisionSubmitting}
                jumpMessageRequest={
                  effectivePaneMode === 'messages' ? pendingJumpMessage : null
                }
                onJumpMessageHandled={handleJumpMessageHandled}
                onLoadEarlier={handleLoadEarlier}
                onSendFollowUp={
                  isRemoteOffline ? undefined : interactions.handleSend
                }
                onSubmitDecision={
                  isRemoteOffline ? undefined : props.onSubmitDecision
                }
                getHumanMessageActions={interactions.getHumanMessageActions}
                footerSlot={liveCards}
              />
            </SessionArtifactsContext.Provider>
          )
        }
        approval={
          mainTerminal && mainTerminal.state === 'live' && !isRemoteOffline ? (
            <ProjectMainApprovalSlot
              projectSlug={projectKey}
              terminal={mainTerminal}
              queue={herdrSnapshot?.queues?.[mainTerminal.address]}
              onOpenSessionTerminal={handleOpenSessionTerminal}
              onFocusComposer={handleFocusMainComposer}
            />
          ) : null
        }
        composerDock={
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
            terminal={arbitratedMainTerminal}
            boundTranscript={mainTranscript}
            fallbackEngine={project.engineDefaults.coordinator.engine}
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
            {...interactions.composerProps}
            onDraftChange={props.onMainDraftChange}
            onOpenSession={
              mainTerminal ? () => handleChangePaneMode('session') : undefined
            }
            onOpenTerminal={
              mainTerminal ? handleOpenSessionTerminal : undefined
            }
            onOpenSettings={
              props.onOpenSettings
                ? () => props.onOpenSettings!(projectKey)
                : undefined
            }
            hint={!mainTerminal ? t('projects.main.startHint') : undefined}
          />
        }
      />
      {artifactModalNode}
      {interactions.rewindDialogNode}
      {flushNoticeNode}
    </>
  )
}
