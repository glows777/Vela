/**
 * In-place right-panel Thread drill-down (`Threads › <Title>`).
 *
 * Strictly adheres to Anti-Regression #3 (`projects-v2-design.md` §2.3A & §4):
 * - Header is strictly `Threads › <Title>` breadcrumb + `Pin` / `Resolve` / `⤢` / `×`.
 * - ZERO `engine · host · branch` or `[Chat | Diff | Terminal]` sub-bar!
 * - Pure conversation stream (`1 message forwarded from project chat ›`, native
 *   Todo card ONLY when `todoSummary !== null`, unified `Ask` card with `409`
 *   optimistic lock refresh, conversation messages) + compact `Steer this thread…`
 *   composer with `⤢ Full session` link on the right.
 */

import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleDashed,
  CornerDownLeft,
  Maximize2,
  Pin,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Message } from '../../shared/bridge.ts'
import { projectMarkdownDisplaySegments } from '../../shared/display-projection/projector.ts'
import type { CanonicalDisplaySegment } from '../../shared/display-projection/types.ts'
import type { HerdrTerminal } from '../../shared/herdr.ts'
import type {
  ProjectThreadRef,
  ProjectThreadTodoSummary,
} from '../../shared/projects.ts'
import { AgentIcon, agentDisplayName } from '../components/agent-icon.tsx'
import { MessageView } from '../components/message.tsx'
import { errorMessage } from '../errors.ts'
import {
  herdrAssistantLabel,
  useHerdrTranscript,
} from '../herdr/herdr-transcript.tsx'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { useOverlayLayer } from '../ui/overlay-stack.ts'
import { projectStyles as styles } from './project-styles.ts'
import {
  resolveProjectThreadV2,
  steerProjectThreadV2,
  togglePinProjectThreadV2,
} from './projects-actions.ts'
import { getProjectsBridge, setThreadTodoSummary } from './projects-store.ts'
import { ThreadAskCard } from './thread-ask-card.tsx'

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
  todoSummary,
  fullscreenOpen,
  onBack,
  onCloseOverview,
  onOpenFullscreen,
}: {
  projectSlug: string
  thread: ProjectThreadRef
  terminal?: HerdrTerminal
  todoSummary: ProjectThreadTodoSummary | null
  fullscreenOpen: boolean
  onBack: () => void
  onCloseOverview: () => void
  onOpenFullscreen: () => void
}) {
  const { t } = useI18n()
  const [forwardedOpen, setForwardedOpen] = useState(false)
  const [steerText, setSteerText] = useState('')
  const [sending, setSending] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [readMessages, setReadMessages] = useState<Message[]>([])
  const [readError, setReadError] = useState<string | null>(null)
  const [loadingRead, setLoadingRead] = useState(false)
  const [optimisticSteers, setOptimisticSteers] = useState<Message[]>([])
  const scrollRef = useRef<HTMLDivElement>(null)

  const liveTranscript = useHerdrTranscript(
    terminal ?? {
      address: thread.terminalAddress,
      machine: thread.machine,
      name: thread.title,
      title: thread.title,
      cwd: thread.worktreePath ?? thread.cwd ?? '',
      argv: [thread.engine],
      state: 'finished',
      created_ms: thread.createdAt,
      finished_ms: null,
      pid: null,
      cols: 80,
      rows: 24,
      keep: false,
      reason: null,
      exit_code: null,
      signal: null,
      turn: 0,
      reported: false,
      status: null,
      status_ms: null,
      parent: null,
      labels: {},
      records: {},
      foreground: null,
      first_message: null,
      template: null,
      identity: '',
      engine: thread.engine,
    },
    Boolean(terminal && terminal.state === 'live'),
  )

  // Hydrate messages & native todo summary via `projects.read` (covers sleeping/offline threads).
  useEffect(() => {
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
  }, [projectSlug, thread.id, thread.updatedAt])

  // Layered Escape: retreats from drilled-in Thread back to Threads list when no modal is open.
  useOverlayLayer({
    id: `project-thread-drilldown-${projectSlug}-${thread.id}`,
    kind: 'inline-edit',
    active: !fullscreenOpen,
    blocksAppShortcuts: false,
    onDismiss: onBack,
  })

  const liveTurns = liveTranscript.state?.canonicalTurns
  const rawMessages = useMemo<Message[]>(() => {
    const base =
      liveTranscript.state && liveTranscript.state.messages.length > 0
        ? liveTranscript.state.messages
        : readMessages
    if (optimisticSteers.length === 0) return base
    const baseTexts = new Set(base.map((m) => m.text.trim()))
    const pending = optimisticSteers.filter(
      (m) => !baseTexts.has(m.text.trim()),
    )
    return pending.length > 0 ? [...base, ...pending] : base
  }, [liveTranscript.state, readMessages, optimisticSteers])

  const forwardedPrompt = useMemo(() => {
    const firstUser = rawMessages.find((m) => m.role === 'user')
    return firstUser?.text?.trim() || null
  }, [rawMessages])

  const streamMessages = useMemo(() => {
    if (!forwardedPrompt) return rawMessages
    const firstIdx = rawMessages.findIndex((m) => m.role === 'user')
    if (firstIdx !== 0) return rawMessages
    return rawMessages.slice(1)
  }, [rawMessages, forwardedPrompt])

  const segmentsByMessageId = useMemo(() => {
    const map = new Map<string, readonly CanonicalDisplaySegment[]>()
    for (const turn of liveTurns ?? []) {
      if (turn.displaySegments) map.set(turn.id, turn.displaySegments)
    }
    for (const msg of streamMessages) {
      if (msg.role !== 'assistant' || map.has(msg.id) || !msg.text) continue
      const projected = projectMarkdownDisplaySegments(msg.text, {
        baseId: `thread:${thread.id}:${msg.id}`,
        streaming: false,
      })
      if (projected.displaySegments.length > 0) {
        map.set(msg.id, projected.displaySegments)
      }
    }
    return map
  }, [liveTurns, streamMessages, thread.id])

  const handleSteer = useCallback(async () => {
    const trimmed = steerText.trim()
    if (!trimmed || sending) return
    setSending(true)
    setActionError(null)
    const optimisticMsg: Message = {
      id: `pending-steer:${Date.now()}`,
      sessionId: thread.terminalAddress,
      role: 'user',
      text: trimmed,
      createdAt: new Date().toISOString(),
    }
    setOptimisticSteers((prev) => [...prev, optimisticMsg])
    setSteerText('')
    try {
      await steerProjectThreadV2(projectSlug, thread.id, trimmed)
      void liveTranscript.refresh()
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
    setActionError(null)
    try {
      await resolveProjectThreadV2(projectSlug, thread.id)
    } catch (cause) {
      setActionError(errorMessage(cause))
    }
  }

  const modelLabel =
    liveTranscript.state?.model || agentDisplayName(thread.engine)
  const assistantLabel = herdrAssistantLabel(thread.engine)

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
          <button
            type="button"
            className={styles.iconBtn}
            disabled={thread.status === 'done'}
            aria-label={t('projects.v2.thread.resolve')}
            title={t('projects.v2.thread.resolve')}
            data-thread-resolve-btn={thread.id}
            onClick={() => void handleResolve()}
          >
            <CheckCircle2 size={14} aria-hidden="true" />
          </button>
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
        ref={scrollRef}
        className="flex-1 min-h-0 overflow-y-auto px-4 py-3.5 flex flex-col gap-3"
        data-thread-drilldown-stream="true"
      >
        {forwardedPrompt ? (
          <div>
            <button
              type="button"
              className={styles.forwardedLink}
              aria-expanded={forwardedOpen}
              onClick={() => setForwardedOpen((prev) => !prev)}
            >
              <span>{t('projects.v2.thread.forwardedPrompt')}</span>
              {forwardedOpen ? (
                <ChevronDown size={13} aria-hidden="true" />
              ) : (
                <ChevronRight size={13} aria-hidden="true" />
              )}
            </button>
            {forwardedOpen ? (
              <div className={styles.forwardedBox}>{forwardedPrompt}</div>
            ) : null}
          </div>
        ) : null}

        {todoSummary && todoSummary.total > 0 ? (
          <div
            className={styles.inlineTasksCard}
            data-thread-native-todo={thread.id}
          >
            <NativeTodoList todo={todoSummary} />
          </div>
        ) : null}

        <ThreadAskCard
          projectSlug={projectSlug}
          thread={thread}
          terminal={terminal}
          onOpenFullSession={onOpenFullscreen}
          onResolved={() => void liveTranscript.refresh()}
        />

        {readError && !(liveTranscript.state?.messages.length ?? 0) ? (
          <div
            className="px-3 py-2 rounded-[10px] border border-need-ring bg-need-soft text-accent-ink text-[12px]"
            role="alert"
            data-thread-read-error={thread.id}
          >
            {readError}
          </div>
        ) : streamMessages.length === 0 && !loadingRead ? (
          <p className="m-0 py-6 text-center text-[12.5px] text-subtle">
            {t('projects.v2.thread.emptyConversation')}
          </p>
        ) : (
          <div className="flex flex-col gap-4">
            {streamMessages.map((msg) => (
              <MessageView
                key={msg.id}
                message={msg}
                assistantLabel={assistantLabel}
                displaySegments={segmentsByMessageId.get(msg.id)}
                hideActions
              />
            ))}
          </div>
        )}
      </div>

      <div className={styles.threadComposerWrap}>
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
            disabled={sending}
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
            disabled={sending || steerText.trim().length === 0}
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
    </div>
  )
}
