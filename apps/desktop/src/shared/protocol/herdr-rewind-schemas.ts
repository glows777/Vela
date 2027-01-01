/**
 * Zod v4 input and wire DTO schemas for Herdr Rewind, Checkpoints, Diff Preview,
 * destructive Rewind-and-Resend, and live Session Branching.
 * Imported only by `main/`, `bridge/`, `shared/protocol/`, and `scripts/generate-host-protocol.ts`.
 */

import { z } from 'zod'
import { OK_ERROR_SWIFT_CASES } from './common.ts'
import {
  boundedString,
  identifierString,
  MAX_TEXT_LENGTH,
  terminalSchema,
} from './herdr-input-schemas.ts'
import {
  HerdrAttachmentsListSchema,
  refineTextOrAttachments,
} from './herdr-queue-schemas.ts'
import { HerdrTerminalSchema } from './herdr-wire-schemas.ts'

const MAX_MESSAGE_ID_LENGTH = 256

export const HerdrRewindModeSchema = z
  .enum(['both', 'conversation', 'code'])
  .meta({ id: 'HerdrRewindMode' })

export const HerdrRewindCheckpointSourceSchema = z
  .enum(['git-shadow', 'claude-file-history', 'transcript-patch'])
  .meta({ id: 'HerdrRewindCheckpointSource' })

export const HerdrRewindFileStatusSchema = z
  .enum(['modified', 'added', 'deleted'])
  .meta({ id: 'HerdrRewindFileStatus' })

const HerdrLineDiffOpSchema = z
  .enum(['context', 'remove', 'add'])
  .meta({ id: 'HerdrLineDiffOp' })

const HerdrLineDiffRowSchema = z
  .object({
    op: HerdrLineDiffOpSchema,
    oldLine: z.number().int().nullable(),
    newLine: z.number().int().nullable(),
    text: z.string(),
  })
  .meta({ id: 'HerdrLineDiffRow' })

export const HerdrRewindPointSchema = z
  .object({
    id: z.string(),
    text: z.string(),
    time: z.string().optional(),
    canRestoreCode: z.boolean(),
    modes: z.array(HerdrRewindModeSchema),
    checkpointSource: HerdrRewindCheckpointSourceSchema.optional(),
  })
  .meta({ id: 'HerdrRewindPoint' })

export const HerdrRewindInfoSchema = z
  .object({
    supported: z.boolean(),
    reason: z.string().optional(),
    agent: z.string().optional(),
    canRestoreConversation: z.boolean(),
    canRestoreCode: z.boolean(),
    points: z.array(HerdrRewindPointSchema),
  })
  .meta({ id: 'HerdrRewindInfo' })

export const HerdrRewindFilePreviewSchema = z
  .object({
    path: z.string(),
    status: HerdrRewindFileStatusSchema,
    added: z.number().int(),
    removed: z.number().int(),
    binary: z.boolean().optional(),
    truncated: z.boolean().optional(),
    rows: z.array(HerdrLineDiffRowSchema),
  })
  .meta({ id: 'HerdrRewindFilePreview' })

export const HerdrRewindPreviewSchema = z
  .object({
    available: z.boolean(),
    source: HerdrRewindCheckpointSourceSchema.optional(),
    filesChanged: z.number().int(),
    insertions: z.number().int(),
    deletions: z.number().int(),
    files: z.array(HerdrRewindFilePreviewSchema),
    truncatedFiles: z.boolean().optional(),
    error: z.string().optional(),
  })
  .meta({ id: 'HerdrRewindPreview' })

export const HerdrRewindErrorCodeSchema = z
  .enum([
    'terminal_not_found',
    'remote_unsupported',
    'unsupported_agent',
    'agent_busy',
    'no_transcript',
    'message_not_found',
    'no_checkpoint',
    'unsafe_path',
    'patch_conflict',
    'rewind_failed',
  ])
  .meta({ id: 'HerdrRewindErrorCode' })

export const HerdrRewindForResendErrorCodeSchema = z
  .enum([
    'terminal_not_found',
    'remote_unsupported',
    'unsupported_agent',
    'agent_busy',
    'no_transcript',
    'message_not_found',
    'no_checkpoint',
    'unsafe_path',
    'patch_conflict',
    'rewind_failed',
    'send_failed',
  ])
  .meta({ id: 'HerdrRewindForResendErrorCode' })

export const HerdrBranchModeSchema = z
  .enum(['after', 'before'])
  .meta({ id: 'HerdrBranchMode' })

export const HerdrBranchErrorCodeSchema = z
  .enum([
    'terminal_not_found',
    'remote_unsupported',
    'unsupported_agent',
    'no_transcript',
    'message_not_found',
    'branch_failed',
  ])
  .meta({ id: 'HerdrBranchErrorCode' })

export const HerdrRewindInputSchema = z
  .object({
    terminal: terminalSchema,
    messageId: identifierString('messageId', MAX_MESSAGE_ID_LENGTH),
    mode: HerdrRewindModeSchema,
  })
  .meta({ id: 'HerdrRewindInput' })

export const HerdrRewindResultSchema = z
  .discriminatedUnion('ok', [
    z.object({
      ok: z.literal(true),
      mode: HerdrRewindModeSchema,
      terminal: HerdrTerminalSchema,
      replacedTerminal: z.string().optional(),
      sessionId: z.string().optional(),
      text: z.string(),
      filesChanged: z.number().int(),
    }),
    z.object({
      ok: z.literal(false),
      code: HerdrRewindErrorCodeSchema,
      message: z.string(),
    }),
  ])
  .meta({ id: 'HerdrRewindResult', 'x-swift-cases': OK_ERROR_SWIFT_CASES })

export const HerdrRewindForResendInputSchema = z
  .object({
    terminal: terminalSchema,
    messageId: identifierString('messageId', MAX_MESSAGE_ID_LENGTH),
    text: boundedString('text', MAX_TEXT_LENGTH),
    stopIfWorking: z
      .boolean({ error: 'stopIfWorking must be a boolean' })
      .optional(),
    attachments: HerdrAttachmentsListSchema,
  })
  .superRefine((val, ctx) =>
    refineTextOrAttachments('rewindForResend', val, ctx),
  )
  .meta({ id: 'HerdrRewindForResendInput' })

export const HerdrRewindForResendResultSchema = z
  .discriminatedUnion('ok', [
    z.object({
      ok: z.literal(true),
      terminal: HerdrTerminalSchema,
      replacedTerminal: z.string().optional(),
      sessionId: z.string().optional(),
      rewound: z.boolean(),
      sent: z.boolean(),
      text: z.string(),
      uploadedPaths: z.array(z.string()).optional(),
    }),
    z.object({
      ok: z.literal(false),
      code: HerdrRewindForResendErrorCodeSchema,
      rewound: z.boolean(),
      terminal: HerdrTerminalSchema.optional(),
      text: z.string().optional(),
      message: z.string(),
    }),
  ])
  .meta({
    id: 'HerdrRewindForResendResult',
    'x-swift-cases': OK_ERROR_SWIFT_CASES,
  })

export const HerdrBranchInputSchema = z
  .object({
    terminal: terminalSchema,
    messageId: identifierString('messageId', MAX_MESSAGE_ID_LENGTH).optional(),
    mode: HerdrBranchModeSchema.optional(),
  })
  .meta({ id: 'HerdrBranchInput' })

export const HerdrBranchResultSchema = z
  .discriminatedUnion('ok', [
    z.object({
      ok: z.literal(true),
      terminal: HerdrTerminalSchema,
      sessionId: z.string().optional(),
      text: z.string().optional(),
    }),
    z.object({
      ok: z.literal(false),
      code: HerdrBranchErrorCodeSchema,
      message: z.string(),
    }),
  ])
  .meta({ id: 'HerdrBranchResult', 'x-swift-cases': OK_ERROR_SWIFT_CASES })

export const rewindMessageIdSchema = identifierString(
  'messageId',
  MAX_MESSAGE_ID_LENGTH,
)
