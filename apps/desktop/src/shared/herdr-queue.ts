/** Serializable message queue and native mid-turn steer types for Herdr terminals. */

export {
  HERDR_MAX_QUEUE_ATTACHMENTS,
  HERDR_MAX_QUEUE_ITEMS,
} from './protocol/methods.ts'

export type HerdrQueuePauseReason = 'interrupted' | 'blocked' | 'error'

export type HerdrQueueAttachmentInput = {
  name: string
  mimeType?: string
  isImage: boolean
  size: number
  dataBase64: string
}

/** Lightweight attachment metadata exposed in `HerdrSnapshot.queues` (never raw base64). */
export type HerdrQueueAttachmentMeta = {
  name: string
  isImage: boolean
  size: number
}

/** Lightweight queued item summary exposed in `HerdrSnapshot.queues`. */
export type HerdrQueuedItemSummary = {
  id: string
  text: string
  createdAt: number
  attachments: HerdrQueueAttachmentMeta[]
  /** True when the message is waiting inside `claude` or `agy`'s native TUI queue. */
  native?: boolean
  /** True when the message (or native queue batch) can be pulled back into Composer via `Edit`. */
  editable?: boolean
  /** True when the message (or native queue batch) can be sent immediately right now. */
  canSendNow?: boolean
}

/** Full queued item returned by `takeQueuedMessage` so Composer can restore text + attachments on Edit. */
export type HerdrTakenQueuedItem = {
  id: string
  text: string
  createdAt: number
  attachments: HerdrQueueAttachmentInput[]
  warning?: string
}

export type HerdrTerminalQueueState = {
  items: HerdrQueuedItemSummary[]
  paused: boolean
  pausedReason?: HerdrQueuePauseReason
  lastError?: string
}

export type HerdrEnqueueMessageInput = {
  terminal: string
  text: string
  /** Optional expanded wire body sent on dispatch while keeping `text` clean for Queue Dock display and Edit. */
  wireText?: string
  contextPrefix?: string
  attachments?: HerdrQueueAttachmentInput[]
}

export type HerdrSteerMessageInput = {
  terminal: string
  text: string
  /** Optional expanded wire body sent on dispatch while keeping `text` clean. */
  wireText?: string
  contextPrefix?: string
  attachments?: HerdrQueueAttachmentInput[]
}

export type HerdrSteerMessageResult = {
  dispatched: boolean
  steered: boolean
  engine: string | null
  uploadedPaths: string[]
}

export type HerdrSendQueuedNowInput = {
  terminal: string
  id?: string
}

export type HerdrSendQueuedNowResult = {
  dispatched: boolean
  steered: boolean
  item?: HerdrQueuedItemSummary
  uploadedPaths: string[]
}

export type HerdrQueueItemInput = {
  terminal: string
  id: string
}
