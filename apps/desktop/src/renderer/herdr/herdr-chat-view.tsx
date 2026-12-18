/**
 * Main view for a Herdr terminal (Tier 2 default with full-height `TerminalPane`,
 * Tier 1 structured transcript when bound, and blocked-state `ApprovalCard`).
 * Includes the 52px borderless `HerdrTopbar` (with rename), mutually-exclusive
 * resizable `Changes`/`Terminal` right drawer, `Composer` with instant optimistic
 * send feedback, and visibility/focus-gated `herdr.seen`.
 */

import { Paperclip, X } from 'lucide-react'
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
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
import { ChangesView } from '../session/changes-view.tsx'
import { cn } from '../ui/cn.ts'
import { ThinkingMark } from '../ui/thinking-mark.tsx'
import { vela } from '../vela.ts'
import { HerdrApprovalCard } from './herdr-approval.tsx'
import { chatStyles as styles } from './herdr-chat-styles.ts'
import {
  HerdrEmptyStageHero,
  HerdrEmptyStarterPills,
} from './herdr-empty-stage.tsx'
import {
  appendSideChatQuote,
  HERDR_SIDE_CHAT_SLASH_COMMANDS,
  HerdrSideChatButton,
  HerdrSideChatStack,
  isSideChatSupportedTerminal,
  useHerdrSideChat,
} from './herdr-side-chat.tsx'
import { trySubmitSideChat } from './herdr-side-chat-store.ts'
import { HerdrTopbar } from './herdr-topbar.tsx'
import {
  buildPendingTranscriptState,
  HerdrBindBanner,
  HerdrLiveStatusRow,
  HerdrTranscriptBody,
  herdrAssistantLabel,
  isBindableHerdrTerminal,
  useHerdrTranscript,
  useOptimisticHerdrMessages,
} from './herdr-transcript.tsx'
import { RenameAgentDialog } from './rename-agent-dialog.tsx'
import { TerminalPane } from './terminal-pane.tsx'
import {
  clampHerdrDrawerWidth,
  classifyHerdrTerminal,
  detectHerdrTerminalEngine,
  formatHerdrCwd,
  formatHerdrEngineLabel,
  HERDR_DRAWER_DEFAULT_WIDTH,
  HERDR_DRAWER_MAX_WIDTH,
  HERDR_DRAWER_NARROW_MIN_WIDTH,
  type HerdrDrawerTab,
  herdrTerminalTitle,
  sanitizePutFilename,
} from './view-helpers.ts'

export type { HerdrDrawerTab }

const WAITING_FOR_IDLE_DELAY_MS = 1500

export type HerdrChatViewProps = {
  terminal: HerdrTerminal
  herdrAppAvailable: boolean
  /** Current Herdr snapshot for consistent doc/session title resolution. */
  snapshot?: HerdrSnapshot
  /** Optional navigation callback for clickable `<hc from="...">` sub-agent quote cards. */
  onSelectTerminal?: (address: string) => void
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
}

export function HerdrChatView({
  terminal,
  herdrAppAvailable,
  snapshot,
  onSelectTerminal,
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
}: HerdrChatViewProps) {
  const isAgent = classifyHerdrTerminal(terminal) === 'agent'
  const isBindable = isBindableHerdrTerminal(terminal)
  const isWorking = terminal.status?.state === 'working'
  const autoTranscript = useHerdrTranscript(
    terminal,
    tier1Content === undefined,
  )
  const boundTranscript =
    autoTranscript.state && autoTranscript.state.binding.kind !== 'unbound'
      ? autoTranscript.state
      : null
  const syntheticPendingState = useMemo(
    () =>
      tier1Content === undefined && !boundTranscript && autoTranscript.loading
        ? buildPendingTranscriptState(terminal)
        : null,
    [tier1Content, boundTranscript, autoTranscript.loading, terminal],
  )
  const effectiveTranscript = boundTranscript ?? syntheticPendingState
  const isGuiChat = Boolean(tier1Content || effectiveTranscript)
  const supportsSideChat = isGuiChat && isSideChatSupportedTerminal(terminal)
  const sideChat = useHerdrSideChat(terminal.address)
  const awaitingTranscript =
    tier1Content === undefined &&
    isBindable &&
    !effectiveTranscript &&
    autoTranscript.loading

  const [drawer, setDrawer] = useState<HerdrDrawerTab | null>(initialDrawer)
  const [terminalDrawerAutoFocus, setTerminalDrawerAutoFocus] = useState(
    initialDrawer === 'terminal',
  )
  const [drawerWidth, setDrawerWidth] = useState(HERDR_DRAWER_DEFAULT_WIDTH)
  const [shellWidth, setShellWidth] = useState<number | undefined>(undefined)
  const [dragging, setDragging] = useState(false)
  const [pendingSendCount, setPendingSendCount] = useState(0)
  const [showWaitingForIdle, setShowWaitingForIdle] = useState(false)
  const [renameOpen, setRenameOpen] = useState(false)
  const [notice, setNotice] = useState<string | null>(initialNotice)
  const [composerFocusSignal, setComposerFocusSignal] = useState(0)
  const [trackedAddress, setTrackedAddress] = useState(terminal.address)

  if (trackedAddress !== terminal.address) {
    setTrackedAddress(terminal.address)
    setDrawer(initialDrawer)
    setTerminalDrawerAutoFocus(initialDrawer === 'terminal')
    setNotice(initialNotice)
    setPendingSendCount(0)
    setShowWaitingForIdle(false)
    setRenameOpen(false)
  }

  const optimistic = useOptimisticHerdrMessages(
    terminal.address,
    boundTranscript?.messages,
    initialPendingMessage,
  )
  const shellRef = useRef<HTMLDivElement>(null)
  const conversationRef = useRef<Conversation>(null)
  const dragCleanupRef = useRef<(() => void) | undefined>(undefined)
  const seenTurnRef = useRef<string>('')
  const autoFocusedAddressRef = useRef<string>('')
  const activeAddressRef = useRef(terminal.address)
  activeAddressRef.current = terminal.address

  // Delay `Waiting for idle…` dock hint so fast sends have zero layout shift.
  useEffect(() => {
    if (pendingSendCount === 0) {
      setShowWaitingForIdle(false)
      return
    }
    const timer = setTimeout(() => {
      setShowWaitingForIdle(true)
    }, WAITING_FOR_IDLE_DELAY_MS)
    return () => clearTimeout(timer)
  }, [pendingSendCount])

  useEffect(() => {
    const node = shellRef.current
    if (!node) return
    const update = () => {
      const width = Math.round(node.getBoundingClientRect().width)
      if (width > 0) setShellWidth(width)
    }
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  const effectiveDrawerWidth = clampHerdrDrawerWidth(drawerWidth, shellWidth)
  const effectiveDrawer: HerdrDrawerTab | null =
    drawer === 'terminal' && !isGuiChat && !awaitingTranscript ? null : drawer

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
      dragCleanupRef.current?.()
    }
  }, [])

  // Track the actively viewed terminal so background notifications suppress while focused on it.
  useEffect(() => {
    const syncActive = () => {
      const focused =
        typeof document !== 'undefined' &&
        document.visibilityState === 'visible' &&
        document.hasFocus()
      void vela.herdr
        ?.setActiveTerminal(focused ? terminal.address : null)
        .catch(() => {})
    }
    const clearActive = () => {
      void vela.herdr?.setActiveTerminal(null).catch(() => {})
    }
    syncActive()
    window.addEventListener('focus', syncActive)
    window.addEventListener('blur', clearActive)
    document.addEventListener('visibilitychange', syncActive)
    return () => {
      window.removeEventListener('focus', syncActive)
      window.removeEventListener('blur', clearActive)
      document.removeEventListener('visibilitychange', syncActive)
      clearActive()
    }
  }, [terminal.address])

  // Mark seen only when visibly mounted AND window is focused (once per turn per labels.md).
  useEffect(() => {
    const maybeMarkSeen = () => {
      if (
        typeof document === 'undefined' ||
        document.visibilityState !== 'visible' ||
        !document.hasFocus()
      ) {
        return
      }
      if (terminal.turn <= 0) return
      const key = `${terminal.address}:${terminal.turn}`
      if (seenTurnRef.current === key) return
      seenTurnRef.current = key
      void vela.herdr?.markSeen(terminal.address).catch(() => {
        if (seenTurnRef.current === key) seenTurnRef.current = ''
      })
    }
    maybeMarkSeen()
    window.addEventListener('focus', maybeMarkSeen)
    document.addEventListener('visibilitychange', maybeMarkSeen)
    return () => {
      window.removeEventListener('focus', maybeMarkSeen)
      document.removeEventListener('visibilitychange', maybeMarkSeen)
    }
  }, [terminal.address, terminal.turn])

  const toggleDrawer = (tab: HerdrDrawerTab) => {
    setTerminalDrawerAutoFocus(false)
    setDrawer((current) => (current === tab ? null : tab))
  }

  const closeDrawer = () => {
    setTerminalDrawerAutoFocus(false)
    setDrawer(null)
  }

  const beginDrag = (event: ReactPointerEvent<HTMLHRElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    dragCleanupRef.current?.()
    const startX = event.clientX
    const startWidth = effectiveDrawerWidth
    setDragging(true)

    const onMove = (moveEvent: PointerEvent) => {
      const containerWidth =
        shellRef.current?.getBoundingClientRect().width || shellWidth
      setDrawerWidth(
        clampHerdrDrawerWidth(
          startWidth + (startX - moveEvent.clientX),
          containerWidth,
        ),
      )
    }

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      dragCleanupRef.current = undefined
    }

    const onUp = () => {
      cleanup()
      setDragging(false)
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    dragCleanupRef.current = cleanup
  }

  const handleResizerKeyDown = (event: ReactKeyboardEvent<HTMLHRElement>) => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      const delta = event.key === 'ArrowLeft' ? 16 : -16
      const containerWidth =
        shellRef.current?.getBoundingClientRect().width || shellWidth
      setDrawerWidth((w) =>
        clampHerdrDrawerWidth(
          clampHerdrDrawerWidth(w, containerWidth) + delta,
          containerWidth,
        ),
      )
    } else if (event.key === 'Home') {
      event.preventDefault()
      setDrawerWidth(HERDR_DRAWER_DEFAULT_WIDTH)
    }
  }

  const handleOpenInHerdr = async () => {
    setNotice(null)
    try {
      await vela.herdr.openInHerdr(terminal.address)
    } catch (cause) {
      setNotice(errorMessage(cause))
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

      if (attachments?.length) {
        for (const attachment of attachments) {
          if (attachment.size > HERDR_MAX_PUT_BYTES) {
            if (isCurrent()) {
              setNotice(
                `${attachment.name} exceeds the 8 MiB Herdr upload limit.`,
              )
            }
            return false
          }
          if (!attachment.dataBase64) {
            if (isCurrent()) {
              setNotice(`Could not read ${attachment.name} for upload.`)
            }
            return false
          }
        }
      }

      const body = text.trim()
      const attachmentNames = (attachments ?? []).map((item) =>
        sanitizePutFilename(item.name),
      )
      const previewText =
        attachmentNames.length > 0
          ? body
            ? `${body}\n${attachmentNames.join('\n')}`
            : attachmentNames.join('\n')
          : body
      if (!previewText) return false

      // Enqueue optimistic bubble & snap to bottom IMMEDIATELY before awaiting `put` uploads or `send`.
      const optId = optimistic.enqueue(previewText)
      conversationRef.current?.jumpToBottom()
      setPendingSendCount((count) => count + 1)

      try {
        const uploadedPaths: string[] = []
        if (attachments?.length) {
          for (const attachment of attachments) {
            const uploaded = await vela.herdr.put(
              terminal.address,
              sanitizePutFilename(attachment.name),
              attachment.dataBase64!,
            )
            uploadedPaths.push(uploaded.path)
          }
        }

        const payload =
          uploadedPaths.length > 0
            ? body
              ? `${body}\n${uploadedPaths.join('\n')}`
              : uploadedPaths.join('\n')
            : body
        if (!payload) {
          if (isCurrent()) optimistic.rollback(optId)
          return false
        }

        await vela.herdr.send(terminal.address, payload)
        return true
      } catch (cause) {
        if (isCurrent()) {
          optimistic.rollback(optId)
          setNotice(errorMessage(cause))
        }
        return false
      } finally {
        if (isCurrent()) {
          setPendingSendCount((count) => Math.max(0, count - 1))
        }
      }
    },
    [terminal.address, optimistic.enqueue, optimistic.rollback, sideChat.ask],
  )

  const handleAddSideQuote = useCallback(
    (quoted: string) => {
      appendSideChatQuote(terminal.address, quoted)
      setComposerFocusSignal((n) => n + 1)
    },
    [terminal.address],
  )

  const handleStop = useCallback(() => {
    setNotice(null)
    void vela.herdr.interrupt(terminal.address).catch((cause) => {
      setNotice(errorMessage(cause))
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
        engine={autoTranscript.state.binding.engine}
        listCandidates={autoTranscript.listCandidates}
        onBind={autoTranscript.bind}
      />
    ) : null)

  const openInteractiveTerminalDrawer = useCallback(() => {
    setTerminalDrawerAutoFocus(true)
    setDrawer('terminal')
  }, [])
  const terminalDrawerOpen = effectiveDrawer === 'terminal'
  const resolvedApproval =
    approvalSlot !== undefined ? (
      approvalSlot
    ) : terminal.status?.state === 'blocked' ? (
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
      terminal.state === 'live' &&
      tier1Content === undefined &&
      effectiveTranscript &&
      !effectiveTranscript.hasEarlier &&
      !effectiveTranscript.error &&
      effectiveTranscript.messages.length === 0 &&
      optimistic.messages.length === 0 &&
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

  return (
    <div
      ref={shellRef}
      className={styles.shell}
      data-herdr-terminal={terminal.address}
    >
      <main className={styles.main} aria-label={title}>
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
          onToggleSidebar={onToggleSidebar}
          onToggleDrawer={toggleDrawer}
          onOpenInHerdr={() => void handleOpenInHerdr()}
          onRename={() => setRenameOpen(true)}
        />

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
                ) : effectiveTranscript ? (
                  <HerdrTranscriptBody
                    terminal={terminal}
                    title={title}
                    state={effectiveTranscript}
                    optimisticMessages={optimistic.messages}
                    loadingEarlier={autoTranscript.loadingEarlier}
                    onLoadEarlier={autoTranscript.loadEarlier}
                    onSelectTerminal={onSelectTerminal}
                    conversationRef={conversationRef}
                  />
                ) : awaitingTranscript ? (
                  <div
                    className={styles.loadingBody}
                    role="status"
                    aria-busy="true"
                  >
                    <ThinkingMark active size={15} tone="live" />
                    <span>Loading transcript…</span>
                  </div>
                ) : (
                  <div className={styles.tier2Body}>
                    <TerminalPane address={terminal.address} />
                  </div>
                )}
              </div>
            )}

            {resolvedApproval ? (
              <div className={styles.approvalSlot}>{resolvedApproval}</div>
            ) : null}

            {isGuiChat && isWorking && !isStartingLaunch ? (
              <HerdrLiveStatusRow terminal={terminal} />
            ) : null}

            {isGuiChat ? (
              <div className={styles.composerDock}>
                <div className={styles.composerInner}>
                  {showWaitingForIdle ? (
                    <div className={styles.pendingRow} role="status">
                      Waiting for idle…
                    </div>
                  ) : null}
                  {notice ? (
                    <div className={styles.noticeRow} role="alert">
                      {notice}
                    </div>
                  ) : null}
                  <HerdrSideChatStack
                    terminalAddress={terminal.address}
                    onAddToMessage={handleAddSideQuote}
                  />
                  <Composer
                    label={`Message ${title}`}
                    runningPlaceholder="Queue a follow-up message…"
                    draftKey={`herdr:${terminal.address}`}
                    focusSignal={composerFocusSignal}
                    running={isWorking}
                    allowAttachments
                    slashCommands={
                      supportsSideChat
                        ? HERDR_SIDE_CHAT_SLASH_COMMANDS
                        : undefined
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
                        <span
                          className={styles.engineBadge}
                          title={engineLabel}
                        >
                          <AgentIcon
                            engine={detectedEngine}
                            size={compactModelText ? 13 : 14}
                          />
                          {compactModelText ? (
                            <span className="truncate">{compactModelText}</span>
                          ) : (
                            <span className="sr-only">
                              {detectedEngineName}
                            </span>
                          )}
                        </span>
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

      {effectiveDrawer ? (
        <aside
          className={styles.drawer}
          style={{ width: `${effectiveDrawerWidth}px` }}
          aria-label={
            effectiveDrawer === 'changes' ? 'Changes drawer' : 'Terminal drawer'
          }
        >
          <hr
            className={cn(
              styles.drawerResizer,
              dragging && styles.drawerDragging,
            )}
            aria-label="Resize drawer"
            aria-orientation="vertical"
            aria-valuemin={HERDR_DRAWER_NARROW_MIN_WIDTH}
            aria-valuemax={HERDR_DRAWER_MAX_WIDTH}
            aria-valuenow={effectiveDrawerWidth}
            tabIndex={0}
            onPointerDown={beginDrag}
            onKeyDown={handleResizerKeyDown}
          />
          <div className={styles.drawerHead}>
            <h2 className={styles.drawerTitle}>
              {effectiveDrawer === 'changes' ? 'Changes' : 'Terminal'}
            </h2>
            <button
              type="button"
              className={styles.drawerClose}
              aria-label="Close drawer"
              onClick={closeDrawer}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
          <div className={styles.drawerBody}>
            {effectiveDrawer === 'changes' ? (
              <div className={styles.drawerChangesBody}>
                <ChangesView
                  targetKey={terminal.address}
                  revision={diffRevision}
                  hasWorktree={false}
                  loadDiff={loadDiff}
                />
              </div>
            ) : (
              <div className="flex flex-1 min-h-0 p-2.5">
                <TerminalPane
                  address={terminal.address}
                  autoFocus={terminalDrawerAutoFocus}
                />
              </div>
            )}
          </div>
        </aside>
      ) : null}

      <RenameAgentDialog
        open={renameOpen}
        terminal={terminal}
        initialTitle={title}
        onOpenChange={setRenameOpen}
      />
    </div>
  )
}
