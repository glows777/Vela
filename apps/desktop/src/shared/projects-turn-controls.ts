/**
 * Shared serializable domain types for Projects v3 turn cancellation (`stopTurn`),
 * mid-turn Steer / visible Queue management, and human message Rewind.
 *
 * Strictly free of Node, Electron, Bun, and SDK imports.
 */

import type { HerdrQueueAttachmentMeta } from './herdr-queue.ts'
import type {
  HerdrRewindCheckpointSource,
  HerdrRewindMode,
} from './herdr-rewind.ts'

type ProjectTurnPhase =
  | 'waking'
  | 'working'
  | 'nudging'
  | 'holding'
  | 'silent'
  | 'completed'
  | 'stopped'
  | 'error'

export type ProjectTurnStatus = {
  projectSlug: string
  target: 'channel' | string
  phase: ProjectTurnPhase
  wakeId?: string
  reason?: string
  nudgeCount?: number
  startedAt?: number
  updatedAt: number
  durationMs?: number
  error?: string
}

export type ProjectMessageDeliveryMode = 'queue' | 'steer'

export type ProjectMessageDeliveryOutcome = 'delivered' | 'steered' | 'queued'

export type ProjectTargetQueuePauseReason = 'interrupted' | 'blocked' | 'error'

export type ProjectQueuedMessageSummary = {
  id: string
  content: string
  createdAt: number
  quoteMessageId?: string
  attachments: HerdrQueueAttachmentMeta[]
}

export type ProjectTargetQueueState = {
  items: ProjectQueuedMessageSummary[]
  paused: boolean
  pausedReason?: ProjectTargetQueuePauseReason
  lastError?: string
}

export type ProjectStopTurnResult = {
  projectSlug: string
  target: string
  stopped: boolean
  hadInFlightTurn: boolean
  interruptedTerminal: boolean
  terminalAddress?: string
  turnStatus?: ProjectTurnStatus | null
}

export type ProjectPromoteQueuedResult<TMessage = unknown> = {
  projectSlug: string
  target: string
  promoted: boolean
  delivery?: 'delivered' | 'steered'
  message?: TMessage
  queue: ProjectTargetQueueState
}

export type ProjectCancelQueuedResult = {
  projectSlug: string
  target: string
  removedCount: number
  cancelledItem?: ProjectQueuedMessageSummary
  queue: ProjectTargetQueueState
}

export type ProjectRewindPoint = {
  projectMessageId: string
  sessionMessageId: string
  content: string
  timestamp: number
  canRestoreCode: boolean
  modes: HerdrRewindMode[]
  checkpointSource?: HerdrRewindCheckpointSource
}

export type ProjectRewindInfo = {
  projectSlug: string
  target: string
  supported: boolean
  reason?: string
  agent?: string
  terminalAddress?: string
  canRestoreConversation: boolean
  canRestoreCode: boolean
  hasThreads?: boolean
  points: ProjectRewindPoint[]
}

export type ProjectRewindResult =
  | {
      ok: true
      projectSlug: string
      target: string
      mode: HerdrRewindMode
      rewoundMessageId: string
      restoredContent: string
      removedCount: number
      filesChanged: number
      terminalAddress: string
      replacedTerminal?: string
    }
  | {
      ok: false
      code: string
      message: string
    }
