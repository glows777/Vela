/**
 * Zod v4 domain wire DTO schemas for Vela Projects core records, threads,
 * proposals, routines, notifications, and P2P messaging (`scope: 'projects'`).
 * Memory & Library wire schemas live in `projects-wire-resources.ts` so every
 * protocol module stays strictly `< 550`L.
 */

import { z } from 'zod'
import { CanonicalDisplaySegmentSchema } from './canonical-models.ts'

export const ProjectRoleSchema = z
  .enum(['main', 'thread'])
  .meta({ id: 'ProjectRole' })

export const ProjectEngineIdWireSchema = z
  .enum(['claude', 'codex', 'agy', 'pi', 'vela'])
  .meta({ id: 'ProjectEngineId' })

const ProjectEngineTargetWireSchema = z
  .object({
    engine: ProjectEngineIdWireSchema,
    model: z.string().optional(),
    effort: z.string().optional(),
  })
  .meta({ id: 'ProjectEngineTarget' })

const ProjectEngineDefaultsWireSchema = z
  .object({
    coordinator: ProjectEngineTargetWireSchema,
    defaultThread: ProjectEngineTargetWireSchema,
  })
  .meta({ id: 'ProjectEngineDefaults' })

export const ProjectRepoWireSchema = z
  .object({
    id: z.string(),
    path: z.string(),
    machine: z.string().nullable(),
    defaultBranch: z.string(),
    label: z.string().optional(),
  })
  .meta({ id: 'ProjectRepo' })

export const ProjectMainSessionRecordSchema = z
  .object({
    id: z.string(),
    terminalAddress: z.string(),
    engine: ProjectEngineIdWireSchema,
    model: z.string().optional(),
    effort: z.string().optional(),
    startedAt: z.number().int(),
    handedOffAt: z.number().int(),
    reason: z.string().optional(),
    readOnly: z.boolean(),
  })
  .meta({ id: 'ProjectMainSessionRecord' })

export const ProjectRecordSchema = z
  .object({
    schemaVersion: z.number().int(),
    id: z.string(),
    slug: z.string(),
    name: z.string(),
    goal: z.string(),
    repos: z.array(ProjectRepoWireSchema),
    engineDefaults: ProjectEngineDefaultsWireSchema,
    useAccountMemory: z.boolean(),
    p2pEnabled: z.boolean(),
    autoSleepIdleThreads: z.boolean(),
    worktreeSetupScript: z.string(),
    pinned: z.boolean(),
    archived: z.boolean(),
    mainTerminalAddress: z.string().nullable(),
    previousMainSessions: z.array(ProjectMainSessionRecordSchema).optional(),
    createdAt: z.number().int(),
    updatedAt: z.number().int(),
  })
  .meta({ id: 'ProjectRecord' })

const ProjectThreadStatusSchema = z
  .enum(['waiting_human', 'working', 'ready_for_review', 'done'])
  .meta({ id: 'ProjectThreadStatus' })

const ProjectThreadTodoStatusSchema = z
  .enum(['pending', 'in_progress', 'completed'])
  .meta({ id: 'ProjectThreadTodoStatus' })

const ProjectThreadTodoItemSchema = z
  .object({
    id: z.string().optional(),
    text: z.string(),
    status: ProjectThreadTodoStatusSchema,
    activeForm: z.string().optional(),
  })
  .meta({ id: 'ProjectThreadTodoItem' })

export const ProjectThreadTodoSummarySchema = z
  .object({
    completed: z.number().int(),
    total: z.number().int(),
    items: z.array(ProjectThreadTodoItemSchema),
  })
  .meta({ id: 'ProjectThreadTodoSummary' })

const ProjectThreadOriginSchema = z
  .enum(['main_spawn', 'main_propose', 'manual', 'adopted', 'routine'])
  .meta({ id: 'ProjectThreadOrigin' })

export const ProjectThreadRefSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    rootMessageId: z.string().optional(),
    terminalAddress: z.string(),
    machine: z.string().nullable(),
    engine: ProjectEngineIdWireSchema,
    sessionLabel: z.string().optional(),
    repoId: z.string().optional(),
    worktreePath: z.string().optional(),
    cwd: z.string().optional(),
    branch: z.string().optional(),
    baseRef: z.string().optional(),
    origin: ProjectThreadOriginSchema.optional(),
    proposalId: z.string().optional(),
    status: ProjectThreadStatusSchema,
    pinned: z.boolean(),
    createdAt: z.number().int(),
    updatedAt: z.number().int(),
    archivedAt: z.number().int().optional(),
    worktreeCleanedAt: z.number().int().optional(),
  })
  .meta({ id: 'ProjectThreadRef' })

const ProjectAttachedOutputKindSchema = z
  .enum(['artifact', 'file', 'url'])
  .meta({ id: 'ProjectAttachedOutputKind' })

const ProjectAttachedOutputSchema = z
  .object({
    kind: ProjectAttachedOutputKindSchema,
    label: z.string(),
    pathOrUrl: z.string(),
    description: z.string().optional(),
  })
  .meta({ id: 'ProjectAttachedOutput' })

const ProjectMessageAuthorSchema = z
  .discriminatedUnion('kind', [
    z.object({ kind: z.literal('human') }),
    z.object({
      kind: z.literal('coordinator'),
      threadId: z.string().optional(),
    }),
    z.object({
      kind: z.literal('thread'),
      threadId: z.string(),
      threadTitle: z.string().optional(),
    }),
    z.object({ kind: z.literal('system') }),
  ])
  .meta({ id: 'ProjectMessageAuthor' })

const ProjectQuotedMessageSnapshotSchema = z
  .object({
    id: z.string(),
    authorKind: z.enum(['human', 'coordinator', 'thread', 'system']),
    content: z.string(),
    timestamp: z.number().int(),
  })
  .meta({ id: 'ProjectQuotedMessageSnapshot' })

export const ProjectMessageSchema = z
  .object({
    id: z.string(),
    projectSlug: z.string(),
    target: z.string(),
    author: ProjectMessageAuthorSchema,
    content: z.string(),
    timestamp: z.number().int(),
    quotedMessageId: z.string().optional(),
    quotedMessage: ProjectQuotedMessageSnapshotSchema.optional(),
    attachedOutputs: z.array(ProjectAttachedOutputSchema).optional(),
    notify: z.boolean().optional(),
    displaySegments: z.array(CanonicalDisplaySegmentSchema).optional(),
  })
  .meta({ id: 'ProjectMessage' })

const ProjectTurnPhaseSchema = z
  .enum([
    'waking',
    'working',
    'nudging',
    'holding',
    'silent',
    'completed',
    'stopped',
    'error',
  ])
  .meta({ id: 'ProjectTurnPhase' })

export const ProjectTurnStatusSchema = z
  .object({
    projectSlug: z.string(),
    target: z.string(),
    phase: ProjectTurnPhaseSchema,
    wakeId: z.string().optional(),
    reason: z.string().optional(),
    nudgeCount: z.number().int().optional(),
    startedAt: z.number().int().optional(),
    updatedAt: z.number().int(),
    durationMs: z.number().int().optional(),
    error: z.string().optional(),
  })
  .meta({ id: 'ProjectTurnStatus' })

const PrActivityEventKindWireSchema = z
  .enum([
    'ci_status',
    'review_comment',
    'issue_comment',
    'review_state',
    'merged',
    'closed',
  ])
  .meta({ id: 'PrActivityEventKind' })

export const ProjectSubscriptionSummarySchema = z
  .discriminatedUnion('kind', [
    z.object({
      id: z.string(),
      kind: z.literal('pr'),
      projectSlug: z.string(),
      threadId: z.string(),
      repo: z.string(),
      prNumber: z.number().int(),
      events: z.array(PrActivityEventKindWireSchema),
      intervalSec: z.number().int(),
      createdAt: z.number().int(),
      lastPolledAt: z.number().int().nullable(),
      state: z.string(),
      merged: z.boolean(),
      title: z.string(),
      ciStatus: z.string().nullable(),
      reviewState: z.string().nullable(),
    }),
    z.object({
      id: z.string(),
      kind: z.literal('url'),
      projectSlug: z.string(),
      threadId: z.string(),
      url: z.string(),
      intervalSec: z.number().int(),
      matchHint: z.string().optional(),
      createdAt: z.number().int(),
      lastPolledAt: z.number().int().nullable(),
      lastStatus: z.number().int(),
      lastHash: z.string(),
    }),
  ])
  .meta({ id: 'ProjectSubscriptionSummary' })

const ProjectThreadProposalItemStatusSchema = z
  .enum(['pending', 'started', 'dismissed', 'failed'])
  .meta({ id: 'ProjectThreadProposalItemStatus' })

export const ProjectThreadProposalItemSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    description: z.string().optional(),
    prompt: z.string().optional(),
    quoteMessageId: z.string().optional(),
    repoId: z.string().optional(),
    repoPath: z.string().optional(),
    machine: z.string().nullable().optional(),
    branchName: z.string().optional(),
    baseRef: z.string().optional(),
    engine: ProjectEngineTargetWireSchema.optional(),
    status: ProjectThreadProposalItemStatusSchema,
    threadId: z.string().optional(),
    error: z.string().optional(),
    startedAt: z.number().int().optional(),
    dismissedAt: z.number().int().optional(),
  })
  .meta({ id: 'ProjectThreadProposalItem' })

const ProjectThreadProposalStatusSchema = z
  .enum(['pending', 'resolved', 'dismissed'])
  .meta({ id: 'ProjectThreadProposalStatus' })

export const ProjectThreadProposalSchema = z
  .object({
    id: z.string(),
    projectSlug: z.string(),
    summary: z.string().optional(),
    createdByThreadId: z.string().optional(),
    quoteMessageId: z.string().optional(),
    status: ProjectThreadProposalStatusSchema,
    items: z.array(ProjectThreadProposalItemSchema),
    createdAt: z.number().int(),
    updatedAt: z.number().int(),
  })
  .meta({ id: 'ProjectThreadProposal' })

const ProjectRoutineTriggerWireSchema = z
  .discriminatedUnion('kind', [
    z.object({
      kind: z.literal('cron'),
      expression: z.string(),
      timezone: z.string().optional(),
    }),
    z.object({
      kind: z.literal('webhook'),
      event: z.string(),
      repo: z.string().optional(),
      filter: z.string().optional(),
    }),
  ])
  .meta({ id: 'ProjectRoutineTrigger' })

const ProjectRoutineRunStatusSchema = z
  .enum(['ok', 'no_output', 'error'])
  .meta({ id: 'ProjectRoutineRunStatus' })

const ProjectRoutineTriggerKindSchema = z
  .enum(['cron', 'webhook', 'manual'])
  .meta({ id: 'ProjectRoutineTriggerKind' })

export const ProjectRoutineTargetSchema = z
  .enum(['main', 'thread'])
  .meta({ id: 'ProjectRoutineTarget' })

const ProjectRoutineSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    prompt: z.string(),
    enabled: z.boolean(),
    trigger: ProjectRoutineTriggerWireSchema,
    engine: ProjectEngineTargetWireSchema.optional(),
    target: ProjectRoutineTargetSchema.optional(),
    lastRunAt: z.number().int().optional(),
    lastRunStatus: ProjectRoutineRunStatusSchema.optional(),
    lastRunSummary: z.string().optional(),
    createdAt: z.number().int(),
    updatedAt: z.number().int(),
  })
  .meta({ id: 'ProjectRoutine' })

export const ProjectRoutineRunRecordSchema = z
  .object({
    id: z.string(),
    projectSlug: z.string(),
    routineId: z.string(),
    routineName: z.string(),
    triggerKind: ProjectRoutineTriggerKindSchema,
    startedAt: z.number().int(),
    finishedAt: z.number().int(),
    status: ProjectRoutineRunStatusSchema,
    silent: z.boolean(),
    output: z.string().optional(),
    error: z.string().optional(),
    threadId: z.string().optional(),
    terminalAddress: z.string().optional(),
  })
  .meta({ id: 'ProjectRoutineRunRecord' })

const ProjectRoutinesListResultSchema = z
  .object({
    routines: z.array(ProjectRoutineSchema),
    recentRuns: z.array(ProjectRoutineRunRecordSchema),
  })
  .meta({ id: 'ProjectRoutinesListResult' })

const ProjectNotificationKindSchema = z
  .enum(['waiting_human', 'completed', 'failed', 'routine'])
  .meta({ id: 'ProjectNotificationKind' })

const ProjectNotificationItemSchema = z
  .object({
    threadId: z.string().optional(),
    threadTitle: z.string().optional(),
    terminalAddress: z.string().optional(),
    routineId: z.string().optional(),
    routineName: z.string().optional(),
    engine: ProjectEngineIdWireSchema.optional(),
    kind: ProjectNotificationKindSchema,
    summary: z.string(),
    observedAt: z.number().int(),
  })
  .meta({ id: 'ProjectNotificationItem' })

export const ProjectNotificationEventSchema = z
  .object({
    id: z.string(),
    projectSlug: z.string(),
    projectId: z.string(),
    projectName: z.string(),
    kind: ProjectNotificationKindSchema,
    title: z.string(),
    body: z.string(),
    count: z.number().int(),
    waitingCount: z.number().int(),
    completedCount: z.number().int(),
    failedCount: z.number().int(),
    items: z.array(ProjectNotificationItemSchema),
    createdAt: z.number().int(),
  })
  .meta({ id: 'ProjectNotificationEvent' })

export const ProjectP2PGrantSchema = z
  .object({
    key: z.string(),
    projects: z.array(z.string()),
    grantedAt: z.number().int(),
    grantedBy: z.string(),
  })
  .meta({ id: 'ProjectP2PGrant' })

const ProjectP2PMessageModeSchema = z
  .enum(['notify', 'ask'])
  .meta({ id: 'ProjectP2PMessageMode' })

export const ProjectP2PApprovalDecisionSchema = z
  .enum(['allow_once', 'always_allow', 'deny'])
  .meta({ id: 'ProjectP2PApprovalDecision' })

const ProjectP2PApprovalStatusSchema = z
  .enum([
    'pending',
    'allowed_once',
    'always_allowed',
    'denied',
    'revoked',
    'expired',
  ])
  .meta({ id: 'ProjectP2PApprovalStatus' })

export const ProjectP2PApprovalRequestSchema = z
  .object({
    id: z.string(),
    fromProjectSlug: z.string(),
    toProjectSlug: z.string(),
    fromThreadId: z.string().optional(),
    mode: ProjectP2PMessageModeSchema,
    body: z.string(),
    correlationId: z.string(),
    hop: z.number().int(),
    createdAt: z.number().int(),
    resolvedAt: z.number().int().optional(),
    decision: ProjectP2PApprovalDecisionSchema.optional(),
    status: ProjectP2PApprovalStatusSchema,
  })
  .meta({ id: 'ProjectP2PApprovalRequest' })

const ProjectP2PDeliveryStatusSchema = z
  .enum(['delivered', 'pending_approval', 'denied', 'replied'])
  .meta({ id: 'ProjectP2PDeliveryStatus' })

export const ProjectP2PDeliveryReceiptSchema = z
  .object({
    status: ProjectP2PDeliveryStatusSchema,
    mode: ProjectP2PMessageModeSchema,
    fromProjectSlug: z.string(),
    toProjectSlug: z.string(),
    correlationId: z.string(),
    hop: z.number().int(),
    deliveredAt: z.number().int().optional(),
    targetMainTerminalAddress: z.string().optional(),
    wokeTargetMain: z.boolean().optional(),
    launchedTargetMain: z.boolean().optional(),
    approvalRequest: ProjectP2PApprovalRequestSchema.optional(),
    reply: z.string().optional(),
    repliedAt: z.number().int().optional(),
    repliedByThreadId: z.string().optional(),
  })
  .meta({ id: 'ProjectP2PDeliveryReceipt' })

const ProjectP2PReplyResultSchema = z
  .object({
    correlationId: z.string(),
    fromProjectSlug: z.string(),
    toProjectSlug: z.string(),
    repliedAt: z.number().int(),
    matchedPendingAsk: z.boolean(),
  })
  .meta({ id: 'ProjectP2PReplyResult' })

const ProjectP2PResolveApprovalResultSchema = z
  .object({
    approval: ProjectP2PApprovalRequestSchema,
    grant: ProjectP2PGrantSchema.optional(),
    delivery: ProjectP2PDeliveryReceiptSchema.optional(),
  })
  .meta({ id: 'ProjectP2PResolveApprovalResult' })

export const PROJECTS_CORE_MODELS = {
  ProjectRole: ProjectRoleSchema,
  ProjectEngineId: ProjectEngineIdWireSchema,
  ProjectEngineTarget: ProjectEngineTargetWireSchema,
  ProjectEngineDefaults: ProjectEngineDefaultsWireSchema,
  ProjectRepo: ProjectRepoWireSchema,
  ProjectMainSessionRecord: ProjectMainSessionRecordSchema,
  ProjectRecord: ProjectRecordSchema,
  ProjectThreadStatus: ProjectThreadStatusSchema,
  ProjectThreadTodoStatus: ProjectThreadTodoStatusSchema,
  ProjectThreadTodoItem: ProjectThreadTodoItemSchema,
  ProjectThreadTodoSummary: ProjectThreadTodoSummarySchema,
  ProjectThreadOrigin: ProjectThreadOriginSchema,
  ProjectThreadRef: ProjectThreadRefSchema,
  ProjectAttachedOutputKind: ProjectAttachedOutputKindSchema,
  ProjectAttachedOutput: ProjectAttachedOutputSchema,
  ProjectMessageAuthor: ProjectMessageAuthorSchema,
  ProjectQuotedMessageSnapshot: ProjectQuotedMessageSnapshotSchema,
  ProjectMessage: ProjectMessageSchema,
  ProjectTurnPhase: ProjectTurnPhaseSchema,
  ProjectTurnStatus: ProjectTurnStatusSchema,
  PrActivityEventKind: PrActivityEventKindWireSchema,
  ProjectSubscriptionSummary: ProjectSubscriptionSummarySchema,
  ProjectThreadProposalItemStatus: ProjectThreadProposalItemStatusSchema,
  ProjectThreadProposalItem: ProjectThreadProposalItemSchema,
  ProjectThreadProposalStatus: ProjectThreadProposalStatusSchema,
  ProjectThreadProposal: ProjectThreadProposalSchema,
  ProjectRoutineTrigger: ProjectRoutineTriggerWireSchema,
  ProjectRoutineTarget: ProjectRoutineTargetSchema,
  ProjectRoutineRunStatus: ProjectRoutineRunStatusSchema,
  ProjectRoutineTriggerKind: ProjectRoutineTriggerKindSchema,
  ProjectRoutine: ProjectRoutineSchema,
  ProjectRoutineRunRecord: ProjectRoutineRunRecordSchema,
  ProjectRoutinesListResult: ProjectRoutinesListResultSchema,
  ProjectNotificationKind: ProjectNotificationKindSchema,
  ProjectNotificationItem: ProjectNotificationItemSchema,
  ProjectNotificationEvent: ProjectNotificationEventSchema,
  ProjectP2PGrant: ProjectP2PGrantSchema,
  ProjectP2PMessageMode: ProjectP2PMessageModeSchema,
  ProjectP2PApprovalDecision: ProjectP2PApprovalDecisionSchema,
  ProjectP2PApprovalStatus: ProjectP2PApprovalStatusSchema,
  ProjectP2PApprovalRequest: ProjectP2PApprovalRequestSchema,
  ProjectP2PDeliveryStatus: ProjectP2PDeliveryStatusSchema,
  ProjectP2PDeliveryReceipt: ProjectP2PDeliveryReceiptSchema,
  ProjectP2PReplyResult: ProjectP2PReplyResultSchema,
  ProjectP2PResolveApprovalResult: ProjectP2PResolveApprovalResultSchema,
} as const
