/**
 * Main view for a Herdr terminal (Tier 2 default with full-height `TerminalPane`,
 * ready for Slice 4 `tier1Content` and Slice 5 `approvalSlot`).
 * Includes the 52px borderless topbar (zero red controls per C1), mutually-exclusive
 * resizable `Changes`/`Terminal` right drawer, `Composer` wired to `terminal.send` /
 * `terminal.put` / `terminal.interrupt`, and visibility/focus-gated `herdr.seen`.
 */

import {
  ExternalLink,
  GitCompareArrows,
  Layers,
  Loader2,
  PanelLeft,
  Paperclip,
  Terminal as TerminalIcon,
  X,
} from 'lucide-react'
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
import { HERDR_MAX_PUT_BYTES, type HerdrTerminal } from '../../shared/herdr.ts'
import { Composer } from '../components/composer.tsx'
import { errorMessage } from '../errors.ts'
import { ChangesView } from '../session/changes-view.tsx'
import { cn } from '../ui/cn.ts'
import { vela } from '../vela.ts'
import { HerdrApprovalCard } from './herdr-approval.tsx'
import { chatStyles as styles } from './herdr-chat-styles.ts'
import {
  appendSideChatQuote,
  HERDR_SIDE_CHAT_SLASH_COMMANDS,
  HerdrSideChatButton,
  HerdrSideChatStack,
  isSideChatSupportedTerminal,
  useHerdrSideChat,
} from './herdr-side-chat.tsx'
import { trySubmitSideChat } from './herdr-side-chat-store.ts'
import {
  buildPendingTranscriptState,
  HerdrBindBanner,
  HerdrLiveStatusRow,
  HerdrTranscriptBody,
  isBindableHerdrTerminal,
  useHerdrTranscript,
  useOptimisticHerdrMessages,
} from './herdr-transcript.tsx'
import { TerminalPane } from './terminal-pane.tsx'
import {
  clampHerdrDrawerWidth,
  formatHerdrCwd,
  formatHerdrEngineLabel,
  HERDR_DRAWER_DEFAULT_WIDTH,
  HERDR_DRAWER_MAX_WIDTH,
  HERDR_DRAWER_NARROW_MIN_WIDTH,
  herdrTerminalTitle,
  isPureShellTerminal,
  sanitizePutFilename,
} from './view-helpers.ts'

export type HerdrDrawerTab = 'changes' | 'terminal'

export type HerdrChatViewProps = {
  terminal: HerdrTerminal
  herdrAppAvailable: boolean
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
  const isShell = isPureShellTerminal(terminal)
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
  const [recordsOpen, setRecordsOpen] = useState(false)
  const [pendingSendCount, setPendingSendCount] = useState(0)
  const [notice, setNotice] = useState<string | null>(initialNotice)
  const [composerFocusSignal, setComposerFocusSignal] = useState(0)
  const [trackedAddress, setTrackedAddress] = useState(terminal.address)

  if (trackedAddress !== terminal.address) {
    setTrackedAddress(terminal.address)
    setDrawer(initialDrawer)
    setTerminalDrawerAutoFocus(initialDrawer === 'terminal')
    setRecordsOpen(false)
    setNotice(initialNotice)
    setPendingSendCount(0)
  }

  const optimistic = useOptimisticHerdrMessages(
    terminal.address,
    boundTranscript?.messages,
    initialPendingMessage,
  )
  const shellRef = useRef<HTMLDivElement>(null)
  const dragCleanupRef = useRef<(() => void) | undefined>(undefined)
  const recordsRef = useRef<HTMLDivElement>(null)
  const seenTurnRef = useRef<string>('')
  const autoFocusedAddressRef = useRef<string>('')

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

  // Close bg-tasks popover on outside click or Escape.
  useEffect(() => {
    if (!recordsOpen) return
    const onPointerDown = (event: MouseEvent) => {
      if (
        recordsRef.current &&
        event.target instanceof Node &&
        !recordsRef.current.contains(event.target)
      ) {
        setRecordsOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setRecordsOpen(false)
    }
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [recordsOpen])

  useEffect(() => {
    return () => {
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
      const uploadedPaths: string[] = []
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
          try {
            const uploaded = await vela.herdr.put(
              terminal.address,
              sanitizePutFilename(attachment.name),
              attachment.dataBase64,
            )
            uploadedPaths.push(uploaded.path)
          } catch (cause) {
            if (isCurrent()) setNotice(errorMessage(cause))
            return false
          }
        }
      }

      const body = text.trim()
      const payload =
        uploadedPaths.length > 0
          ? body
            ? `${body}\n${uploadedPaths.join('\n')}`
            : uploadedPaths.join('\n')
          : body
      if (!payload) return false

      const optId = optimistic.enqueue(payload)
      setPendingSendCount((count) => count + 1)
      try {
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

  const recordEntries = useMemo(
    () => Object.entries(terminal.records),
    [terminal.records],
  )
  const title = herdrTerminalTitle(terminal)
  const cwd = terminal.foreground?.cwd || terminal.cwd
  const branch = terminal.labels['git.branch'] || terminal.labels.branch || ''
  const subtitle = [formatHerdrCwd(cwd), branch].filter(Boolean).join(' · ')
  const engineLabel = boundTranscript?.model
    ? `${formatHerdrEngineLabel(terminal)} · ${boundTranscript.model}`
    : formatHerdrEngineLabel(terminal)
  const diffRevision = `${terminal.turn}:${terminal.status_ms ?? 0}:${cwd}`
  const resolvedBanner =
    bannerSlot ??
    (!isGuiChat &&
    !isShell &&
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

  return (
    <div
      ref={shellRef}
      className={styles.shell}
      data-herdr-terminal={terminal.address}
    >
      <main className={styles.main} aria-label={title}>
        <header
          className={styles.topbar}
          data-sidebar-collapsed={sidebarCollapsed ? 'true' : undefined}
          data-mac={isMac ? 'true' : undefined}
        >
          <div className={styles.topbarLeft}>
            {sidebarCollapsed && onToggleSidebar ? (
              <button
                type="button"
                className={styles.sidebarToggle}
                aria-label="Show sidebar"
                title={`Show sidebar (${isMac ? '⌘\\' : 'Ctrl+\\'})`}
                onClick={onToggleSidebar}
              >
                <PanelLeft size={15} aria-hidden="true" />
              </button>
            ) : null}
            <div className={styles.titleGroup}>
              <div className={styles.titleRow}>
                <h1 className={styles.title} title={title}>
                  {title}
                </h1>
                {terminal.machine !== null ? (
                  <span
                    className={styles.machinePill}
                    title={`Remote machine: ${terminal.machine}`}
                  >
                    {terminal.machine}
                  </span>
                ) : null}
                {recordEntries.length > 0 ? (
                  <div ref={recordsRef} className={styles.bgTasksWrap}>
                    <button
                      type="button"
                      className={styles.bgTasksBtn}
                      aria-expanded={recordsOpen}
                      onClick={() => setRecordsOpen((open) => !open)}
                    >
                      <Layers size={11} aria-hidden="true" />
                      <span>
                        {recordEntries.length}{' '}
                        {recordEntries.length === 1 ? 'bg task' : 'bg tasks'}
                      </span>
                    </button>
                    {recordsOpen ? (
                      <div
                        className={styles.bgTasksPopover}
                        role="dialog"
                        aria-label="Background tasks"
                      >
                        <div className={styles.bgTasksHeader}>
                          Background tasks ({recordEntries.length})
                        </div>
                        {recordEntries.map(([id, record]) => (
                          <div key={id} className={styles.bgTaskRow}>
                            <div className={styles.bgTaskTitle}>
                              <span className="truncate">
                                {record.title || record.app || id}
                              </span>
                              <span className={styles.bgTaskState}>
                                {record.progress != null
                                  ? `${record.state} ${record.progress}%`
                                  : record.state}
                              </span>
                            </div>
                            {record.msg ? (
                              <span className={styles.bgTaskMsg}>
                                {record.msg}
                              </span>
                            ) : null}
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
              {subtitle ? (
                <p className={styles.subtitle} title={cwd}>
                  {subtitle}
                </p>
              ) : null}
            </div>
          </div>

          <div className={styles.topbarRight}>
            <button
              type="button"
              className={styles.toggleBtn}
              title="Changes"
              data-active={effectiveDrawer === 'changes' ? 'true' : undefined}
              aria-pressed={effectiveDrawer === 'changes'}
              onClick={() => toggleDrawer('changes')}
            >
              <GitCompareArrows size={14} aria-hidden="true" />
              <span className={styles.toggleLabel}>Changes</span>
            </button>
            {isGuiChat ? (
              <button
                type="button"
                className={styles.toggleBtn}
                title="Terminal"
                data-active={
                  effectiveDrawer === 'terminal' ? 'true' : undefined
                }
                aria-pressed={effectiveDrawer === 'terminal'}
                onClick={() => toggleDrawer('terminal')}
              >
                <TerminalIcon size={14} aria-hidden="true" />
                <span className={styles.toggleLabel}>Terminal</span>
              </button>
            ) : null}
            {herdrAppAvailable ? (
              <button
                type="button"
                className={styles.toggleBtn}
                title="Open in Herdr"
                onClick={() => void handleOpenInHerdr()}
              >
                <span className={styles.toggleLabel}>Open in Herdr</span>
                <ExternalLink size={13} aria-hidden="true" />
              </button>
            ) : null}
          </div>
        </header>

        {resolvedBanner ? (
          <div className={styles.bannerSlot}>{resolvedBanner}</div>
        ) : null}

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
            />
          ) : awaitingTranscript ? (
            <div className={styles.loadingBody} role="status" aria-busy="true">
              <Loader2 size={15} className="animate-spin" aria-hidden="true" />
              <span>Loading transcript…</span>
            </div>
          ) : (
            <div className={styles.tier2Body}>
              <TerminalPane address={terminal.address} />
            </div>
          )}
        </div>

        {resolvedApproval ? (
          <div className={styles.approvalSlot}>{resolvedApproval}</div>
        ) : null}

        {isGuiChat && isWorking ? (
          <HerdrLiveStatusRow terminal={terminal} />
        ) : null}

        {isGuiChat ? (
          <div className={styles.composerDock}>
            <div className={styles.composerInner}>
              {pendingSendCount > 0 ? (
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
                  supportsSideChat ? HERDR_SIDE_CHAT_SLASH_COMMANDS : undefined
                }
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
                    <span className={styles.engineBadge} title={engineLabel}>
                      {engineLabel}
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
    </div>
  )
}
