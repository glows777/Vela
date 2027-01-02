/**
 * Zod v4 wire DTO schemas for Projects v3 turn cancellation, visible Queue /
 * mid-turn Steer, and human message Rewind (`scope: 'projects'`).
 * Split from `projects-wire-results.ts` so every protocol module stays `< 550`L.
 */

import { z } from 'zod'
import { timestampMs } from './common.ts'
import { HerdrQueueAttachmentMetaSchema } from './herdr-queue-schemas.ts'
import {
  HerdrRewindCheckpointSourceSchema,
  HerdrRewindModeSchema,
  HerdrRewindPreviewSchema,
} from './herdr-rewind-schemas.ts'
import { PROJECT_DECISION_MAX_QUESTIONS } from './methods.ts'
import {
  NonEmptyIdentifierSchema,
  ProjectSlugSchema,
} from './projects-schemas.ts'
import { ProjectDecisionSelectionParamSchema } from './projects-wire-decisions.ts'
import {
  ProjectMessageSchema,
  ProjectTurnStatusSchema,
} from './projects-wire-schemas.ts'
import { routeByProjectKey } from './routing.ts'

export const ProjectMessageDeliveryModeSchema = z
  .enum(['queue', 'steer'])
  .meta({ id: 'ProjectMessageDeliveryMode' })

const ProjectMessageDeliveryOutcomeSchema = z
  .enum(['delivered', 'steered', 'queued'])
  .meta({ id: 'ProjectMessageDeliveryOutcome' })

const ProjectTargetQueuePauseReasonSchema = z
  .enum(['interrupted', 'blocked', 'error'])
  .meta({ id: 'ProjectTargetQueuePauseReason' })

const ProjectQueuedMessageSummarySchema = z
  .object({
    id: z.string(),
    content: z.string(),
    createdAt: timestampMs(),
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

const ProjectMessagesPageResultSchema = z
  .object({
    projectSlug: z.string(),
    target: z.string(),
    messages: z.array(ProjectMessageSchema),
    hasMore: z.boolean(),
    pendingDecisionMessages: z.array(ProjectMessageSchema).optional(),
    turnStatus: ProjectTurnStatusSchema.nullable().optional(),
    queue: ProjectTargetQueueStateSchema.nullable().optional(),
  })
  .meta({ id: 'ProjectMessagesPageResult' })

const ProjectSendMessageResultSchema = z
  .object({
    projectSlug: z.string(),
    target: z.string(),
    message: ProjectMessageSchema.optional(),
    delivery: ProjectMessageDeliveryOutcomeSchema.optional(),
    queuedItem: ProjectQueuedMessageSummarySchema.optional(),
  })
  .meta({ id: 'ProjectSendMessageResult' })

const ProjectSubmitDecisionResultSchema = z
  .object({
    projectSlug: z.string(),
    message: ProjectMessageSchema,
    replyMessage: ProjectMessageSchema,
  })
  .meta({ id: 'ProjectSubmitDecisionResult' })

export const PROJECTS_TURN_CONTROL_MODELS = {
  ProjectMessageDeliveryMode: ProjectMessageDeliveryModeSchema,
  ProjectMessageDeliveryOutcome: ProjectMessageDeliveryOutcomeSchema,
  ProjectTargetQueuePauseReason: ProjectTargetQueuePauseReasonSchema,
  ProjectQueuedMessageSummary: ProjectQueuedMessageSummarySchema,
  ProjectTargetQueueState: ProjectTargetQueueStateSchema,
  ProjectMessagesPageResult: ProjectMessagesPageResultSchema,
  ProjectSendMessageResult: ProjectSendMessageResultSchema,
  ProjectSubmitDecisionResult: ProjectSubmitDecisionResultSchema,
  ProjectStopTurnResult: ProjectStopTurnResultSchema,
  ProjectPromoteQueuedResult: ProjectPromoteQueuedResultSchema,
  ProjectCancelQueuedResult: ProjectCancelQueuedResultSchema,
  ProjectRewindPoint: ProjectRewindPointSchema,
  ProjectRewindInfo: ProjectRewindInfoSchema,
  ProjectRewindResult: ProjectRewindResultSchema,
} as const

const LOCAL_AND_BRIDGE = ['local-electron-only', 'bridge'] as const

export const PROJECTS_TURN_CONTROL_METHODS = {
  submitProjectDecision: {
    exposure: LOCAL_AND_BRIDGE,
    routing: routeByProjectKey(),
    swift: {
      name: 'submitProjectDecision',
      timeoutSeconds: 45,
      waitForReconnect: true,
    },
    params: z.object({
      method: z.literal('submitProjectDecision'),
      projectSlug: ProjectSlugSchema,
      messageId: NonEmptyIdentifierSchema,
      selections: z
        .array(ProjectDecisionSelectionParamSchema)
        .min(1)
        .max(PROJECT_DECISION_MAX_QUESTIONS),
    }),
    result: ProjectSubmitDecisionResultSchema,
  },
  stopTurn: {
    exposure: LOCAL_AND_BRIDGE,
    routing: routeByProjectKey('terminal-address-field'),
    swift: { name: 'stopProjectTurn' },
    params: z.object({
      method: z.literal('stopTurn'),
      projectSlug: ProjectSlugSchema,
      target: NonEmptyIdentifierSchema.optional().default('channel'),
    }),
    result: ProjectStopTurnResultSchema,
  },
  promoteQueuedMessage: {
    exposure: LOCAL_AND_BRIDGE,
    routing: routeByProjectKey(),
    swift: { name: 'promoteQueuedProjectMessage', timeoutSeconds: 45 },
    params: z.object({
      method: z.literal('promoteQueuedMessage'),
      projectSlug: ProjectSlugSchema,
      target: NonEmptyIdentifierSchema.optional().default('channel'),
      itemId: NonEmptyIdentifierSchema.optional(),
    }),
    result: ProjectPromoteQueuedResultSchema,
  },
  cancelQueuedMessage: {
    exposure: LOCAL_AND_BRIDGE,
    routing: routeByProjectKey(),
    swift: { name: 'cancelQueuedProjectMessage' },
    params: z.object({
      method: z.literal('cancelQueuedMessage'),
      projectSlug: ProjectSlugSchema,
      target: NonEmptyIdentifierSchema.optional().default('channel'),
      itemId: NonEmptyIdentifierSchema.optional(),
    }),
    result: ProjectCancelQueuedResultSchema,
  },
  listRewindPoints: {
    exposure: LOCAL_AND_BRIDGE,
    routing: routeByProjectKey('terminal-address-field'),
    swift: { name: 'listProjectRewindPoints' },
    params: z.object({
      method: z.literal('listRewindPoints'),
      projectSlug: ProjectSlugSchema,
      target: NonEmptyIdentifierSchema.optional().default('channel'),
    }),
    result: ProjectRewindInfoSchema,
  },
  previewRewind: {
    exposure: LOCAL_AND_BRIDGE,
    routing: routeByProjectKey(),
    swift: { name: 'previewProjectRewind' },
    params: z.object({
      method: z.literal('previewRewind'),
      projectSlug: ProjectSlugSchema,
      target: NonEmptyIdentifierSchema.optional().default('channel'),
      messageId: NonEmptyIdentifierSchema,
    }),
    result: HerdrRewindPreviewSchema,
  },
  rewindMessage: {
    exposure: LOCAL_AND_BRIDGE,
    routing: routeByProjectKey('rewind-message'),
    swift: { name: 'rewindProjectMessage', timeoutSeconds: 45 },
    params: z.object({
      method: z.literal('rewindMessage'),
      projectSlug: ProjectSlugSchema,
      target: NonEmptyIdentifierSchema.optional().default('channel'),
      messageId: NonEmptyIdentifierSchema,
      mode: HerdrRewindModeSchema.optional().default('conversation'),
    }),
    result: ProjectRewindResultSchema,
  },
} as const
