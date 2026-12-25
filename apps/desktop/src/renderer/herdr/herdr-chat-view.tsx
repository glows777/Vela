/**
 * Main view for a Herdr terminal (Tier 2 default with full-height `TerminalPane`,
 * Tier 1 structured transcript when bound, and blocked-state `ApprovalCard`).
 * Includes the 52px borderless `HerdrTopbar` (`[ Chat | Terminal ]` mode switch,
 * `Files`/`Changes`/`Commits` inspector triggers, and `⋯` menu), main-stage Space
 * Terminals in Terminal mode, a side-by-side resizable right inspector drawer,
 * `Composer` with instant optimistic send feedback, and visibility/focus-gated `herdr.seen`.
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
import { SessionArtifactsContext } from '../artifacts/artifact-context.tsx'
import { useHerdrSessionArtifacts } from '../artifacts/herdr-artifacts-hook.ts'
import {
  type ScrollAnchor,
  useConversationFind,
} from '../components/conversation-stage.tsx'
import { TurnContextsProvider } from '../components/turn-changes-footer.tsx'
import { useI18n } from '../i18n.tsx'
import {
  IntelligentUiContext,
  useHerdrIntelligentUi,
} from '../intelligent-ui/index.ts'
import { SessionFindBar } from '../session/session-find.tsx'
import { cn } from '../ui/cn.ts'
import { useHerdrApprovalSlot } from './herdr-approval.tsx'
import { HerdrBindBanner } from './herdr-bind-banner.tsx'
import { HerdrChatDrawer } from './herdr-chat-drawer.tsx'
import {
  useHerdrQueueDockActions,
  useHerdrSend,
  useHerdrTerminalActions,
  useHerdrTerminalKeepAlive,
} from './herdr-chat-hooks.ts'
import {
  HerdrChatComposerDock,
  HerdrChatFallbackBody,
  HerdrTerminalStage,
} from './herdr-chat-stage.tsx'
import { chatStyles as styles } from './herdr-chat-styles.ts'
import { useHerdrDrawerController } from './herdr-drawer-controller.ts'
import {
  HerdrEmptyStageHero,
  HerdrEmptyStarterPills,
} from './herdr-empty-stage.tsx'
import { useHerdrInspectorStatus } from './herdr-inspector-state.ts'
import { useHerdrMessageActions } from './herdr-message-actions.tsx'
import type { HerdrModelControlHandle } from './herdr-model-picker.tsx'
import {
  appendSideChatQuote,
  isSideChatSupportedTerminal,
  useHerdrSideChat,
} from './herdr-side-chat.tsx'
import {
  deriveHerdrStartupState,
  HerdrStartupBody,
} from './herdr-startup-card.tsx'
import { useHerdrChatSnapshot } from './herdr-store.ts'
import { herdrTabPanesForTerminal } from './herdr-tab-panes.ts'
import { HerdrTopbar } from './herdr-topbar.tsx'
import {
  buildPendingTranscriptState,
  HerdrLiveStatusRow,
  HerdrTranscriptBody,
  herdrAssistantLabel,
  isBindableHerdrTerminal,
  useHerdrTranscript,
  useOptimisticHerdrMessages,
} from './herdr-transcript.tsx'
import type { NewAgentPrefill } from './new-agent-dialog.tsx'
import { RenameAgentDialog } from './rename-agent-dialog.tsx'
import { useHerdrCommands } from './use-herdr-commands.ts'
import type { ActiveHerdrStartup } from './use-herdr-launch.ts'
import {
  useDelayedFlag,
  useHerdrTerminalPresence,
} from './use-herdr-presence.ts'
import { useHerdrShortcuts } from './use-herdr-shortcuts.ts'
import {
  classifyHerdrTerminal,
  detectHerdrTerminalEngine,
  formatHerdrCwd,
  formatHerdrEngineLabel,
  type HerdrDrawerTab,
  type HerdrViewMode,
  herdrTerminalTitle,
} from './view-helpers.ts'

export type { HerdrDrawerTab }

const LOADING_TRANSCRIPT_DELAY_MS = 140

export type HerdrChatViewProps = {
  terminal: HerdrTerminal
  herdrAppAvailable?: boolean
  /** Current Herdr snapshot for consistent doc/session title resolution. */
  snapshot?: HerdrSnapshot
  /** Optional navigation callback for clickable `<hc from="...">` sub-agent quote cards. */
  onSelectTerminal?: (address: string) => void
  onResumeTerminal?: (terminal: HerdrTerminal, reused: boolean) => void
  onNewAgent?: (prefill?: NewAgentPrefill) => void
  /** Tier 1 structured conversation content (Slice 4). When omitted, auto-binds via `useHerdrTranscript`. */
  tier1Content?: ReactNode
  /** Blocked-state `ApprovalCard` slot (Slice 5). */
  approvalSlot?: ReactNode
  /** Optional top banner slot (overrides default `Bind transcript` banner when provided). */
  bannerSlot?: ReactNode
  /** Left sidebar collapse state so macOS traffic lights and Show sidebar toggle stay accessible. */
  sidebarCollapsed?: boolean
  isMac?: boolean
  onToggleSidebar?: () => void
  /** Initial view mode / drawer / notice / optimistic prompt surfaced right after launching a new agent. */
  initialViewMode?: HerdrViewMode
  initialDrawer?: HerdrDrawerTab | null
  initialNotice?: string | null
  initialPendingMessage?: string | null
  autoFocusComposer?: boolean
  /** Active staged startup progress state for a newly launched agent. */
  startupLaunch?: ActiveHerdrStartup | null
  onStartupComplete?: () => void
  onRemoved?: () => void
}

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
  sidebarCollapsed = false,
  isMac = false,
  onToggleSidebar,
  initialViewMode = 'chat',
  initialDrawer = null,
  initialNotice = null,
  initialPendingMessage = null,
  autoFocusComposer = false,
  startupLaunch = null,
  onStartupComplete,
  onRemoved,
}: HerdrChatViewProps) {
  const { t } = useI18n()
  const { snapshot, herdrAppAvailable, tabPanes } = useHerdrChatSnapshot(
    terminal,
    snapshotProp,
    herdrAppAvailableProp,
    herdrTabPanesForTerminal,
  )
  const isLive = terminal.state === 'live'
  const isAgent = classifyHerdrTerminal(terminal) === 'agent'
  const isWorking = isLive && terminal.status?.state === 'working'
  const autoTranscript = useHerdrTranscript(terminal, !tier1Content)
  const boundTranscript =
    autoTranscript.state?.binding.kind !== 'unbound'
      ? (autoTranscript.state ?? null)
      : null
  const syntheticPendingState = useMemo(
    () =>
      tier1Content === undefined &&
      !boundTranscript &&
      autoTranscript.loading &&
      terminal.turn === 0 &&
      (!terminal.first_message?.sent || Boolean(initialPendingMessage))
        ? buildPendingTranscriptState(terminal)
        : null,
    [
      tier1Content,
      boundTranscript,
      autoTranscript.loading,
      initialPendingMessage,
      terminal,
    ],
  )
  const effectiveTranscript = boundTranscript ?? syntheticPendingState
  const awaitingTranscript =
    tier1Content === undefined &&
    isBindableHerdrTerminal(terminal) &&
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
  })
  const [pendingSendCount, setPendingSendCount] = useState(0)
  const [renameOpen, setRenameOpen] = useState(false)
  const [notice, setNotice] = useState<string | null>(initialNotice)
  const [composerFocusSignal, setComposerFocusSignal] = useState(0)
  const [modelErrorSlot, setModelErrorSlot] = useState<HTMLDivElement | null>(
    null,
  )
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
  const { findOpen, findFocusSeq, closeFind } = useConversationFind(
    mainRef,
    terminal.address,
    isGuiChat && !isTerminalMode,
  )

  useEffect(() => {
    if (!autoFocusComposer || !isGuiChat || isTerminalMode) return
    if (autoFocusedAddressRef.current === terminal.address) return
    autoFocusedAddressRef.current = terminal.address
    setComposerFocusSignal((n) => n + 1)
  }, [autoFocusComposer, isGuiChat, isTerminalMode, terminal.address])

  const prevModeRef = useRef({
    address: terminal.address,
    terminalMode: isTerminalMode,
  })
  useEffect(() => {
    const prev = prevModeRef.current
    prevModeRef.current = {
      address: terminal.address,
      terminalMode: isTerminalMode,
    }
    if (
      prev.address === terminal.address &&
      prev.terminalMode &&
      !isTerminalMode
    ) {
      void autoTranscript.refresh()
    }
  }, [terminal.address, isTerminalMode, autoTranscript.refresh])

  useEffect(
    () => () => {
      activeAddressRef.current = ''
    },
    [],
  )

  const cwd = terminal.foreground?.cwd || terminal.cwd
  const actions = useHerdrTerminalActions(
    terminal.address,
    terminal.machine,
    cwd,
    activeAddressRef,
    setNotice,
  )

  const { handleSend, handleSteer } = useHerdrSend({
    address: terminal.address,
    cwd: terminal.cwd,
    isWorking,
    enqueueOptimistic: optimistic.enqueue,
    rollbackOptimistic: optimistic.rollback,
    askSideChat: sideChat.ask,
    isTuiCommand: commands.isTuiCommand,
    isImmediateSlashCommand: commands.isImmediateSlashCommand,
    shouldSkipOptimisticBubble: commands.shouldSkipOptimisticBubble,
    conversationRef,
    setPendingSendCount,
    setNotice,
    openInteractiveTerminal: drawerCtrl.openInteractiveTerminal,
  })

  const focusComposer = useCallback(
    () => setComposerFocusSignal((n) => n + 1),
    [],
  )
  const terminalQueue = snapshot?.queues?.[terminal.address]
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
  const messageActions = useHerdrMessageActions({
    terminalAddress: terminal.address,
    activeAddressRef,
    onFocusComposer: focusComposer,
    onOpenTerminal: drawerCtrl.openInteractiveTerminal,
    onSendPrompt: handleSend,
    setNotice,
  })
  const handleConfirmSend = useCallback(() => {
    messageActions.clearEditBanner()
    conversationRef.current?.jumpToBottom()
  }, [messageActions.clearEditBanner])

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
  const detectedEngine =
    effectiveTranscript?.binding.engine ?? detectHerdrTerminalEngine(terminal)
  const branch = terminal.labels['git.branch'] || terminal.labels.branch || ''
  const subtitle = [formatHerdrCwd(cwd), branch].filter(Boolean).join(' · ')
  const engineLabel = boundTranscript?.model
    ? `${formatHerdrEngineLabel(terminal, t)} · ${boundTranscript.model}`
    : formatHerdrEngineLabel(terminal, t)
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
  const resolvedBanner =
    bannerSlot ??
    (!isGuiChat &&
    isAgent &&
    autoTranscript.state?.binding.kind === 'unbound' ? (
      <HerdrBindBanner
        key={terminal.address}
        engine={autoTranscript.state.binding.engine}
        listCandidates={autoTranscript.listCandidates}
        onBind={autoTranscript.bind}
      />
    ) : null)

  useHerdrShortcuts({
    enabled: isGuiChat && isLive,
    isMac,
    terminal,
    snapshot,
    modelControlRef,
    onNewAgent,
  })
  const resolvedApproval = useHerdrApprovalSlot({
    approvalSlot,
    terminal,
    isLive,
    isAgent,
    isGuiChat,
    isTerminalMode,
    onExpandTerminal: drawerCtrl.openInteractiveTerminal,
    onFocusComposer: focusComposer,
  })

  const isEmptyLaunch = Boolean(
    isGuiChat &&
      !startupState &&
      terminal.state === 'live' &&
      tier1Content === undefined &&
      effectiveTranscript &&
      !effectiveTranscript.hasEarlier &&
      !effectiveTranscript.error &&
      effectiveTranscript.messages.length === 0 &&
      optimistic.messages.length === 0 &&
      !hasLivePreview &&
      !resolvedApproval &&
      sideChat.cards.length === 0,
  )
  const isStartingLaunch =
    isEmptyLaunch &&
    effectiveTranscript?.binding.kind === 'pending' &&
    isWorking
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
    address: terminal.address,
    machine: terminal.machine,
    cwd,
    title,
    running: isWorking,
    binding: effectiveTranscript?.binding,
    engine: detectedEngine,
    messages: boundTranscript?.messages ?? [],
    isLive,
    isGuiChat,
    drawerCtrl,
    activeAddressRef,
    handleSend,
    setComposerFocusSignal,
  })
  const intelligentUi = useHerdrIntelligentUi({
    address: terminal.address,
    isLive,
    isGuiChat,
    busy: pendingSendCount > 0,
    activeAddressRef,
    onSend: handleSend,
  })

  return (
    <IntelligentUiContext.Provider value={intelligentUi}>
      <SessionArtifactsContext.Provider value={sessionArtifacts.contextValue}>
        <TurnContextsProvider value={inspectorStatus}>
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
                drawerCtrl.isMaximized && 'hidden',
              )}
              data-has-topbar="true"
              data-session-view={isGuiChat ? 'true' : undefined}
              data-view-mode={isTerminalMode ? 'terminal' : 'chat'}
              aria-label={title}
            >
              <HerdrTopbar
                terminal={terminal}
                engine={detectedEngine}
                title={title}
                subtitle={subtitle}
                cwd={cwd}
                isGuiChat={isGuiChat}
                viewMode={drawerCtrl.effectiveViewMode}
                effectiveDrawer={drawerCtrl.effectiveDrawer}
                artifactCount={sessionArtifacts.count}
                changedCount={inspectorStatus.changedCount}
                herdrAppAvailable={herdrAppAvailable}
                sidebarCollapsed={sidebarCollapsed}
                isMac={isMac}
                tabPanes={tabPanes}
                onSelectTerminal={onSelectTerminal}
                onToggleSidebar={onToggleSidebar}
                onChangeViewMode={drawerCtrl.setViewMode}
                onToggleViewMode={drawerCtrl.toggleViewMode}
                onToggleDrawer={drawerCtrl.toggleDrawer}
                onOpenInHerdr={actions.handleOpenInHerdr}
                openFolderTerminalLabel={actions.openFolderTerminalLabel}
                onOpenFolderInTerminal={actions.handleOpenFolderInTerminal}
                onCopyAddress={actions.handleCopyAddress}
                onRename={() => setRenameOpen(true)}
              />

              {!isTerminalMode && isGuiChat ? (
                <SessionFindBar
                  open={findOpen}
                  containerRef={mainRef}
                  contentVersion={`${terminal.address}:${boundTranscript?.messages.length ?? 0}:${boundTranscript?.totalLines ?? 0}`}
                  focusSeq={findFocusSeq}
                  hasEarlier={Boolean(boundTranscript?.hasEarlier)}
                  onClose={closeFind}
                />
              ) : null}

              <div className={styles.stageContainer}>
                {shouldMountTerminalStage ? (
                  <HerdrTerminalStage
                    key={terminal.address}
                    terminal={terminal}
                    drawerCtrl={drawerCtrl}
                    notice={notice}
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
                        {isEmptyLaunch && effectiveTranscript ? (
                          <HerdrEmptyStageHero
                            terminal={terminal}
                            engine={detectedEngine ?? 'agent'}
                            assistantLabel={herdrAssistantLabel(
                              effectiveTranscript.binding.engine,
                            )}
                            starting={isStartingLaunch}
                            cwd={cwd}
                            branch={branch}
                          />
                        ) : (
                          <div className={styles.body}>
                            {tier1Content ? (
                              tier1Content
                            ) : startupState && activeStartup ? (
                              <HerdrStartupBody
                                firstMessage={
                                  activeStartup.request.firstMessage
                                }
                                state={startupState}
                                startedAtMs={activeStartup.startedAtMs}
                                onOpenTerminal={
                                  drawerCtrl.openInteractiveTerminal
                                }
                              />
                            ) : effectiveTranscript ? (
                              <HerdrTranscriptBody
                                terminal={terminal}
                                title={title}
                                state={effectiveTranscript}
                                livePreview={autoTranscript.livePreview}
                                loading={autoTranscript.loading}
                                revalidating={autoTranscript.revalidating}
                                silentSyncSeq={autoTranscript.silentSyncSeq}
                                optimisticMessages={optimistic.messages}
                                optimisticAttachments={
                                  optimistic.attachmentsById
                                }
                                loadingEarlier={autoTranscript.loadingEarlier}
                                loadEarlierError={
                                  autoTranscript.loadEarlierError
                                }
                                onLoadEarlier={autoTranscript.loadEarlier}
                                onSelectTerminal={onSelectTerminal}
                                messageActionCallbacks={
                                  messageActions.callbacks
                                }
                                conversationRef={conversationRef}
                              />
                            ) : (
                              <HerdrChatFallbackBody
                                address={terminal.address}
                                awaitingTranscript={awaitingTranscript}
                                showColdLoading={showColdLoading}
                                isLive={isLive}
                              />
                            )}
                          </div>
                        )}

                        {resolvedApproval ? (
                          <div className={styles.approvalSlot}>
                            {resolvedApproval}
                          </div>
                        ) : null}

                        <HerdrLiveStatusRow
                          terminal={terminal}
                          visible={
                            isGuiChat &&
                            isWorking &&
                            !isStartingLaunch &&
                            !startupState
                          }
                        />

                        <HerdrChatComposerDock
                          terminal={terminal}
                          snapshot={snapshot}
                          title={title}
                          isLive={isLive}
                          isGuiChat={isGuiChat}
                          isWorking={isWorking}
                          isMac={isMac}
                          supportsSideChat={supportsSideChat}
                          queue={terminalQueue}
                          queueBusy={queueActions.busy}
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
                          onStop={actions.handleStop}
                          onOpenTerminal={drawerCtrl.openInteractiveTerminal}
                          editingResend={messageActions.editingResend}
                          onCancelEdit={messageActions.cancelEdit}
                          onResumeTerminal={onResumeTerminal}
                          onNewAgent={onNewAgent}
                          onRemoved={onRemoved}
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
                isGuiChat && isLive
                  ? inspectorStatus.handleMentionFile
                  : undefined
              }
              requestedChangePath={inspectorStatus.requestedChangePath}
              shellRef={shellRef}
            />

            <RenameAgentDialog
              open={renameOpen}
              terminal={terminal}
              initialTitle={title}
              onOpenChange={setRenameOpen}
            />
          </div>
        </TurnContextsProvider>
      </SessionArtifactsContext.Provider>
    </IntelligentUiContext.Provider>
  )
}
