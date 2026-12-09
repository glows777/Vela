import type { ToolInputSchema } from '../shared/tool-schema.ts'
import type { ApprovalRecord, ResolveApprovalInput } from './approval-types.ts'
import type { ProjectRecord, SessionRecord } from './domain-types.ts'
import type { RuntimeEventListener, StreamDeltaListener } from './event-bus.ts'
import type { RuntimeMessagePage } from './messages.ts'
import type { WaitForInput } from './wait-for-input.ts'

/**
 * v0.9 Runtime-level channel adapter contracts, completely decoupled from `ExtensionAPI`.
 *
 * Channels (e.g. Lark) attach directly to `Runtime` as first-class `ChannelAdapter`s bound to
 * a `Project` (group chat) or standalone `Session` (DM), rather than registering through the
 * tool/hook extension API.
 */

export type ChannelBindingKind = 'group' | 'direct'

/** Durable link between an external chat/thread and a Vela `Project` or `Session`. */
export interface ChannelBinding {
  id: string
  channel: string
  externalId: string
  threadId?: string | null
  kind: ChannelBindingKind
  projectId: string | null
  sessionId: string | null
  enabled: boolean
  config?: Record<string, unknown>
}

export interface ChannelInboundAttachment {
  name: string
  mimeType?: string
  /** Opaque channel-specific handle used to fetch bytes lazily. */
  ref: string
  /**
   * Already-stored Runtime blob, used by host submissions that persisted bytes through
   * `runtime.blobs.storeInbound` instead of handing the adapter a lazy channel reference.
   */
  blobId?: string
  /** Keep image inline-only without materializing an attachment file inside the workspace. */
  inlineOnly?: boolean
}

/** Normalized inbound event pushed by a `ChannelAdapter` into `Runtime` `inbox_events`. */
export interface ChannelInboundMessage {
  /** Engine selection supplied by a host creating a new topic. */
  topicEngine?: { driver?: string; model?: string; thinkingLevel?: string }
  channel: string
  dedupeKey: string
  externalChatId: string
  kind: ChannelBindingKind
  threadId?: string
  threadRootId?: string
  messageId?: string
  senderId: string
  senderName: string
  text: string
  /** Client correlation token for optimistic sends; not an idempotency key. */
  clientMessageId?: string
  /** External message ID a history read uses for this input when it differs from the reply anchor. */
  externalMessageId?: string
  mentioned?: boolean
  mentionRecipient?: boolean
  passive?: boolean
  wake?: boolean
  /** Do not auto-create a topic or DM session if no active binding exists yet. */
  requireExistingSession?: boolean
  /** Adapter already formatted attribution/context; driver should not prepend `${senderName}: `. */
  preformatted?: boolean
  /** Original raw text preserved for memory/dream provenance when `preformatted` is true. */
  rawText?: string
  attachments?: ChannelInboundAttachment[]
  timestamp: string
  raw?: unknown
}

/** Outbound payload delivered by `Runtime` `outbox` through a `ChannelAdapter`. */
export interface ChannelOutboundMessage {
  outboxId: string
  approvalCard?: {
    approvalId: string
    sessionId: string
    summary: string
  } & (
    | { cardKind: 'decision'; options: NonNullable<WaitForInput['options']> }
    | { cardKind: 'tool'; toolName: string }
  )
  runId?: string
  kind?: 'reply' | 'topic_start' | 'forward' | 'file'
  channel: string
  externalChatId: string
  threadId?: string
  replyToMessageId?: string
  title?: string
  forwardMessageId?: string
  recipientId?: string
  mentionRecipient?: boolean
  isRoutine?: boolean
  isHandoff?: boolean
  text: string
  files?: { path: string; name?: string; mimeType?: string }[]
}

export interface ChannelDeliveryResult {
  externalMessageId?: string
  threadId?: string
  rootId?: string
}

export interface ChannelConnectionState {
  connected: boolean
  error?: string
}

export interface ChannelStatusInfo {
  name: string
  enabled: boolean
  connected: boolean
  error?: string
}

export interface ChannelChatInfo {
  chatId: string
  name?: string
}

export interface ChannelHostSubmitAttachment {
  /** Runtime blob previously stored with `runtime.blobs.storeInbound`. */
  blobId: string
  name: string
  mimeType?: string
  /** Keep images inline-only instead of materializing an attachment file in the workspace. */
  inlineOnly?: boolean
}

/** Bytes of an authorized host-submission attachment, ready for the adapter to upload. */
export interface ChannelHostSubmitAttachmentUpload {
  name: string
  mimeType?: string
  bytes: Uint8Array
}

export interface ChannelHostSubmitInput {
  chatId: string
  text: string
  author: { id: string; name: string }
  sessionId?: string
  newTopic?: { title: string; engine?: ChannelInboundMessage['topicEngine'] }
  /** Client correlation token persisted on the committed user message; not an idempotency key. */
  clientMessageId?: string
  attachments?: ChannelHostSubmitAttachment[]
}

export interface ChannelHostSubmitResult {
  outcome: 'posted' | 'not-sent' | 'uncertain'
  sessionId?: string
  messageId?: string
  topic?: { rootId: string; threadId: string }
  error?: string
}

export interface ChannelAnnouncementInput {
  externalChatId: string
  threadId?: string
  text: string
  idempotencyKey?: string
  signal?: AbortSignal
}

export interface ChannelAnnouncementResult {
  externalMessageId?: string
}

export interface ChannelToolContext {
  sessionId: string
  projectId: string | null
  channel: string
  externalChatId: string
  threadId?: string | null
  kind: ChannelBindingKind
  signal?: AbortSignal
}

export interface ChannelToolSpec {
  readonly name: string
  readonly description: string
  readonly inputSchema: ToolInputSchema
  readonly maxResultChars?: number
  readonly readOnly?: boolean
  execute(
    // biome-ignore lint/suspicious/noExplicitAny: heterogeneous channel tool inputs
    input: any,
    context: ChannelToolContext,
  ): Promise<unknown> | unknown
}

export interface ChannelIngestReceipt {
  admitted: boolean
  sessionId?: string
  inboxEventId?: string
  shortcut?: boolean
  reason?: string
}

export interface ChannelAdapterContext {
  /** Submit a normalized inbound event into the durable `inbox_events` queue. */
  ingest(message: ChannelInboundMessage): Promise<void>
  ingestWithReceipt?(
    message: ChannelInboundMessage,
  ): Promise<ChannelIngestReceipt>
  listApprovals?(sessionId: string): ApprovalRecord[]
  getApproval?(
    sessionId: string,
    approvalId: string,
  ): (ApprovalRecord & { optionId?: string }) | undefined
  resolveApproval?(
    sessionId: string,
    input: ResolveApprovalInput,
  ): ApprovalRecord
  subscribeEvents?(listener: RuntimeEventListener): () => void
  subscribeDeltas?(listener: StreamDeltaListener): () => void
  stopSession?(
    sessionId: string,
    reason?: string,
    expectedRunId?: string,
  ): Promise<boolean>
  steerSession?(sessionId: string, text: string): Promise<void>
  discardInboxEvent?(inboxEventId: string): boolean
  steerInboxEvent?(
    sessionId: string,
    inboxEventId: string,
    text: string,
    expectedRunId?: string,
  ): Promise<boolean>
  listBindings?(filter?: {
    channel?: string
    projectId?: string
    enabledOnly?: boolean
  }): ChannelBinding[]
  getSession?(id: string): SessionRecord | undefined
  getProject?(id: string): ProjectRecord | undefined
  recordHostPostAuthor?(externalMessageId: string, authorName: string): void
  getHostPostAuthor?(externalMessageId: string): string | undefined
  reportStatus?(status: ChannelConnectionState): void
  /**
   * Authorizes every attachment of a host submission against its destination before the adapter
   * posts anything, then returns the bytes to upload.
   *
   * A blob is accepted when it is unbound or already owned by `sessionId`. Unbound blobs are
   * claimed for that session. Without `sessionId` (a submission that creates its destination, such
   * as a new topic) only unbound blobs are accepted and the ingest claims them. Any other owner
   * fails the whole submission, so an adapter must call this before posting text or uploading.
   */
  resolveHostSubmitAttachments?(
    attachments: readonly ChannelHostSubmitAttachment[],
    options: { sessionId?: string },
  ): Promise<ChannelHostSubmitAttachmentUpload[]>
}

/** First-class external messaging adapter hosted by `Runtime`. */
export interface ChannelAdapter {
  readonly name: string
  readonly description?: string
  readonly timezone?: string
  start(ctx: ChannelAdapterContext): Promise<void>
  stop(): Promise<void>
  deliver(message: ChannelOutboundMessage): Promise<ChannelDeliveryResult>
  onDeliverySettled?(info: {
    outboxId: string
    runId?: string
    kind: string
    status: 'sent' | 'failed'
  }): void
  fetchAttachment?(ref: string, signal?: AbortSignal): Promise<Uint8Array>
  status?(): ChannelConnectionState
  listMessages?(input: {
    sessionId: string
    externalChatId: string
    threadId?: string | null
    kind: ChannelBindingKind
    cursor?: string
    limit?: number
  }): Promise<RuntimeMessagePage>
  listChats?(): Promise<ChannelChatInfo[]>
  submitFromHost?(
    input: ChannelHostSubmitInput,
  ): Promise<ChannelHostSubmitResult>
  announce?(
    input: ChannelAnnouncementInput,
  ): Promise<ChannelAnnouncementResult | undefined>
  getTools?(binding: ChannelBinding): readonly ChannelToolSpec[]
}
