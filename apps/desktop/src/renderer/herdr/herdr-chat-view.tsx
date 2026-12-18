/**
 * Main view for a Herdr terminal (Tier 2 default with full-height `TerminalPane`,
 * Tier 1 structured transcript when bound, and blocked-state `ApprovalCard`).
 * Includes the 52px borderless `HerdrTopbar` (with rename), mutually-exclusive
 * resizable `Changes`/`Terminal` right drawer, `Composer` with instant optimistic
 * send feedback, and visibility/focus-gated `herdr.seen`.
 */

import { Paperclip } from 'lucide-react'
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { ComposerAttachment } from '../../shared/bridge.ts'
import {
  HERDR_MAX_PUT_BYTES,
  type HerdrSnapshot,
  type HerdrTerminal,
} from '../../shared/herdr.ts'
import { AgentIcon, agentDisplayName } from '../components/agent-icon.tsx'
import { Composer } from '../components/composer.tsx'
import type { Conversation } from '../components/conversation.tsx'
import { errorMessage } from '../errors.ts'
import { SessionFindBar } from '../session/session-find.tsx'
import { cn } from '../ui/cn.ts'
import { StatusMark } from '../ui/status-mark.tsx'
import { vela } from '../vela.ts'
import { HerdrApprovalCard } from './herdr-approval.tsx'
import { isImageAttachmentName } from './herdr-attachment-chips.tsx'
import { HerdrBindBanner } from './herdr-bind-banner.tsx'
import { HerdrChatDrawer } from './herdr-chat-drawer.tsx'
import {
  useHerdrFindInSession,
} from './herdr-chat-hooks.ts'
import { chatStyles as styles } from './herdr-chat-styles.ts'
import { HerdrContextRing } from './herdr-context-ring.tsx'
import { useHerdrDrawerController } from './herdr-drawer-terminal-tabs.tsx'
import {
  HerdrEmptyStageHero,
  HerdrEmptyStarterPills,
} from './herdr-empty-stage.tsx'
import { HerdrFinishedBar, HerdrFinishedScreen } from './herdr-finished-bar.tsx'
import {
  HerdrModelControl,
  type HerdrModelControlHandle,
} from './herdr-model-picker.tsx'
import {
  appendSideChatQuote,
  HerdrSideChatButton,
  HerdrSideChatStack,
  isSideChatSupportedTerminal,
  useHerdrSideChat,
} from './herdr-side-chat.tsx'
import { trySubmitSideChat } from './herdr-side-chat-store.ts'
import {
  deriveHerdrStartupState,
  HerdrStartupBody,
} from './herdr-startup-card.tsx'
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
import { TerminalPane } from './terminal-pane.tsx'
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
  herdrTerminalTitle,
  sanitizePutFilename,
} from './view-helpers.ts'

export type { HerdrDrawerTab }

const LOADING_TRANSCRIPT_DELAY_MS = 140

function joinMessageLines(body: string, extras: readonly string[]): string {
  if (extras.length === 0) return body
  return body ? `${body}\n${extras.join('\n')}` : extras.join('\n')
}

export type HerdrChatViewProps = {
  terminal: HerdrTerminal
  herdrAppAvailable: boolean
  /** Current Herdr snapshot for consistent doc/session title resolution. */
  snapshot?: HerdrSnapshot
  /** Optional navigation callback for clickable `<hc from="...">` sub-agent quote cards. */
  onSelectTerminal?: (address: string) => void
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
  /** Initial drawer / notice / optimistic prompt surfaced right after launching a new agent. */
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
  herdrAppAvailable,
  snapshot,
  onSelectTerminal,
  onNewAgent,
  tier1Content,
  approvalSlot,
  bannerSlot,
  sidebarCollapsed = false,
  isMac = false,
  onToggleSidebar,
  initialDrawer = null,
  initialNotice = null,
  initialPendingMessage = null,
  autoFocusComposer = false,
  startupLaunch = null,
  onStartupComplete,
  onRemoved,
}: HerdrChatViewProps) {
  const isLive = terminal.state === 'live'
  const isAgent = classifyHerdrTerminal(terminal) === 'agent'
  const isBindable = isBindableHerdrTerminal(terminal)
  const isWorking = isLive && terminal.status?.state === 'working'
  const autoTranscript = useHerdrTranscript(
    terminal,
    tier1Content === undefined,
  )
  const boundTranscript =
    autoTranscript.state && autoTranscript.state.binding.kind !== 'unbound'
      ? autoTranscript.state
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
    })
  }, [
    activeStartup,
    hasLivePreview,
    isAgent,
    terminal,
    autoTranscript.state?.binding.kind,
    boundTranscript,
  ])

  useEffect(() => {
    if (activeStartup && startupState === null) {
      onStartupComplete?.()
    }
  }, [activeStartup, startupState, onStartupComplete])

  const drawerCtrl = useHerdrDrawerController({
    terminal,
    snapshot,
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

  if (trackedAddress !== terminal.address) {
    setTrackedAddress(terminal.address)
    setNotice(initialNotice)
    setPendingSendCount(0)
    setRenameOpen(false)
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
  const conversationRef = useRef<Conversation>(null)
  const modelControlRef = useRef<HerdrModelControlHandle>(null)
  const autoFocusedAddressRef = useRef<string>('')
  const activeAddressRef = useRef(terminal.address)
  activeAddressRef.current = terminal.address

  const effectiveDrawer = drawerCtrl.effectiveDrawer
  const { findOpen, findFocusSeq, closeFind } = useHerdrFindInSession(
    mainRef,
    terminal.address,
    isGuiChat,
  )

  useEffect(() => {
    if (
      !autoFocusComposer ||
      !isGuiChat ||
      effectiveDrawer === 'terminal' ||
      autoFocusedAddressRef.current === terminal.address
    ) {
      return
    }
    autoFocusedAddressRef.current = terminal.address
    setComposerFocusSignal((n) => n + 1)
  }, [autoFocusComposer, isGuiChat, effectiveDrawer, terminal.address])

  useEffect(() => {
    return () => {
      activeAddressRef.current = ''
    }
  }, [])

  const openInteractiveTerminalDrawer = drawerCtrl.openInteractiveTerminal
  const handleOpenInHerdr = async () => {
    const targetAddress = terminal.address
    setNotice(null)
    try {
      await vela.herdr.openInHerdr(targetAddress)
    } catch (cause) {
      if (activeAddressRef.current === targetAddress) {
        setNotice(errorMessage(cause))
      }
    }
  }

  const handleSend = useCallback(
    async (
      text: string,
      attachments: ComposerAttachment[] | undefined,
      isCurrent: () => boolean,
    ): Promise<boolean> => {
      setNotice(null)
      const side = trySubmitSideChat(text, attachments, sideChat.ask)
      if (side.handled) {
        if (side.notice && isCurrent()) setNotice(side.notice)
        return side.accepted
      }

      for (const attachment of attachments ?? []) {
        const error =
          attachment.size > HERDR_MAX_PUT_BYTES
            ? `${attachment.name} exceeds the 8 MiB Herdr upload limit.`
            : !attachment.dataBase64
              ? `Could not read ${attachment.name} for upload.`
              : null
        if (error) {
          if (isCurrent()) setNotice(error)
          return false
        }
      }

      const body = text.trim()
      const optimisticAttachments = (attachments ?? []).map((item) => {
        const name = sanitizePutFilename(item.name)
        return {
          name,
          isImage: item.isImage || isImageAttachmentName(name),
        }
      })
      if (!body && optimisticAttachments.length === 0) return false
      const isTuiCommand =
        optimisticAttachments.length === 0 && commands.isTuiCommand(body)

      // Enqueue optimistic bubble & snap to bottom IMMEDIATELY before awaiting `put` uploads or `send`.
      const optId = isTuiCommand
        ? null
        : optimistic.enqueue(body, optimisticAttachments)
      if (optId) conversationRef.current?.jumpToBottom()
      setPendingSendCount((count) => count + 1)

      try {
        const uploadedPaths: string[] = []
        for (const attachment of attachments ?? []) {
          const uploaded = await vela.herdr.put(
            terminal.address,
            sanitizePutFilename(attachment.name),
            attachment.dataBase64!,
          )
          uploadedPaths.push(uploaded.path)
        }

        const payload = joinMessageLines(body, uploadedPaths)
        if (!payload) {
          if (optId && isCurrent()) optimistic.rollback(optId)
          return false
        }

        await vela.herdr.send(terminal.address, payload)
        if (isTuiCommand && isCurrent()) openInteractiveTerminalDrawer()
        return true
      } catch (cause) {
        if (isCurrent()) {
          if (optId) optimistic.rollback(optId)
          setNotice(errorMessage(cause))
        }
        return false
      } finally {
        if (isCurrent()) {
          setPendingSendCount((count) => Math.max(0, count - 1))
        }
      }
    },
    [
      terminal.address,
      optimistic.enqueue,
      optimistic.rollback,
      sideChat.ask,
      commands.isTuiCommand,
      openInteractiveTerminalDrawer,
    ],
  )

  const handleAddSideQuote = useCallback(
    (quoted: string) => {
      appendSideChatQuote(terminal.address, quoted)
      setComposerFocusSignal((n) => n + 1)
    },
    [terminal.address],
  )

  const handleStop = useCallback(() => {
    const targetAddress = terminal.address
    setNotice(null)
    void vela.herdr.interrupt(targetAddress).catch((cause) => {
      if (activeAddressRef.current === targetAddress) {
        setNotice(errorMessage(cause))
      }
    })
  }, [terminal.address])

  const loadDiff = useCallback(
    (options: { scope: 'working' | 'branch'; path?: string }) =>
      vela.herdr.diff(terminal.address, options),
    [terminal.address],
  )

  const title = herdrTerminalTitle(
    terminal,
    snapshot,
    boundTranscript?.sessionTitle,
  )
  const detectedEngine =
    effectiveTranscript?.binding.engine ?? detectHerdrTerminalEngine(terminal)
  const detectedEngineName = agentDisplayName(detectedEngine)
  const cwd = terminal.foreground?.cwd || terminal.cwd
  const branch = terminal.labels['git.branch'] || terminal.labels.branch || ''
  const subtitle = [formatHerdrCwd(cwd), branch].filter(Boolean).join(' · ')
  const engineLabel = boundTranscript?.model
    ? `${formatHerdrEngineLabel(terminal)} · ${boundTranscript.model}`
    : formatHerdrEngineLabel(terminal)
  const compactModelText = boundTranscript?.model || ''
  const diffRevision = `${terminal.turn}:${terminal.status_ms ?? 0}:${cwd}`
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

  const tabPanes = useMemo(
    () => herdrTabPanesForTerminal(terminal, snapshot),
    [terminal, snapshot],
  )

  useHerdrShortcuts({
    enabled: isGuiChat && isLive,
    isMac,
    terminal,
    snapshot,
    modelControlRef,
    onNewAgent,
  })
  const terminalDrawerOpen = effectiveDrawer === 'terminal'
  const resolvedApproval =
    approvalSlot !== undefined ? (
      approvalSlot
    ) : isLive && terminal.status?.state === 'blocked' ? (
      <HerdrApprovalCard
        key={terminal.address}
        terminal={terminal}
        onExpandTerminal={
          isGuiChat && !terminalDrawerOpen
            ? openInteractiveTerminalDrawer
            : undefined
        }
        hideInlineTerminal={!isGuiChat || terminalDrawerOpen}
        inlineTerminalLocation={terminalDrawerOpen ? 'drawer' : 'above'}
      />
    ) : null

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
  const isStartingLaunch = Boolean(
    isEmptyLaunch &&
      effectiveTranscript?.binding.kind === 'pending' &&
      isWorking,
  )
  const handlePickStarter = useCallback(
    (prompt: string) => {
      const targetAddress = terminal.address
      void handleSend(
        prompt,
        undefined,
        () => activeAddressRef.current === targetAddress,
      )
    },
    [terminal.address, handleSend],
  )

  const modelFallback = (
    <span className={styles.engineBadge} title={engineLabel}>
      <AgentIcon engine={detectedEngine} size={compactModelText ? 13 : 14} />
      <span className={compactModelText ? 'truncate' : 'sr-only'}>
        {compactModelText || detectedEngineName}
      </span>
    </span>
  )

  return (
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
        aria-label={title}
      >
        <HerdrTopbar
          terminal={terminal}
          engine={detectedEngine}
          title={title}
          subtitle={subtitle}
          cwd={cwd}
          isGuiChat={isGuiChat}
          effectiveDrawer={effectiveDrawer}
          herdrAppAvailable={herdrAppAvailable}
          sidebarCollapsed={sidebarCollapsed}
          isMac={isMac}
          tabPanes={tabPanes}
          onSelectTerminal={onSelectTerminal}
          onToggleSidebar={onToggleSidebar}
          onToggleDrawer={drawerCtrl.toggleDrawer}
          onOpenInHerdr={() => void handleOpenInHerdr()}
          onRename={() => setRenameOpen(true)}
        />

        {isGuiChat ? (
          <SessionFindBar
            open={findOpen}
            containerRef={mainRef}
            contentVersion={`${terminal.address}:${boundTranscript?.messages.length ?? 0}:${boundTranscript?.totalLines ?? 0}`}
            focusSeq={findFocusSeq}
            hasEarlier={Boolean(boundTranscript?.hasEarlier)}
            onClose={closeFind}
          />
        ) : null}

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
                    firstMessage={activeStartup.request.firstMessage}
                    state={startupState}
                    startedAtMs={activeStartup.startedAtMs}
                    onOpenTerminal={openInteractiveTerminalDrawer}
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
                    optimisticAttachments={optimistic.attachmentsById}
                    loadingEarlier={autoTranscript.loadingEarlier}
                    loadEarlierError={autoTranscript.loadEarlierError}
                    onLoadEarlier={autoTranscript.loadEarlier}
                    onSelectTerminal={onSelectTerminal}
                    conversationRef={conversationRef}
                  />
                ) : awaitingTranscript ? (
                  showColdLoading ? (
                    <div
                      className={styles.loadingBody}
                      role="status"
                      aria-busy="true"
                    >
                      <StatusMark state="loading" size={15} />
                      <span>Loading transcript…</span>
                    </div>
                  ) : (
                    <div className={styles.loadingBody} aria-busy="true" />
                  )
                ) : isLive ? (
                  <div className={styles.tier2Body}>
                    <TerminalPane address={terminal.address} />
                  </div>
                ) : (
                  <HerdrFinishedScreen address={terminal.address} />
                )}
              </div>
            )}

            {resolvedApproval ? (
              <div className={styles.approvalSlot}>{resolvedApproval}</div>
            ) : null}

            <HerdrLiveStatusRow
              terminal={terminal}
              visible={Boolean(
                isGuiChat && isWorking && !isStartingLaunch && !startupState,
              )}
            />

            {!isLive ? (
              <div className={styles.composerDock}>
                <div className={styles.composerInner}>
                  {notice ? (
                    <div className={styles.noticeRow} role="alert">
                      {notice}
                    </div>
                  ) : null}
                  <HerdrFinishedBar
                    terminal={terminal}
                    snapshot={snapshot}
                    onNewAgent={onNewAgent}
                    onRemoved={onRemoved}
                  />
                </div>
              </div>
            ) : isGuiChat ? (
              <div className={styles.composerDock}>
                <div className={styles.composerInner}>
                  {notice ? (
                    <div className={styles.noticeRow} role="alert">
                      {notice}
                    </div>
                  ) : null}
                  <HerdrSideChatStack
                    terminalAddress={terminal.address}
                    onAddToMessage={handleAddSideQuote}
                  />
                  <div ref={setModelErrorSlot} className="mb-2 empty:hidden" />
                  <Composer
                    label={`Message ${title}`}
                    runningPlaceholder="Queue a follow-up message…"
                    draftKey={`herdr:${terminal.address}`}
                    focusSignal={composerFocusSignal}
                    running={isWorking}
                    allowAttachments
                    slashCommands={commands.items}
                    toolbarEnd={
                      <HerdrContextRing usage={boundTranscript?.contextUsage} />
                    }
                    onConfirm={() => conversationRef.current?.jumpToBottom()}
                    onSend={handleSend}
                    onStop={isWorking ? handleStop : undefined}
                    renderToolbar={({ pickFiles }) => (
                      <>
                        <button
                          type="button"
                          className={styles.attachBtn}
                          aria-label="Attach image or file"
                          title="Attach image or file (max 8 MiB)"
                          onClick={pickFiles}
                        >
                          <Paperclip size={15} aria-hidden="true" />
                        </button>
                        {supportsSideChat ? (
                          <HerdrSideChatButton
                            terminalAddress={terminal.address}
                            className={styles.attachBtn}
                            onFocus={() => setComposerFocusSignal((n) => n + 1)}
                          />
                        ) : null}
                        <HerdrModelControl
                          controlRef={modelControlRef}
                          terminal={terminal}
                          transcriptModel={boundTranscript?.model}
                          transcriptEffort={boundTranscript?.effort}
                          transcriptMode={boundTranscript?.permissionMode}
                          fallbackLabel={engineLabel}
                          fallbackClassName={styles.engineBadge}
                          onOpenTerminal={openInteractiveTerminalDrawer}
                          errorContainer={modelErrorSlot}
                          fallback={modelFallback}
                        />
                      </>
                    )}
                  />
                </div>
              </div>
            ) : notice ? (
              <div className={styles.composerDock}>
                <div className={styles.noticeRow} role="alert">
                  {notice}
                </div>
              </div>
            ) : null}

            {isEmptyLaunch ? (
              <HerdrEmptyStarterPills
                disabled={pendingSendCount > 0}
                onPickStarter={handlePickStarter}
              />
            ) : null}
          </div>
        </div>
      </main>

      <HerdrChatDrawer
        controller={drawerCtrl}
        sidebarCollapsed={sidebarCollapsed}
        isMac={isMac}
        terminal={terminal}
        diffRevision={diffRevision}
        loadDiff={loadDiff}
        shellRef={shellRef}
      />

      <RenameAgentDialog
        open={renameOpen}
        terminal={terminal}
        initialTitle={title}
        onOpenChange={setRenameOpen}
      />
    </div>
  )
}
