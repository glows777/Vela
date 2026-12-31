/**
 * Extracted transcript projection & native Todo list helpers for
 * `thread-drilldown.tsx` so `thread-drilldown.tsx` stays well under 800 lines
 * while preserving all existing exports and tests.
 */

import {
  CheckCircle2,
  Circle,
  CircleDashed,
  Maximize2,
  Pin,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react'
import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrTranscriptBinding,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import { projectCanonicalTurns } from '../../shared/herdr-projectors/turn-merge.ts'
import type {
  ProjectEngineId,
  ProjectThreadRef,
  ProjectThreadTodoSummary,
} from '../../shared/projects.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { StatusMark } from '../ui/status-mark.tsx'
import { projectStyles as styles } from './project-styles.ts'

type DrilldownTranscriptView = {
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

export function ThreadDrilldownHeader({
  thread,
  isDone,
  canCleanupWorktree,
  isRemoteOffline,
  reopening,
  sending,
  onBack,
  onPin,
  onOpenCleanup,
  onReopen,
  onResolve,
  onOpenFullscreen,
  onCloseOverview,
}: {
  thread: ProjectThreadRef
  isDone: boolean
  canCleanupWorktree: boolean
  isRemoteOffline: boolean
  reopening: boolean
  sending: boolean
  onBack: () => void
  onPin: () => void
  onOpenCleanup: () => void
  onReopen: () => void
  onResolve: () => void
  onOpenFullscreen: () => void
  onCloseOverview: () => void
}) {
  const { t } = useI18n()
  return (
    <header className={styles.rightHead}>
      <div className={styles.breadcrumb}>
        <button
          type="button"
          className={styles.crumbBack}
          data-thread-drilldown-back="true"
          onClick={onBack}
        >
          {t('projects.overview.tabThreads')}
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
              ? t('projects.thread.unpin')
              : t('projects.thread.pin')
          }
          title={
            thread.pinned
              ? t('projects.thread.unpin')
              : t('projects.thread.pin')
          }
          onClick={onPin}
        >
          <Pin size={14} aria-hidden="true" />
        </button>
        {isDone ? (
          <>
            {canCleanupWorktree ? (
              <button
                type="button"
                className={styles.iconBtn}
                aria-label={t('projects.thread.cleanupWorktree')}
                title={t('projects.thread.cleanupWorktree')}
                data-thread-cleanup-worktree-btn={thread.id}
                onClick={onOpenCleanup}
              >
                <Trash2 size={14} aria-hidden="true" />
              </button>
            ) : null}
            <button
              type="button"
              className={styles.iconBtn}
              disabled={isRemoteOffline || reopening || sending}
              aria-label={t('projects.thread.reopen')}
              title={t('projects.thread.reopen')}
              data-thread-reopen-btn={thread.id}
              onClick={onReopen}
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
            aria-label={t('projects.thread.resolve')}
            title={t('projects.thread.resolve')}
            data-thread-resolve-btn={thread.id}
            onClick={onResolve}
          >
            <CheckCircle2 size={14} aria-hidden="true" />
          </button>
        )}
        <button
          type="button"
          className={styles.iconBtn}
          aria-label={t('projects.thread.openFullscreenAria')}
          title={t('projects.thread.openFullscreenAria')}
          data-thread-fullscreen-btn={thread.id}
          onClick={onOpenFullscreen}
        >
          <Maximize2 size={14} aria-hidden="true" />
        </button>
        <button
          type="button"
          className={styles.iconBtn}
          aria-label={t('projects.overview.closeAria')}
          title={t('projects.overview.closeAria')}
          onClick={onCloseOverview}
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>
    </header>
  )
}

export function ThreadDrilldownStatusBanner({
  threadId,
  waking,
  reopening,
  isWorktreeCleaned,
  sending,
  error,
  onReopen,
}: {
  threadId: string
  waking: boolean
  reopening: boolean
  isWorktreeCleaned: boolean
  sending: boolean
  error: string | null
  onReopen: () => void
}) {
  const { t } = useI18n()
  return (
    <>
      {waking || reopening ? (
        <p
          className="m-0 px-1 inline-flex items-center gap-1.5 text-[11.5px] text-muted"
          role="status"
          data-thread-waking={threadId}
        >
          <StatusMark state="loading" size={11} />
          <span>
            {reopening
              ? t('projects.thread.reopening')
              : t('projects.thread.waking')}
          </span>
        </p>
      ) : isWorktreeCleaned ? (
        <div
          className="flex items-center justify-between gap-2 px-1 text-[11.5px] text-muted"
          data-thread-worktree-cleaned-hint={threadId}
        >
          <span className="truncate">
            {t('projects.thread.worktreeCleanedHint')}
          </span>
          <button
            type="button"
            className="vela-tactile inline-flex flex-none items-center gap-1 h-5 px-1.5 border-0 rounded-[5px] bg-fill-quiet text-ink text-[11px] font-medium cursor-default hover:bg-sidebar-hover disabled:opacity-45"
            disabled={reopening || sending}
            data-thread-reopen-inline={threadId}
            onClick={onReopen}
          >
            <RotateCcw size={10.5} aria-hidden="true" />
            <span>{t('projects.thread.reopen')}</span>
          </button>
        </div>
      ) : null}
      {error ? (
        <p className="m-0 px-1 text-[11.5px] text-accent-ink" role="alert">
          {error}
        </p>
      ) : null}
    </>
  )
}
