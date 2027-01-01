/**
 * Paper & Ink GUI Rewind dialog adapter for Projects v3 `Messages` mode.
 * Delegates all checkpoint picker, mode cards, LCS code diff preview, and
 * workspace confirmation UX to the shared `HerdrRewindDialog` with zero copy-paste.
 */

import { useMemo } from 'react'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import type { ProjectRewindResult } from '../../shared/projects.ts'
import type { ProjectKey } from '../../shared/remote-hosts.ts'
import {
  HerdrRewindDialog,
  type HerdrRewindDialogAdapter,
} from '../conversation-chrome/rewind-dialog.tsx'
import { localizedRewindUnsupportedReason } from '../conversation-chrome/rewind-diff.tsx'
import { useI18n } from '../i18n.tsx'
import {
  listProjectRewindPointsV3,
  previewProjectRewindV3,
  rewindProjectMessageV3,
} from './project-turn-controls-actions.ts'

export type ProjectRewindDialogProps = {
  open: boolean
  projectKey: ProjectKey
  target: 'channel' | string
  initialMessageId?: string | null
  onOpenChange: (open: boolean) => void
  onCompleted: (result: Extract<ProjectRewindResult, { ok: true }>) => void
}

export function localizedProjectRewindReason(
  reason: string | undefined,
  t: TranslateFn,
): string {
  switch (reason) {
    case 'no_terminal':
    case 'terminal_not_live':
      return t('projects.v3.rewind.disabledSessionNotLive')
    case 'rewind_unavailable':
      return t('herdr.rewind.unavailable')
    case 'agent_busy':
      return t('projects.v3.rewind.disabledBusy')
    case 'message_not_found':
      return t('projects.v3.rewind.disabledNotInSession')
    default:
      return localizedRewindUnsupportedReason(reason, t)
  }
}

export function ProjectRewindDialog({
  open,
  projectKey,
  target,
  initialMessageId = null,
  onOpenChange,
  onCompleted,
}: ProjectRewindDialogProps) {
  const { t } = useI18n()

  const adapter = useMemo<HerdrRewindDialogAdapter>(
    () => ({
      scopeKey: `project:${projectKey}:${target}`,
      isProjectDialog: true,
      localizeReason: (reason) => localizedProjectRewindReason(reason, t),
      missingInitialMessageError: t('projects.v3.rewind.disabledNotInSession'),
      listPoints: async () => {
        const info = await listProjectRewindPointsV3(projectKey, target)
        return {
          supported: info.supported,
          reason: info.reason,
          agent: info.agent,
          canRestoreConversation: info.canRestoreConversation,
          canRestoreCode: info.canRestoreCode,
          points: info.points.map((pt) => ({
            id: pt.projectMessageId,
            text: pt.content,
            time: new Date(pt.timestamp).toISOString(),
            canRestoreCode: pt.canRestoreCode,
            modes: pt.modes,
            ...(pt.checkpointSource
              ? { checkpointSource: pt.checkpointSource }
              : {}),
          })),
          ...(target === 'channel' && info.hasThreads
            ? { notice: t('projects.v3.rewind.threadsUntouchedNotice') }
            : {}),
        }
      },
      preview: (pointId) => previewProjectRewindV3(projectKey, target, pointId),
      execute: async (pointId, mode) => {
        const res = await rewindProjectMessageV3(
          projectKey,
          target,
          pointId,
          mode,
        )
        if (!res.ok) return { ok: false, message: res.message }
        onCompleted(res)
        return { ok: true }
      },
    }),
    [onCompleted, projectKey, t, target],
  )

  return (
    <HerdrRewindDialog
      open={open}
      terminalAddress=""
      initialMessageId={initialMessageId}
      adapter={adapter}
      onOpenChange={onOpenChange}
    />
  )
}
