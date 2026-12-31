/**
 * Unified Thread Artifact Split layout shell (`Left: <ArtifactsPanel /> main
 * stage | Right: This Thread`) hosted inside `ThreadFullscreenDialog` so
 * Thread Fullscreen and Thread Artifact Preview NEVER stack two modals.
 *
 * Keeps the right Thread slot in a stable sibling position so expanding or
 * collapsing the left `<ArtifactsPanel />` preserves Thread scroll position,
 * composer drafts, and live `<HerdrChatView />` / `@xterm/xterm` state.
 */

import { AppWindow, RotateCcw } from 'lucide-react'
import { type ReactNode, useRef } from 'react'
import type { HerdrTerminal } from '../../shared/herdr.ts'
import type { ProjectThreadRef } from '../../shared/projects.ts'
import type {
  ArtifactFeedbackOutcome,
  SessionArtifactsContextValue,
} from '../artifacts/artifact-context.tsx'
import type { SessionArtifactItem } from '../artifacts/artifact-types.ts'
import { ArtifactsPanel } from '../artifacts/artifacts-panel.tsx'
import { AgentIcon } from '../components/agent-icon.tsx'
import { useResizableRightDrawer } from '../components/resizable-right-drawer.tsx'
import { errorMessage } from '../errors.ts'
import { HerdrViewModeSwitch } from '../herdr/herdr-topbar.tsx'
import type { HerdrViewMode } from '../herdr/view-helpers.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { StatusMark } from '../ui/status-mark.tsx'
import {
  mergeProjectArtifactsWithExtras,
  resolveProjectActiveArtifactId,
} from './project-artifacts-hook.ts'
import type { ProjectConversationViewMode } from './project-message-controls.tsx'
import { projectStyles as styles } from './project-styles.ts'
import { wakeProjectThread } from './projects-actions.ts'

/**
 * Determines whether opening a Project thread (in-place drill-down or Fullscreen `⤢`)
 * should automatically invoke `wakeThread`. Cleaned `done` threads open history read-only
 * until explicitly reopened or steered; intact closed/sleeping threads auto-resume.
 */
export function shouldAutoWakeProjectThread({
  thread,
  terminal,
  sleeping,
}: {
  thread: Pick<ProjectThreadRef, 'id' | 'status' | 'worktreeCleanedAt'> | null
  terminal?: Pick<HerdrTerminal, 'state'>
  sleeping?: boolean
}): boolean {
  if (!thread) return false
  if (thread.status === 'done' && thread.worktreeCleanedAt) {
    return false
  }
  if (sleeping) return true
  if (!terminal) return true
  return terminal.state !== 'live'
}

export function runThreadAutoWake(opts: {
  projectSlug: string
  threadId: string
  attemptKey: string
  isCurrent: () => boolean
  setWaking: (waking: boolean) => void
  setError: (error: string | null) => void
}): void {
  opts.setWaking(true)
  opts.setError(null)
  void wakeProjectThread(opts.projectSlug, opts.threadId)
    .catch((cause) => {
      if (opts.isCurrent()) opts.setError(errorMessage(cause))
    })
    .finally(() => {
      if (opts.isCurrent()) opts.setWaking(false)
    })
}

const THREAD_SPLIT_DEFAULT_WIDTH = 420
const THREAD_SPLIT_MIN_WIDTH = 340
const THREAD_SPLIT_MAX_WIDTH = 580
const THREAD_SPLIT_LEFT_MIN_WIDTH = 400
const THREAD_SPLIT_WIDTH_STORAGE_KEY = 'vela.projects.threadSplitWidth'
const STRICT_INT_RE = /^\d+$/

function maxThreadSplitWidth(containerWidth?: number): number {
  if (
    typeof containerWidth !== 'number' ||
    !Number.isFinite(containerWidth) ||
    containerWidth <= 0
  ) {
    return THREAD_SPLIT_MAX_WIDTH
  }
  const available = Math.round(containerWidth - THREAD_SPLIT_LEFT_MIN_WIDTH)
  const bounded = Math.min(THREAD_SPLIT_MAX_WIDTH, available)
  return bounded > 0 ? bounded : THREAD_SPLIT_MIN_WIDTH
}

export function clampThreadSplitWidth(
  width: number,
  containerWidth?: number,
): number {
  const finite = Number.isFinite(width)
    ? Math.round(width)
    : THREAD_SPLIT_DEFAULT_WIDTH
  const max = maxThreadSplitWidth(containerWidth)
  const min = Math.min(THREAD_SPLIT_MIN_WIDTH, max)
  return Math.max(min, Math.min(finite, max))
}

function loadThreadSplitWidth(): number | null {
  if (typeof localStorage === 'undefined') return null
  try {
    const raw = localStorage.getItem(THREAD_SPLIT_WIDTH_STORAGE_KEY)
    if (!raw) return null
    const trimmed = raw.trim()
    if (!STRICT_INT_RE.test(trimmed)) {
      localStorage.removeItem(THREAD_SPLIT_WIDTH_STORAGE_KEY)
      return null
    }
    const parsed = Number.parseInt(trimmed, 10)
    if (
      !Number.isFinite(parsed) ||
      parsed < THREAD_SPLIT_MIN_WIDTH ||
      parsed > THREAD_SPLIT_MAX_WIDTH
    ) {
      localStorage.removeItem(THREAD_SPLIT_WIDTH_STORAGE_KEY)
      return null
    }
    return parsed
  } catch {
    return null
  }
}

function saveThreadSplitWidth(width: number | null): void {
  if (typeof localStorage === 'undefined') return
  try {
    if (width === null) {
      localStorage.removeItem(THREAD_SPLIT_WIDTH_STORAGE_KEY)
    } else if (Number.isFinite(width)) {
      localStorage.setItem(
        THREAD_SPLIT_WIDTH_STORAGE_KEY,
        String(
          Math.max(
            THREAD_SPLIT_MIN_WIDTH,
            Math.min(THREAD_SPLIT_MAX_WIDTH, Math.round(width)),
          ),
        ),
      )
    }
  } catch {
    // Best-effort UI preference persistence.
  }
}

export function ThreadArtifactSplitShell({
  splitOpen,
  scope,
  artifacts,
  activeArtifactId,
  onSelectArtifact,
  onSendFeedback,
  onCloseSplit,
  children,
}: {
  splitOpen: boolean
  scope: string
  artifacts: readonly SessionArtifactItem[]
  activeArtifactId: string | null
  onSelectArtifact: (artifactId: string) => void
  onSendFeedback?: (
    text: string,
    mode?: 'send' | 'draft',
  ) => Promise<ArtifactFeedbackOutcome> | ArtifactFeedbackOutcome
  onCloseSplit: () => void
  children: ReactNode
}) {
  const { t } = useI18n()
  const containerRef = useRef<HTMLDivElement>(null)
  const drawerResize = useResizableRightDrawer({
    containerRef,
    active: splitOpen,
    keyStep: 20,
    saveOnlyOnMove: true,
    loadWidth: () => ({ width: loadThreadSplitWidth(), error: null }),
    saveWidth: (width) => {
      saveThreadSplitWidth(width)
      return null
    },
    resolveWidth: (saved, containerWidth) =>
      clampThreadSplitWidth(
        saved ?? THREAD_SPLIT_DEFAULT_WIDTH,
        containerWidth,
      ),
    maxWidth: (containerWidth) => maxThreadSplitWidth(containerWidth),
    minWidth: (maxWidth) => Math.min(THREAD_SPLIT_MIN_WIDTH, maxWidth),
  })

  return (
    <div
      ref={containerRef}
      className="flex flex-1 min-w-0 min-h-0 overflow-hidden"
      data-thread-artifact-split={splitOpen ? 'true' : 'false'}
      data-thread-split-dragging={drawerResize.dragging ? 'true' : undefined}
    >
      {splitOpen ? (
        <section
          className={cn(
            'flex flex-1 flex-col min-w-[400px] min-h-0 overflow-hidden border-r border-r-hairline bg-paper',
            drawerResize.dragging && 'pointer-events-none select-none',
          )}
          data-thread-split-left="true"
          aria-label={t('projects.artifacts.threadSplitStageAria')}
        >
          <ArtifactsPanel
            scope={scope}
            artifacts={artifacts}
            activeArtifactId={activeArtifactId}
            onSelectArtifact={onSelectArtifact}
            onSendFeedback={onSendFeedback}
            onClose={onCloseSplit}
          />
        </section>
      ) : null}

      <div
        className={cn(
          'relative flex flex-col min-h-0 bg-canvas',
          splitOpen ? 'flex-none min-w-[340px]' : 'flex-1 min-w-0',
        )}
        style={splitOpen ? { width: drawerResize.width } : undefined}
        data-thread-split-right="true"
      >
        {splitOpen && !drawerResize.resizerHidden ? (
          <hr
            {...drawerResize.resizerProps}
            aria-label={t('projects.artifacts.splitResizerLabel')}
            data-thread-split-resizer="true"
            className={cn(
              'vela-panel-resizer app-no-drag',
              drawerResize.dragging && 'vela-panel-resizer-dragging',
            )}
          />
        ) : null}
        {children}
      </div>
    </div>
  )
}

/** Resolves unified Left `<ArtifactsPanel />` props across Thread `Messages` & `Session` modes. */
export function resolveThreadSplitStage(opts: {
  viewMode: ProjectConversationViewMode
  splitOpen: boolean
  splitArtifactId: string | null
  localExtraArtifact: SessionArtifactItem | null
  messagesArtifacts: {
    artifacts: readonly SessionArtifactItem[]
    activeArtifactId: string | null
    contextValue: SessionArtifactsContextValue
  }
  sessionArtifactsCtx: SessionArtifactsContextValue | null
}) {
  const {
    viewMode,
    splitOpen,
    splitArtifactId,
    localExtraArtifact,
    messagesArtifacts,
    sessionArtifactsCtx,
  } = opts
  const artifacts = (() => {
    if (viewMode !== 'session' || !sessionArtifactsCtx) {
      return messagesArtifacts.artifacts
    }
    const extras: SessionArtifactItem[] = []
    if (localExtraArtifact) extras.push(localExtraArtifact)
    if (splitArtifactId) {
      const fromMessages = messagesArtifacts.artifacts.find(
        (item) => item.id === splitArtifactId,
      )
      if (fromMessages) extras.push(fromMessages)
    }
    return mergeProjectArtifactsWithExtras(
      sessionArtifactsCtx.artifacts,
      extras,
    )
  })()

  const activeArtifactId = resolveProjectActiveArtifactId(
    artifacts,
    splitArtifactId,
    localExtraArtifact,
    viewMode === 'session'
      ? sessionArtifactsCtx?.activeArtifactId
      : messagesArtifacts.activeArtifactId,
  )
  const effectiveSplitOpen = splitOpen && artifacts.length > 0
  const activeInSessionList = Boolean(
    viewMode === 'session' &&
      sessionArtifactsCtx &&
      activeArtifactId &&
      sessionArtifactsCtx.artifacts.some(
        (item) => item.id === activeArtifactId,
      ),
  )
  const scope =
    activeInSessionList && sessionArtifactsCtx
      ? sessionArtifactsCtx.scope
      : messagesArtifacts.contextValue.scope
  const onSendFeedback =
    viewMode === 'session' && sessionArtifactsCtx
      ? sessionArtifactsCtx.sendFeedbackToChat
      : messagesArtifacts.contextValue.sendFeedbackToChat

  return {
    artifacts,
    activeArtifactId,
    effectiveSplitOpen,
    scope,
    onSendFeedback,
  }
}

export function ThreadFullscreenArtifactsButton({
  count,
  onOpen,
}: {
  count: number
  onOpen: () => void
}) {
  const { t } = useI18n()
  if (count <= 0) return null
  return (
    <button
      type="button"
      className={styles.overviewToggle}
      aria-label={t('projects.topbar.artifactsCountAria', { count })}
      title={t('projects.topbar.artifactsCountAria', { count })}
      data-fullscreen-artifacts-btn="true"
      data-artifact-count={count}
      onClick={onOpen}
    >
      <AppWindow size={14} aria-hidden="true" />
      <span>{t('projects.topbar.artifacts')}</span>
      <span
        className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-fill-quiet font-mono text-[11px] font-medium leading-none text-muted tabular-nums"
        aria-hidden="true"
      >
        {count}
      </span>
    </button>
  )
}

export function ThreadSplitSessionHeader({
  thread,
  herdrMode,
  onChangeHerdrMode,
  showModeSwitch,
  shortcutHint,
  extraControls,
}: {
  thread: Pick<ProjectThreadRef, 'engine' | 'title'>
  herdrMode: HerdrViewMode
  onChangeHerdrMode: (mode: HerdrViewMode) => void
  showModeSwitch: boolean
  shortcutHint: string
  extraControls: ReactNode
}) {
  return (
    <header className="flex flex-none items-center justify-between gap-2 h-[52px] px-3.5 border-b border-b-hairline bg-canvas">
      <div className="flex items-center gap-2 min-w-0">
        <AgentIcon engine={thread.engine} size={15} />
        <h2 className="m-0 text-[14px] font-semibold text-ink truncate">
          {thread.title}
        </h2>
      </div>
      <div className="flex items-center gap-1 flex-none">
        {showModeSwitch ? (
          <HerdrViewModeSwitch
            viewMode={herdrMode}
            onChangeViewMode={onChangeHerdrMode}
            shortcutHint={shortcutHint}
            className="[&_label]:h-[22px] [&_label]:px-[7px]"
          />
        ) : null}
        {extraControls}
      </div>
    </header>
  )
}

export function ThreadFullscreenUnavailablePane({
  thread,
  waking,
  reopening,
  awaitingReopenTerminal,
  wakeError,
  isWorktreeCleaned,
  isRemoteOffline,
  extraTopbarControls,
  onReopen,
  onClose,
}: {
  thread: Pick<ProjectThreadRef, 'id' | 'title'>
  waking: boolean
  reopening: boolean
  awaitingReopenTerminal: boolean
  wakeError: string | null
  isWorktreeCleaned: boolean
  isRemoteOffline: boolean
  extraTopbarControls: ReactNode
  onReopen: () => void
  onClose: () => void
}) {
  const { t } = useI18n()
  return (
    <div className="flex flex-1 flex-col min-h-0">
      <header className="flex flex-none items-center justify-between h-[52px] px-4 border-b border-b-hairline bg-canvas">
        <h2 className="m-0 text-[15px] font-semibold text-ink truncate">
          {thread.title}
        </h2>
        <div className="flex items-center gap-1 flex-none">
          {extraTopbarControls}
        </div>
      </header>
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-muted text-[13px]">
        {waking || reopening || awaitingReopenTerminal ? (
          <>
            <StatusMark state="loading" size={16} />
            <span>
              {reopening || awaitingReopenTerminal
                ? t('projects.thread.reopening')
                : t('projects.fullscreen.waking')}
            </span>
          </>
        ) : wakeError ? (
          <>
            <p
              className="m-0 text-accent-ink"
              role="alert"
              data-fullscreen-wake-error={thread.id}
            >
              {wakeError}
            </p>
            <Button variant="secondary" size="sm" onClick={onClose}>
              {t('common.dialog.close')}
            </Button>
          </>
        ) : isWorktreeCleaned ? (
          <div
            className="flex flex-col items-center gap-3 max-w-[380px]"
            data-fullscreen-worktree-cleaned={thread.id}
          >
            <p className="m-0 leading-[1.5]">
              {t('projects.fullscreen.worktreeCleanedDesc')}
            </p>
            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={isRemoteOffline || reopening}
              data-fullscreen-reopen-cta={thread.id}
              onClick={onReopen}
            >
              <RotateCcw size={13} aria-hidden="true" />
              <span>{t('projects.thread.reopen')}</span>
            </Button>
          </div>
        ) : (
          <p className="m-0">{t('projects.fullscreen.unavailable')}</p>
        )}
      </div>
    </div>
  )
}
