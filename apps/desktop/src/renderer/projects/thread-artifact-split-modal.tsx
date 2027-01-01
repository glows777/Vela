/**
 * Unified Thread Artifact Split layout shell (`Left: <ArtifactsPanel /> main
 * stage | Right: This Thread`) hosted inside `ThreadFullscreenDialog` so
 * Thread Fullscreen and Thread Artifact Preview NEVER stack two modals.
 */

import { RotateCcw } from 'lucide-react'
import { type ReactNode, useRef } from 'react'
import type { ProjectThreadRef } from '../../shared/projects.ts'
import type {
  ArtifactFeedbackOutcome,
  SessionArtifactsContextValue,
} from '../artifacts/artifact-context.tsx'
import type { SessionArtifactItem } from '../artifacts/artifact-types.ts'
import { ArtifactsPanel } from '../artifacts/artifacts-panel.tsx'
import { AgentIcon } from '../components/agent-icon.tsx'
import { useResizableRightDrawer } from '../components/resizable-right-drawer.tsx'
import { HerdrViewModeSwitch } from '../conversation-chrome/conversation-chrome.tsx'
import type { HerdrViewMode } from '../conversation-chrome/helpers.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { StatusMark } from '../ui/status-mark.tsx'
import { resolveDualModeArtifactsStage } from './project-artifacts-hook.ts'
import { createBoundedWidthStorage } from './project-dialog-footer.tsx'
import type { ProjectConversationViewMode } from './project-message-controls.tsx'

const THREAD_SPLIT_DEFAULT_WIDTH = 420
const THREAD_SPLIT_MIN_WIDTH = 340
const THREAD_SPLIT_WIDTH = createBoundedWidthStorage({
  storageKey: 'vela.projects.threadSplitWidth',
  defaultWidth: THREAD_SPLIT_DEFAULT_WIDTH,
  minWidth: THREAD_SPLIT_MIN_WIDTH,
  maxWidth: 580,
  siblingMinWidth: 400,
})

export const clampThreadSplitWidth = THREAD_SPLIT_WIDTH.clamp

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
    loadWidth: () => THREAD_SPLIT_WIDTH.load(),
    saveWidth: (width) => THREAD_SPLIT_WIDTH.save(width),
    resolveWidth: (saved, cw) =>
      clampThreadSplitWidth(saved ?? THREAD_SPLIT_DEFAULT_WIDTH, cw),
    maxWidth: (cw) => THREAD_SPLIT_WIDTH.maxForContainer(cw),
    minWidth: (max) => Math.min(THREAD_SPLIT_MIN_WIDTH, max),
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
  const stage = resolveDualModeArtifactsStage({
    mode: opts.viewMode,
    panelOpen: opts.splitOpen,
    requestedArtifactId: opts.splitArtifactId,
    extraArtifact: opts.localExtraArtifact,
    messagesArtifacts: opts.messagesArtifacts,
    sessionArtifactsCtx: opts.sessionArtifactsCtx,
    includeRequestedFromMessages: true,
  })
  return {
    artifacts: stage.artifacts,
    activeArtifactId: stage.activeArtifactId,
    effectiveSplitOpen: stage.effectiveOpen,
    scope: stage.scope,
    onSendFeedback: stage.onSendFeedback,
  }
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
