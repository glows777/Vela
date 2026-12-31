/** Serializable message queue and native mid-turn steer types for Herdr terminals. */

import type { InferModelMap } from './protocol/contract.ts'
import type { HERDR_OPS_REWIND_MODELS } from './protocol/herdr-ops-rewind-contract.ts'

export {
  HERDR_MAX_QUEUE_ATTACHMENTS,
  HERDR_MAX_QUEUE_ITEMS,
} from './protocol/methods.ts'

type M = InferModelMap<typeof HERDR_OPS_REWIND_MODELS>

export type HerdrQueuePauseReason = M['HerdrQueuePauseReason']
export type HerdrQueueAttachmentInput = M['HerdrQueueAttachmentInput']
export type HerdrQueueAttachmentMeta = M['HerdrQueueAttachmentMeta']
export type HerdrQueuedItemSummary = M['HerdrQueuedItemSummary']
export type HerdrTakenQueuedItem = M['HerdrTakenQueuedItem']
export type HerdrTerminalQueueState = M['HerdrTerminalQueueState']
export type HerdrEnqueueMessageInput = M['HerdrEnqueueMessageInput']
export type HerdrSteerMessageInput = M['HerdrSteerMessageInput']
export type HerdrSteerMessageResult = M['HerdrSteerMessageResult']
export type HerdrSendQueuedNowInput = M['HerdrSendQueuedNowInput']
export type HerdrSendQueuedNowResult = M['HerdrSendQueuedNowResult']
export type HerdrQueueItemInput = M['HerdrQueueItemInput']
