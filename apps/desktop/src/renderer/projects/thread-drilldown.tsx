/**
 * In-place right-panel Thread drill-down (`Threads › <Title>`).
 *
 * Projects v3 (`1A`):
 * - Breadcrumb header remains strictly `Threads › <Title>` + `Pin` / `Resolve` / `⤢` / `×`.
 * - Quiet `[ Messages | Session ]` segmented toggle + active PR/URL Subscription badges
 *   (ZERO `engine · host · branch` or `[Chat | Diff | Terminal]` sub-bar).
 * - Defaults to `Messages`: verbatim Quoted Root Message banner, native Todo card,
 *   pure `Thread Message Log` (`ProjectMessageStream`), unified `Ask` card, and clean
 *   Message Composer wired to `sendMessage`.
 * - `Session` mode: existing `HerdrTranscriptBody` + `Steer` composer.
 */

import {
  CheckCircle2,
  CornerDownLeft,
  Maximize2,
  Pin,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrQueueAttachmentInput,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import type {
  ProjectThreadRef,
  ProjectThreadTodoSummary,
} from '../../shared/projects.ts'
import { classifyLeadingThreadForwardedMessage } from '../../shared/projects-forwarded.ts'
import { AgentIcon, agentDisplayName } from '../components/agent-icon.tsx'
import { errorMessage } from '../errors.ts'
import {
  HerdrTranscriptBody,
  useHerdrTranscript,
} from '../herdr/herdr-transcript.tsx'
import { useI18n } from '../i18n.tsx'
import { useOverlayLayer } from '../ui/overlay-stack.ts'
import { StatusMark } from '../ui/status-mark.tsx'
import { ProjectForwardedTurn } from './project-forwarded-turn.tsx'
import {
  type ProjectConversationViewMode,
  ProjectMessageComposer,
  ProjectMessageModeSwitch,
  ProjectSubscriptionBadges,
} from './project-message-controls.tsx'
import { ProjectMessageStream } from './project-message-stream.tsx'
import { useProjectThreadMessages } from './project-messages-store.ts'
import { projectStyles as styles } from './project-styles.ts'
import { ProjectThreadWorktreeCleanupDialog } from './project-worktree-cleanup-dialog.tsx'
import {
  reopenProjectThreadV2,
  resolveProjectThreadV2,
  steerProjectThreadV2,
  togglePinProjectThreadV2,
} from './projects-actions.ts'
import {
  getProjectsBridge,
  setThreadTodoSummary,
  splitProjectKey,
} from './projects-store.ts'
import { ThreadAskCard } from './thread-ask-card.tsx'
import {
  buildDrilldownTranscriptView,
  NativeTodoList,
} from './thread-drilldown-helpers.tsx'
import {
  buildFallbackThreadTerminal,
  runThreadAutoWake,
  shouldAutoWakeProjectThread,
} from './thread-fullscreen-dialog.tsx'

export { buildDrilldownTranscriptView, NativeTodoList }

export function ThreadDrilldown({
  projectSlug,
  isRemoteProject = false,
  isRemoteOffline = false,
  thread,
  terminal,
  herdrSnapshot,
  sleeping = false,
  todoSummary,
  fullscreenOpen,
  initialViewMode = 'messages',
  onBack,
  onCloseOverview,
  onOpenFullscreen,
}: {
  projectSlug: string
  isRemoteProject?: boolean
  isRemoteOffline?: boolean
  thread: ProjectThreadRef
  terminal?: HerdrTerminal
  herdrSnapshot?: HerdrSnapshot
  sleeping?: boolean
  todoSummary: ProjectThreadTodoSummary | null
  fullscreenOpen: boolean
  initialViewMode?: ProjectConversationViewMode
  onBack: () => void
  onCloseOverview: () => void
  onOpenFullscreen: () => void
}) {
  const { t } = useI18n()
  const parsedProject = splitProjectKey(projectSlug)
  const isRemote = isRemoteProject || parsedProject.isRemote
  const [viewMode, setViewMode] =
    useState<ProjectConversationViewMode>(initialViewMode)
  const [trackedThreadId, setTrackedThreadId] = useState(thread.id)
  const [steerText, setSteerText] = useState('')
  const [sending, setSending] = useState(false)
  const [waking, setWaking] = useState(false)
  const [reopening, setReopening] = useState(false)
  const [cleanupDialogOpen, setCleanupDialogOpen] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [readMessages, setReadMessages] = useState<Message[]>([])
  const [readError, setReadError] = useState<string | null>(null)
  const [loadingRead, setLoadingRead] = useState(false)
  const [optimisticSteers, setOptimisticSteers] = useState<Message[]>([])
  const [readSeq, setReadSeq] = useState(0)

  if (trackedThreadId !== thread.id) {
    setTrackedThreadId(thread.id)
    setViewMode(initialViewMode)
    setSteerText('')
    setActionError(null)
    setOptimisticSteers([])
    setReadMessages([])
    setReadError(null)
  }
  const settledOpenWakeKeyRef = useRef<string | null>(null)
  const currentKeyRef = useRef<string | null>(null)
  const resolvedLocallyRef = useRef(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const threadMessages = useProjectThreadMessages(
    projectSlug,
    thread,
    !isRemoteOffline,
  )

  const fallbackTerminal = useMemo(
    () => buildFallbackThreadTerminal(thread),
    [thread],
  )
  const effectiveTerminal = terminal ?? fallbackTerminal
  const isLiveTerminal = Boolean(terminal && terminal.state === 'live')
  const terminalState = terminal?.state

  useEffect(() => {
    if (isLiveTerminal) setActionError(null)
  }, [isLiveTerminal])

  const threadId = thread.id
  const threadStatus = thread.status
  const threadWorktreeCleanedAt = thread.worktreeCleanedAt
  useEffect(() => {
    const attemptKey = `${projectSlug}:${threadId}`
    if (currentKeyRef.current !== attemptKey) {
      currentKeyRef.current = attemptKey
      resolvedLocallyRef.current = false
    }
    if (isRemoteOffline) {
      setWaking(false)
      return
    }
    if (resolvedLocallyRef.current) return
    if (settledOpenWakeKeyRef.current === attemptKey) return
    settledOpenWakeKeyRef.current = attemptKey
    if (
      !shouldAutoWakeProjectThread({
        thread: {
          id: threadId,
          status: threadStatus,
          ...(threadWorktreeCleanedAt !== undefined
            ? { worktreeCleanedAt: threadWorktreeCleanedAt }
            : {}),
        },
        terminal: terminalState ? { state: terminalState } : undefined,
        sleeping,
      })
    ) {
      setWaking(false)
      return
    }
    if (!getProjectsBridge()) return
    runThreadAutoWake({
      projectSlug,
      threadId,
      attemptKey,
      isCurrent: () =>
        mountedRef.current && currentKeyRef.current === attemptKey,
      setWaking,
      setError: setActionError,
    })
  }, [
    projectSlug,
    isRemoteOffline,
    threadId,
    threadStatus,
    threadWorktreeCleanedAt,
    terminalState,
    sleeping,
  ])

  const liveTranscript = useHerdrTranscript(
    effectiveTerminal,
    !isRemoteOffline && isLiveTerminal,
  )

  useEffect(() => {
    void readSeq
    if (isRemoteOffline) {
      setLoadingRead(false)
      return
    }
    const bridge = getProjectsBridge()
    if (!bridge || thread.updatedAt < 0) return
    let cancelled = false
    setLoadingRead(true)
    setReadError(null)
    void bridge
      .read({
        projectSlug: parsedProject.projectSlug,
        ...(parsedProject.hostId ? { hostId: parsedProject.hostId } : {}),
        threadId: thread.id,
        limit: 80,
      })
      .then((view) => {
        if (cancelled) return
        setReadMessages(view.messages ?? [])
        setReadError(null)
        if (view.todo !== undefined) {
          setThreadTodoSummary(parsedProject.key, thread.id, view.todo)
        }
      })
      .catch((cause) => {
        if (!cancelled) setReadError(errorMessage(cause))
      })
      .finally(() => {
        if (!cancelled) setLoadingRead(false)
      })
    return () => {
      cancelled = true
    }
  }, [
    isRemoteOffline,
    parsedProject.hostId,
    parsedProject.key,
    parsedProject.projectSlug,
    thread.id,
    thread.updatedAt,
    readSeq,
  ])

  useOverlayLayer({
    id: `project-thread-drilldown-${projectSlug}-${thread.id}`,
    kind: 'inline-edit',
    active: !fullscreenOpen,
    blocksAppShortcuts: false,
    onDismiss: onBack,
  })

  const drilldownView = useMemo(
    () =>
      buildDrilldownTranscriptView(thread, liveTranscript.state, readMessages),
    [thread, liveTranscript.state, readMessages],
  )

  const pendingOptimisticMessages = useMemo<Message[]>(() => {
    if (optimisticSteers.length === 0) return []
    const baseTexts = new Set(
      drilldownView.baseMessages.map((m) => m.text.trim()),
    )
    return optimisticSteers.filter((m) => !baseTexts.has(m.text.trim()))
  }, [drilldownView.baseMessages, optimisticSteers])

  const handleLoadEarlierTranscript = useCallback(async () => {
    if (!isLiveTerminal) return
    await liveTranscript.loadEarlier()
  }, [isLiveTerminal, liveTranscript])

  const handleSendThreadMessage = useCallback(
    async (text: string, attachments?: HerdrQueueAttachmentInput[]) => {
      if (isRemoteOffline) return
      setActionError(null)
      await threadMessages.sendMessage(text, attachments)
    },
    [isRemoteOffline, threadMessages],
  )

  const handleSteer = useCallback(async () => {
    const trimmed = steerText.trim()
    if (isRemoteOffline || !trimmed || sending) return
    setSending(true)
    setActionError(null)
    const optimisticMsg: Message = {
      id: `pending:steer:${Date.now()}`,
      sessionId: thread.terminalAddress,
      role: 'user',
      text: trimmed,
      createdAt: new Date().toISOString(),
    }
    setOptimisticSteers((prev) => [...prev, optimisticMsg])
    setSteerText('')
    try {
      await steerProjectThreadV2(projectSlug, thread.id, trimmed)
      if (isLiveTerminal) {
        void liveTranscript.refresh()
      } else {
        setReadSeq((n) => n + 1)
      }
    } catch (cause) {
      setOptimisticSteers((prev) =>
        prev.filter((m) => m.id !== optimisticMsg.id),
      )
      setSteerText(trimmed)
      setActionError(errorMessage(cause))
    } finally {
      setSending(false)
    }
  }, [
    isRemoteOffline,
    steerText,
    sending,
    thread.id,
    thread.terminalAddress,
    projectSlug,
    isLiveTerminal,
    liveTranscript,
  ])

  const handlePin = async () => {
    if (isRemoteOffline) return
    setActionError(null)
    try {
      await togglePinProjectThreadV2(projectSlug, thread)
    } catch (cause) {
      setActionError(errorMessage(cause))
    }
  }

  const handleResolve = async () => {
    if (isRemoteOffline) return
    resolvedLocallyRef.current = true
    setActionError(null)
    try {
      await resolveProjectThreadV2(projectSlug, thread.id)
    } catch (cause) {
      resolvedLocallyRef.current = false
      setActionError(errorMessage(cause))
    }
  }

  const handleReopen = async () => {
    if (isRemoteOffline || reopening) return
    setReopening(true)
    setActionError(null)
    try {
      await reopenProjectThreadV2(projectSlug, thread.id)
      setReadSeq((n) => n + 1)
    } catch (cause) {
      if (mountedRef.current) setActionError(errorMessage(cause))
    } finally {
      if (mountedRef.current) setReopening(false)
    }
  }

  const leadingForwarded = useMemo(
    () =>
      drilldownView.forwardedPrompt
        ? classifyLeadingThreadForwardedMessage(drilldownView.forwardedPrompt)
        : null,
    [drilldownView.forwardedPrompt],
  )

  const isDone = thread.status === 'done'
  const isWorktreeCleaned = isDone && Boolean(thread.worktreeCleanedAt)
  const canCleanupWorktree =
    !isRemote &&
    isDone &&
    Boolean(thread.worktreePath?.trim()) &&
    !thread.worktreeCleanedAt
  const showReadError = Boolean(
    readError && !(liveTranscript.state?.messages.length ?? 0),
  )
  const hasLeadContent = Boolean(
    leadingForwarded || (todoSummary && todoSummary.total > 0) || showReadError,
  )
  const leadingMessageId = drilldownView.forwardedPrompt
    ? drilldownView.baseMessages[0]?.id
    : undefined
  const sessionLeadSlots = hasLeadContent ? (
    <div className="flex flex-col gap-3 -mb-2.5">
      {leadingForwarded ? (
        <ProjectForwardedTurn
          key={leadingMessageId ?? 'forwarded'}
          messageId={leadingMessageId}
          item={leadingForwarded}
        />
      ) : null}

      {todoSummary && todoSummary.total > 0 ? (
        <div
          className={styles.inlineTasksCard}
          data-thread-native-todo={thread.id}
        >
          <NativeTodoList todo={todoSummary} />
        </div>
      ) : null}

      {showReadError ? (
        <div
          className="px-3 py-2 rounded-[10px] border border-need-ring bg-need-soft text-accent-ink text-[12px]"
          role="alert"
          data-thread-read-error={thread.id}
        >
          {readError}
        </div>
      ) : null}
    </div>
  ) : null

  const hydrating =
    loadingRead ||
    (isLiveTerminal &&
      liveTranscript.loading &&
      drilldownView.baseMessages.length === 0)
  const emptySessionContent =
    showReadError || hydrating ? null : (
      <p className="m-0 py-6 text-center text-[12.5px] text-subtle">
        {t('projects.v2.thread.emptyConversation')}
      </p>
    )

  const modelLabel =
    liveTranscript.state?.model || agentDisplayName(thread.engine)

  const composerFooterLeft = (
    <span className="inline-flex items-center gap-1.5 min-w-0">
      <AgentIcon engine={thread.engine} size={12} />
      <span className="font-mono text-[11px] truncate">{modelLabel}</span>
    </span>
  )
  const composerFooterRight = (
    <button
      type="button"
      className="vela-tactile inline-flex items-center gap-1 h-5 px-1.5 border-0 rounded-[5px] bg-transparent text-muted text-[11px] cursor-default hover:bg-fill-quiet hover:text-ink"
      data-thread-full-session-link={thread.id}
      onClick={onOpenFullscreen}
    >
      <Maximize2 size={11} aria-hidden="true" />
      <span>{t('projects.v2.thread.fullSession')}</span>
    </button>
  )

  const composerStatusBanner = (
    <>
      {waking || reopening ? (
        <p
          className="m-0 px-1 inline-flex items-center gap-1.5 text-[11.5px] text-muted"
          role="status"
          data-thread-waking={thread.id}
        >
          <StatusMark state="loading" size={11} />
          <span>
            {reopening
              ? t('projects.v2.thread.reopening')
              : t('projects.v2.thread.waking')}
          </span>
        </p>
      ) : isWorktreeCleaned ? (
        <div
          className="flex items-center justify-between gap-2 px-1 text-[11.5px] text-muted"
          data-thread-worktree-cleaned-hint={thread.id}
        >
          <span className="truncate">
            {t('projects.v2.thread.worktreeCleanedHint')}
          </span>
          <button
            type="button"
            className="vela-tactile inline-flex flex-none items-center gap-1 h-5 px-1.5 border-0 rounded-[5px] bg-fill-quiet text-ink text-[11px] font-medium cursor-default hover:bg-sidebar-hover disabled:opacity-45"
            disabled={reopening || sending}
            data-thread-reopen-inline={thread.id}
            onClick={() => void handleReopen()}
          >
            <RotateCcw size={10.5} aria-hidden="true" />
            <span>{t('projects.v2.thread.reopen')}</span>
          </button>
        </div>
      ) : null}
      {actionError ? (
        <p className="m-0 px-1 text-[11.5px] text-accent-ink" role="alert">
          {actionError}
        </p>
      ) : null}
    </>
  )

  return (
    <div
      className="flex flex-1 flex-col min-h-0"
      data-project-thread-drilldown={thread.id}
      data-thread-drilldown-mode={viewMode}
    >
      <header className={styles.rightHead}>
        <div className={styles.breadcrumb}>
          <button
            type="button"
            className={styles.crumbBack}
            data-thread-drilldown-back="true"
            onClick={onBack}
          >
            {t('projects.v2.overview.tabThreads')}
          </button>
          <span className={styles.crumbSep} aria-hidden="true">
            ›
          </span>
          <span className={styles.crumbCurrent} title={thread.title}>
            {thread.title}
          </span>
        </div>
        <div className={styles.rightHeadActions}>
          <button
            type="button"
            className={styles.iconBtn}
            disabled={isRemoteOffline}
            data-active={thread.pinned ? 'true' : undefined}
            data-thread-pin-btn={thread.id}
            aria-pressed={thread.pinned}
            aria-label={
              thread.pinned
                ? t('projects.v2.thread.unpin')
                : t('projects.v2.thread.pin')
            }
            title={
              thread.pinned
                ? t('projects.v2.thread.unpin')
                : t('projects.v2.thread.pin')
            }
            onClick={() => void handlePin()}
          >
            <Pin size={14} aria-hidden="true" />
          </button>
          {isDone ? (
            <>
              {canCleanupWorktree ? (
                <button
                  type="button"
                  className={styles.iconBtn}
                  aria-label={t('projects.v2.thread.cleanupWorktree')}
                  title={t('projects.v2.thread.cleanupWorktree')}
                  data-thread-cleanup-worktree-btn={thread.id}
                  onClick={() => setCleanupDialogOpen(true)}
                >
                  <Trash2 size={14} aria-hidden="true" />
                </button>
              ) : null}
              <button
                type="button"
                className={styles.iconBtn}
                disabled={isRemoteOffline || reopening || sending}
                aria-label={t('projects.v2.thread.reopen')}
                title={t('projects.v2.thread.reopen')}
                data-thread-reopen-btn={thread.id}
                onClick={() => void handleReopen()}
              >
                {reopening ? (
                  <StatusMark state="loading" size={14} />
                ) : (
                  <RotateCcw size={14} aria-hidden="true" />
                )}
              </button>
            </>
          ) : (
            <button
              type="button"
              className={styles.iconBtn}
              disabled={isRemoteOffline}
              aria-label={t('projects.v2.thread.resolve')}
              title={t('projects.v2.thread.resolve')}
              data-thread-resolve-btn={thread.id}
              onClick={() => void handleResolve()}
            >
              <CheckCircle2 size={14} aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            className={styles.iconBtn}
            aria-label={t('projects.v2.thread.openFullscreenAria')}
            title={t('projects.v2.thread.openFullscreenAria')}
            data-thread-fullscreen-btn={thread.id}
            onClick={onOpenFullscreen}
          >
            <Maximize2 size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={styles.iconBtn}
            aria-label={t('projects.v2.overview.closeAria')}
            title={t('projects.v2.overview.closeAria')}
            onClick={onCloseOverview}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      </header>

      <div className={styles.drilldownModeBar}>
        <ProjectMessageModeSwitch
          value={viewMode}
          onChange={setViewMode}
          compact
          dataAttr={`thread:${thread.id}`}
        />
        <ProjectSubscriptionBadges
          threadId={thread.id}
          subscriptions={threadMessages.subscriptions}
        />
      </div>

      {viewMode === 'messages' ? (
        <div
          className="flex flex-1 flex-col min-h-0 bg-paper"
          data-thread-drilldown-stream="true"
        >
          <ProjectMessageStream
            projectSlug={projectSlug}
            target={thread.id}
            messages={threadMessages.feed.messages}
            hasMore={threadMessages.feed.hasMore}
            loading={threadMessages.feed.loading}
            loadingEarlier={threadMessages.feed.loadingEarlier}
            loaded={threadMessages.feed.loaded}
            error={threadMessages.feed.error}
            compact
            quotedRoot={threadMessages.quotedRoot}
            leadSlot={
              todoSummary && todoSummary.total > 0 ? (
                <div
                  className={styles.inlineTasksCard}
                  data-thread-native-todo={thread.id}
                >
                  <NativeTodoList todo={todoSummary} />
                </div>
              ) : undefined
            }
            legacySessionHint={
              threadMessages.feed.loaded &&
              threadMessages.feed.messages.length === 0
                ? t('projects.v3.messages.legacyThreadHint')
                : null
            }
            onOpenSession={() => setViewMode('session')}
            onLoadEarlier={threadMessages.loadEarlier}
            onSendFollowUp={
              isRemoteOffline ? undefined : handleSendThreadMessage
            }
          />
        </div>
      ) : (
        <div
          className="flex flex-1 flex-col min-h-0 [--vela-fade-bg:var(--vela-paper)]"
          data-thread-drilldown-stream="true"
        >
          <HerdrTranscriptBody
            terminal={effectiveTerminal}
            title={thread.title}
            state={drilldownView.transcriptState}
            place={`project-thread:${projectSlug}:${thread.id}`}
            compact
            foldLeadingForwardedPrompt={false}
            leadSlots={sessionLeadSlots}
            emptyContent={emptySessionContent}
            livePreview={isLiveTerminal ? liveTranscript.livePreview : null}
            loading={hydrating}
            revalidating={isLiveTerminal && liveTranscript.revalidating}
            silentSyncSeq={isLiveTerminal ? liveTranscript.silentSyncSeq : 0}
            optimisticMessages={pendingOptimisticMessages}
            loadingEarlier={isLiveTerminal && liveTranscript.loadingEarlier}
            loadEarlierError={
              isLiveTerminal ? liveTranscript.loadEarlierError : null
            }
            onLoadEarlier={handleLoadEarlierTranscript}
          />
        </div>
      )}

      <div className="flex-none px-3 pb-2 max-h-[45%] overflow-y-auto empty:hidden">
        <ThreadAskCard
          projectSlug={projectSlug}
          thread={thread}
          terminal={terminal}
          onOpenFullSession={onOpenFullscreen}
          onResolved={() => {
            if (isLiveTerminal) void liveTranscript.refresh()
            else setReadSeq((n) => n + 1)
          }}
        />
      </div>

      {viewMode === 'messages' ? (
        <ProjectMessageComposer
          key={`thread:${thread.id}`}
          draftKey={`${projectSlug}:${thread.id}`}
          target={thread.id}
          messages={threadMessages.feed.messages}
          turnStatus={threadMessages.turnStatus}
          herdrSnapshot={herdrSnapshot}
          placeholder={t('projects.v3.messages.sendPlaceholderThread')}
          sendAria={t('projects.v3.messages.sendAria')}
          disabled={isRemoteOffline || reopening}
          compact
          terminal={terminal}
          boundTranscript={liveTranscript.state}
          fallbackEngine={thread.engine}
          inputDataAttr={`thread:${thread.id}`}
          sendDataAttr={`thread:${thread.id}`}
          statusSlot={composerStatusBanner}
          toolbarExtraRight={composerFooterRight}
          onOpenSession={() => setViewMode('session')}
          onSend={handleSendThreadMessage}
        />
      ) : (
        <div className={styles.threadComposerWrap}>
          {composerStatusBanner}
          <div className={styles.threadComposerBox}>
            <textarea
              rows={1}
              className={styles.threadComposerInput}
              aria-label={t('projects.v2.thread.steerPlaceholder')}
              placeholder={t('projects.v2.thread.steerPlaceholder')}
              value={steerText}
              disabled={isRemoteOffline || sending || reopening}
              data-thread-steer-input={thread.id}
              onChange={(e) => setSteerText(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.key === 'Enter' &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing
                ) {
                  e.preventDefault()
                  void handleSteer()
                }
              }}
            />
            <button
              type="button"
              className={styles.sendBtn}
              data-ready={steerText.trim().length > 0 ? 'true' : undefined}
              disabled={
                isRemoteOffline ||
                sending ||
                reopening ||
                steerText.trim().length === 0
              }
              aria-label={t('projects.v2.thread.steerSend')}
              title={t('projects.v2.thread.steerSend')}
              data-thread-steer-send={thread.id}
              onClick={() => void handleSteer()}
            >
              <CornerDownLeft size={14} aria-hidden="true" />
            </button>
          </div>
          <div className="flex items-center justify-between px-1 text-[11.5px] text-subtle">
            {composerFooterLeft}
            {composerFooterRight}
          </div>
        </div>
      )}

      <ProjectThreadWorktreeCleanupDialog
        projectSlug={projectSlug}
        thread={cleanupDialogOpen ? thread : null}
        onClose={() => setCleanupDialogOpen(false)}
        onCleaned={() => setActionError(null)}
      />
    </div>
  )
}
