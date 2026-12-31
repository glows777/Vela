/**
 * Unified Projects v3 `Messages`-mode interaction controller shared across
 * `ProjectMainPane`, `ThreadDrilldown`, and `ThreadFullscreenDialog`:
 * - Clean `projects.stopTurn` cancellation (prevents Unclosed Turn Guard re-nudges).
 * - Running-turn `Enter` delivery (`PROJECT_RUNNING_ENTER_DELIVERY_MODE`),
 *   explicit `Cmd/Ctrl+Enter` / button mid-turn `Steer`, and visible `<HerdrQueueDock />`.
 * - Human message `Rewind` (`ProjectRewindDialog`) and inline `Edit & Resend`
 *   with honest disabled tooltips when unavailable.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  HerdrQueueAttachmentInput,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import type {
  ProjectMessage,
  ProjectRewindInfo,
  ProjectRewindPoint,
  ProjectRewindResult,
  ProjectTargetQueueState,
  ProjectTurnStatus,
} from '../../shared/projects.ts'
import type { ProjectKey } from '../../shared/remote-hosts.ts'
import { composerDraft } from '../components/composer-drafts.ts'
import type { MessageActionHandlers } from '../components/message-actions.tsx'
import { errorMessage } from '../errors.ts'
import { HerdrEditResendBanner } from '../herdr/herdr-message-actions.tsx'
import { HerdrQueueDock } from '../herdr/herdr-queue-dock.tsx'
import { useI18n } from '../i18n.tsx'
import { splitProjectKey } from './project-key-helpers.ts'
import {
  applyProjectMessageEvent,
  projectMessageComposerDraftKey,
  sendProjectMessageWithDeliveryV3,
} from './project-messages-store.ts'
import {
  localizedProjectRewindReason,
  ProjectRewindDialog,
} from './project-rewind-dialog.tsx'
import {
  cancelQueuedProjectMessageV3,
  listProjectRewindPointsV3,
  PROJECT_RUNNING_ENTER_DELIVERY_MODE,
  promoteQueuedProjectMessageV3,
  rewindProjectMessageV3,
  stopProjectTurnV3,
  toHerdrTerminalQueueState,
} from './project-turn-controls-actions.ts'
import { isProjectTurnActive } from './project-turn-status-bar.tsx'

type ProjectEditResendState = {
  messageId: string
  savedDraft: string
}

export function useProjectMessageInteractions({
  projectKey,
  target,
  messages,
  turnStatus,
  queue,
  terminal,
  draftKey,
  disabled = false,
  isMac = false,
  onFocusComposer,
}: {
  projectKey: ProjectKey
  target: 'channel' | string
  messages: readonly ProjectMessage[]
  turnStatus: ProjectTurnStatus | null
  queue: ProjectTargetQueueState | null
  terminal?: HerdrTerminal
  draftKey: string
  disabled?: boolean
  isMac?: boolean
  onFocusComposer?: () => void
}) {
  const { t } = useI18n()
  const { hostId, projectSlug } = splitProjectKey(projectKey)
  const isTurnRunning = isProjectTurnActive(turnStatus, terminal)
  const isBlocked = Boolean(terminal && terminal.status?.state === 'blocked')
  const isLiveTerminal = Boolean(terminal && terminal.state === 'live')

  const [queueBusy, setQueueBusy] = useState(false)
  const [interactionError, setInteractionError] = useState<string | null>(null)
  const [rewindInfo, setRewindInfo] = useState<ProjectRewindInfo | null>(null)
  const [rewindRefreshSeq, setRewindRefreshSeq] = useState(0)
  const [rewindDialog, setRewindDialog] = useState<{
    open: boolean
    messageId: string | null
  }>({ open: false, messageId: null })
  const [editing, setEditing] = useState<ProjectEditResendState | null>(null)

  const scopeKey = `${projectKey}:${target}`
  const [trackedScope, setTrackedScope] = useState(scopeKey)
  if (trackedScope !== scopeKey) {
    setTrackedScope(scopeKey)
    setRewindInfo(null)
    setRewindDialog({ open: false, messageId: null })
    setEditing(null)
    setInteractionError(null)
  }

  const humanSummary = useMemo(() => {
    let count = 0
    let lastId = ''
    for (const msg of messages) {
      if (msg.author.kind === 'human') {
        count += 1
        lastId = msg.id
      }
    }
    return { count, lastId }
  }, [messages])

  const rewindRefreshKey = `${isTurnRunning ? 1 : 0}:${terminal?.address ?? ''}:${terminal?.turn ?? 0}:${humanSummary.lastId}:${rewindRefreshSeq}`
  const rewindFetchSeqRef = useRef(0)
  useEffect(() => {
    void rewindRefreshKey
    if (disabled || !isLiveTerminal || humanSummary.count === 0) {
      setRewindInfo(null)
      return
    }
    const seq = ++rewindFetchSeqRef.current
    void listProjectRewindPointsV3(projectKey, target)
      .then((info) => {
        if (rewindFetchSeqRef.current !== seq) return
        setRewindInfo(info)
      })
      .catch(() => {
        if (rewindFetchSeqRef.current !== seq) return
        setRewindInfo(null)
      })
  }, [
    disabled,
    isLiveTerminal,
    projectKey,
    target,
    humanSummary.count,
    rewindRefreshKey,
  ])

  const rewindPointsByMessageId = useMemo(() => {
    const map = new Map<string, ProjectRewindPoint>()
    if (!rewindInfo?.supported) return map
    for (const pt of rewindInfo.points) {
      map.set(pt.projectMessageId, pt)
    }
    return map
  }, [rewindInfo])

  const cancelEdit = useCallback(() => {
    if (!editing) return
    composerDraft(projectMessageComposerDraftKey(draftKey)).write(
      editing.savedDraft,
    )
    setEditing(null)
    setInteractionError(null)
  }, [draftKey, editing])

  const handleStop = useCallback(() => {
    if (disabled) return
    setInteractionError(null)
    void stopProjectTurnV3(projectKey, target)
      .then((res) => {
        if (!res.turnStatus) return
        applyProjectMessageEvent({
          type: 'project_turn_state_changed',
          projectSlug,
          target,
          status: res.turnStatus,
          ...(hostId ? { hostId } : {}),
        })
      })
      .catch((cause) => {
        setInteractionError(errorMessage(cause))
      })
  }, [disabled, hostId, projectKey, projectSlug, target])

  const handleSend = useCallback(
    async (text: string, attachments?: HerdrQueueAttachmentInput[]) => {
      if (disabled) return
      setInteractionError(null)
      if (editing) {
        const rewound = await rewindProjectMessageV3(
          projectKey,
          target,
          editing.messageId,
          'conversation',
        )
        if (!rewound.ok) {
          throw new Error(rewound.message)
        }
        setEditing(null)
        setRewindRefreshSeq((n) => n + 1)
        await sendProjectMessageWithDeliveryV3(projectKey, target, text, {
          ...(attachments && attachments.length > 0 ? { attachments } : {}),
        })
        return
      }
      await sendProjectMessageWithDeliveryV3(projectKey, target, text, {
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
        ...(isTurnRunning
          ? { deliveryMode: PROJECT_RUNNING_ENTER_DELIVERY_MODE }
          : {}),
      })
    },
    [disabled, editing, isTurnRunning, projectKey, target],
  )

  const handleSteer = useCallback(
    async (text: string, attachments?: HerdrQueueAttachmentInput[]) => {
      if (disabled) return
      setInteractionError(null)
      if (editing) setEditing(null)
      await sendProjectMessageWithDeliveryV3(projectKey, target, text, {
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
        deliveryMode: 'steer',
      })
    },
    [disabled, editing, projectKey, target],
  )

  const handleQueuePromote = useCallback(
    (itemId?: string) => {
      if (disabled || queueBusy) return
      setQueueBusy(true)
      setInteractionError(null)
      void promoteQueuedProjectMessageV3(projectKey, target, itemId)
        .then((res) => {
          applyProjectMessageEvent({
            type: 'project_queue_changed',
            projectSlug,
            target,
            queue: res.queue,
            ...(hostId ? { hostId } : {}),
          })
          if (res.message) {
            applyProjectMessageEvent({
              type: 'project_message_appended',
              projectSlug,
              target,
              message: res.message,
              ...(hostId ? { hostId } : {}),
            })
          }
        })
        .catch((cause) => {
          setInteractionError(errorMessage(cause))
        })
        .finally(() => {
          setQueueBusy(false)
        })
    },
    [disabled, hostId, projectKey, projectSlug, queueBusy, target],
  )

  const handleQueueRemove = useCallback(
    (itemId?: string, restoreToDraft = false) => {
      if (disabled || queueBusy) return
      setQueueBusy(true)
      setInteractionError(null)
      void cancelQueuedProjectMessageV3(projectKey, target, itemId)
        .then((res) => {
          applyProjectMessageEvent({
            type: 'project_queue_changed',
            projectSlug,
            target,
            queue: res.queue,
            ...(hostId ? { hostId } : {}),
          })
          if (restoreToDraft && res.cancelledItem?.content) {
            composerDraft(projectMessageComposerDraftKey(draftKey)).write(
              res.cancelledItem.content,
            )
            onFocusComposer?.()
          }
        })
        .catch((cause) => {
          setInteractionError(errorMessage(cause))
        })
        .finally(() => {
          setQueueBusy(false)
        })
    },
    [
      disabled,
      draftKey,
      hostId,
      onFocusComposer,
      projectKey,
      projectSlug,
      queueBusy,
      target,
    ],
  )

  const handleQueuePopLast = useCallback((): boolean => {
    if (disabled || queueBusy || !queue || queue.items.length === 0) {
      return false
    }
    const last = queue.items[queue.items.length - 1]
    if (!last) return false
    handleQueueRemove(last.id, true)
    return true
  }, [disabled, handleQueueRemove, queue, queueBusy])

  const handleQueueSteerFirst = useCallback((): boolean => {
    if (
      disabled ||
      queueBusy ||
      isBlocked ||
      !queue ||
      queue.items.length === 0
    ) {
      return false
    }
    const first = queue.items[0]
    if (!first) return false
    handleQueuePromote(first.id)
    return true
  }, [disabled, handleQueuePromote, isBlocked, queue, queueBusy])

  const getHumanMessageActions = useCallback(
    (message: ProjectMessage): Partial<MessageActionHandlers> => {
      const matched = rewindPointsByMessageId.get(message.id)
      let disabledReason: string | undefined
      if (disabled) {
        disabledReason = t('projects.v3.rewind.disabledSessionNotLive')
      } else if (isTurnRunning) {
        disabledReason = t('projects.v3.rewind.disabledBusy')
      } else if (!isLiveTerminal) {
        disabledReason = t('projects.v3.rewind.disabledSessionNotLive')
      } else if (rewindInfo && !rewindInfo.supported) {
        disabledReason = localizedProjectRewindReason(rewindInfo.reason, t)
      } else if (rewindInfo && !matched) {
        disabledReason = t('projects.v3.rewind.disabledNotInSession')
      } else if (!rewindInfo) {
        disabledReason = t('herdr.rewind.loading')
      }

      const canRewind = Boolean(matched && !disabledReason)
      const canEdit = Boolean(
        canRewind && matched?.modes.includes('conversation'),
      )
      return {
        onEdit: () => {
          if (!canEdit) return
          const draft = composerDraft(projectMessageComposerDraftKey(draftKey))
          const savedDraft = editing ? editing.savedDraft : draft.text
          setEditing({ messageId: message.id, savedDraft })
          draft.write(matched?.content ?? message.content)
          onFocusComposer?.()
        },
        editDisabled: !canEdit,
        ...(disabledReason ? { editHint: disabledReason } : {}),
        onRewind: () => {
          if (!canRewind) return
          setRewindDialog({ open: true, messageId: message.id })
        },
        rewindDisabled: !canRewind,
        ...(disabledReason ? { rewindHint: disabledReason } : {}),
      }
    },
    [
      disabled,
      draftKey,
      editing,
      isLiveTerminal,
      isTurnRunning,
      onFocusComposer,
      rewindInfo,
      rewindPointsByMessageId,
      t,
    ],
  )

  const handleRewindCompleted = useCallback(
    (result: Extract<ProjectRewindResult, { ok: true }>) => {
      setEditing(null)
      setInteractionError(null)
      setRewindRefreshSeq((n) => n + 1)
      if (result.mode !== 'code' && result.restoredContent) {
        composerDraft(projectMessageComposerDraftKey(draftKey)).write(
          result.restoredContent,
        )
        onFocusComposer?.()
      }
    },
    [draftKey, onFocusComposer],
  )

  const herdrQueue = useMemo(() => toHerdrTerminalQueueState(queue), [queue])

  const queueDockNode = herdrQueue ? (
    <HerdrQueueDock
      queue={herdrQueue}
      isWorking={isTurnRunning}
      isBlocked={isBlocked}
      isMac={isMac}
      busy={queueBusy}
      onSendNow={(id) => handleQueuePromote(id)}
      onEdit={(id) => handleQueueRemove(id, true)}
      onRemove={(id) => handleQueueRemove(id, false)}
      onClear={() => handleQueueRemove(undefined, false)}
    />
  ) : null

  const editBannerNode = editing ? (
    <HerdrEditResendBanner onCancel={cancelEdit} />
  ) : null

  const rewindDialogNode = (
    <ProjectRewindDialog
      open={rewindDialog.open}
      projectKey={projectKey}
      target={target}
      initialMessageId={rewindDialog.messageId}
      onOpenChange={(next) => {
        if (!next) setRewindDialog({ open: false, messageId: null })
      }}
      onCompleted={handleRewindCompleted}
    />
  )

  return {
    isTurnRunning,
    interactionError,
    handleSend,
    handleSteer,
    handleStop,
    handleQueuePopLast,
    handleQueueSteerFirst,
    getHumanMessageActions,
    queueDockNode,
    editBannerNode,
    rewindDialogNode,
  }
}
