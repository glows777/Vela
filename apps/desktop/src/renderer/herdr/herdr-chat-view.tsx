/** Main view for a Herdr terminal: topbar, transcript/terminal stage, inspector drawer, and composer. */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { SessionArtifactsContext } from '../artifacts/artifact-context.tsx'
import { useHerdrSessionArtifacts } from '../artifacts/herdr-artifacts-hook.ts'
import {
  type ScrollAnchor,
  useConversationFind,
} from '../components/conversation-stage.tsx'
import { SessionFindBar } from '../components/session-find.tsx'
import { TurnContextsProvider } from '../components/turn-changes-footer.tsx'
import { useI18n } from '../i18n.tsx'
import {
  IntelligentUiContext,
  useHerdrIntelligentUi,
} from '../intelligent-ui/index.ts'
import { collectInlineCardIds } from '../projects/project-inline-context.tsx'
import { cn } from '../ui/cn.ts'
import { useHerdrApprovalSlot } from './herdr-approval.tsx'
import { HerdrBindBanner } from './herdr-bind-banner.tsx'
import { HerdrChatStageBody } from './herdr-chat-body.tsx'
import { HerdrChatDrawer } from './herdr-chat-drawer.tsx'
import {
  useHerdrQueueDockActions,
  useHerdrSend,
  useHerdrTerminalActions,
  useHerdrTerminalKeepAlive,
} from './herdr-chat-hooks.ts'
import {
  HerdrChatComposerDock,
  type HerdrChatViewProps,
} from './herdr-chat-stage.tsx'
import { chatStyles as styles } from './herdr-chat-styles.ts'
import { useHerdrInterruptedTurn } from './herdr-composer-hints.ts'
import { useHerdrReconnectHandler } from './herdr-disconnected-banner.tsx'
import { useHerdrDrawerController } from './herdr-drawer-controller.ts'
import {
  HerdrEmptyStarterPills,
  isHerdrEmptyLaunch,
} from './herdr-empty-stage.tsx'
import { useHerdrInspectorStatus } from './herdr-inspector-state.ts'
import { useHerdrMessageActions } from './herdr-message-actions.tsx'
import type { HerdrModelControlHandle } from './herdr-model-picker.tsx'
import {
  appendSideChatQuote,
  isSideChatSupportedTerminal,
  useHerdrSideChat,
} from './herdr-side-chat.tsx'
import { deriveHerdrStartupState } from './herdr-startup-card.tsx'
import { useHerdrChatSnapshot } from './herdr-store.ts'
import { herdrTabPanesForTerminal } from './herdr-tab-panes.ts'
import { HerdrTerminalStage } from './herdr-terminal-stage.tsx'
import { HerdrTopbar } from './herdr-topbar.tsx'
import {
  buildPendingTranscriptState,
  isBindableHerdrTerminal,
  useHerdrTranscript,
  useOptimisticHerdrMessages,
} from './herdr-transcript.tsx'
import { RenameAgentDialog } from './rename-agent-dialog.tsx'
import { useHerdrCommands } from './use-herdr-commands.ts'
import {
  useDelayedFlag,
  useHerdrRefreshOnExitTerminalMode,
  useHerdrTerminalPresence,
} from './use-herdr-presence.ts'
import { useHerdrShortcuts } from './use-herdr-shortcuts.ts'
import {
  classifyHerdrTerminal,
  detectHerdrTerminalEngine,
  formatHerdrCwd,
  formatHerdrEngineLabel,
  type HerdrDrawerTab,
  herdrTerminalTitle,
} from './view-helpers.ts'

export type { HerdrChatViewProps, HerdrDrawerTab }

const LOADING_TRANSCRIPT_DELAY_MS = 140

export function HerdrChatView({
  terminal,
  herdrAppAvailable: herdrAppAvailableProp,
  snapshot: snapshotProp,
  onSelectTerminal,
  onResumeTerminal,
  onNewAgent,
  tier1Content,
  approvalSlot,
  bannerSlot,
  topbarSlot,
  topbarExtraRight,
  streamFooterSlot,
  composerTopSlot,
  foldLeadingForwardedPrompt = 'auto',
  shortcutsDisabled = false,
  allowShortcutsInDialog = false,
  sidebarCollapsed = false,
  isMac = false,
  onToggleSidebar,
  initialViewMode = 'chat',
  initialDrawer = null,
  initialNotice = null,
  initialPendingMessage = null,
  initialFind = null,
  autoFocusComposer = false,
  startupLaunch = null,
  onStartupComplete,
  onRemoved,
  ...artifactDelegation
}: HerdrChatViewProps) {
  const { t } = useI18n()
  const chatSnap = useHerdrChatSnapshot(
    terminal,
    snapshotProp,
    herdrAppAvailableProp,
    herdrTabPanesForTerminal,
  )
  const { snapshot, sleepState: sleep, disconnected: disc } = chatSnap
  const isLive = terminal.state === 'live'
  const isAgent = classifyHerdrTerminal(terminal, sleep, disc) === 'agent'
  const isBindable = isBindableHerdrTerminal(terminal, sleep, disc)
  const isWorking = isLive && terminal.status?.state === 'working'
  const autoTranscript = useHerdrTranscript(
    terminal,
    !tier1Content,
    sleep,
    disc,
  )
  const boundTranscript =
    autoTranscript.state?.binding.kind !== 'unbound'
      ? (autoTranscript.state ?? null)
      : null
  const isFreshGuiLaunch =
    terminal.turn === 0 &&
    (!terminal.first_message?.sent || Boolean(initialPendingMessage))
  const syntheticPendingState = useMemo(
    () =>
      tier1Content === undefined &&
      !boundTranscript &&
      autoTranscript.loading &&
      isFreshGuiLaunch
        ? buildPendingTranscriptState(terminal)
        : null,
    [
      tier1Content,
      boundTranscript,
      autoTranscript.loading,
      isFreshGuiLaunch,
      terminal,
    ],
  )
  const effectiveTranscript = boundTranscript ?? syntheticPendingState
  const awaitingTranscript =
    tier1Content === undefined &&
    isBindable &&
    !effectiveTranscript &&
    autoTranscript.loading
  const isGuiChat = Boolean(
    tier1Content || effectiveTranscript || awaitingTranscript,
  )
  const supportsSideChat = isGuiChat && isSideChatSupportedTerminal(terminal)
  const sideChat = useHerdrSideChat(terminal.address)
  const commands = useHerdrCommands(
    terminal,
    isGuiChat,
    supportsSideChat,
    snapshot,
    effectiveTranscript?.binding.engine,
  )
  const activeStartup =
    startupLaunch &&
    startupLaunch.phase === 'running' &&
    startupLaunch.address === terminal.address
      ? startupLaunch
      : null
  const hasLivePreview = Boolean(
    autoTranscript.livePreview?.text || autoTranscript.livePreview?.thinking,
  )
  const startupState = useMemo(() => {
    if (!activeStartup || hasLivePreview) return null
    return deriveHerdrStartupState({
      phase: 'running',
      engineLabel: activeStartup.request.engineLabel,
      hasFirstMessage: Boolean(activeStartup.request.firstMessage?.trim()),
      terminal,
      bindingKind: !isAgent
        ? 'unbound'
        : (autoTranscript.state?.binding.kind ?? null),
      transcriptMessages: boundTranscript?.messages ?? [],
      t,
    })
  }, [
    activeStartup,
    hasLivePreview,
    isAgent,
    terminal,
    autoTranscript.state?.binding.kind,
    boundTranscript,
    t,
  ])

  useEffect(() => {
    if (activeStartup && startupState === null) onStartupComplete?.()
  }, [activeStartup, startupState, onStartupComplete])

  const drawerCtrl = useHerdrDrawerController({
    terminal,
    snapshot,
    initialViewMode,
    initialDrawer,
    isGuiChat,
    awaitingTranscript,
    startupActive: Boolean(startupState),
    isMac,
    shortcutsDisabled,
    allowShortcutsInDialog,
  })
  const [pendingSendCount, setPendingSendCount] = useState(0)
  const [renameOpen, setRenameOpen] = useState(false)
  const [notice, setNotice] = useState<string | null>(initialNotice)
  const [composerFocusSignal, setComposerFocusSignal] = useState(0)
  const [modelErrorSlot, setModelErrorSlot] = useState<HTMLDivElement | null>(
    null,
  )
  const { interruptedLocally, markInterrupted, clearInterrupted } =
    useHerdrInterruptedTurn(terminal.address, terminal.turn, isWorking)
  const [trackedAddress, setTrackedAddress] = useState(terminal.address)
  const [trackedNotice, setTrackedNotice] = useState(initialNotice)

  if (trackedAddress !== terminal.address) {
    setTrackedAddress(terminal.address)
    setTrackedNotice(initialNotice)
    setNotice(initialNotice)
    setPendingSendCount(0)
    setRenameOpen(false)
  } else if (trackedNotice !== initialNotice) {
    setTrackedNotice(initialNotice)
    if (initialNotice) setNotice(initialNotice)
  }

  const showColdLoading = useDelayedFlag(
    awaitingTranscript,
    LOADING_TRANSCRIPT_DELAY_MS,
    terminal.address,
  )
  useHerdrTerminalPresence(terminal.address, terminal.turn)

  const optimistic = useOptimisticHerdrMessages(
    terminal.address,
    boundTranscript?.messages,
    initialPendingMessage,
  )
  const shellRef = useRef<HTMLDivElement>(null)
  const mainRef = useRef<HTMLElement>(null)
  const conversationRef = useRef<ScrollAnchor>(null)
  const modelControlRef = useRef<HerdrModelControlHandle>(null)
  const autoFocusedAddressRef = useRef<string>('')
  const activeAddressRef = useRef(terminal.address)
  activeAddressRef.current = terminal.address

  const isTerminalMode =
    isGuiChat && isLive && drawerCtrl.effectiveViewMode === 'terminal'
  const shouldMountTerminalStage = useHerdrTerminalKeepAlive({
    canKeep: isGuiChat && isLive,
    isTerminalMode,
    sessionAddress: terminal.address,
    activeTerminalAddress: drawerCtrl.activeTerminalAddress,
  })
  const findCtrl = useConversationFind(
    mainRef,
    terminal.address,
    isGuiChat && !isTerminalMode,
    initialFind ?? undefined,
  )

  useEffect(() => {
    if (initialFind?.seq) drawerCtrl.setViewMode('chat')
  }, [initialFind?.seq, drawerCtrl.setViewMode])

  useEffect(() => {
    if (!autoFocusComposer || !isGuiChat || isTerminalMode) return
    if (autoFocusedAddressRef.current === terminal.address) return
    autoFocusedAddressRef.current = terminal.address
    setComposerFocusSignal((n) => n + 1)
  }, [autoFocusComposer, isGuiChat, isTerminalMode, terminal.address])

  useHerdrRefreshOnExitTerminalMode(
    terminal.address,
    isTerminalMode,
    autoTranscript.refresh,
  )

  useEffect(
    () => () => {
      activeAddressRef.current = ''
    },
    [],
  )

  const cwd = terminal.foreground?.cwd || terminal.cwd
  const detectedEngine =
    effectiveTranscript?.binding.engine ?? detectHerdrTerminalEngine(terminal)
  const openInteractiveTerminal = drawerCtrl.openInteractiveTerminal
  const handleReconnected = useHerdrReconnectHandler(
    terminal.address,
    Boolean(disc),
    autoTranscript.refresh,
    onResumeTerminal,
  )
  const actions = useHerdrTerminalActions(
    terminal.address,
    terminal.machine,
    cwd,
    activeAddressRef,
    setNotice,
    { isLive, engine: detectedEngine, onResumeTerminal, onSelectTerminal },
  )
  const focusComposer = useCallback(
    () => setComposerFocusSignal((n) => n + 1),
    [],
  )
  const diffRevision = `${terminal.turn}:${terminal.status_ms ?? 0}:${cwd}`
  const inspectorStatus = useHerdrInspectorStatus(
    terminal.address,
    diffRevision,
    {
      cwd,
      canAttach: isLive && isGuiChat,
      openDrawer: drawerCtrl.openDrawer,
      setViewMode: drawerCtrl.setViewMode,
      focusComposer,
    },
  )
  const messageActions = useHerdrMessageActions({
    terminalAddress: terminal.address,
    activeAddressRef,
    onFocusComposer: focusComposer,
    onResumeTerminal,
    onSelectTerminal,
    onRefreshInspector: inspectorStatus.refreshStatus,
    setNotice,
  })
  const terminalQueue = snapshot?.queues?.[terminal.address]
  const handleConfirmSend = useCallback(
    () => conversationRef.current?.jumpToBottom(),
    [],
  )
  const approval = useHerdrApprovalSlot({
    approvalSlot,
    terminal,
    isAgent,
    isGuiChat,
    isTerminalMode,
    boundMessages: boundTranscript?.messages,
    optimisticMessages: optimistic.messages,
    queue: terminalQueue,
    setNotice,
    onExpandTerminal: openInteractiveTerminal,
    onFocusComposer: focusComposer,
    onJumpToBottom: handleConfirmSend,
  })
  const { handleSend: sendRegular, handleSteer } = useHerdrSend({
    address: terminal.address,
    cwd: terminal.cwd,
    engine: detectedEngine,
    isWorking: approval.isWorking,
    enqueueOptimistic: optimistic.enqueue,
    rollbackOptimistic: optimistic.rollback,
    askSideChat: sideChat.ask,
    isTuiCommand: commands.isTuiCommand,
    isImmediateSlashCommand: commands.isImmediateSlashCommand,
    shouldSkipOptimisticBubble: commands.shouldSkipOptimisticBubble,
    conversationRef,
    setPendingSendCount,
    setNotice: approval.setNoticeWithRefusalCheck,
    openInteractiveTerminal,
    onOpenRewind: commands.supportsRewind
      ? messageActions.openRewind
      : undefined,
  })
  const baseHandleSend = messageActions.editingResend
    ? messageActions.submitEditResend
    : sendRegular
  const handleSend: typeof baseHandleSend = useCallback(
    (...args) => {
      clearInterrupted()
      return baseHandleSend(...args).then(approval.onSendDone)
    },
    [baseHandleSend, clearInterrupted, approval.onSendDone],
  )
  const queueActions = useHerdrQueueDockActions({
    address: terminal.address,
    queue: terminalQueue,
    activeAddressRef,
    enqueueOptimistic: optimistic.enqueue,
    rollbackOptimistic: optimistic.rollback,
    shouldSkipOptimisticBubble: commands.shouldSkipOptimisticBubble,
    conversationRef,
    focusComposer,
    setNotice,
  })
  const handleStopTurn = useCallback(() => {
    markInterrupted()
    actions.handleStop()
  }, [actions, markInterrupted])
  const handleAddSideQuote = useCallback(
    (quoted: string) => {
      appendSideChatQuote(terminal.address, quoted)
      focusComposer()
    },
    [terminal.address, focusComposer],
  )
  const title = herdrTerminalTitle(
    terminal,
    snapshot,
    boundTranscript?.sessionTitle,
  )
  const branch = terminal.labels['git.branch'] || terminal.labels.branch || ''
  const subtitle = [formatHerdrCwd(cwd), branch].filter(Boolean).join(' · ')
  const engineLabel = boundTranscript?.model
    ? `${formatHerdrEngineLabel(terminal, t)} · ${boundTranscript.model}`
    : formatHerdrEngineLabel(terminal, t)
  const resolvedBanner =
    bannerSlot ??
    (!isGuiChat &&
    isAgent &&
    autoTranscript.state?.binding.kind === 'unbound' ? (
      <HerdrBindBanner
        key={terminal.address}
        engine={autoTranscript.state.binding.engine}
        reason={autoTranscript.state.binding.reason}
        listCandidates={autoTranscript.listCandidates}
        onBind={autoTranscript.bind}
      />
    ) : null)

  useHerdrShortcuts({
    enabled: isGuiChat && isLive && !shortcutsDisabled,
    isMac,
    terminal: approval.terminal,
    snapshot,
    modelControlRef,
    onNewAgent,
  })

  const isEmptyLaunch = isHerdrEmptyLaunch({
    isGuiChat,
    hasStartup: Boolean(startupState),
    terminalState: terminal.state,
    hasTier1Override: tier1Content !== undefined,
    transcript: effectiveTranscript,
    optimisticCount: optimistic.messages.length,
    hasLivePreview,
    hasApproval: Boolean(approval.node),
    sideChatCount: sideChat.cards.length,
  })
  const isStartingLaunch =
    isEmptyLaunch &&
    effectiveTranscript?.binding.kind === 'pending' &&
    approval.isWorking
  const handlePickStarter = useCallback(
    (prompt: string) =>
      void handleSend(
        prompt,
        undefined,
        () => activeAddressRef.current === terminal.address,
      ),
    [terminal.address, handleSend],
  )

  const sessionArtifacts = useHerdrSessionArtifacts({
    terminal,
    cwd,
    title,
    running: approval.isWorking,
    binding: effectiveTranscript?.binding,
    engine: detectedEngine,
    messages: boundTranscript?.messages ?? [],
    isLive,
    isGuiChat,
    drawerCtrl,
    activeAddressRef,
    handleSend,
    setComposerFocusSignal,
    ...artifactDelegation,
  })
  const intelligentUi = useHerdrIntelligentUi({
    address: terminal.address,
    isLive,
    isGuiChat,
    busy: pendingSendCount > 0,
    activeAddressRef,
    onSend: handleSend,
  })

  const renderedStreamFooter = useMemo(
    () =>
      !streamFooterSlot
        ? null
        : typeof streamFooterSlot === 'function'
          ? streamFooterSlot(
              collectInlineCardIds(boundTranscript?.canonicalTurns),
            )
          : streamFooterSlot,
    [streamFooterSlot, boundTranscript?.canonicalTurns],
  )

  const shellContent = (
    <div
      ref={shellRef}
      className={styles.shell}
      data-herdr-terminal={terminal.address}
    >
      <main
        ref={mainRef}
        className={cn(
          styles.main,
          'vela-session-wrap',
          sessionArtifacts.hideMainStage && 'hidden',
        )}
        data-has-topbar="true"
        data-session-view={isGuiChat ? 'true' : undefined}
        data-view-mode={isTerminalMode ? 'terminal' : 'chat'}
        aria-label={title}
      >
        {topbarSlot ? (
          topbarSlot({
            viewMode: drawerCtrl.effectiveViewMode,
            setViewMode: drawerCtrl.setViewMode,
            toggleViewMode: drawerCtrl.toggleViewMode,
            isLive,
            isGuiChat,
          })
        ) : (
          <HerdrTopbar
            terminal={terminal}
            engine={detectedEngine}
            title={title}
            subtitle={subtitle}
            cwd={cwd}
            isGuiChat={isGuiChat}
            viewMode={drawerCtrl.effectiveViewMode}
            effectiveDrawer={sessionArtifacts.topbarEffectiveDrawer}
            artifactCount={sessionArtifacts.count}
            changedCount={inspectorStatus.changedCount}
            ongoing={snapshot?.ongoing?.[terminal.address]}
            herdrAppAvailable={chatSnap.herdrAppAvailable}
            sidebarCollapsed={sidebarCollapsed}
            isMac={isMac}
            tabPanes={chatSnap.tabPanes}
            onSelectTerminal={onSelectTerminal}
            onToggleSidebar={onToggleSidebar}
            onChangeViewMode={drawerCtrl.setViewMode}
            onToggleViewMode={drawerCtrl.toggleViewMode}
            onToggleDrawer={sessionArtifacts.handleToggleTopbarDrawer}
            onOpenInHerdr={actions.handleOpenInHerdr}
            openFolderTerminalLabel={actions.openFolderTerminalLabel}
            onOpenFolderInTerminal={actions.handleOpenFolderInTerminal}
            restartingAgent={actions.restartingAgent}
            onRestartAgent={actions.handleRestartAgent}
            onCopyAddress={actions.handleCopyAddress}
            onRename={() => setRenameOpen(true)}
            extraRight={topbarExtraRight}
          />
        )}

        {!isTerminalMode && isGuiChat ? (
          <SessionFindBar
            open={findCtrl.findOpen}
            containerRef={mainRef}
            contentVersion={`${terminal.address}:${boundTranscript?.messages.length ?? 0}:${boundTranscript?.totalLines ?? 0}`}
            focusSeq={findCtrl.findFocusSeq}
            initialQuery={findCtrl.initialQuery}
            initialAnchor={findCtrl.initialAnchor}
            initialQuerySeq={findCtrl.initialQuerySeq}
            preferLatest={findCtrl.preferLatest}
            loadingInitial={
              tier1Content === undefined &&
              (!boundTranscript
                ? autoTranscript.loading
                : !boundTranscript.hasEarlier && autoTranscript.revalidating)
            }
            hasEarlier={Boolean(boundTranscript?.hasEarlier)}
            loadingEarlier={autoTranscript.loadingEarlier}
            onLoadEarlier={autoTranscript.loadEarlier}
            onClose={findCtrl.closeFind}
          />
        ) : null}

        <div className={styles.stageContainer}>
          {shouldMountTerminalStage ? (
            <HerdrTerminalStage
              key={terminal.address}
              terminal={terminal}
              drawerCtrl={drawerCtrl}
              notice={notice}
              disconnected={disc}
              onReconnected={handleReconnected}
              visible={isTerminalMode}
            />
          ) : null}

          {!isTerminalMode ? (
            <>
              {resolvedBanner ? (
                <div className={styles.bannerSlot}>{resolvedBanner}</div>
              ) : null}

              <div
                className={cn(
                  styles.stageWrap,
                  isEmptyLaunch && styles.stageCentered,
                )}
              >
                <div
                  className={cn(
                    styles.stageInner,
                    isEmptyLaunch && styles.stageInnerCentered,
                  )}
                >
                  <HerdrChatStageBody
                    terminal={approval.terminal}
                    title={title}
                    detectedEngine={detectedEngine}
                    cwd={cwd}
                    branch={branch}
                    isLive={isLive}
                    isEmptyLaunch={isEmptyLaunch}
                    isStartingLaunch={isStartingLaunch}
                    tier1Content={tier1Content}
                    startupState={startupState}
                    activeStartup={activeStartup}
                    effectiveTranscript={effectiveTranscript}
                    livePreview={autoTranscript.livePreview}
                    loading={autoTranscript.loading}
                    revalidating={autoTranscript.revalidating}
                    silentSyncSeq={autoTranscript.silentSyncSeq}
                    optimisticMessages={optimistic.messages}
                    optimisticAttachments={optimistic.attachmentsById}
                    loadingEarlier={autoTranscript.loadingEarlier}
                    loadEarlierError={autoTranscript.loadEarlierError}
                    foldLeadingForwardedPrompt={foldLeadingForwardedPrompt}
                    footerSlots={renderedStreamFooter}
                    awaitingTranscript={awaitingTranscript}
                    showColdLoading={showColdLoading}
                    onLoadEarlier={autoTranscript.loadEarlier}
                    onSelectTerminal={onSelectTerminal}
                    onOpenTerminal={openInteractiveTerminal}
                    onOpenWorkspaceFile={inspectorStatus.onOpenWorkspaceFile}
                    messageActionCallbacks={messageActions.callbacks}
                    conversationRef={conversationRef}
                  />
                  {approval.node ? (
                    <div className={styles.approvalSlot}>{approval.node}</div>
                  ) : null}
                  <HerdrChatComposerDock
                    terminal={approval.terminal}
                    snapshot={snapshot}
                    title={title}
                    isLive={isLive}
                    isGuiChat={isGuiChat}
                    isWorking={approval.isWorking}
                    isMac={isMac}
                    supportsSideChat={supportsSideChat}
                    queue={terminalQueue}
                    queueBusy={queueActions.busy}
                    scheduledSend={snapshot?.scheduledSends?.[terminal.address]}
                    snooze={snapshot?.snoozed?.[terminal.address]}
                    notice={notice}
                    boundTranscript={boundTranscript}
                    detectedEngine={detectedEngine}
                    engineLabel={engineLabel}
                    composerFocusSignal={composerFocusSignal}
                    slashCommands={commands.items}
                    engineSkills={commands.skills}
                    supportsCompact={commands.supportsCompact}
                    stageContainerRef={mainRef}
                    modelControlRef={modelControlRef}
                    modelErrorSlot={modelErrorSlot}
                    onSetModelErrorSlot={setModelErrorSlot}
                    onAddSideQuote={handleAddSideQuote}
                    onFocusComposer={focusComposer}
                    onConfirmSend={handleConfirmSend}
                    onSend={handleSend}
                    onSteer={handleSteer}
                    onQueueSendNow={queueActions.handleSendNow}
                    onQueueEdit={queueActions.handleEdit}
                    onQueueRemove={queueActions.handleRemove}
                    onQueueClear={queueActions.handleClear}
                    onStop={handleStopTurn}
                    interruptedLocally={interruptedLocally}
                    onOpenTerminal={openInteractiveTerminal}
                    editingResend={messageActions.editingResend}
                    onCancelEdit={messageActions.cancelEdit}
                    isFreshEmpty={isEmptyLaunch}
                    showSubagents={!isEmptyLaunch && !startupState}
                    showLiveStatus={
                      (approval.isWorking ||
                        Boolean(chatSnap.activeSubagents)) &&
                      !isStartingLaunch &&
                      !startupState
                    }
                    onRefreshTranscript={autoTranscript.refresh}
                    onSelectTerminal={onSelectTerminal}
                    onResumeTerminal={handleReconnected}
                    onNewAgent={onNewAgent}
                    onRemoved={onRemoved}
                    onScheduleError={setNotice}
                    composerTopSlot={composerTopSlot}
                  />
                  {isEmptyLaunch ? (
                    <HerdrEmptyStarterPills
                      disabled={pendingSendCount > 0}
                      onPickStarter={handlePickStarter}
                    />
                  ) : null}
                </div>
              </div>
            </>
          ) : null}
        </div>
      </main>
      {!sessionArtifacts.suppressInternalDrawer ? (
        <HerdrChatDrawer
          key={terminal.address}
          controller={drawerCtrl}
          sidebarCollapsed={sidebarCollapsed}
          isMac={isMac}
          terminal={terminal}
          cwd={cwd}
          branch={branch}
          diffRevision={diffRevision}
          gitStatus={inspectorStatus.gitStatus}
          gitStatusMap={inspectorStatus.gitStatusMap}
          onStatusChange={inspectorStatus.handleStatusChange}
          onRefreshStatus={inspectorStatus.refreshStatus}
          onMentionFile={
            isGuiChat && isLive ? inspectorStatus.handleMentionFile : undefined
          }
          onQuoteDiff={
            isGuiChat && isLive ? inspectorStatus.handleQuoteDiff : undefined
          }
          requestedChangePath={inspectorStatus.requestedChangePath}
          requestedFilePath={inspectorStatus.requestedFilePath}
          shellRef={shellRef}
        />
      ) : null}

      <RenameAgentDialog
        open={renameOpen}
        terminal={terminal}
        initialTitle={title}
        onOpenChange={setRenameOpen}
      />
      {messageActions.rewindDialogNode}
    </div>
  )
  return (
    <IntelligentUiContext.Provider value={intelligentUi}>
      <SessionArtifactsContext.Provider value={sessionArtifacts.contextValue}>
        <TurnContextsProvider value={inspectorStatus}>
          {shellContent}
        </TurnContextsProvider>
      </SessionArtifactsContext.Provider>
    </IntelligentUiContext.Provider>
  )
}
