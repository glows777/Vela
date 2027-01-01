/**
 * Zod v4 input and wire DTO schemas for Herdr follow-up queues and native mid-turn steer.
 * Imported only by `main/`, `bridge/`, `shared/protocol/`, and `scripts/generate-host-protocol.ts`.
 */

import { z } from 'zod'
import { timestampMs } from './common.ts'
import {
  boundedString,
  identifierString,
  MAX_TEXT_LENGTH,
  putNameSchema,
  terminalSchema,
} from './herdr-input-schemas.ts'
import { HERDR_MAX_PUT_BYTES, HERDR_MAX_QUEUE_ATTACHMENTS } from './methods.ts'

const MAX_QUEUE_ID_LENGTH = 64
const MAX_MIME_LENGTH = 256

export const HerdrQueuePauseReasonSchema = z
  .enum(['interrupted', 'blocked', 'error'])
  .meta({ id: 'HerdrQueuePauseReason' })

export const HerdrQueueAttachmentInputSchema = z
  .object({
    name: putNameSchema,
    mimeType: boundedString('mimeType', MAX_MIME_LENGTH).optional(),
    isImage: z.boolean({ error: 'isImage must be a boolean' }),
    size: z
      .number({ error: 'size must be an integer' })
      .int({ error: 'size must be an integer' })
      .min(0, { error: 'size must be >= 0' })
      .max(HERDR_MAX_PUT_BYTES, {
        error: `size exceeds ${HERDR_MAX_PUT_BYTES} bytes`,
      }),
    dataBase64: z.string({ error: 'dataBase64 must be a string' }),
  })
  .meta({ id: 'HerdrQueueAttachmentInput' })

export const HerdrQueueAttachmentMetaSchema = z
  .object({
    name: z.string(),
    isImage: z.boolean(),
    size: z.number().int(),
  })
  .meta({ id: 'HerdrQueueAttachmentMeta' })

export const HerdrQueuedItemSummarySchema = z
  .object({
    id: z.string(),
    text: z.string(),
    createdAt: timestampMs(),
    attachments: z.array(HerdrQueueAttachmentMetaSchema),
    native: z.boolean().optional(),
    editable: z.boolean().optional(),
    canSendNow: z.boolean().optional(),
  })
  .meta({ id: 'HerdrQueuedItemSummary' })

export const HerdrTakenQueuedItemSchema = z
  .object({
    id: z.string(),
    text: z.string(),
    createdAt: timestampMs(),
    attachments: z.array(HerdrQueueAttachmentInputSchema),
    warning: z.string().optional(),
  })
  .meta({ id: 'HerdrTakenQueuedItem' })

export const HerdrTerminalQueueStateSchema = z
  .object({
    items: z.array(HerdrQueuedItemSummarySchema),
    paused: z.boolean(),
    pausedReason: HerdrQueuePauseReasonSchema.optional(),
    lastError: z.string().optional(),
  })
  .meta({ id: 'HerdrTerminalQueueState' })

export const HerdrAttachmentsListSchema = z
  .array(HerdrQueueAttachmentInputSchema, {
    error: 'attachments must be an array',
  })
  .max(HERDR_MAX_QUEUE_ATTACHMENTS, {
    error: `attachments exceeds ${HERDR_MAX_QUEUE_ATTACHMENTS} items`,
  })
  .optional()

export function refineTextOrAttachments(
  method: string,
  val: { text: string; attachments?: readonly unknown[] },
  ctx: z.RefinementCtx,
) {
  if (!val.text.trim() && (!val.attachments || val.attachments.length === 0)) {
    ctx.addIssue({
      code: 'custom',
      message: `${method} requires text or at least one attachment`,
    })
  }
}

function queueMessageInputSchema(
  method: 'enqueueMessage' | 'steerMessage',
  id: string,
) {
  return z
    .object({
      terminal: terminalSchema,
      text: boundedString('text', MAX_TEXT_LENGTH),
      wireText: boundedString('wireText', MAX_TEXT_LENGTH).optional(),
      contextPrefix: boundedString('contextPrefix', MAX_TEXT_LENGTH).optional(),
      attachments: HerdrAttachmentsListSchema,
    })
    .superRefine((val, ctx) => refineTextOrAttachments(method, val, ctx))
    .meta({ id })
}

export const HerdrEnqueueMessageInputSchema = queueMessageInputSchema(
  'enqueueMessage',
  'HerdrEnqueueMessageInput',
)

export const HerdrSteerMessageInputSchema = queueMessageInputSchema(
  'steerMessage',
  'HerdrSteerMessageInput',
)

export const HerdrSteerMessageResultSchema = z
  .object({
    dispatched: z.boolean(),
    steered: z.boolean(),
    engine: z.string().nullable(),
    uploadedPaths: z.array(z.string()),
  })
  .meta({ id: 'HerdrSteerMessageResult' })

export const HerdrSendQueuedNowInputSchema = z
  .object({
    terminal: terminalSchema,
    id: identifierString('id', MAX_QUEUE_ID_LENGTH).optional(),
  })
  .meta({ id: 'HerdrSendQueuedNowInput' })

export const HerdrSendQueuedNowResultSchema = z
  .object({
    dispatched: z.boolean(),
    steered: z.boolean(),
    item: HerdrQueuedItemSummarySchema.optional(),
    uploadedPaths: z.array(z.string()),
  })
  .meta({ id: 'HerdrSendQueuedNowResult' })

export const HerdrQueueItemInputSchema = z
  .object({
    terminal: terminalSchema,
    id: identifierString('id', MAX_QUEUE_ID_LENGTH),
  })
  .meta({ id: 'HerdrQueueItemInput' })
