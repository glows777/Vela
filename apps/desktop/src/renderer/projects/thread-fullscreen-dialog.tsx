/**
 * Fullscreen Thread Dialog (`⤢`):
 * `calc(100vw - 28px) x calc(100vh - 28px)` (`max-width: 1520px`, `16px` radius,
 * frosted backdrop, `Esc` closes back to Project) featuring a restrained
 * `[ Messages | Session ]` switcher (`1A`):
 * - `Messages` (default): shared `<ProjectThreadBody />`
 * - `Session`: mounts REAL `<HerdrChatView />` directly with ZERO duplicated
 *   Diff or Terminal UI.
 */

import { X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import type { ProjectThreadRef } from '../../shared/projects.ts'
import { isBridgeTerminalAddress } from '../../shared/remote-hosts.ts'
import type { SessionArtifactItem } from '../artifacts/artifact-types.ts'
import { AgentIcon } from '../components/agent-icon.tsx'
import { ConversationChrome } from '../conversation-chrome/conversation-chrome.tsx'
import { HerdrChatView } from '../herdr/herdr-chat-view.tsx'
import { useI18n } from '../i18n.tsx'
import { useOverlayLayer } from '../ui/overlay-stack.ts'
import { useProjectDualArtifactsState } from './project-artifacts-hook.ts'
import {
  ProjectModalShell,
  useRetainedDialogPresence,
} from './project-dialog-footer.tsx'
import {
  ProjectArtifactsTriggerButton,
  type ProjectConversationViewMode,
  ProjectMessageModeSwitch,
  ProjectSubscriptionBadges,
} from './project-message-controls.tsx'
import { projectStyles as styles } from './project-styles.ts'
import {
  ProjectThreadBody,
  ThreadResolveReopenButton,
} from './project-thread-body.tsx'
import {
  resolveThreadSplitStage,
  ThreadArtifactSplitShell,
  ThreadFullscreenUnavailablePane,
  ThreadSplitSessionHeader,
} from './thread-artifact-split-modal.tsx'
import {
  shouldAutoWakeProjectThread,
  useProjectThreadController,
} from './use-project-thread-controller.ts'

export { shouldAutoWakeProjectThread }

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
  const [viewMode, setViewMode] =
    useState<ProjectConversationViewMode>(initialViewMode)
  const [localOpenedForArtifact, setLocalOpenedForArtifact] =
    useState(openedForArtifact)
  const [trackedRequestSeq, setTrackedRequestSeq] = useState(requestSeq)

  const artifacts = useProjectDualArtifactsState({
    initialOpen: Boolean(initialArtifactId || extraArtifact),
    initialArtifactId: initialArtifactId ?? extraArtifact?.id ?? null,
    initialExtra: extraArtifact,
    preserveSessionExtra: true,
  })

  const {
    open,
    present,
    activeValue: activeThread,
    contentRef,
  } = useRetainedDialogPresence(thread)
  const [retainedTerminal, setRetainedTerminal] = useState(terminal)
  if (open && terminal !== retainedTerminal) setRetainedTerminal(terminal)
  else if (!open && !present && retainedTerminal !== undefined) {
    setRetainedTerminal(undefined)
  }
  const activeTerminal = open ? terminal : retainedTerminal

  if (trackedRequestSeq !== requestSeq && thread !== null) {
    setTrackedRequestSeq(requestSeq)
    setViewMode(initialViewMode)
    setLocalOpenedForArtifact(openedForArtifact)
    artifacts.reset({
      open: Boolean(initialArtifactId || extraArtifact),
      artifactId: initialArtifactId ?? extraArtifact?.id ?? null,
      extra: extraArtifact,
    })
  }

  useOverlayLayer({
    id: 'project-thread-fullscreen-dialog',
    kind: 'dialog',
    active: open,
    blocksAppShortcuts: true,
    onDismiss: onClose,
  })

  const handleCloseSplit = useCallback(() => {
    if (localOpenedForArtifact) onClose()
    else artifacts.closePanel()
  }, [artifacts.closePanel, localOpenedForArtifact, onClose])

  const controller = useProjectThreadController({
    variant: 'fullscreen',
    projectSlug,
    isRemoteProject,
    isRemoteOffline,
    thread: activeThread,
    wakeThread: thread,
    terminal: activeTerminal,
    herdrSnapshot,
    sleeping: Boolean(
      thread && herdrSnapshot?.sleeping?.[thread.terminalAddress],
    ),
    isMac,
    active: open,
    viewMode,
    onViewModeChange: setViewMode,
    artifactScope: `project-thread:${projectSlug}:${activeThread?.id ?? 'none'}`,
    attachOpenArtifacts: open && viewMode === 'messages',
    ownsArtifactScope: open && Boolean(activeThread),
    artifactPanelOpen: open && artifacts.panelOpen && viewMode === 'messages',
    extraArtifacts: artifacts.extraArtifacts,
    onOpenMessagesArtifact: artifacts.openMessagesArtifact,
    onCloseArtifactPanel: handleCloseSplit,
    onResolvedSuccess: onClose,
  })

  useEffect(() => {
    if (open || present) return
    setViewMode('messages')
    setLocalOpenedForArtifact(false)
    artifacts.reset()
    controller.resetTransient()
  }, [open, present, artifacts.reset, controller.resetTransient])

  const splitStage = useMemo(
    () =>
      resolveThreadSplitStage({
        viewMode,
        splitOpen: artifacts.panelOpen,
        splitArtifactId: artifacts.requestedId,
        localExtraArtifact: artifacts.extraArtifact,
        messagesArtifacts: controller.messagesArtifacts,
        sessionArtifactsCtx: artifacts.sessionArtifactsCtx,
      }),
    [
      viewMode,
      artifacts.panelOpen,
      artifacts.requestedId,
      artifacts.extraArtifact,
      controller.messagesArtifacts,
      artifacts.sessionArtifactsCtx,
    ],
  )
  const { effectiveSplitOpen } = splitStage

  const handleSelectSplitArtifact = useCallback(
    (artifactId: string) =>
      artifacts.selectArtifact(
        artifactId,
        viewMode === 'session',
        controller.messagesArtifacts.selectArtifact,
      ),
    [
      artifacts.selectArtifact,
      controller.messagesArtifacts.selectArtifact,
      viewMode,
    ],
  )

  const handleChangeViewMode = useCallback(
    (next: ProjectConversationViewMode) => {
      if (
        next === 'messages' &&
        artifacts.panelOpen &&
        splitStage.activeArtifactId
      ) {
        const activeItem = splitStage.artifacts.find(
          (item) => item.id === splitStage.activeArtifactId,
        )
        if (activeItem) artifacts.setExtraArtifact(activeItem)
      }
      setViewMode(next)
    },
    [
      artifacts.panelOpen,
      artifacts.setExtraArtifact,
      splitStage.activeArtifactId,
      splitStage.artifacts,
    ],
  )

  if (!present || !activeThread) return null

  const shortcutHint = isMac ? '⌘J' : 'Ctrl+J'
  const extraTopbarControls = (
    <>
      <ProjectMessageModeSwitch
        value={viewMode}
        onChange={handleChangeViewMode}
        compact={effectiveSplitOpen}
        dataAttr={`fullscreen:${activeThread.id}`}
      />
      <span
        className="h-3.5 w-px flex-none bg-hairline mx-0.5"
        aria-hidden="true"
      />
      <ThreadResolveReopenButton
        controller={controller}
        threadId={activeThread.id}
      />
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

  const wakeErrorBar = controller.actionError ? (
    <div
      className="flex flex-none items-center justify-between gap-2 px-4 py-2 border-b border-b-need-ring bg-need-soft text-accent-ink text-[12px]"
      role="alert"
      data-fullscreen-wake-error={activeThread.id}
    >
      <span className="min-w-0 truncate">{controller.actionError}</span>
      <button
        type="button"
        className={styles.iconBtn}
        aria-label={t('common.action.dismiss')}
        onClick={() => controller.setActionError(null)}
      >
        <X size={13} aria-hidden="true" />
      </button>
    </div>
  ) : null

  return (
    <ProjectModalShell
      open={open}
      contentRef={contentRef}
      backdropClassName={styles.fullscreenBackdrop}
      stageClassName={styles.fullscreenStage}
      dialogClassName={styles.fullscreenDialog}
      backdropDataAttr="data-thread-fullscreen-backdrop"
      dialogDataAttrs={{
        'data-thread-fullscreen-dialog': activeThread.id,
        'data-fullscreen-mode': viewMode,
      }}
      ariaLabel={activeThread.title}
      onClose={onClose}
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
          <ConversationChrome
            as="div"
            containerRef={controller.containerRef}
            className="flex flex-1 flex-col min-h-0"
            topbar={
              <header className="flex flex-none items-center justify-between gap-2 h-[52px] px-4 border-b border-b-hairline bg-canvas">
                <div className="flex items-center gap-2 min-w-0">
                  <AgentIcon engine={activeThread.engine} size={15} />
                  <h2 className="m-0 text-[15px] font-semibold text-ink truncate">
                    {activeThread.title}
                  </h2>
                  {!effectiveSplitOpen ? (
                    <ProjectSubscriptionBadges
                      threadId={activeThread.id}
                      subscriptions={controller.subscriptions}
                    />
                  ) : null}
                </div>
                <div className="flex items-center gap-1 flex-none">
                  {!effectiveSplitOpen ? (
                    <ProjectArtifactsTriggerButton
                      count={controller.messagesArtifacts.discoveredCount}
                      dataAttr="fullscreen"
                      onClick={() => artifacts.openPanel(null)}
                    />
                  ) : null}
                  {extraTopbarControls}
                </div>
              </header>
            }
            banners={
              <>
                {effectiveSplitOpen && controller.subscriptions.length > 0 ? (
                  <div className="flex flex-none items-center px-3.5 py-1.5 border-b border-b-hairline bg-paper">
                    <ProjectSubscriptionBadges
                      threadId={activeThread.id}
                      subscriptions={controller.subscriptions}
                    />
                  </div>
                ) : null}
                {wakeErrorBar}
              </>
            }
            stream={
              <ProjectThreadBody
                controller={controller}
                thread={activeThread}
                compact={effectiveSplitOpen}
              />
            }
          />
        ) : activeTerminal ? (
          <div className="flex flex-1 flex-col min-h-0">
            {wakeErrorBar}
            <HerdrChatView
              terminal={activeTerminal}
              snapshot={herdrSnapshot}
              herdrAppAvailable={
                controller.isRemote ||
                isBridgeTerminalAddress(activeTerminal.address)
                  ? false
                  : herdrSnapshot?.herdrAppAvailable
              }
              isMac={isMac}
              disableDrawer={effectiveSplitOpen}
              onOpenArtifactExternal={artifacts.openSessionArtifact}
              onCloseArtifactExternal={handleCloseSplit}
              externalArtifactPanelOpen={effectiveSplitOpen}
              onSessionArtifactsChange={artifacts.setSessionArtifactsCtx}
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
            waking={controller.waking}
            reopening={controller.reopening}
            awaitingReopenTerminal={controller.awaitingReopenTerminal}
            wakeError={controller.actionError}
            isWorktreeCleaned={controller.isWorktreeCleaned}
            isRemoteOffline={isRemoteOffline}
            extraTopbarControls={extraTopbarControls}
            onReopen={() => void controller.handleReopen()}
            onClose={onClose}
          />
        )}
      </ThreadArtifactSplitShell>
    </ProjectModalShell>
  )
}
