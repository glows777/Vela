/**
 * In-place right-panel Thread drill-down (`Threads › <Title>`).
 *
 * Strictly adheres to Anti-Regression #3 (`projects-v2-design.md` §2.3A & §4):
 * - Header is strictly `Threads › <Title>` breadcrumb + `Pin` / `Resolve` / `⤢` / `×`.
 * - ZERO `engine · host · branch` or `[Chat | Diff | Terminal]` sub-bar!
 * - Pure conversation stream powered by `HerdrTranscriptBody` (`useHerdrConversationSource`
 *   + `ConversationStage` + `AssistantImageContext`) for both live Herdr transcripts and
 *   sleeping/offline `projects.read` fallbacks, preserving `1 message forwarded from project
 *   chat ›`, native Todo card ONLY when `todoSummary !== null`, unified `Ask` card with `409`
 *   optimistic lock refresh, and compact `Steer this thread…` composer with `⤢ Full session`.
 */

import {
  CheckCircle2,
  Circle,
  CircleDashed,
  CornerDownLeft,
  Loader2,
  Maximize2,
  Pin,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrTerminal,
  HerdrTranscriptBinding,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import { projectCanonicalTurns } from '../../shared/herdr-projectors/turn-merge.ts'
import type {
  ProjectEngineId,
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
import { cn } from '../ui/cn.ts'
import { useOverlayLayer } from '../ui/overlay-stack.ts'
import { ProjectForwardedTurn } from './project-forwarded-turn.tsx'
import { projectStyles as styles } from './project-styles.ts'
import { ProjectThreadWorktreeCleanupDialog } from './project-worktree-cleanup-dialog.tsx'
import {
  reopenProjectThreadV2,
  resolveProjectThreadV2,
  steerProjectThreadV2,
  togglePinProjectThreadV2,
  wakeProjectThreadV2,
} from './projects-actions.ts'
import { getProjectsBridge, setThreadTodoSummary } from './projects-store.ts'
import { ThreadAskCard } from './thread-ask-card.tsx'
import {
  buildFallbackThreadTerminal,
  shouldAutoWakeProjectThread,
} from './thread-fullscreen-dialog.tsx'

export type DrilldownTranscriptView = {
  forwardedPrompt: string | null
  transcriptState: HerdrTranscriptState<Message>
  baseMessages: readonly Message[]
}

function fallbackBindingForThread(
  engine: ProjectEngineId,
  sessionId: string,
): HerdrTranscriptBinding {
  if (engine === 'vela') {
    return { kind: 'vela-rpc', engine: 'vela', sessionId, source: 'label' }
  }
  return { kind: 'file', engine, sessionId, source: 'label' }
}

/**
 * Projects live Herdr transcript state or offline `projects.read` messages into one
 * canonical `HerdrTranscriptState<Message>` so multi-step assistant turns merge cleanly
 * in both live and sleeping/offline threads while folding the leading forwarded prompt.
 */
export function buildDrilldownTranscriptView(
  thread: Pick<ProjectThreadRef, 'id' | 'terminalAddress' | 'engine'>,
  liveState: HerdrTranscriptState<Message> | null,
  readMessages: readonly Message[],
): DrilldownTranscriptView {
  const defaultBinding = fallbackBindingForThread(thread.engine, thread.id)
  const hasLiveMessages = Boolean(liveState && liveState.messages.length > 0)

  if (hasLiveMessages && liveState) {
    const first = liveState.messages[0]
    const forwardedPrompt =
      !liveState.hasEarlier && first?.role === 'user' && first.text.trim()
        ? first.text.trim()
        : null
    const slicedMessages = forwardedPrompt
      ? liveState.messages.slice(1)
      : liveState.messages
    const existingTurns = liveState.canonicalTurns
    const canonicalTurns = forwardedPrompt
      ? existingTurns &&
        existingTurns.length > 0 &&
        existingTurns[0]?.message.role === 'user' &&
        existingTurns[0].id === first!.id
        ? existingTurns.slice(1)
        : projectCanonicalTurns(slicedMessages)
      : (existingTurns ?? projectCanonicalTurns(slicedMessages))
    const binding: HerdrTranscriptBinding =
      liveState.binding.engine && liveState.binding.kind !== 'unbound'
        ? liveState.binding
        : defaultBinding
    return {
      forwardedPrompt,
      baseMessages: liveState.messages,
      transcriptState: {
        ...liveState,
        binding,
        messages: slicedMessages,
        canonicalTurns,
      },
    }
  }

  if (readMessages.length > 0) {
    const first = readMessages[0]
    const forwardedPrompt =
      first?.role === 'user' && first.text.trim() ? first.text.trim() : null
    const slicedMessages = forwardedPrompt
      ? readMessages.slice(1)
      : [...readMessages]
    const canonicalTurns = projectCanonicalTurns(slicedMessages)
    const binding: HerdrTranscriptBinding =
      liveState?.binding &&
      liveState.binding.kind !== 'unbound' &&
      liveState.binding.engine
        ? liveState.binding
        : defaultBinding
    return {
      forwardedPrompt,
      baseMessages: readMessages,
      transcriptState: {
        terminal: thread.terminalAddress,
        binding,
        messages: slicedMessages,
        canonicalTurns,
        hasEarlier: false,
        totalLines: slicedMessages.length,
        ...(liveState?.model ? { model: liveState.model } : {}),
        ...(liveState?.effort ? { effort: liveState.effort } : {}),
      },
    }
  }

  const fallbackState: HerdrTranscriptState<Message> = liveState
    ? {
        ...liveState,
        binding:
          liveState.binding.engine && liveState.binding.kind !== 'unbound'
            ? liveState.binding
            : defaultBinding,
        canonicalTurns: liveState.canonicalTurns ?? [],
      }
    : {
        terminal: thread.terminalAddress,
        binding: defaultBinding,
        messages: [],
        canonicalTurns: [],
        hasEarlier: false,
        totalLines: 0,
      }

  return {
    forwardedPrompt: null,
    baseMessages: [],
    transcriptState: fallbackState,
  }
}

export function NativeTodoList({ todo }: { todo: ProjectThreadTodoSummary }) {
  return (
    <>
      {todo.items.map((item, idx) => {
        const isDone = item.status === 'completed'
        const isActive = item.status === 'in_progress'
        return (
          <div
            key={item.id ?? `${idx}:${item.text}`}
            className={cn(
              styles.taskItem,
              isActive && styles.taskItemActive,
              !isDone && !isActive && styles.taskItemPending,
            )}
          >
            <span className="mt-[2px] flex-none" aria-hidden="true">
              {isDone ? (
                <CheckCircle2 size={13} className="text-done" />
              ) : isActive ? (
                <Circle size={13} className="text-ink" />
              ) : (
                <CircleDashed size={13} className="text-subtle opacity-70" />
              )}
            </span>
            <span>
              {isActive && item.activeForm ? item.activeForm : item.text}
            </span>
          </div>
        )
      })}
    </>
  )
}

export function ThreadDrilldown({
  projectSlug,
  thread,
  terminal,
  sleeping = false,
  todoSummary,
  fullscreenOpen,
  onBack,
  onCloseOverview,
  onOpenFullscreen,
}: {
  projectSlug: string
  thread: ProjectThreadRef
  terminal?: HerdrTerminal
  sleeping?: boolean
  todoSummary: ProjectThreadTodoSummary | null
  fullscreenOpen: boolean
  onBack: () => void
  onCloseOverview: () => void
  onOpenFullscreen: () => void
}) {
  const { t } = useI18n()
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

  const fallbackTerminal = useMemo(
    () => buildFallbackThreadTerminal(thread),
    [thread],
  )
  const effectiveTerminal = terminal ?? fallbackTerminal
  const isLiveTerminal = Boolean(terminal && terminal.state === 'live')
  const terminalState = terminal?.state

  // Clear stale wake/reopen errors once the thread becomes live again (e.g. reopened from Fullscreen).
  useEffect(() => {
    if (isLiveTerminal) setActionError(null)
  }, [isLiveTerminal])

  // Auto-resume closed/sleeping/done threads once on open without re-waking after local Resolve
  // or recreating a cleaned Done worktree (cleaned Done threads open history read-only).
  const threadId = thread.id
  const threadStatus = thread.status
  const threadWorktreeCleanedAt = thread.worktreeCleanedAt
  useEffect(() => {
    const attemptKey = `${projectSlug}:${threadId}`
    if (currentKeyRef.current !== attemptKey) {
      currentKeyRef.current = attemptKey
      resolvedLocallyRef.current = false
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
    setWaking(true)
    setActionError(null)
    void wakeProjectThreadV2(projectSlug, threadId)
      .catch((cause) => {
        if (mountedRef.current && currentKeyRef.current === attemptKey) {
          setActionError(errorMessage(cause))
        }
      })
      .finally(() => {
        if (mountedRef.current && currentKeyRef.current === attemptKey) {
          setWaking(false)
        }
      })
  }, [
    projectSlug,
    threadId,
    threadStatus,
    threadWorktreeCleanedAt,
    terminalState,
    sleeping,
  ])

  const liveTranscript = useHerdrTranscript(effectiveTerminal, isLiveTerminal)

  // Hydrate messages & native todo summary via `projects.read` (covers sleeping/offline threads).
  useEffect(() => {
    void readSeq
    const bridge = getProjectsBridge()
    if (!bridge || thread.updatedAt < 0) return
    let cancelled = false
    setLoadingRead(true)
    setReadError(null)
    void bridge
      .read({ projectSlug, threadId: thread.id, limit: 80 })
      .then((view) => {
        if (cancelled) return
        setReadMessages(view.messages ?? [])
        setReadError(null)
        if (view.todo !== undefined) {
          setThreadTodoSummary(projectSlug, thread.id, view.todo)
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
  }, [projectSlug, thread.id, thread.updatedAt, readSeq])

  // Layered Escape: retreats from drilled-in Thread back to Threads list when no modal is open.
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

  const handleLoadEarlier = useCallback(async () => {
    if (!isLiveTerminal) return
    await liveTranscript.loadEarlier()
  }, [isLiveTerminal, liveTranscript])

  const handleSteer = useCallback(async () => {
    const trimmed = steerText.trim()
    if (!trimmed || sending) return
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
    steerText,
    sending,
    thread.id,
    thread.terminalAddress,
    projectSlug,
    isLiveTerminal,
    liveTranscript,
  ])

  const handlePin = async () => {
    setActionError(null)
    try {
      await togglePinProjectThreadV2(projectSlug, thread)
    } catch (cause) {
      setActionError(errorMessage(cause))
    }
  }

  const handleResolve = async () => {
    resolvedLocallyRef.current = true
    setActionError(null)
    try {
      await resolveProjectThreadV2(projectSlug, thread.id)
    } catch (cause) {
      resolvedLocallyRef.current = false
      setActionError(errorMessage(cause))
    }
  }

  const leadingForwarded = useMemo(
    () =>
      drilldownView.forwardedPrompt
        ? classifyLeadingThreadForwardedMessage(drilldownView.forwardedPrompt)
        : null,
    [drilldownView.forwardedPrompt],
  )

  const handleReopen = async () => {
    if (reopening) return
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

  const isDone = thread.status === 'done'
  const isWorktreeCleaned = isDone && Boolean(thread.worktreeCleanedAt)
  const canCleanupWorktree =
    isDone && Boolean(thread.worktreePath?.trim()) && !thread.worktreeCleanedAt
  const showReadError = Boolean(
    readError && !(liveTranscript.state?.messages.length ?? 0),
  )
  const hasLeadContent = Boolean(
    leadingForwarded || (todoSummary && todoSummary.total > 0) || showReadError,
  )
  const leadingMessageId = drilldownView.forwardedPrompt
    ? drilldownView.baseMessages[0]?.id
    : undefined
  const leadSlots = hasLeadContent ? (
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
  const emptyContent =
    showReadError || hydrating ? null : (
      <p className="m-0 py-6 text-center text-[12.5px] text-subtle">
        {t('projects.v2.thread.emptyConversation')}
      </p>
    )

  const modelLabel =
    liveTranscript.state?.model || agentDisplayName(thread.engine)

  return (
    <div
      className="flex flex-1 flex-col min-h-0"
      data-project-thread-drilldown={thread.id}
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
            data-active={thread.pinned ? 'true' : undefined}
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
                disabled={reopening || sending}
                aria-label={t('projects.v2.thread.reopen')}
                title={t('projects.v2.thread.reopen')}
                data-thread-reopen-btn={thread.id}
                onClick={() => void handleReopen()}
              >
                {reopening ? (
                  <Loader2
                    size={14}
                    className="animate-spin"
                    aria-hidden="true"
                  />
                ) : (
                  <RotateCcw size={14} aria-hidden="true" />
                )}
              </button>
            </>
          ) : (
            <button
              type="button"
              className={styles.iconBtn}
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
          leadSlots={leadSlots}
          emptyContent={emptyContent}
          livePreview={isLiveTerminal ? liveTranscript.livePreview : null}
          loading={hydrating}
          revalidating={isLiveTerminal && liveTranscript.revalidating}
          silentSyncSeq={isLiveTerminal ? liveTranscript.silentSyncSeq : 0}
          optimisticMessages={pendingOptimisticMessages}
          loadingEarlier={isLiveTerminal && liveTranscript.loadingEarlier}
          loadEarlierError={
            isLiveTerminal ? liveTranscript.loadEarlierError : null
          }
          onLoadEarlier={handleLoadEarlier}
        />
      </div>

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

      <div className={styles.threadComposerWrap}>
        {waking || reopening ? (
          <p
            className="m-0 px-1 inline-flex items-center gap-1.5 text-[11.5px] text-muted"
            role="status"
            data-thread-waking={thread.id}
          >
            <Loader2 size={11} className="animate-spin" aria-hidden="true" />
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
              className="inline-flex flex-none items-center gap-1 h-5 px-1.5 border-0 rounded-[5px] bg-fill-quiet text-ink text-[11px] font-medium cursor-default hover:bg-sidebar-hover disabled:opacity-45"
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
        <div className={styles.threadComposerBox}>
          <textarea
            rows={1}
            className={styles.threadComposerInput}
            aria-label={t('projects.v2.thread.steerPlaceholder')}
            placeholder={t('projects.v2.thread.steerPlaceholder')}
            value={steerText}
            disabled={sending || reopening}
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
            disabled={sending || reopening || steerText.trim().length === 0}
            aria-label={t('projects.v2.thread.steerSend')}
            title={t('projects.v2.thread.steerSend')}
            data-thread-steer-send={thread.id}
            onClick={() => void handleSteer()}
          >
            <CornerDownLeft size={14} aria-hidden="true" />
          </button>
        </div>
        <div className="flex items-center justify-between px-1 text-[11.5px] text-subtle">
          <span className="inline-flex items-center gap-1.5 min-w-0">
            <AgentIcon engine={thread.engine} size={12} />
            <span className="font-mono text-[11px] truncate">{modelLabel}</span>
          </span>
          <button
            type="button"
            className="inline-flex items-center gap-1 h-5 px-1.5 border-0 rounded-[5px] bg-transparent text-muted text-[11px] cursor-default hover:bg-fill-quiet hover:text-ink"
            data-thread-full-session-link={thread.id}
            onClick={onOpenFullscreen}
          >
            <Maximize2 size={11} aria-hidden="true" />
            <span>{t('projects.v2.thread.fullSession')}</span>
          </button>
        </div>
      </div>

      <ProjectThreadWorktreeCleanupDialog
        projectSlug={projectSlug}
        thread={cleanupDialogOpen ? thread : null}
        onClose={() => setCleanupDialogOpen(false)}
        onCleaned={() => setActionError(null)}
      />
    </div>
  )
}
