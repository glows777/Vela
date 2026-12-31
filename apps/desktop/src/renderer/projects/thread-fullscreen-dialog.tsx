/**
 * Fullscreen Thread Dialog (`⤢`):
 * `calc(100vw - 28px) x calc(100vh - 28px)` (`max-width: 1520px`, `16px` radius,
 * frosted backdrop, `Esc` closes back to Project) featuring a restrained
 * `[ Messages | Session ]` switcher (`1A`):
 * - `Messages` (default): pure `Thread Message Log` (`ProjectMessageStream`)
 *   with verbatim Quoted Root Message banner, active PR/URL Subscription
 *   badges, `ThreadAskCard`, and Message Composer wired to `sendMessage`.
 * - `Session`: mounts REAL `<HerdrChatView />` directly with ZERO duplicated
 *   Diff or Terminal UI.
 */

import { CheckCircle2, RotateCcw, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import type { ProjectThreadRef } from '../../shared/projects.ts'
import { isBridgeTerminalAddress } from '../../shared/remote-hosts.ts'
import {
  SessionArtifactsContext,
  type SessionArtifactsContextValue,
} from '../artifacts/artifact-context.tsx'
import type { SessionArtifactItem } from '../artifacts/artifact-types.ts'
import { AgentIcon } from '../components/agent-icon.tsx'
import { errorMessage } from '../errors.ts'
import { HerdrChatView } from '../herdr/herdr-chat-view.tsx'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { useOverlayLayer } from '../ui/overlay-stack.ts'
import { StatusMark } from '../ui/status-mark.tsx'
import {
  createProjectMessageFeedbackSender,
  useProjectMessageArtifacts,
} from './project-artifacts-hook.ts'
import { useRetainedDialogPresence } from './project-dialog-footer.tsx'
import {
  type ProjectConversationViewMode,
  ProjectMessageComposer,
  ProjectMessageModeSwitch,
  ProjectSubscriptionBadges,
} from './project-message-controls.tsx'
import { buildFallbackThreadTerminal } from './project-message-helpers.ts'
import { ProjectMessageStream } from './project-message-stream.tsx'
import {
  resolveThreadSplitStage,
  runThreadAutoWake,
  shouldAutoWakeProjectThread,
  ThreadArtifactSplitShell,
  ThreadFullscreenArtifactsButton,
  ThreadFullscreenUnavailablePane,
  ThreadSplitSessionHeader,
} from './thread-artifact-split-modal.tsx'

export {
  buildFallbackThreadTerminal,
  runThreadAutoWake,
  shouldAutoWakeProjectThread,
}

import { projectStyles as styles } from './project-styles.ts'
import {
  isProjectStreamWorking,
  useOptionalHerdrTranscript,
} from './project-turn-status-bar.tsx'
import {
  reopenProjectThread,
  resolveProjectThread,
} from './projects-actions.ts'
import { splitProjectKey } from './projects-store.ts'
import { ThreadAskCard } from './thread-ask-card.tsx'
import { useProjectMessageInteractions } from './use-project-message-interactions.tsx'
import { useProjectThreadMessages } from './use-project-thread-messages.ts'

export function ThreadFullscreenDialog({
  projectSlug,
  isRemoteProject = false,
  isRemoteOffline = false,
  thread,
  terminal,
  herdrSnapshot,
  isMac,
  initialViewMode = 'messages',
  initialArtifactId = null,
  extraArtifact = null,
  openedForArtifact = false,
  requestSeq = 0,
  onClose,
}: {
  projectSlug: string
  isRemoteProject?: boolean
  isRemoteOffline?: boolean
  thread: ProjectThreadRef | null
  terminal?: HerdrTerminal
  herdrSnapshot?: HerdrSnapshot
  isMac: boolean
  initialViewMode?: ProjectConversationViewMode
  initialArtifactId?: string | null
  extraArtifact?: SessionArtifactItem | null
  openedForArtifact?: boolean
  requestSeq?: number
  onClose: () => void
}) {
  const { t } = useI18n()
  const isRemote = isRemoteProject || splitProjectKey(projectSlug).isRemote
  const [viewMode, setViewMode] =
    useState<ProjectConversationViewMode>(initialViewMode)
  const [splitOpen, setSplitOpen] = useState(
    Boolean(initialArtifactId || extraArtifact),
  )
  const [splitArtifactId, setSplitArtifactId] = useState<string | null>(
    initialArtifactId ?? extraArtifact?.id ?? null,
  )
  const [localExtraArtifact, setLocalExtraArtifact] =
    useState<SessionArtifactItem | null>(extraArtifact)
  const [localOpenedForArtifact, setLocalOpenedForArtifact] =
    useState(openedForArtifact)
  const [sessionArtifactsCtx, setSessionArtifactsCtx] =
    useState<SessionArtifactsContextValue | null>(null)
  const [trackedRequestSeq, setTrackedRequestSeq] = useState(requestSeq)
  const [waking, setWaking] = useState(false)
  const [reopening, setReopening] = useState(false)
  const [awaitingReopenTerminal, setAwaitingReopenTerminal] = useState(false)
  const [wakeError, setWakeError] = useState<string | null>(null)
  const attemptedWakeKeyRef = useRef<string | null>(null)
  const currentKeyRef = useRef<string | null>(null)
  const resolvedLocallyRef = useRef(false)
  const mountedRef = useRef(true)
  const messagesPaneRef = useRef<HTMLDivElement>(null)
  const {
    open,
    present,
    activeValue: activeThread,
    contentRef,
  } = useRetainedDialogPresence(thread)
  const [retainedTerminal, setRetainedTerminal] = useState<
    HerdrTerminal | undefined
  >(terminal)
  if (open && terminal !== retainedTerminal) {
    setRetainedTerminal(terminal)
  } else if (!open && !present && retainedTerminal !== undefined) {
    setRetainedTerminal(undefined)
  }
  const activeTerminal = open ? terminal : retainedTerminal

  if (trackedRequestSeq !== requestSeq && thread !== null) {
    setTrackedRequestSeq(requestSeq)
    setViewMode(initialViewMode)
    setSplitOpen(Boolean(initialArtifactId || extraArtifact))
    setSplitArtifactId(initialArtifactId ?? extraArtifact?.id ?? null)
    setLocalExtraArtifact(extraArtifact)
    setLocalOpenedForArtifact(openedForArtifact)
    setSessionArtifactsCtx(null)
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useOverlayLayer({
    id: 'project-thread-fullscreen-dialog',
    kind: 'dialog',
    active: open,
    blocksAppShortcuts: true,
    onDismiss: onClose,
  })

  const threadId = thread?.id ?? null
  const threadStatus = thread?.status ?? null
  const threadWorktreeCleanedAt = thread?.worktreeCleanedAt
  const terminalState = terminal?.state
  const isSleeping = Boolean(
    thread && herdrSnapshot?.sleeping?.[thread.terminalAddress],
  )

  const threadMessages = useProjectThreadMessages(
    projectSlug,
    activeThread,
    open && !isRemoteOffline,
  )
  const fullscreenTranscript = useOptionalHerdrTranscript(
    activeTerminal,
    open && viewMode === 'messages' && !isRemoteOffline,
  )
  const handleFocusFullscreenComposer = useCallback(() => {
    messagesPaneRef.current
      ?.querySelector<HTMLTextAreaElement>('[data-project-msg-input]')
      ?.focus()
  }, [])
  const interactions = useProjectMessageInteractions({
    projectKey: projectSlug,
    target: activeThread?.id ?? '',
    messages: threadMessages.feed.messages,
    turnStatus: threadMessages.turnStatus,
    queue: threadMessages.queue,
    terminal: activeTerminal,
    draftKey: activeThread ? `${projectSlug}:${activeThread.id}` : '',
    disabled: !open || isRemoteOffline || reopening || !activeThread,
    isMac,
    onFocusComposer: handleFocusFullscreenComposer,
  })

  const extraThreadArtifacts = useMemo(
    () => (localExtraArtifact ? [localExtraArtifact] : undefined),
    [localExtraArtifact],
  )
  const sendThreadFeedback = useMemo(
    () =>
      createProjectMessageFeedbackSender({
        projectKey: projectSlug,
        target: activeThread?.id ?? '',
        disabled: isRemoteOffline || reopening || !activeThread,
      }),
    [projectSlug, activeThread, isRemoteOffline, reopening],
  )
  const handleCloseSplit = useCallback(() => {
    if (localOpenedForArtifact) {
      onClose()
      return
    }
    setSplitOpen(false)
    setSplitArtifactId(null)
    setLocalExtraArtifact(null)
  }, [localOpenedForArtifact, onClose])
  const handleOpenMessagesArtifact = useCallback((artifactId: string) => {
    setSplitArtifactId(artifactId || null)
    setSplitOpen(true)
  }, [])
  const threadMessagesArtifacts = useProjectMessageArtifacts({
    scope: `project-thread:${projectSlug}:${activeThread?.id ?? 'none'}`,
    projectKey: projectSlug,
    isRemote,
    messages: threadMessages.feed.messages,
    terminal: activeTerminal,
    herdrTerminals: herdrSnapshot?.terminals,
    worktreePath: activeThread?.worktreePath,
    transcript: fullscreenTranscript,
    workspaceCwd:
      activeTerminal?.cwd ?? activeThread?.worktreePath ?? activeThread?.cwd,
    title: activeThread?.title,
    attachOpenArtifacts: open && viewMode === 'messages',
    ownsScopeLifecycle: open && Boolean(activeThread),
    extraArtifacts: extraThreadArtifacts,
    panelOpen: open && splitOpen && viewMode === 'messages',
    onOpenArtifact: handleOpenMessagesArtifact,
    onClosePanel: handleCloseSplit,
    onSendFeedback: sendThreadFeedback,
  })
  const sessionArtifactsCtxRef = useRef(sessionArtifactsCtx)
  sessionArtifactsCtxRef.current = sessionArtifactsCtx
  const handleOpenSessionArtifact = useCallback((artifactId: string) => {
    const ctx = sessionArtifactsCtxRef.current
    if (artifactId) ctx?.selectArtifact(artifactId)
    const matched =
      (artifactId
        ? ctx?.artifacts.find((item) => item.id === artifactId)
        : undefined) ??
      ctx?.artifacts.find((item) => item.id === ctx.activeArtifactId) ??
      ctx?.artifacts.at(-1) ??
      null
    if (matched) setLocalExtraArtifact(matched)
    setSplitArtifactId(artifactId || matched?.id || null)
    setSplitOpen(true)
  }, [])

  const splitStage = useMemo(
    () =>
      resolveThreadSplitStage({
        viewMode,
        splitOpen,
        splitArtifactId,
        localExtraArtifact,
        messagesArtifacts: threadMessagesArtifacts,
        sessionArtifactsCtx,
      }),
    [
      viewMode,
      splitOpen,
      splitArtifactId,
      localExtraArtifact,
      threadMessagesArtifacts,
      sessionArtifactsCtx,
    ],
  )
  const { effectiveSplitOpen } = splitStage
  const handleSelectSplitArtifact = useCallback(
    (artifactId: string) => {
      setSplitArtifactId(artifactId)
      if (viewMode === 'session' && sessionArtifactsCtx) {
        sessionArtifactsCtx.selectArtifact(artifactId)
        const matched = sessionArtifactsCtx.artifacts.find(
          (item) => item.id === artifactId,
        )
        if (matched) setLocalExtraArtifact(matched)
      } else {
        threadMessagesArtifacts.selectArtifact(artifactId)
      }
    },
    [viewMode, sessionArtifactsCtx, threadMessagesArtifacts],
  )
  const handleChangeViewMode = useCallback(
    (next: ProjectConversationViewMode) => {
      if (next === 'messages' && splitOpen && splitStage.activeArtifactId) {
        const activeItem = splitStage.artifacts.find(
          (item) => item.id === splitStage.activeArtifactId,
        )
        if (activeItem) setLocalExtraArtifact(activeItem)
      }
      setViewMode(next)
    },
    [splitOpen, splitStage.activeArtifactId, splitStage.artifacts],
  )

  useEffect(() => {
    if (!threadId || !threadStatus) {
      attemptedWakeKeyRef.current = null
      currentKeyRef.current = null
      resolvedLocallyRef.current = false
      return
    }
    const attemptKey = `${projectSlug}:${threadId}`
    if (currentKeyRef.current !== attemptKey) {
      currentKeyRef.current = attemptKey
      resolvedLocallyRef.current = false
      setWaking(false)
      setReopening(false)
      setAwaitingReopenTerminal(false)
      setWakeError(null)
    }
    if (isRemoteOffline) {
      setWaking(false)
      return
    }
    if (resolvedLocallyRef.current) return
    if (attemptedWakeKeyRef.current === attemptKey) return
    const shouldWake = shouldAutoWakeProjectThread({
      thread: {
        id: threadId,
        status: threadStatus,
        ...(threadWorktreeCleanedAt !== undefined
          ? { worktreeCleanedAt: threadWorktreeCleanedAt }
          : {}),
      },
      terminal: terminalState ? { state: terminalState } : undefined,
      sleeping: isSleeping,
    })
    attemptedWakeKeyRef.current = attemptKey
    if (!shouldWake) {
      setWaking(false)
      setWakeError(null)
      return
    }

    runThreadAutoWake({
      projectSlug,
      threadId,
      attemptKey,
      isCurrent: () =>
        mountedRef.current && currentKeyRef.current === attemptKey,
      setWaking,
      setError: setWakeError,
    })
  }, [
    projectSlug,
    isRemoteOffline,
    threadId,
    threadStatus,
    threadWorktreeCleanedAt,
    terminalState,
    isSleeping,
  ])

  useEffect(() => {
    if (open || present) return
    setViewMode('messages')
    setSplitOpen(false)
    setSplitArtifactId(null)
    setLocalExtraArtifact(null)
    setLocalOpenedForArtifact(false)
    setSessionArtifactsCtx(null)
    setWaking(false)
    setReopening(false)
    setAwaitingReopenTerminal(false)
    setWakeError(null)
  }, [open, present])

  useEffect(() => {
    if (terminal) setAwaitingReopenTerminal(false)
  }, [terminal])

  if (!present || !activeThread) return null

  const isDone = activeThread.status === 'done'
  const isWorktreeCleaned = isDone && Boolean(activeThread.worktreeCleanedAt)
  const isThreadWorking = isProjectStreamWorking({
    turnStatus: threadMessages.turnStatus,
    terminal: activeTerminal,
    thread: activeThread,
    waking: waking || reopening,
  })

  const handleResolve = async () => {
    if (isRemoteOffline) return
    const opKey = `${projectSlug}:${activeThread.id}`
    resolvedLocallyRef.current = true
    try {
      await resolveProjectThread(projectSlug, activeThread.id)
      if (mountedRef.current && currentKeyRef.current === opKey) {
        onClose()
      }
    } catch (cause) {
      if (mountedRef.current && currentKeyRef.current === opKey) {
        resolvedLocallyRef.current = false
        setWakeError(errorMessage(cause))
      }
    }
  }

  const handleReopen = async () => {
    if (isRemoteOffline || reopening) return
    const opKey = `${projectSlug}:${activeThread.id}`
    setReopening(true)
    setWakeError(null)
    try {
      await reopenProjectThread(projectSlug, activeThread.id)
      if (mountedRef.current && currentKeyRef.current === opKey) {
        setAwaitingReopenTerminal(true)
      }
    } catch (cause) {
      if (mountedRef.current && currentKeyRef.current === opKey) {
        setAwaitingReopenTerminal(false)
        setWakeError(errorMessage(cause))
      }
    } finally {
      if (mountedRef.current && currentKeyRef.current === opKey) {
        setReopening(false)
      }
    }
  }

  const shortcutHint = isMac ? '⌘J' : 'Ctrl+J'

  const modeSwitcher = (
    <ProjectMessageModeSwitch
      value={viewMode}
      onChange={handleChangeViewMode}
      compact={effectiveSplitOpen}
      dataAttr={`fullscreen:${activeThread.id}`}
    />
  )

  const messagesArtifactsTrigger = !effectiveSplitOpen ? (
    <ThreadFullscreenArtifactsButton
      count={threadMessagesArtifacts.discoveredCount}
      onOpen={() => {
        setSplitArtifactId(null)
        setSplitOpen(true)
      }}
    />
  ) : null

  const reopenButton = (
    <button
      type="button"
      className={styles.iconBtn}
      disabled={isRemoteOffline || reopening}
      aria-label={t('projects.thread.reopen')}
      title={t('projects.thread.reopen')}
      data-fullscreen-reopen-btn={activeThread.id}
      onClick={() => void handleReopen()}
    >
      {reopening ? (
        <StatusMark state="loading" size={14} />
      ) : (
        <RotateCcw size={15} aria-hidden="true" />
      )}
    </button>
  )

  const extraTopbarControls = (
    <>
      {modeSwitcher}
      <span
        className="h-3.5 w-px flex-none bg-hairline mx-0.5"
        aria-hidden="true"
      />
      {isDone ? (
        reopenButton
      ) : (
        <button
          type="button"
          className={styles.iconBtn}
          disabled={isRemoteOffline}
          aria-label={t('projects.thread.resolve')}
          title={t('projects.thread.resolve')}
          data-fullscreen-resolve-btn={activeThread.id}
          onClick={() => void handleResolve()}
        >
          <CheckCircle2 size={15} aria-hidden="true" />
        </button>
      )}
      <button
        type="button"
        className={styles.iconBtn}
        aria-label={t('projects.fullscreen.closeAria')}
        title={t('projects.fullscreen.closeAria')}
        data-fullscreen-close-btn="true"
        onClick={onClose}
      >
        <X size={15} aria-hidden="true" />
      </button>
    </>
  )

  const wakeErrorBar = wakeError ? (
    <div
      className="flex flex-none items-center justify-between gap-2 px-4 py-2 border-b border-b-need-ring bg-need-soft text-accent-ink text-[12px]"
      role="alert"
      data-fullscreen-wake-error={activeThread.id}
    >
      <span className="min-w-0 truncate">{wakeError}</span>
      <button
        type="button"
        className={styles.iconBtn}
        aria-label={t('common.action.dismiss')}
        onClick={() => setWakeError(null)}
      >
        <X size={13} aria-hidden="true" />
      </button>
    </div>
  ) : null

  return (
    <>
      <div
        className={styles.fullscreenBackdrop}
        data-state={open ? 'open' : 'closed'}
        data-thread-fullscreen-backdrop="true"
        aria-hidden="true"
        onClick={open ? onClose : undefined}
      />
      <div className={styles.fullscreenStage}>
        <div
          ref={contentRef}
          className={styles.fullscreenDialog}
          role="dialog"
          aria-modal="true"
          aria-hidden={!open || undefined}
          inert={!open}
          aria-label={activeThread.title}
          data-overlay-layer="dialog"
          data-state={open ? 'open' : 'closed'}
          data-thread-fullscreen-dialog={activeThread.id}
          data-fullscreen-mode={viewMode}
        >
          <ThreadArtifactSplitShell
            splitOpen={effectiveSplitOpen}
            scope={splitStage.scope}
            artifacts={splitStage.artifacts}
            activeArtifactId={splitStage.activeArtifactId}
            onSelectArtifact={handleSelectSplitArtifact}
            onSendFeedback={splitStage.onSendFeedback}
            onCloseSplit={handleCloseSplit}
          >
            {viewMode === 'messages' ? (
              <div
                ref={messagesPaneRef}
                className="flex flex-1 flex-col min-h-0"
              >
                <header className="flex flex-none items-center justify-between gap-2 h-[52px] px-4 border-b border-b-hairline bg-canvas">
                  <div className="flex items-center gap-2 min-w-0">
                    <AgentIcon engine={activeThread.engine} size={15} />
                    <h2 className="m-0 text-[15px] font-semibold text-ink truncate">
                      {activeThread.title}
                    </h2>
                    {!effectiveSplitOpen ? (
                      <ProjectSubscriptionBadges
                        threadId={activeThread.id}
                        subscriptions={threadMessages.subscriptions}
                      />
                    ) : null}
                  </div>
                  <div className="flex items-center gap-1 flex-none">
                    {messagesArtifactsTrigger}
                    {extraTopbarControls}
                  </div>
                </header>

                {effectiveSplitOpen &&
                threadMessages.subscriptions.length > 0 ? (
                  <div className="flex flex-none items-center px-3.5 py-1.5 border-b border-b-hairline bg-paper">
                    <ProjectSubscriptionBadges
                      threadId={activeThread.id}
                      subscriptions={threadMessages.subscriptions}
                    />
                  </div>
                ) : null}

                {wakeErrorBar}

                <SessionArtifactsContext.Provider
                  value={threadMessagesArtifacts.contextValue}
                >
                  <ProjectMessageStream
                    projectSlug={projectSlug}
                    target={activeThread.id}
                    messages={threadMessages.feed.messages}
                    hasMore={threadMessages.feed.hasMore}
                    loading={threadMessages.feed.loading}
                    loadingEarlier={threadMessages.feed.loadingEarlier}
                    loaded={threadMessages.feed.loaded}
                    error={threadMessages.feed.error}
                    compact={effectiveSplitOpen}
                    quotedRoot={threadMessages.quotedRoot}
                    terminalAddress={
                      activeTerminal?.address ?? activeThread.terminalAddress
                    }
                    composerDraftKey={
                      isRemoteOffline || reopening
                        ? undefined
                        : `${projectSlug}:${activeThread.id}`
                    }
                    isWorking={isThreadWorking}
                    onLoadEarlier={threadMessages.loadEarlier}
                    onSendFollowUp={
                      isRemoteOffline ? undefined : interactions.handleSend
                    }
                    getHumanMessageActions={interactions.getHumanMessageActions}
                  />
                </SessionArtifactsContext.Provider>

                <div
                  className={
                    effectiveSplitOpen
                      ? 'flex-none w-full px-3 pb-2 empty:hidden'
                      : 'flex-none max-w-[720px] w-full mx-auto px-6 pb-2 empty:hidden'
                  }
                >
                  <ThreadAskCard
                    projectSlug={projectSlug}
                    thread={activeThread}
                    terminal={activeTerminal}
                    onOpenFullSession={() => setViewMode('session')}
                  />
                </div>

                <ProjectMessageComposer
                  key={`fullscreen:${activeThread.id}`}
                  draftKey={`${projectSlug}:${activeThread.id}`}
                  target={activeThread.id}
                  messages={threadMessages.feed.messages}
                  turnStatus={threadMessages.turnStatus}
                  herdrSnapshot={herdrSnapshot}
                  placeholder={t('projects.v3.messages.sendPlaceholderThread')}
                  sendAria={t('projects.v3.messages.sendAria')}
                  disabled={isRemoteOffline || reopening}
                  compact={effectiveSplitOpen}
                  terminal={activeTerminal}
                  boundTranscript={fullscreenTranscript}
                  fallbackEngine={activeThread.engine}
                  typeFocusContainerRef={messagesPaneRef}
                  inputDataAttr={`fullscreen:${activeThread.id}`}
                  sendDataAttr={`fullscreen:${activeThread.id}`}
                  onOpenSession={() => setViewMode('session')}
                  queueSlot={interactions.queueDockNode}
                  editBannerSlot={interactions.editBannerNode}
                  statusSlot={
                    isWorktreeCleaned || interactions.interactionError ? (
                      <>
                        {isWorktreeCleaned ? (
                          <div
                            className="flex items-center justify-between gap-2 px-1 text-[12px] text-muted"
                            data-fullscreen-worktree-cleaned={activeThread.id}
                          >
                            <span>
                              {t('projects.thread.worktreeCleanedHint')}
                            </span>
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              disabled={isRemoteOffline || reopening}
                              data-fullscreen-reopen-cta={activeThread.id}
                              onClick={() => void handleReopen()}
                            >
                              <RotateCcw size={12} aria-hidden="true" />
                              <span>{t('projects.thread.reopen')}</span>
                            </Button>
                          </div>
                        ) : null}
                        {interactions.interactionError ? (
                          <p
                            className="m-0 px-1 text-[11.5px] text-accent-ink"
                            role="alert"
                          >
                            {interactions.interactionError}
                          </p>
                        ) : null}
                      </>
                    ) : undefined
                  }
                  onSend={interactions.handleSend}
                  onSteer={interactions.handleSteer}
                  onStop={interactions.handleStop}
                  onQueuePopLast={interactions.handleQueuePopLast}
                  onQueueSteerFirst={interactions.handleQueueSteerFirst}
                />
              </div>
            ) : activeTerminal ? (
              <div className="flex flex-1 flex-col min-h-0">
                {wakeErrorBar}
                <HerdrChatView
                  terminal={activeTerminal}
                  snapshot={herdrSnapshot}
                  herdrAppAvailable={
                    isRemote || isBridgeTerminalAddress(activeTerminal.address)
                      ? false
                      : herdrSnapshot?.herdrAppAvailable
                  }
                  isMac={isMac}
                  disableDrawer={effectiveSplitOpen}
                  onOpenArtifactExternal={handleOpenSessionArtifact}
                  onCloseArtifactExternal={handleCloseSplit}
                  externalArtifactPanelOpen={effectiveSplitOpen}
                  onSessionArtifactsChange={setSessionArtifactsCtx}
                  foldLeadingForwardedPrompt
                  allowShortcutsInDialog
                  shortcutsDisabled={!open}
                  topbarSlot={
                    effectiveSplitOpen
                      ? ({
                          viewMode: herdrMode,
                          setViewMode: setHerdrMode,
                          isLive,
                          isGuiChat,
                        }) => (
                          <ThreadSplitSessionHeader
                            thread={activeThread}
                            herdrMode={herdrMode}
                            onChangeHerdrMode={setHerdrMode}
                            showModeSwitch={isLive && isGuiChat}
                            shortcutHint={shortcutHint}
                            extraControls={extraTopbarControls}
                          />
                        )
                      : undefined
                  }
                  topbarExtraRight={
                    effectiveSplitOpen ? undefined : extraTopbarControls
                  }
                  onRemoved={onClose}
                />
              </div>
            ) : (
              <ThreadFullscreenUnavailablePane
                thread={activeThread}
                waking={waking}
                reopening={reopening}
                awaitingReopenTerminal={awaitingReopenTerminal}
                wakeError={wakeError}
                isWorktreeCleaned={isWorktreeCleaned}
                isRemoteOffline={isRemoteOffline}
                extraTopbarControls={extraTopbarControls}
                onReopen={() => void handleReopen()}
                onClose={onClose}
              />
            )}
          </ThreadArtifactSplitShell>
        </div>
      </div>
      {interactions.rewindDialogNode}
    </>
  )
}
