/**
 * Centered Vela Paper Artifact Modal for Project Main (`Messages`, `Session`,
 * and Main-scoped `Overview › Library` deliverables).
 */

import type { ArtifactFeedbackOutcome } from '../artifacts/artifact-context.tsx'
import type { SessionArtifactItem } from '../artifacts/artifact-types.ts'
import { ArtifactsPanel } from '../artifacts/artifacts-panel.tsx'
import { useI18n } from '../i18n.tsx'
import { useOverlayLayer } from '../ui/overlay-stack.ts'
import {
  ProjectModalShell,
  useRetainedDialogPresence,
} from './project-dialog-footer.tsx'

export type ProjectArtifactModalPayload = {
  projectKey: string
  scope: string
  artifacts: readonly SessionArtifactItem[]
  activeArtifactId: string | null
  onSendFeedback?: (
    text: string,
    mode?: 'send' | 'draft',
  ) => Promise<ArtifactFeedbackOutcome> | ArtifactFeedbackOutcome
}

export function ProjectArtifactModal({
  payload,
  onSelectArtifact,
  onClose,
}: {
  payload: ProjectArtifactModalPayload | null
  onSelectArtifact: (artifactId: string) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const {
    open,
    present,
    activeValue: active,
    contentRef,
  } = useRetainedDialogPresence(payload)

  useOverlayLayer({
    id: 'project-main-artifact-modal',
    kind: 'dialog',
    active: open,
    blocksAppShortcuts: true,
    onDismiss: onClose,
  })

  if (!present || !active) return null

  return (
    <ProjectModalShell
      open={open}
      contentRef={contentRef}
      backdropClassName="vela-dialog-overlay fixed inset-0 z-50 bg-scrim"
      stageClassName="fixed inset-0 z-51 flex items-center justify-center p-6 pointer-events-none"
      dialogClassName="vela-dialog-content data-[state=open]:pointer-events-auto w-[min(920px,calc(100vw-48px))] h-[min(670px,calc(100vh-56px))] rounded-[16px] bg-paper border border-paper-edge shadow-dialog flex flex-col overflow-hidden"
      backdropDataAttr="data-project-artifact-backdrop"
      dialogDataAttrs={{ 'data-project-artifact-modal': active.projectKey }}
      ariaLabel={t('projects.artifacts.mainModalAria')}
      onClose={onClose}
    >
      <ArtifactsPanel
        scope={active.scope}
        artifacts={active.artifacts}
        activeArtifactId={active.activeArtifactId}
        onSelectArtifact={onSelectArtifact}
        onSendFeedback={active.onSendFeedback}
        onClose={onClose}
      />
    </ProjectModalShell>
  )
}
