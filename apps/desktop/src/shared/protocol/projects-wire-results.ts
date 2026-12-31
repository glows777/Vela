/**
 * Zod v4 RPC result DTOs and secret-free live `ProjectBridgeEvent` wire schemas
 * for Vela Projects (`scope: 'projects'`).
 * Split from `projects-wire-schemas.ts` so every protocol module stays strictly `< 550`L.
 */

import { z } from 'zod'
import { ChatMessageSchema } from './canonical-models.ts'
import {
  HerdrApprovalSnapshotSchema,
  HerdrStatusSchema,
  HerdrTerminalSchema,
} from './herdr-wire-schemas.ts'
import { HerdrWorktreeInspectionSchema } from './herdr-worktree-schemas.ts'
import {
  PROJECTS_RESOURCE_MODELS,
  ProjectLibraryTreeResultSchema,
  ProjectMemoryFileSummarySchema,
} from './projects-wire-resources.ts'
import {
  PROJECTS_CORE_MODELS,
  ProjectEngineIdWireSchema,
  ProjectMainSessionRecordSchema,
  ProjectMessageSchema,
  ProjectNotificationEventSchema,
  ProjectP2PApprovalRequestSchema,
  ProjectP2PDeliveryReceiptSchema,
  ProjectP2PGrantSchema,
  ProjectRecordSchema,
  ProjectRepoWireSchema,
  ProjectRoleSchema,
  ProjectRoutineRunRecordSchema,
  ProjectSubscriptionSummarySchema,
  ProjectThreadProposalItemSchema,
  ProjectThreadProposalSchema,
  ProjectThreadRefSchema,
  ProjectThreadTodoSummarySchema,
  ProjectTurnStatusSchema,
} from './projects-wire-schemas.ts'
import {
  PROJECTS_TURN_CONTROL_MODELS,
  ProjectMessageDeliveryOutcomeSchema,
  ProjectQueuedMessageSummarySchema,
  ProjectTargetQueueStateSchema,
} from './projects-wire-turn-controls.ts'

const ProjectInfoResultSchema = z
  .object({
    project: ProjectRecordSchema,
    instructions: z.string(),
    threads: z.array(ProjectThreadRefSchema),
    pendingProposals: z.array(ProjectThreadProposalSchema),
    pendingP2PApprovals: z.array(ProjectP2PApprovalRequestSchema),
    p2pGrants: z.array(ProjectP2PGrantSchema),
    memoryFiles: z.array(ProjectMemoryFileSummarySchema).optional(),
    memoryOverviewError: z.string().optional(),
    libraryTree: ProjectLibraryTreeResultSchema.optional(),
    libraryOverviewError: z.string().optional(),
  })
  .meta({ id: 'ProjectInfoResult' })

const ProjectThreadsWithProposalsResultSchema = z
  .object({
    projectSlug: z.string(),
    threads: z.array(ProjectThreadRefSchema),
    proposals: z.array(ProjectThreadProposalSchema),
  })
  .meta({ id: 'ProjectThreadsWithProposalsResult' })

const ProjectReadThreadTerminalSummarySchema = z
  .object({
    address: z.string(),
    state: z.string(),
    status: HerdrStatusSchema.nullable(),
    turn: z.number().int(),
    exitCode: z.number().int().nullable(),
    signal: z.string().nullable(),
  })
  .meta({ id: 'ProjectReadThreadTerminalSummary' })

const ProjectReadThreadResultSchema = z
  .object({
    projectSlug: z.string(),
    thread: ProjectThreadRefSchema,
    terminal: ProjectReadThreadTerminalSummarySchema.nullable(),
    todo: ProjectThreadTodoSummarySchema.nullable(),
    messages: z.array(ChatMessageSchema),
    screen: z.string().optional(),
  })
  .meta({ id: 'ProjectReadThreadResult' })

const ProjectSteerThreadResultSchema = z
  .object({
    projectSlug: z.string(),
    threadId: z.string(),
    terminalAddress: z.string(),
    sent: z.boolean(),
    wokeThread: z.boolean(),
  })
  .meta({ id: 'ProjectSteerThreadResult' })

const ProjectMessagesPageResultSchema = z
  .object({
    projectSlug: z.string(),
    target: z.string(),
    messages: z.array(ProjectMessageSchema),
    hasMore: z.boolean(),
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

const ProjectSubscriptionsListResultSchema = z
  .object({
    projectSlug: z.string(),
    subscriptions: z.array(ProjectSubscriptionSummarySchema),
  })
  .meta({ id: 'ProjectSubscriptionsListResult' })

const ProjectPresenceViewResultSchema = z
  .object({
    projectSlug: z.string(),
    ok: z.boolean(),
  })
  .meta({ id: 'ProjectPresenceViewResult' })

const ProjectThreadApprovalSchema = z
  .object({
    projectSlug: z.string(),
    threadId: z.string(),
    terminalAddress: z.string(),
    version: z.number().int(),
    promptFingerprint: z.string(),
    snapshot: HerdrApprovalSnapshotSchema,
  })
  .meta({ id: 'ProjectThreadApproval' })

const ProjectResolveApprovalViaSchema = z
  .enum(['automatic_input', 'keys', 'send'])
  .meta({ id: 'ProjectResolveApprovalVia' })

const ProjectResolveApprovalResultSchema = z
  .object({
    ok: z.boolean(),
    via: ProjectResolveApprovalViaSchema,
    resolvedVersion: z.number().int(),
    promptFingerprint: z.string(),
  })
  .meta({ id: 'ProjectResolveApprovalResult' })

const ProjectBootstrapLinkedFolderSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    hostPath: z.string(),
  })
  .meta({ id: 'ProjectBootstrapLinkedFolder' })

const ProjectBootstrapContextDirsSchema = z
  .object({
    repos: z.array(ProjectRepoWireSchema),
    linkedFolders: z.array(ProjectBootstrapLinkedFolderSchema),
    projectDir: z.string().optional(),
  })
  .meta({ id: 'ProjectBootstrapContextDirs' })

const ProjectLaunchBootstrapContextSchema = z
  .object({
    role: ProjectRoleSchema,
    projectId: z.string(),
    projectSlug: z.string(),
    projectName: z.string(),
    projectDir: z.string(),
    instructionsFile: z.string(),
    memoryDir: z.string(),
    libraryDir: z.string(),
    nativeMountedDirs: z.array(z.string()),
    bootstrapContextDirs: ProjectBootstrapContextDirsSchema,
  })
  .meta({ id: 'ProjectLaunchBootstrapContext' })

const ProjectWorktreeSetupResultSchema = z
  .object({
    ran: z.boolean(),
    scriptPath: z.string().optional(),
    exitCode: z.number().int().nullable().optional(),
    stdout: z.string().optional(),
    stderr: z.string().optional(),
  })
  .meta({ id: 'ProjectWorktreeSetupResult' })

const ProjectCreatedWorktreeResultSchema = z
  .object({
    machine: z.string().nullable(),
    repoRoot: z.string(),
    worktreePath: z.string(),
    branchName: z.string(),
    baseRef: z.string(),
    setup: ProjectWorktreeSetupResultSchema,
  })
  .meta({ id: 'ProjectCreatedWorktreeResult' })

const ProjectLaunchMainResultSchema = z
  .object({
    project: ProjectRecordSchema,
    terminal: HerdrTerminalSchema,
    threadId: z.string(),
    engine: ProjectEngineIdWireSchema,
    argv: z.array(z.string()),
    env: z.record(z.string(), z.string()),
    bootstrapContext: ProjectLaunchBootstrapContextSchema,
  })
  .meta({ id: 'ProjectLaunchMainResult' })

const ProjectLaunchWorkerThreadResultSchema = z
  .object({
    project: ProjectRecordSchema,
    thread: ProjectThreadRefSchema,
    terminal: HerdrTerminalSchema,
    worktree: ProjectCreatedWorktreeResultSchema,
    argv: z.array(z.string()),
    env: z.record(z.string(), z.string()),
    bootstrapContext: ProjectLaunchBootstrapContextSchema,
  })
  .meta({ id: 'ProjectLaunchWorkerThreadResult' })

const ProjectTerminalSessionIdentitySchema = z
  .object({
    engine: ProjectEngineIdWireSchema,
    sessionId: z.string(),
    sessionLabel: z.string().optional(),
    tier: z.string().optional(),
    source: z.string().optional(),
    path: z.string().optional(),
  })
  .meta({ id: 'ProjectTerminalSessionIdentity' })

const ProjectAdoptTerminalResultSchema = z
  .object({
    project: ProjectRecordSchema,
    thread: ProjectThreadRefSchema,
    terminal: HerdrTerminalSchema,
    worktreeInspection: HerdrWorktreeInspectionSchema.nullable(),
    resolvedIdentity: ProjectTerminalSessionIdentitySchema.nullable(),
  })
  .meta({ id: 'ProjectAdoptTerminalResult' })

const ProjectHandoffMainResultSchema = z
  .object({
    project: ProjectRecordSchema,
    launched: ProjectLaunchMainResultSchema,
    previousMain: ProjectMainSessionRecordSchema.nullable(),
    bootstrapMessage: z.string(),
  })
  .meta({ id: 'ProjectHandoffMainResult' })

const ProjectStartProposedThreadResultSchema = z
  .object({
    proposal: ProjectThreadProposalSchema,
    item: ProjectThreadProposalItemSchema,
    launched: ProjectLaunchWorkerThreadResultSchema,
  })
  .meta({ id: 'ProjectStartProposedThreadResult' })

const ProjectStartAllProposedThreadFailureSchema = z
  .object({
    itemId: z.string(),
    title: z.string(),
    error: z.string(),
  })
  .meta({ id: 'ProjectStartAllProposedThreadFailure' })

const ProjectStartAllProposedThreadsResultSchema = z
  .object({
    proposal: ProjectThreadProposalSchema,
    started: z.array(ProjectLaunchWorkerThreadResultSchema),
    failed: z.array(ProjectStartAllProposedThreadFailureSchema),
  })
  .meta({ id: 'ProjectStartAllProposedThreadsResult' })

const ProjectSleepThreadModeSchema = z
  .enum(['sleep_service', 'zero_pty'])
  .meta({ id: 'ProjectSleepThreadMode' })

const ProjectSleepThreadResultSchema = z
  .discriminatedUnion('slept', [
    z.object({
      slept: z.literal(true),
      projectSlug: z.string(),
      threadId: z.string(),
      terminalAddress: z.string(),
      sessionLabel: z.string(),
      mode: ProjectSleepThreadModeSchema,
    }),
    z.object({
      slept: z.literal(false),
      projectSlug: z.string(),
      threadId: z.string(),
      terminalAddress: z.string(),
      reason: z.string(),
    }),
  ])
  .meta({ id: 'ProjectSleepThreadResult' })

const ProjectWakeThreadModeSchema = z
  .enum(['already_live', 'sleep_service', 'zero_pty_resume'])
  .meta({ id: 'ProjectWakeThreadMode' })

const ProjectWakeThreadResultSchema = z
  .discriminatedUnion('woken', [
    z.object({
      woken: z.literal(true),
      mode: ProjectWakeThreadModeSchema,
      thread: ProjectThreadRefSchema,
      terminal: HerdrTerminalSchema,
    }),
    z.object({
      woken: z.literal(false),
      reason: z.string(),
    }),
  ])
  .meta({ id: 'ProjectWakeThreadResult' })

const ProjectInstructionsReadResultSchema = z
  .object({
    projectSlug: z.string(),
    content: z.string(),
  })
  .meta({ id: 'ProjectInstructionsReadResult' })

const ProjectInstructionsWriteResultSchema = z
  .object({
    projectSlug: z.string(),
    saved: z.boolean(),
    length: z.number().int(),
  })
  .meta({ id: 'ProjectInstructionsWriteResult' })

const ProjectRemovedResultSchema = z
  .object({ removed: z.boolean() })
  .meta({ id: 'ProjectRemovedResult' })

const ProjectRevokedResultSchema = z
  .object({ revoked: z.boolean() })
  .meta({ id: 'ProjectRevokedResult' })

const ProjectReconcileMainStatusSchema = z
  .enum(['live', 'finished', 'missing', 'none', 'reattached'])
  .meta({ id: 'ProjectReconcileMainStatus' })

/**
 * Secret-free live Projects delta events pushed over Mobile Bridge WS (`event: "project"`).
 * Explicitly excludes raw process `env` maps and controller lock tokens.
 */
const ProjectBridgeEventSchema = z
  .discriminatedUnion('type', [
    z.object({
      type: z.literal('project_created'),
      project: ProjectRecordSchema,
    }),
    z.object({
      type: z.literal('project_updated'),
      project: ProjectRecordSchema,
    }),
    z.object({
      type: z.literal('project_deleted'),
      slug: z.string(),
    }),
    z.object({
      type: z.literal('main_launched'),
      projectSlug: z.string(),
      project: ProjectRecordSchema,
      threadId: z.string(),
      terminalAddress: z.string(),
      engine: ProjectEngineIdWireSchema,
    }),
    z.object({
      type: z.literal('main_handed_off'),
      projectSlug: z.string(),
      project: ProjectRecordSchema,
      threadId: z.string(),
      terminalAddress: z.string(),
      engine: ProjectEngineIdWireSchema,
      previousMain: ProjectMainSessionRecordSchema.nullable(),
    }),
    z.object({
      type: z.literal('thread_launched'),
      projectSlug: z.string(),
      thread: ProjectThreadRefSchema,
    }),
    z.object({
      type: z.literal('thread_adopted'),
      projectSlug: z.string(),
      thread: ProjectThreadRefSchema,
    }),
    z.object({
      type: z.literal('thread_resolved'),
      projectSlug: z.string(),
      thread: ProjectThreadRefSchema,
    }),
    z.object({
      type: z.literal('thread_reopened'),
      projectSlug: z.string(),
      thread: ProjectThreadRefSchema,
    }),
    z.object({
      type: z.literal('thread_worktree_cleaned'),
      projectSlug: z.string(),
      thread: ProjectThreadRefSchema,
    }),
    z.object({
      type: z.literal('thread_slept'),
      projectSlug: z.string(),
      threadId: z.string(),
      terminalAddress: z.string(),
      sessionLabel: z.string(),
      mode: ProjectSleepThreadModeSchema,
    }),
    z.object({
      type: z.literal('thread_woken'),
      projectSlug: z.string(),
      mode: ProjectWakeThreadModeSchema,
      thread: ProjectThreadRefSchema,
    }),
    z.object({
      type: z.literal('thread_todo_updated'),
      projectSlug: z.string(),
      threadId: z.string(),
      terminalAddress: z.string(),
      todo: ProjectThreadTodoSummarySchema.nullable(),
    }),
    z.object({
      type: z.literal('proposal_created'),
      proposal: ProjectThreadProposalSchema,
    }),
    z.object({
      type: z.literal('proposal_updated'),
      proposal: ProjectThreadProposalSchema,
    }),
    z.object({
      type: z.literal('approval_resolved'),
      projectSlug: z.string(),
      threadId: z.string(),
      resolvedVersion: z.number().int(),
      promptFingerprint: z.string(),
    }),
    z.object({
      type: z.literal('p2p_approval_requested'),
      request: ProjectP2PApprovalRequestSchema,
    }),
    z.object({
      type: z.literal('p2p_approval_resolved'),
      request: ProjectP2PApprovalRequestSchema,
      grant: ProjectP2PGrantSchema.optional(),
    }),
    z.object({
      type: z.literal('p2p_message_delivered'),
      receipt: ProjectP2PDeliveryReceiptSchema,
    }),
    z.object({
      type: z.literal('p2p_grants_revoked'),
      projectSlug: z.string(),
      removedGrants: z.number().int(),
    }),
    z.object({
      type: z.literal('routine_run'),
      record: ProjectRoutineRunRecordSchema,
    }),
    z.object({
      type: z.literal('project_notification'),
      notification: ProjectNotificationEventSchema,
    }),
    z.object({
      type: z.literal('project_message_appended'),
      projectSlug: z.string(),
      target: z.string(),
      message: ProjectMessageSchema,
    }),
    z.object({
      type: z.literal('project_subscriptions_changed'),
      projectSlug: z.string(),
      subscriptions: z.array(ProjectSubscriptionSummarySchema),
    }),
    z.object({
      type: z.literal('project_turn_state_changed'),
      projectSlug: z.string(),
      target: z.string(),
      status: ProjectTurnStatusSchema,
    }),
    z.object({
      type: z.literal('project_queue_changed'),
      projectSlug: z.string(),
      target: z.string(),
      queue: ProjectTargetQueueStateSchema,
    }),
    z.object({
      type: z.literal('project_messages_replaced'),
      projectSlug: z.string(),
      target: z.string(),
      messages: z.array(ProjectMessageSchema),
      hasMore: z.boolean(),
    }),
    z.object({
      type: z.literal('project_reconciled'),
      projectSlug: z.string(),
      mainStatus: ProjectReconcileMainStatusSchema,
      mainTerminalAddress: z.string().nullable(),
      addedThreads: z.array(ProjectThreadRefSchema),
      updatedThreads: z.array(ProjectThreadRefSchema),
      disappearedThreadIds: z.array(z.string()),
    }),
  ])
  .meta({ id: 'ProjectBridgeEvent' })

export type ProjectBridgeEvent = z.infer<typeof ProjectBridgeEventSchema>

export const PROJECTS_PROTOCOL_MODELS = {
  ...PROJECTS_CORE_MODELS,
  ...PROJECTS_RESOURCE_MODELS,
  ...PROJECTS_TURN_CONTROL_MODELS,
  ProjectInfoResult: ProjectInfoResultSchema,
  ProjectThreadsWithProposalsResult: ProjectThreadsWithProposalsResultSchema,
  ProjectReadThreadTerminalSummary: ProjectReadThreadTerminalSummarySchema,
  ProjectReadThreadResult: ProjectReadThreadResultSchema,
  ProjectSteerThreadResult: ProjectSteerThreadResultSchema,
  ProjectMessagesPageResult: ProjectMessagesPageResultSchema,
  ProjectSendMessageResult: ProjectSendMessageResultSchema,
  ProjectSubscriptionsListResult: ProjectSubscriptionsListResultSchema,
  ProjectPresenceViewResult: ProjectPresenceViewResultSchema,
  ProjectThreadApproval: ProjectThreadApprovalSchema,
  ProjectResolveApprovalVia: ProjectResolveApprovalViaSchema,
  ProjectResolveApprovalResult: ProjectResolveApprovalResultSchema,
  ProjectBootstrapLinkedFolder: ProjectBootstrapLinkedFolderSchema,
  ProjectBootstrapContextDirs: ProjectBootstrapContextDirsSchema,
  ProjectLaunchBootstrapContext: ProjectLaunchBootstrapContextSchema,
  ProjectWorktreeSetupResult: ProjectWorktreeSetupResultSchema,
  ProjectCreatedWorktreeResult: ProjectCreatedWorktreeResultSchema,
  ProjectLaunchMainResult: ProjectLaunchMainResultSchema,
  ProjectLaunchWorkerThreadResult: ProjectLaunchWorkerThreadResultSchema,
  ProjectTerminalSessionIdentity: ProjectTerminalSessionIdentitySchema,
  ProjectAdoptTerminalResult: ProjectAdoptTerminalResultSchema,
  ProjectHandoffMainResult: ProjectHandoffMainResultSchema,
  ProjectStartProposedThreadResult: ProjectStartProposedThreadResultSchema,
  ProjectStartAllProposedThreadFailure:
    ProjectStartAllProposedThreadFailureSchema,
  ProjectStartAllProposedThreadsResult:
    ProjectStartAllProposedThreadsResultSchema,
  ProjectSleepThreadMode: ProjectSleepThreadModeSchema,
  ProjectSleepThreadResult: ProjectSleepThreadResultSchema,
  ProjectWakeThreadMode: ProjectWakeThreadModeSchema,
  ProjectWakeThreadResult: ProjectWakeThreadResultSchema,
  ProjectInstructionsReadResult: ProjectInstructionsReadResultSchema,
  ProjectInstructionsWriteResult: ProjectInstructionsWriteResultSchema,
  ProjectRemovedResult: ProjectRemovedResultSchema,
  ProjectRevokedResult: ProjectRevokedResultSchema,
  ProjectReconcileMainStatus: ProjectReconcileMainStatusSchema,
  ProjectBridgeEvent: ProjectBridgeEventSchema,
} as const
