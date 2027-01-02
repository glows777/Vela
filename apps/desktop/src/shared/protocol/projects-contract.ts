/**
 * Zod v4 Control Plane RPC contract for Vela Projects v3 (`scope: 'projects'`).
 *
 * Mounted once onto `HostServiceRouter` to drive:
 * - Mobile Bridge WebSocket (`scope: 'projects'`, paired device Bearer token)
 *   + generated Swift `ProjectsProtocol.generated.swift`
 * - Local Electron IPC (`local-electron-only`) for Desktop UI
 *
 * Agent-side project operations use the dedicated Streamable HTTP
 * `vela-project-mcp` server (`POST /mcp` locally and `POST /v1/projects/mcp`
 * on Host Bridge) with scoped `vpt_*` tokens and `authorizeProjectMcpToolCall`.
 *
 * Exposure policy:
 * - `LOCAL_AND_BRIDGE`: paired human controller operations (`assertBridgeAllowedProjectsRequest`
 *   blocks host-path `library` mutations on `bridge`).
 * - `LOCAL_ONLY`: destructive host filesystem deletion (`deleteProject`).
 */

import { z } from 'zod'
import {
  defineRoutedRpcContract,
  type InferContractParamsUnion,
  type MethodsWithRoutingKind,
} from './contract.ts'
import { HerdrAttachmentsListSchema } from './herdr-queue-schemas.ts'
import { type PROJECTS_METHODS, PROJECTS_REQUEST } from './methods.ts'
import {
  NonEmptyIdentifierSchema,
  NonEmptyTextSchema,
  PROJECT_MUTABLE_FIELDS,
  ProjectAttachedOutputParamSchema,
  ProjectEngineDefaultsPatchSchema,
  ProjectEngineIdSchema,
  ProjectEngineTargetPatchSchema,
  ProjectInstructionsParamsSchema,
  ProjectLibraryParamsSchema,
  ProjectMemoryParamsSchema,
  ProjectMessageParamsSchema,
  ProjectPresenceViewSchema,
  ProjectRoutinesParamsSchema,
  ProjectRoutineUpsertInputSchema,
  ProjectSlugSchema,
  ProjectUpdatePatchSchema,
  SafeTextSchema,
  StartProposedOverridesSchema,
  ThreadApprovalActionSchema,
} from './projects-schemas.ts'
import { PROJECTS_MAINTENANCE_METHODS } from './projects-wire-maintenance.ts'
import { PROJECTS_PROTOCOL_MODELS } from './projects-wire-results.ts'
import {
  PROJECTS_TURN_CONTROL_METHODS,
  ProjectMessageDeliveryModeSchema,
} from './projects-wire-turn-controls.ts'
import {
  type ProjectsRoutingPolicy,
  routeByProjectKey,
  routeCustom,
  routeLocalOnly,
} from './routing.ts'

const LOCAL_AND_BRIDGE = ['local-electron-only', 'bridge'] as const
const LOCAL_ONLY = 'local-electron-only' as const

export const projectsRpcContract =
  defineRoutedRpcContract<ProjectsRoutingPolicy>()({
    scope: 'projects',
    channel: PROJECTS_REQUEST,
    label: 'Projects RPC',
    preloadDefault: 'forward-object',
    methods: {
      info: {
        exposure: LOCAL_AND_BRIDGE,
        routing: routeByProjectKey('project-info'),
        swift: { name: 'projectInfo' },
        params: z.object({
          method: z.literal('info'),
          projectSlug: ProjectSlugSchema.optional(),
          includeOverview: z.boolean().optional(),
        }),
        result: PROJECTS_PROTOCOL_MODELS.ProjectInfoResult,
      },
      listProjects: {
        exposure: LOCAL_AND_BRIDGE,
        routing: routeCustom(
          'aggregates local and connected remote hosts when hostId is omitted',
          'project-list',
        ),
        params: z.object({
          method: z.literal('listProjects'),
          includeArchived: z.boolean().optional(),
        }),
        result: z.array(PROJECTS_PROTOCOL_MODELS.ProjectRecord),
      },
      createProject: {
        exposure: LOCAL_AND_BRIDGE,
        routing: routeByProjectKey('project', 'slug'),
        params: z.object({
          method: z.literal('createProject'),
          name: NonEmptyTextSchema('project name', 256),
          slug: ProjectSlugSchema.optional(),
          ...PROJECT_MUTABLE_FIELDS,
        }),
        result: PROJECTS_PROTOCOL_MODELS.ProjectRecord,
      },
      updateProject: {
        exposure: LOCAL_AND_BRIDGE,
        routing: routeByProjectKey('project'),
        params: z.object({
          method: z.literal('updateProject'),
          projectSlug: ProjectSlugSchema,
          patch: ProjectUpdatePatchSchema,
        }),
        result: PROJECTS_PROTOCOL_MODELS.ProjectRecord,
      },
      archiveProject: {
        exposure: LOCAL_AND_BRIDGE,
        routing: routeByProjectKey('project'),
        params: z.object({
          method: z.literal('archiveProject'),
          projectSlug: ProjectSlugSchema,
        }),
        result: PROJECTS_PROTOCOL_MODELS.ProjectRecord,
      },
      unarchiveProject: {
        exposure: LOCAL_AND_BRIDGE,
        routing: routeByProjectKey('project'),
        params: z.object({
          method: z.literal('unarchiveProject'),
          projectSlug: ProjectSlugSchema,
        }),
        result: PROJECTS_PROTOCOL_MODELS.ProjectRecord,
      },
      deleteProject: {
        exposure: LOCAL_ONLY,
        routing: routeLocalOnly({
          rejectMessage:
            "Method 'deleteProject' is restricted to local projects.",
        }),
        params: z.object({
          method: z.literal('deleteProject'),
          projectSlug: ProjectSlugSchema,
          cleanupWorktrees: z.boolean().optional(),
        }),
        result: PROJECTS_PROTOCOL_MODELS.ProjectDeletedResult,
      },
      launchMain: {
        exposure: LOCAL_AND_BRIDGE,
        routing: routeByProjectKey('launch-like'),
        swift: 'scope-only' as const,
        params: z.object({
          method: z.literal('launchMain'),
          projectSlug: ProjectSlugSchema,
          title: NonEmptyTextSchema('title', 256).optional(),
          engineOverride: ProjectEngineTargetPatchSchema.optional(),
          initialPrompt: SafeTextSchema('initialPrompt', 64_000).optional(),
          bypassPermissions: z.boolean().optional(),
        }),
        result: PROJECTS_PROTOCOL_MODELS.ProjectLaunchMainResult,
      },
      threads: {
        exposure: LOCAL_AND_BRIDGE,
        routing: routeByProjectKey('threads'),
        swift: {
          name: 'listProjectThreadsWithProposals',
          fixedArgs: { includeProposals: 'true' },
        },
        params: z.object({
          method: z.literal('threads'),
          projectSlug: ProjectSlugSchema.optional(),
          includeProposals: z.boolean().optional(),
        }),
        result: PROJECTS_PROTOCOL_MODELS.ProjectThreadsWithProposalsResult,
      },
      startProposedThread: {
        exposure: LOCAL_AND_BRIDGE,
        routing: routeByProjectKey('start-proposed'),
        swift: 'scope-only' as const,
        params: z.object({
          method: z.literal('startProposedThread'),
          projectSlug: ProjectSlugSchema,
          proposalId: NonEmptyIdentifierSchema,
          itemId: NonEmptyIdentifierSchema,
          overrides: StartProposedOverridesSchema.optional(),
        }),
        result: PROJECTS_PROTOCOL_MODELS.ProjectStartProposedThreadResult,
      },
      dismissProposedThread: {
        exposure: LOCAL_AND_BRIDGE,
        routing: routeByProjectKey(),
        params: z.object({
          method: z.literal('dismissProposedThread'),
          projectSlug: ProjectSlugSchema,
          proposalId: NonEmptyIdentifierSchema,
          itemId: NonEmptyIdentifierSchema.optional(),
        }),
        result: PROJECTS_PROTOCOL_MODELS.ProjectThreadProposal,
      },
      startAllProposedThreads: {
        exposure: LOCAL_AND_BRIDGE,
        routing: routeByProjectKey('start-all-proposed'),
        swift: 'scope-only' as const,
        params: z.object({
          method: z.literal('startAllProposedThreads'),
          projectSlug: ProjectSlugSchema,
          proposalId: NonEmptyIdentifierSchema,
          overrides: StartProposedOverridesSchema.optional(),
        }),
        result: PROJECTS_PROTOCOL_MODELS.ProjectStartAllProposedThreadsResult,
      },
      spawn: {
        exposure: LOCAL_AND_BRIDGE,
        routing: routeByProjectKey('launch-like'),
        swift: 'scope-only' as const,
        params: z.object({
          method: z.literal('spawn'),
          projectSlug: ProjectSlugSchema.optional(),
          title: NonEmptyTextSchema('thread title', 512),
          repoId: NonEmptyIdentifierSchema.optional(),
          repoPath: NonEmptyTextSchema('repoPath', 4_096).optional(),
          machine: NonEmptyIdentifierSchema.nullable().optional(),
          branchName: NonEmptyIdentifierSchema.optional(),
          baseRef: NonEmptyIdentifierSchema.optional(),
          engineOverride: ProjectEngineTargetPatchSchema.optional(),
          initialPrompt: SafeTextSchema('initialPrompt', 64_000).optional(),
          rootMessageId: NonEmptyIdentifierSchema.optional(),
          runSetupScript: z.boolean().optional(),
          bypassPermissions: z.boolean().optional(),
        }),
        result: PROJECTS_PROTOCOL_MODELS.ProjectLaunchWorkerThreadResult,
      },
      read: {
        exposure: LOCAL_AND_BRIDGE,
        routing: routeByProjectKey('thread-read'),
        swift: { name: 'readProjectThread' },
        params: z.object({
          method: z.literal('read'),
          projectSlug: ProjectSlugSchema.optional(),
          threadId: NonEmptyIdentifierSchema,
          limit: z.number().int().min(1).max(200).optional(),
          includeScreen: z.boolean().optional(),
          fresh: z.boolean().optional(),
        }),
        result: PROJECTS_PROTOCOL_MODELS.ProjectReadThreadResult,
      },
      steer: {
        exposure: LOCAL_AND_BRIDGE,
        routing: routeByProjectKey('terminal-address-field'),
        swift: {
          name: 'steerProjectThread',
          timeoutSeconds: 45,
          paramDefaults: { wakeIfSleeping: 'true' },
        },
        params: z.object({
          method: z.literal('steer'),
          projectSlug: ProjectSlugSchema.optional(),
          threadId: NonEmptyIdentifierSchema,
          text: NonEmptyTextSchema('steer text', 64_000),
          force: z.boolean().optional(),
          wakeIfSleeping: z.boolean().optional(),
        }),
        result: PROJECTS_PROTOCOL_MODELS.ProjectSteerThreadResult,
      },
      resolve: {
        exposure: LOCAL_AND_BRIDGE,
        routing: routeByProjectKey('thread'),
        swift: { name: 'resolveProjectThread' },
        params: z.object({
          method: z.literal('resolve'),
          projectSlug: ProjectSlugSchema.optional(),
          threadId: NonEmptyIdentifierSchema,
        }),
        result: PROJECTS_PROTOCOL_MODELS.ProjectThreadRef,
      },
      reopen: {
        exposure: LOCAL_AND_BRIDGE,
        routing: routeByProjectKey('thread'),
        swift: 'scope-only' as const,
        params: z.object({
          method: z.literal('reopen'),
          projectSlug: ProjectSlugSchema.optional(),
          threadId: NonEmptyIdentifierSchema,
        }),
        result: PROJECTS_PROTOCOL_MODELS.ProjectThreadRef,
      },
      cleanupWorktree: {
        exposure: LOCAL_AND_BRIDGE,
        routing: routeByProjectKey('cleanup-worktree'),
        swift: 'scope-only' as const,
        params: z.object({
          method: z.literal('cleanupWorktree'),
          projectSlug: ProjectSlugSchema,
          threadId: NonEmptyIdentifierSchema,
          force: z.boolean().optional(),
          deleteBranch: z.boolean().optional(),
        }),
        result: PROJECTS_PROTOCOL_MODELS.ProjectCleanupWorktreeResult,
      },
      getApproval: {
        exposure: LOCAL_AND_BRIDGE,
        routing: routeByProjectKey('project-approval'),
        swift: { name: 'getProjectThreadApproval' },
        params: z.object({
          method: z.literal('getApproval'),
          projectSlug: ProjectSlugSchema.optional(),
          threadId: NonEmptyIdentifierSchema,
          probeUnreported: z.boolean().optional(),
        }),
        result: PROJECTS_PROTOCOL_MODELS.ProjectThreadApproval.nullable(),
      },
      resolveApproval: {
        exposure: LOCAL_AND_BRIDGE,
        routing: routeByProjectKey(),
        swift: { name: 'resolveProjectThreadApproval' },
        params: z.object({
          method: z.literal('resolveApproval'),
          projectSlug: ProjectSlugSchema,
          threadId: NonEmptyIdentifierSchema,
          action: ThreadApprovalActionSchema,
          expectedVersion: z.number().int().min(1).optional(),
          promptFingerprint: NonEmptyIdentifierSchema.optional(),
          expectedForegroundPid: z.number().int().nullable().optional(),
          expectedTurn: z.number().int().min(0).optional(),
          expectedPromptKey: NonEmptyTextSchema(
            'expectedPromptKey',
            32_768,
          ).optional(),
          allowUnreported: z.boolean().optional(),
        }),
        result: PROJECTS_PROTOCOL_MODELS.ProjectResolveApprovalResult,
      },
      adoptTerminal: {
        exposure: LOCAL_AND_BRIDGE,
        routing: routeCustom(
          'enforces same-host terminal adoption and strips bridge prefix',
          'launch-like',
        ),
        swift: 'scope-only' as const,
        params: z.object({
          method: z.literal('adoptTerminal'),
          projectSlug: ProjectSlugSchema,
          terminalAddress: NonEmptyIdentifierSchema,
          title: NonEmptyTextSchema('title', 256).optional(),
          repoId: NonEmptyIdentifierSchema.optional(),
        }),
        result: PROJECTS_PROTOCOL_MODELS.ProjectAdoptTerminalResult,
      },
      sleepThread: {
        exposure: LOCAL_AND_BRIDGE,
        routing: routeByProjectKey('terminal-address-field'),
        swift: {
          name: 'sleepProjectThread',
          timeoutSeconds: 45,
          paramDefaults: { manual: 'true' },
        },
        params: z.object({
          method: z.literal('sleepThread'),
          projectSlug: ProjectSlugSchema.optional(),
          threadId: NonEmptyIdentifierSchema,
          manual: z.boolean().optional(),
          reclaimZeroPty: z.boolean().optional(),
        }),
        result: PROJECTS_PROTOCOL_MODELS.ProjectSleepThreadResult,
      },
      wakeThread: {
        exposure: LOCAL_AND_BRIDGE,
        routing: routeByProjectKey('wake-thread'),
        swift: 'scope-only' as const,
        params: z.object({
          method: z.literal('wakeThread'),
          projectSlug: ProjectSlugSchema.optional(),
          threadId: NonEmptyIdentifierSchema,
        }),
        result: PROJECTS_PROTOCOL_MODELS.ProjectWakeThreadResult,
      },
      memory: {
        exposure: LOCAL_AND_BRIDGE,
        routing: routeByProjectKey(),
        params: ProjectMemoryParamsSchema,
        result: z.unknown(),
      },
      library: {
        exposure: LOCAL_AND_BRIDGE,
        routing: routeByProjectKey(),
        params: ProjectLibraryParamsSchema,
        result: z.unknown(),
      },
      message: {
        exposure: LOCAL_AND_BRIDGE,
        routing: routeByProjectKey('p2p-receipt'),
        params: ProjectMessageParamsSchema,
        result: z.unknown(),
      },
      routines: {
        exposure: LOCAL_AND_BRIDGE,
        routing: routeByProjectKey('routine-runs'),
        params: ProjectRoutinesParamsSchema,
        result: z.unknown(),
      },
      handoff: {
        exposure: LOCAL_AND_BRIDGE,
        routing: routeByProjectKey('handoff'),
        swift: 'scope-only' as const,
        params: z.object({
          method: z.literal('handoff'),
          projectSlug: ProjectSlugSchema.optional(),
          engine: ProjectEngineIdSchema.optional(),
          model: NonEmptyIdentifierSchema.optional(),
          effort: NonEmptyIdentifierSchema.optional(),
          reason: SafeTextSchema('handoff reason', 2_000).optional(),
          title: NonEmptyTextSchema('title', 256).optional(),
          deliveryMode: z
            .enum(['initial_prompt', 'send'])
            .optional()
            .meta({ 'x-swift-type': 'String?', 'x-swift-optional': true }),
        }),
        result: PROJECTS_PROTOCOL_MODELS.ProjectHandoffMainResult,
      },
      instructions: {
        exposure: LOCAL_AND_BRIDGE,
        routing: routeByProjectKey(),
        params: ProjectInstructionsParamsSchema,
        result: z.unknown(),
      },
      listMessages: {
        exposure: LOCAL_AND_BRIDGE,
        routing: routeByProjectKey(),
        swift: { name: 'listProjectMessages' },
        params: z.object({
          method: z.literal('listMessages'),
          projectSlug: ProjectSlugSchema,
          target: NonEmptyIdentifierSchema.optional().default('channel'),
          limit: z.number().int().min(1).max(200).optional(),
          beforeMessageId: NonEmptyIdentifierSchema.optional(),
          aroundMessageId: NonEmptyIdentifierSchema.optional(),
        }),
        result: PROJECTS_PROTOCOL_MODELS.ProjectMessagesPageResult,
      },
      sendMessage: {
        exposure: LOCAL_AND_BRIDGE,
        routing: routeByProjectKey(),
        swift: {
          name: 'sendProjectMessage',
          timeoutSeconds: 45,
          waitForReconnect: true,
        },
        params: z
          .object({
            method: z.literal('sendMessage'),
            projectSlug: ProjectSlugSchema,
            target: NonEmptyIdentifierSchema.optional().default('channel'),
            content: SafeTextSchema('message content', 64_000),
            quoteMessageId: NonEmptyIdentifierSchema.optional(),
            attachedOutputs: z
              .array(ProjectAttachedOutputParamSchema)
              .max(32)
              .optional(),
            attachments: HerdrAttachmentsListSchema,
            deliveryMode: ProjectMessageDeliveryModeSchema.optional(),
          })
          .superRefine((val, ctx) => {
            if (
              !val.content.trim() &&
              (!val.attachments || val.attachments.length === 0)
            ) {
              ctx.addIssue({
                code: 'custom',
                message:
                  'sendMessage requires message content or at least one attachment',
              })
            }
          }),
        result: PROJECTS_PROTOCOL_MODELS.ProjectSendMessageResult,
      },
      ...PROJECTS_TURN_CONTROL_METHODS,
      ...PROJECTS_MAINTENANCE_METHODS,
      listSubscriptions: {
        exposure: LOCAL_AND_BRIDGE,
        routing: routeByProjectKey(),
        swift: { name: 'listProjectSubscriptions' },
        params: z.object({
          method: z.literal('listSubscriptions'),
          projectSlug: ProjectSlugSchema,
          threadId: NonEmptyIdentifierSchema.optional(),
        }),
        result: PROJECTS_PROTOCOL_MODELS.ProjectSubscriptionsListResult,
      },
      setPresenceView: {
        exposure: LOCAL_AND_BRIDGE,
        routing: routeCustom(
          'tracks active remote channel for desktop HUD alert suppression',
        ),
        swift: { name: 'setProjectPresenceView' },
        params: z.object({
          method: z.literal('setPresenceView'),
          projectSlug: ProjectSlugSchema,
          view: ProjectPresenceViewSchema,
          threadId: NonEmptyIdentifierSchema.nullable().optional(),
          hasMainDraft: z.boolean().optional(),
        }),
        result: PROJECTS_PROTOCOL_MODELS.ProjectPresenceViewResult,
      },
    },
    models: {
      ...PROJECTS_PROTOCOL_MODELS,
      ProjectEngineTargetPatch: ProjectEngineTargetPatchSchema,
      ProjectEngineDefaultsPatch: ProjectEngineDefaultsPatchSchema,
      ProjectUpdatePatch: ProjectUpdatePatchSchema,
      ProjectStartProposedOverrides: StartProposedOverridesSchema,
      ProjectRoutineUpsertInput: ProjectRoutineUpsertInputSchema,
      ProjectPresenceViewKind: ProjectPresenceViewSchema,
    },
  })

export type ProjectsContractRequest = InferContractParamsUnion<
  typeof projectsRpcContract.methods
>

export type ProjectsCustomRoutingMethod = MethodsWithRoutingKind<
  typeof projectsRpcContract.methods,
  'custom'
>

type _AssertProjectsMethodKeysAligned =
  Exclude<
    keyof typeof projectsRpcContract.methods,
    (typeof PROJECTS_METHODS)[number]
  > extends never
    ? Exclude<
        (typeof PROJECTS_METHODS)[number],
        keyof typeof projectsRpcContract.methods
      > extends never
      ? true
      : never
    : never
const _assertProjectsMethodKeysAligned: _AssertProjectsMethodKeysAligned = true
void _assertProjectsMethodKeysAligned
