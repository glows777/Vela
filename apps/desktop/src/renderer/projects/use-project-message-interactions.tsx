/**
 * Unified Projects v3 `Messages`-mode interaction controller shared across
 * `ProjectMainPane`, `ThreadDrilldown`, and `ThreadFullscreenDialog`:
 * - Clean `projects.stopTurn` cancellation (prevents Unclosed Turn Guard re-nudges).
 * - Running-turn `Enter` delivery, explicit mid-turn `Steer`, and `<HerdrQueueDock />`.
 * - Human message `Rewind` (`ProjectRewindDialog`) and inline `Edit & Resend`.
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
import { HerdrEditResendBanner } from '../conversation-chrome/edit-resend-banner.tsx'
import { HerdrQueueDock } from '../conversation-chrome/queue-dock.tsx'
import { errorMessage } from '../errors.ts'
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

export function useProjectMessageInteractions(opts: {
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
  const {
    projectKey,
    target,
    messages,
    turnStatus,
    queue,
    terminal,
    draftKey,
  } = opts
  const disabled = opts.disabled ?? false
  const isMac = opts.isMac ?? false
  const { t } = useI18n()
  const { hostId, projectSlug } = splitProjectKey(projectKey)
  const isTurnRunning = isProjectTurnActive(turnStatus, terminal)
  const isBlocked = terminal?.status?.state === 'blocked'
  const isLiveTerminal = terminal?.state === 'live'

  const [queueBusy, setQueueBusy] = useState(false)
  const [interactionError, setInteractionError] = useState<string | null>(null)
  const [rewindInfo, setRewindInfo] = useState<ProjectRewindInfo | null>(null)
  const [rewindRefreshSeq, setRewindRefreshSeq] = useState(0)
  const [rewindMsgId, setRewindMsgId] = useState<string | null>(null)
  const [editing, setEditing] = useState<{
    messageId: string
    savedDraft: string
  } | null>(null)

  const scopeKey = `${projectKey}:${target}`
  const [trackedScope, setTrackedScope] = useState(scopeKey)
  if (trackedScope !== scopeKey) {
    setTrackedScope(scopeKey)
    setRewindInfo(null)
    setRewindMsgId(null)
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
        if (rewindFetchSeqRef.current === seq) setRewindInfo(info)
      })
      .catch(() => {
        if (rewindFetchSeqRef.current === seq) setRewindInfo(null)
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
    if (rewindInfo?.supported) {
      for (const pt of rewindInfo.points) map.set(pt.projectMessageId, pt)
    }
    return map
  }, [rewindInfo])

  const emitScopeEvent = useCallback(
    (
      ev:
        | { type: 'project_turn_state_changed'; status: ProjectTurnStatus }
        | { type: 'project_queue_changed'; queue: ProjectTargetQueueState }
        | { type: 'project_message_appended'; message: ProjectMessage },
    ) => {
      applyProjectMessageEvent({
        ...ev,
        projectSlug,
        target,
        ...(hostId ? { hostId } : {}),
      })
    },
    [hostId, projectSlug, target],
  )

  const onFocusComposer = opts.onFocusComposer
  const restoreDraft = useCallback(
    (text: string, focus = false) => {
      composerDraft(projectMessageComposerDraftKey(draftKey)).write(text)
      if (focus) onFocusComposer?.()
    },
    [draftKey, onFocusComposer],
  )

  const handleStop = useCallback(() => {
    if (disabled) return
    setInteractionError(null)
    void stopProjectTurnV3(projectKey, target)
      .then((res) => {
        if (res.turnStatus) {
          emitScopeEvent({
            type: 'project_turn_state_changed',
            status: res.turnStatus,
          })
        }
      })
      .catch((cause) => setInteractionError(errorMessage(cause)))
  }, [disabled, emitScopeEvent, projectKey, target])

  const handleSend = useCallback(
    async (text: string, attachments?: HerdrQueueAttachmentInput[]) => {
      if (disabled) return
      setInteractionError(null)
      const attachOpt = attachments?.length ? { attachments } : {}
      if (editing) {
        const rewound = await rewindProjectMessageV3(
          projectKey,
          target,
          editing.messageId,
          'conversation',
        )
        if (!rewound.ok) throw new Error(rewound.message)
        setEditing(null)
        setRewindRefreshSeq((n) => n + 1)
        await sendProjectMessageWithDeliveryV3(
          projectKey,
          target,
          text,
          attachOpt,
        )
        return
      }
      await sendProjectMessageWithDeliveryV3(projectKey, target, text, {
        ...attachOpt,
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
        ...(attachments?.length ? { attachments } : {}),
        deliveryMode: 'steer',
      })
    },
    [disabled, editing, projectKey, target],
  )

  const runQueueOp = useCallback(
    (task: () => Promise<void>) => {
      if (disabled || queueBusy) return
      setQueueBusy(true)
      setInteractionError(null)
      void task()
        .catch((cause) => setInteractionError(errorMessage(cause)))
        .finally(() => setQueueBusy(false))
    },
    [disabled, queueBusy],
  )

  const handleQueuePromote = useCallback(
    (itemId?: string) =>
      runQueueOp(async () => {
        const res = await promoteQueuedProjectMessageV3(
          projectKey,
          target,
          itemId,
        )
        emitScopeEvent({ type: 'project_queue_changed', queue: res.queue })
        if (res.message) {
          emitScopeEvent({
            type: 'project_message_appended',
            message: res.message,
          })
        }
      }),
    [emitScopeEvent, projectKey, runQueueOp, target],
  )

  const handleQueueRemove = useCallback(
    (itemId?: string, restoreToDraft = false) =>
      runQueueOp(async () => {
        const res = await cancelQueuedProjectMessageV3(
          projectKey,
          target,
          itemId,
        )
        emitScopeEvent({ type: 'project_queue_changed', queue: res.queue })
        if (restoreToDraft && res.cancelledItem?.content) {
          restoreDraft(res.cancelledItem.content, true)
        }
      }),
    [emitScopeEvent, projectKey, restoreDraft, runQueueOp, target],
  )

  const handleQueuePopLast = useCallback((): boolean => {
    const last =
      !disabled && !queueBusy ? queue?.items[queue.items.length - 1] : undefined
    if (!last) return false
    handleQueueRemove(last.id, true)
    return true
  }, [disabled, handleQueueRemove, queue, queueBusy])

  const handleQueueSteerFirst = useCallback((): boolean => {
    const first =
      !disabled && !queueBusy && !isBlocked ? queue?.items[0] : undefined
    if (!first) return false
    handleQueuePromote(first.id)
    return true
  }, [disabled, handleQueuePromote, isBlocked, queue, queueBusy])

  const getHumanMessageActions = useCallback(
    (message: ProjectMessage): Partial<MessageActionHandlers> => {
      const matched = rewindPointsByMessageId.get(message.id)
      const disabledReason =
        disabled || !isLiveTerminal
          ? t('projects.v3.rewind.disabledSessionNotLive')
          : isTurnRunning
            ? t('projects.v3.rewind.disabledBusy')
            : rewindInfo && !rewindInfo.supported
              ? localizedProjectRewindReason(rewindInfo.reason, t)
              : rewindInfo && !matched
                ? t('projects.v3.rewind.disabledNotInSession')
                : !rewindInfo
                  ? t('herdr.rewind.loading')
                  : undefined
      const canRewind = Boolean(matched && !disabledReason)
      const canEdit = Boolean(
        canRewind && matched?.modes.includes('conversation'),
      )
      return {
        onEdit: () => {
          if (!canEdit) return
          const draft = composerDraft(projectMessageComposerDraftKey(draftKey))
          setEditing({
            messageId: message.id,
            savedDraft: editing ? editing.savedDraft : draft.text,
          })
          restoreDraft(matched?.content ?? message.content, true)
        },
        editDisabled: !canEdit,
        ...(disabledReason ? { editHint: disabledReason } : {}),
        onRewind: () => {
          if (canRewind) setRewindMsgId(message.id)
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
      restoreDraft,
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
        restoreDraft(result.restoredContent, true)
      }
    },
    [restoreDraft],
  )

  const herdrQueue = useMemo(() => toHerdrTerminalQueueState(queue), [queue])

  return {
    interactionError,
    handleSend,
    getHumanMessageActions,
    composerProps: {
      queueSlot: herdrQueue ? (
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
      ) : null,
      editBannerSlot: editing ? (
        <HerdrEditResendBanner
          onCancel={() => {
            restoreDraft(editing.savedDraft)
            setEditing(null)
            setInteractionError(null)
          }}
        />
      ) : null,
      onSend: handleSend,
      onSteer: handleSteer,
      onStop: handleStop,
      onQueuePopLast: handleQueuePopLast,
      onQueueSteerFirst: handleQueueSteerFirst,
    },
    rewindDialogNode: (
      <ProjectRewindDialog
        open={rewindMsgId !== null}
        projectKey={projectKey}
        target={target}
        initialMessageId={rewindMsgId}
        onOpenChange={(next) => {
          if (!next) setRewindMsgId(null)
        }}
        onCompleted={handleRewindCompleted}
      />
    ),
  }
}
