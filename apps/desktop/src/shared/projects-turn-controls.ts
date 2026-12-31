/**
 * Shared serializable domain types for Projects v3 turn cancellation (`stopTurn`),
 * mid-turn Steer / visible Queue management, and human message Rewind.
 *
 * Strictly free of runtime `zod`, Node, Electron, Bun, and SDK imports.
 */

import type { InferModelMap } from './protocol/contract.ts'
import type { PROJECTS_CORE_MODELS } from './protocol/projects-wire-schemas.ts'
import type { PROJECTS_TURN_CONTROL_MODELS } from './protocol/projects-wire-turn-controls.ts'

type CoreM = InferModelMap<typeof PROJECTS_CORE_MODELS>
type TurnM = InferModelMap<typeof PROJECTS_TURN_CONTROL_MODELS>

export type ProjectTurnStatus = CoreM['ProjectTurnStatus']
export type ProjectMessageDeliveryMode = TurnM['ProjectMessageDeliveryMode']
export type ProjectMessageDeliveryOutcome =
  TurnM['ProjectMessageDeliveryOutcome']
export type ProjectTargetQueuePauseReason =
  TurnM['ProjectTargetQueuePauseReason']
export type ProjectQueuedMessageSummary = TurnM['ProjectQueuedMessageSummary']
export type ProjectTargetQueueState = TurnM['ProjectTargetQueueState']
export type ProjectStopTurnResult = TurnM['ProjectStopTurnResult']

export type ProjectPromoteQueuedResult<TMessage = unknown> = Omit<
  TurnM['ProjectPromoteQueuedResult'],
  'message'
> & {
  message?: TMessage
}

export type ProjectCancelQueuedResult = TurnM['ProjectCancelQueuedResult']
export type ProjectRewindPoint = TurnM['ProjectRewindPoint']
export type ProjectRewindInfo = TurnM['ProjectRewindInfo']
export type ProjectRewindResult = TurnM['ProjectRewindResult']
