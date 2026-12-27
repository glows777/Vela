/**
 * Zod v4 Control Plane RPC contract for Vela Projects v2 (`scope: 'projects'`).
 *
 * Mounted once onto `HostServiceRouter` to drive:
 * - Local `~/.vela/projects.sock` (0600) for `vela project` CLI (D1)
 * - Remote scoped Bearer Token `POST /v1/projects/rpc` on Host Bridge
 * - Local Electron IPC (`local-electron-only`) for Desktop UI (E1-E3)
 *
 * Methods intended for scoped CLI / Main / Thread tokens declare
 * `exposure: ['local-electron-only', 'project-token']` (so F2 later adds
 * `'bridge'` exposure + Swift `ProjectsProtocol.generated.swift` cleanly).
 * Human/controller-only management and approval methods declare
 * `exposure: 'local-electron-only'` so scoped tokens fail closed at the router.
 */

import { z } from 'zod'
import { defineRpcContract, type InferContractParamsUnion } from './contract.ts'
import { PROJECTS_REQUEST } from './methods.ts'
import {
  NonEmptyIdentifierSchema,
  NonEmptyTextSchema,
  PROJECT_GOAL_SCHEMA,
  ProjectEngineDefaultsPatchSchema,
  ProjectEngineIdSchema,
  ProjectEngineTargetPatchSchema,
  ProjectInstructionsParamsSchema,
  ProjectLibraryParamsSchema,
  ProjectMemoryParamsSchema,
  ProjectMessageParamsSchema,
  ProjectRepoSchema,
  ProjectRoutinesParamsSchema,
  ProjectSlugSchema,
  ProposeThreadItemSchema,
  SafeTextSchema,
  StartProposedOverridesSchema,
  ThreadApprovalActionSchema,
} from './projects-schemas.ts'

const LOCAL_AND_PROJECT_TOKEN = [
  'local-electron-only',
  'project-token',
] as const
const LOCAL_ONLY = 'local-electron-only' as const

const PROJECT_MUTABLE_FIELDS = {
  goal: PROJECT_GOAL_SCHEMA.optional(),
  repos: z.array(ProjectRepoSchema).max(64).optional(),
  engineDefaults: ProjectEngineDefaultsPatchSchema.optional(),
  useAccountMemory: z.boolean().optional(),
  p2pEnabled: z.boolean().optional(),
  autoSleepIdleThreads: z.boolean().optional(),
  worktreeSetupScript: SafeTextSchema('worktreeSetupScript', 1_024).optional(),
  pinned: z.boolean().optional(),
}

export const projectsRpcContract = defineRpcContract({
  scope: 'projects',
  channel: PROJECTS_REQUEST,
  label: 'Projects RPC',
  methods: {
    info: {
      exposure: LOCAL_AND_PROJECT_TOKEN,
      params: z.object({
        method: z.literal('info'),
        projectSlug: ProjectSlugSchema.optional(),
      }),
      result: z.unknown(),
    },
    listProjects: {
      exposure: LOCAL_ONLY,
      params: z.object({
        method: z.literal('listProjects'),
        includeArchived: z.boolean().optional(),
      }),
      result: z.unknown(),
    },
    createProject: {
      exposure: LOCAL_ONLY,
      params: z.object({
        method: z.literal('createProject'),
        name: NonEmptyTextSchema('project name', 256),
        slug: ProjectSlugSchema.optional(),
        ...PROJECT_MUTABLE_FIELDS,
      }),
      result: z.unknown(),
    },
    updateProject: {
      exposure: LOCAL_ONLY,
      params: z.object({
        method: z.literal('updateProject'),
        projectSlug: ProjectSlugSchema,
        patch: z.object({
          name: NonEmptyTextSchema('project name', 256).optional(),
          ...PROJECT_MUTABLE_FIELDS,
          archived: z.boolean().optional(),
        }),
      }),
      result: z.unknown(),
    },
    archiveProject: {
      exposure: LOCAL_ONLY,
      params: z.object({
        method: z.literal('archiveProject'),
        projectSlug: ProjectSlugSchema,
      }),
      result: z.unknown(),
    },
    unarchiveProject: {
      exposure: LOCAL_ONLY,
      params: z.object({
        method: z.literal('unarchiveProject'),
        projectSlug: ProjectSlugSchema,
      }),
      result: z.unknown(),
    },
    deleteProject: {
      exposure: LOCAL_ONLY,
      params: z.object({
        method: z.literal('deleteProject'),
        projectSlug: ProjectSlugSchema,
      }),
      result: z.unknown(),
    },
    launchMain: {
      exposure: LOCAL_ONLY,
      params: z.object({
        method: z.literal('launchMain'),
        projectSlug: ProjectSlugSchema,
        title: NonEmptyTextSchema('title', 256).optional(),
        engineOverride: ProjectEngineTargetPatchSchema.optional(),
        initialPrompt: SafeTextSchema('initialPrompt', 64_000).optional(),
        bypassPermissions: z.boolean().optional(),
      }),
      result: z.unknown(),
    },
    threads: {
      exposure: LOCAL_AND_PROJECT_TOKEN,
      params: z.object({
        method: z.literal('threads'),
        projectSlug: ProjectSlugSchema.optional(),
        includeProposals: z.boolean().optional(),
      }),
      result: z.unknown(),
    },
    propose: {
      exposure: LOCAL_AND_PROJECT_TOKEN,
      params: z.object({
        method: z.literal('propose'),
        projectSlug: ProjectSlugSchema.optional(),
        proposals: z.array(ProposeThreadItemSchema).min(1).max(32),
        summary: SafeTextSchema('summary', 2_000).optional(),
        createdByThreadId: NonEmptyIdentifierSchema.optional(),
      }),
      result: z.unknown(),
    },
    startProposedThread: {
      exposure: LOCAL_ONLY,
      params: z.object({
        method: z.literal('startProposedThread'),
        projectSlug: ProjectSlugSchema,
        proposalId: NonEmptyIdentifierSchema,
        itemId: NonEmptyIdentifierSchema,
        overrides: StartProposedOverridesSchema.optional(),
      }),
      result: z.unknown(),
    },
    dismissProposedThread: {
      exposure: LOCAL_ONLY,
      params: z.object({
        method: z.literal('dismissProposedThread'),
        projectSlug: ProjectSlugSchema,
        proposalId: NonEmptyIdentifierSchema,
        itemId: NonEmptyIdentifierSchema.optional(),
      }),
      result: z.unknown(),
    },
    startAllProposedThreads: {
      exposure: LOCAL_ONLY,
      params: z.object({
        method: z.literal('startAllProposedThreads'),
        projectSlug: ProjectSlugSchema,
        proposalId: NonEmptyIdentifierSchema,
        overrides: StartProposedOverridesSchema.optional(),
      }),
      result: z.unknown(),
    },
    spawn: {
      exposure: LOCAL_AND_PROJECT_TOKEN,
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
        runSetupScript: z.boolean().optional(),
        bypassPermissions: z.boolean().optional(),
      }),
      result: z.unknown(),
    },
    read: {
      exposure: LOCAL_AND_PROJECT_TOKEN,
      params: z.object({
        method: z.literal('read'),
        projectSlug: ProjectSlugSchema.optional(),
        threadId: NonEmptyIdentifierSchema,
        limit: z.number().int().min(1).max(200).optional(),
        includeScreen: z.boolean().optional(),
        fresh: z.boolean().optional(),
      }),
      result: z.unknown(),
    },
    steer: {
      exposure: LOCAL_AND_PROJECT_TOKEN,
      params: z.object({
        method: z.literal('steer'),
        projectSlug: ProjectSlugSchema.optional(),
        threadId: NonEmptyIdentifierSchema,
        text: NonEmptyTextSchema('steer text', 64_000),
        force: z.boolean().optional(),
        wakeIfSleeping: z.boolean().optional(),
      }),
      result: z.unknown(),
    },
    resolve: {
      exposure: LOCAL_AND_PROJECT_TOKEN,
      params: z.object({
        method: z.literal('resolve'),
        projectSlug: ProjectSlugSchema.optional(),
        threadId: NonEmptyIdentifierSchema,
      }),
      result: z.unknown(),
    },
    getApproval: {
      exposure: LOCAL_AND_PROJECT_TOKEN,
      params: z.object({
        method: z.literal('getApproval'),
        projectSlug: ProjectSlugSchema.optional(),
        threadId: NonEmptyIdentifierSchema,
        probeUnreported: z.boolean().optional(),
      }),
      result: z.unknown(),
    },
    resolveApproval: {
      exposure: LOCAL_ONLY,
      params: z.object({
        method: z.literal('resolveApproval'),
        projectSlug: ProjectSlugSchema,
        threadId: NonEmptyIdentifierSchema,
        expectedVersion: z.number().int().min(1).optional(),
        promptFingerprint: NonEmptyIdentifierSchema.optional(),
        expectedForegroundPid: z.number().int().nullable().optional(),
        expectedTurn: z.number().int().min(0).optional(),
        expectedPromptKey: NonEmptyIdentifierSchema.optional(),
        action: ThreadApprovalActionSchema,
        allowUnreported: z.boolean().optional(),
      }),
      result: z.unknown(),
    },
    adoptTerminal: {
      exposure: LOCAL_ONLY,
      params: z.object({
        method: z.literal('adoptTerminal'),
        projectSlug: ProjectSlugSchema,
        terminalAddress: NonEmptyIdentifierSchema,
        title: NonEmptyTextSchema('title', 256).optional(),
        repoId: NonEmptyIdentifierSchema.optional(),
      }),
      result: z.unknown(),
    },
    sleepThread: {
      exposure: LOCAL_AND_PROJECT_TOKEN,
      params: z.object({
        method: z.literal('sleepThread'),
        projectSlug: ProjectSlugSchema.optional(),
        threadId: NonEmptyIdentifierSchema,
        manual: z.boolean().optional(),
        reclaimZeroPty: z.boolean().optional(),
      }),
      result: z.unknown(),
    },
    wakeThread: {
      exposure: LOCAL_AND_PROJECT_TOKEN,
      params: z.object({
        method: z.literal('wakeThread'),
        projectSlug: ProjectSlugSchema.optional(),
        threadId: NonEmptyIdentifierSchema,
      }),
      result: z.unknown(),
    },
    memory: {
      exposure: LOCAL_AND_PROJECT_TOKEN,
      params: ProjectMemoryParamsSchema,
      result: z.unknown(),
    },
    library: {
      exposure: LOCAL_AND_PROJECT_TOKEN,
      params: ProjectLibraryParamsSchema,
      result: z.unknown(),
    },
    message: {
      exposure: LOCAL_AND_PROJECT_TOKEN,
      params: ProjectMessageParamsSchema,
      result: z.unknown(),
    },
    routines: {
      exposure: LOCAL_AND_PROJECT_TOKEN,
      params: ProjectRoutinesParamsSchema,
      result: z.unknown(),
    },
    handoff: {
      exposure: LOCAL_AND_PROJECT_TOKEN,
      params: z.object({
        method: z.literal('handoff'),
        projectSlug: ProjectSlugSchema.optional(),
        engine: ProjectEngineIdSchema.optional(),
        model: NonEmptyIdentifierSchema.optional(),
        effort: NonEmptyIdentifierSchema.optional(),
        reason: SafeTextSchema('handoff reason', 2_000).optional(),
        title: NonEmptyTextSchema('title', 256).optional(),
        deliveryMode: z.enum(['initial_prompt', 'send']).optional(),
      }),
      result: z.unknown(),
    },
    instructions: {
      exposure: LOCAL_AND_PROJECT_TOKEN,
      params: ProjectInstructionsParamsSchema,
      result: z.unknown(),
    },
  },
})

export type ProjectsContractRequest = InferContractParamsUnion<
  typeof projectsRpcContract.methods
>
