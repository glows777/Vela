/**
 * In-place right-panel Thread drill-down (`Threads › <Title>`).
 * Thin drawer shell over `useProjectThreadController` and `<ProjectThreadBody />`.
 */

import { Maximize2, Pin, Trash2, X } from 'lucide-react'
import { useCallback, useRef, useState } from 'react'
import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import type {
  ProjectThreadRef,
  ProjectThreadTodoSummary,
} from '../../shared/projects.ts'
import type { SessionArtifactItem } from '../artifacts/artifact-types.ts'
import { useI18n } from '../i18n.tsx'
import { useOverlayLayer } from '../ui/overlay-stack.ts'
import {
  type ProjectConversationViewMode,
  ProjectMessageModeSwitch,
  ProjectSubscriptionBadges,
} from './project-message-controls.tsx'
import { projectStyles as styles } from './project-styles.ts'
import {
  buildDrilldownTranscriptView,
  NativeTodoList,
  ProjectThreadBody,
  ThreadResolveReopenButton,
} from './project-thread-body.tsx'
import { ProjectThreadWorktreeCleanupDialog } from './project-worktree-cleanup-dialog.tsx'
import { useProjectThreadController } from './use-project-thread-controller.ts'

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
  onOpenArtifact,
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
  onOpenArtifact?: (opts: {
    artifactId: string
    viewMode: ProjectConversationViewMode
    item?: SessionArtifactItem
  }) => void
}) {
  const { t } = useI18n()
  const [viewMode, setViewMode] =
    useState<ProjectConversationViewMode>(initialViewMode)
  const [trackedThreadId, setTrackedThreadId] = useState(thread.id)
  const [cleanupDialogOpen, setCleanupDialogOpen] = useState(false)
  if (trackedThreadId !== thread.id) {
    setTrackedThreadId(thread.id)
    setViewMode(initialViewMode)
  }

  const noopClose = useCallback(() => {}, [])
  const artifactsRef = useRef<readonly SessionArtifactItem[]>([])
  const handleOpenMessagesArtifact = useCallback(
    (artifactId: string) => {
      const id = artifactId || artifactsRef.current.at(-1)?.id || ''
      onOpenArtifact?.({
        artifactId: id,
        viewMode: 'messages',
        item: id ? artifactsRef.current.find((a) => a.id === id) : undefined,
      })
    },
    [onOpenArtifact],
  )
  const handleOpenSessionArtifact = useCallback(
    (artifactId: string, item?: SessionArtifactItem) => {
      onOpenArtifact?.({ artifactId, viewMode: 'session', item })
    },
    [onOpenArtifact],
  )

  const controller = useProjectThreadController({
    variant: 'drawer',
    projectSlug,
    isRemoteProject,
    isRemoteOffline,
    thread,
    terminal,
    herdrSnapshot,
    sleeping,
    viewMode,
    onViewModeChange: setViewMode,
    artifactScope: `project-thread-drilldown:${projectSlug}:${thread.id}`,
    attachOpenArtifacts: !fullscreenOpen && viewMode === 'messages',
    onOpenMessagesArtifact: handleOpenMessagesArtifact,
    onCloseArtifactPanel: noopClose,
  })
  artifactsRef.current = controller.messagesArtifacts.artifacts

  useOverlayLayer({
    id: `project-thread-drilldown-${projectSlug}-${thread.id}`,
    kind: 'inline-edit',
    active: !fullscreenOpen,
    blocksAppShortcuts: false,
    onDismiss: onBack,
  })

  const pinLabel = thread.pinned
    ? t('projects.thread.unpin')
    : t('projects.thread.pin')

  return (
    <div
      ref={controller.containerRef}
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
            aria-label={pinLabel}
            title={pinLabel}
            onClick={() => void controller.handlePin()}
          >
            <Pin size={14} aria-hidden="true" />
          </button>
          {controller.canCleanupWorktree ? (
            <button
              type="button"
              className={styles.iconBtn}
              aria-label={t('projects.thread.cleanupWorktree')}
              title={t('projects.thread.cleanupWorktree')}
              data-thread-cleanup-worktree-btn={thread.id}
              onClick={() => setCleanupDialogOpen(true)}
            >
              <Trash2 size={14} aria-hidden="true" />
            </button>
          ) : null}
          <ThreadResolveReopenButton
            controller={controller}
            threadId={thread.id}
          />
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

      <div className={styles.drilldownModeBar}>
        <ProjectMessageModeSwitch
          value={viewMode}
          onChange={setViewMode}
          compact
          dataAttr={`thread:${thread.id}`}
        />
        <ProjectSubscriptionBadges
          threadId={thread.id}
          subscriptions={controller.subscriptions}
        />
      </div>

      <ProjectThreadBody
        controller={controller}
        thread={thread}
        todoSummary={todoSummary}
        fullscreenOpen={fullscreenOpen}
        onOpenFullscreen={onOpenFullscreen}
        onOpenSessionArtifact={handleOpenSessionArtifact}
      />

      <ProjectThreadWorktreeCleanupDialog
        projectSlug={projectSlug}
        thread={cleanupDialogOpen ? thread : null}
        onClose={() => setCleanupDialogOpen(false)}
        onCleaned={() => controller.setActionError(null)}
      />
    </div>
  )
}
