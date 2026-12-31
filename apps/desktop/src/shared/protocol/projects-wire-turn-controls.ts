/**
 * Zod v4 wire DTO schemas for Projects v3 turn cancellation, visible Queue /
 * mid-turn Steer, and human message Rewind (`scope: 'projects'`).
 * Split from `projects-wire-results.ts` so every protocol module stays `< 550`L.
 */

import { z } from 'zod'
import { HerdrQueueAttachmentMetaSchema } from './herdr-queue-schemas.ts'
import {
  HerdrRewindCheckpointSourceSchema,
  HerdrRewindModeSchema,
} from './herdr-rewind-schemas.ts'
import {
  ProjectMessageSchema,
  ProjectTurnStatusSchema,
} from './projects-wire-schemas.ts'

export const ProjectMessageDeliveryModeSchema = z
  .enum(['queue', 'steer'])
  .meta({ id: 'ProjectMessageDeliveryMode' })

export const ProjectMessageDeliveryOutcomeSchema = z
  .enum(['delivered', 'steered', 'queued'])
  .meta({ id: 'ProjectMessageDeliveryOutcome' })

const ProjectTargetQueuePauseReasonSchema = z
  .enum(['interrupted', 'blocked', 'error'])
  .meta({ id: 'ProjectTargetQueuePauseReason' })

export const ProjectQueuedMessageSummarySchema = z
  .object({
    id: z.string(),
    content: z.string(),
    createdAt: z.number().int(),
    quoteMessageId: z.string().optional(),
    attachments: z.array(HerdrQueueAttachmentMetaSchema),
  })
  .meta({ id: 'ProjectQueuedMessageSummary' })

export const ProjectTargetQueueStateSchema = z
  .object({
    items: z.array(ProjectQueuedMessageSummarySchema),
    paused: z.boolean(),
    pausedReason: ProjectTargetQueuePauseReasonSchema.optional(),
    lastError: z.string().optional(),
  })
  .meta({ id: 'ProjectTargetQueueState' })

const ProjectStopTurnResultSchema = z
  .object({
    projectSlug: z.string(),
    target: z.string(),
    stopped: z.boolean(),
    hadInFlightTurn: z.boolean(),
    interruptedTerminal: z.boolean(),
    terminalAddress: z.string().optional(),
    turnStatus: ProjectTurnStatusSchema.nullable().optional(),
  })
  .meta({ id: 'ProjectStopTurnResult' })

const ProjectPromoteQueuedResultSchema = z
  .object({
    projectSlug: z.string(),
    target: z.string(),
    promoted: z.boolean(),
    delivery: z.enum(['delivered', 'steered']).optional(),
    message: ProjectMessageSchema.optional(),
    queue: ProjectTargetQueueStateSchema,
  })
  .meta({ id: 'ProjectPromoteQueuedResult' })

const ProjectCancelQueuedResultSchema = z
  .object({
    projectSlug: z.string(),
    target: z.string(),
    removedCount: z.number().int(),
    cancelledItem: ProjectQueuedMessageSummarySchema.optional(),
    queue: ProjectTargetQueueStateSchema,
  })
  .meta({ id: 'ProjectCancelQueuedResult' })

const ProjectRewindPointSchema = z
  .object({
    projectMessageId: z.string(),
    sessionMessageId: z.string(),
    content: z.string(),
    timestamp: z.number().int(),
    canRestoreCode: z.boolean(),
    modes: z.array(HerdrRewindModeSchema),
    checkpointSource: HerdrRewindCheckpointSourceSchema.optional(),
  })
  .meta({ id: 'ProjectRewindPoint' })

const ProjectRewindInfoSchema = z
  .object({
    projectSlug: z.string(),
    target: z.string(),
    supported: z.boolean(),
    reason: z.string().optional(),
    agent: z.string().optional(),
    terminalAddress: z.string().optional(),
    canRestoreConversation: z.boolean(),
    canRestoreCode: z.boolean(),
    hasThreads: z.boolean().optional(),
    points: z.array(ProjectRewindPointSchema),
  })
  .meta({ id: 'ProjectRewindInfo' })

const ProjectRewindResultSchema = z
  .discriminatedUnion('ok', [
    z.object({
      ok: z.literal(true),
      projectSlug: z.string(),
      target: z.string(),
      mode: HerdrRewindModeSchema,
      rewoundMessageId: z.string(),
      restoredContent: z.string(),
      removedCount: z.number().int(),
      filesChanged: z.number().int(),
      terminalAddress: z.string(),
      replacedTerminal: z.string().optional(),
    }),
    z.object({
      ok: z.literal(false),
      code: z.string(),
      message: z.string(),
    }),
  ])
  .meta({ id: 'ProjectRewindResult' })

export const PROJECTS_TURN_CONTROL_MODELS = {
  ProjectMessageDeliveryMode: ProjectMessageDeliveryModeSchema,
  ProjectMessageDeliveryOutcome: ProjectMessageDeliveryOutcomeSchema,
  ProjectTargetQueuePauseReason: ProjectTargetQueuePauseReasonSchema,
  ProjectQueuedMessageSummary: ProjectQueuedMessageSummarySchema,
  ProjectTargetQueueState: ProjectTargetQueueStateSchema,
  ProjectStopTurnResult: ProjectStopTurnResultSchema,
  ProjectPromoteQueuedResult: ProjectPromoteQueuedResultSchema,
  ProjectCancelQueuedResult: ProjectCancelQueuedResultSchema,
  ProjectRewindPoint: ProjectRewindPointSchema,
  ProjectRewindInfo: ProjectRewindInfoSchema,
  ProjectRewindResult: ProjectRewindResultSchema,
} as const
