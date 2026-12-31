/**
 * Shared Zod v4 input & sub-action schemas for the `projects` Control Plane RPC
 * contract (`apps/desktop/src/shared/protocol/projects-contract.ts`).
 *
 * Strictly free of Node, Electron, and Bun imports.
 */

import { z } from 'zod'
import {
  LIBRARY_MAX_READ_CHUNK_BYTES,
  LIBRARY_MIN_READ_CHUNK_BYTES,
  P2P_MAX_BODY_CHARS,
  PROJECT_GOAL_MAX_CHARS,
  PROJECT_INSTRUCTIONS_MAX_CHARS,
  PROJECT_MEMORY_MAX_NOTE_CHARS,
  PROJECT_PROPOSAL_ITEM_DESCRIPTION_MAX_CHARS,
} from '../projects.ts'
import { PROTOCOL_CONTROL_CHARS_RE } from './common.ts'
import {
  ProjectLibraryEncodingSchema,
  ProjectLibraryFileTypeFilterSchema,
  ProjectLibrarySortDirectionSchema,
  ProjectLibrarySortFieldSchema,
  ProjectMemoryLayerSchema,
  ProjectMemoryTypeSchema,
} from './projects-wire-resources.ts'
import {
  ProjectEngineIdWireSchema,
  ProjectP2PApprovalDecisionSchema,
  ProjectRoutineTargetSchema,
} from './projects-wire-schemas.ts'

const SAFE_TEXT_NO_NUL_RE = /^[^\0]*$/

export const ProjectSlugSchema = z
  .string()
  .regex(
    /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/,
    'Project slug must be 1-64 lowercase ASCII letters, digits, or internal hyphens',
  )

export const NonEmptyIdentifierSchema = z
  .string()
  .trim()
  .min(1, 'Identifier cannot be empty')
  .max(256, 'Identifier exceeds 256 characters')
  .refine(
    (v) => !PROTOCOL_CONTROL_CHARS_RE.test(v),
    'Control characters are not allowed',
  )

export const SafeTextSchema = (label: string, maxChars: number) =>
  z
    .string()
    .max(maxChars, `${label} exceeds maximum length of ${maxChars} characters`)
    .regex(SAFE_TEXT_NO_NUL_RE, `${label} cannot contain NUL bytes`)

export const NonEmptyTextSchema = (label: string, maxChars: number) =>
  SafeTextSchema(label, maxChars).refine(
    (v) => v.trim().length > 0,
    `${label} cannot be empty`,
  )

export const ProjectEngineIdSchema = ProjectEngineIdWireSchema

const ProjectEngineTargetSchema = z.object({
  engine: ProjectEngineIdSchema,
  model: NonEmptyIdentifierSchema.optional(),
  effort: NonEmptyIdentifierSchema.optional(),
})

export const ProjectEngineTargetPatchSchema = z
  .object({
    engine: ProjectEngineIdSchema.optional(),
    model: NonEmptyIdentifierSchema.optional(),
    effort: NonEmptyIdentifierSchema.optional(),
  })
  .meta({ id: 'ProjectEngineTargetPatch' })

export const ProjectEngineDefaultsPatchSchema = z
  .object({
    coordinator: ProjectEngineTargetSchema.optional(),
    defaultThread: ProjectEngineTargetSchema.optional(),
  })
  .meta({ id: 'ProjectEngineDefaultsPatch' })

const ProjectRepoSchema = z.object({
  id: NonEmptyIdentifierSchema,
  path: NonEmptyTextSchema('repo path', 4_096),
  machine: NonEmptyIdentifierSchema.nullable().optional().default(null),
  defaultBranch: NonEmptyIdentifierSchema,
  label: NonEmptyIdentifierSchema.optional(),
})

export const ProposeThreadItemSchema = z
  .object({
    id: NonEmptyIdentifierSchema.optional(),
    title: NonEmptyTextSchema('proposal title', 512),
    description: SafeTextSchema(
      'proposal description',
      PROJECT_PROPOSAL_ITEM_DESCRIPTION_MAX_CHARS,
    ).optional(),
    prompt: SafeTextSchema('proposal prompt', 64_000).optional(),
    quoteMessageId: NonEmptyIdentifierSchema.optional(),
    repoId: NonEmptyIdentifierSchema.optional(),
    repoPath: NonEmptyTextSchema('repoPath', 4_096).optional(),
    machine: NonEmptyIdentifierSchema.nullable().optional(),
    branchName: NonEmptyIdentifierSchema.optional(),
    baseRef: NonEmptyIdentifierSchema.optional(),
    engine: ProjectEngineTargetSchema.optional(),
  })
  .meta({ id: 'ProjectProposeThreadItemInput' })

export const StartProposedOverridesSchema = z
  .object({
    repoId: NonEmptyIdentifierSchema.optional(),
    branchName: NonEmptyIdentifierSchema.optional(),
    baseRef: NonEmptyIdentifierSchema.optional(),
    engineOverride: ProjectEngineTargetPatchSchema.optional(),
    runSetupScript: z.boolean().optional(),
    bypassPermissions: z.boolean().optional(),
  })
  .meta({ id: 'ProjectStartProposedOverrides' })

export const ThreadApprovalActionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('select'), optionIndex: z.number().int().min(0) }),
  z.object({ kind: z.literal('toggle'), optionIndex: z.number().int().min(0) }),
  z.object({
    kind: z.literal('inline-text'),
    optionIndex: z.number().int().min(0),
    text: SafeTextSchema('inline text', 8_000),
  }),
  z.object({
    kind: z.literal('cycle'),
    optionIndex: z.number().int().min(0),
    direction: z.enum(['left', 'right']),
  }),
  z.object({
    kind: z.literal('scroll'),
    delta: z.number().int().min(-500).max(500),
    expectedMoreAbove: z.number().int().min(0).max(500).optional(),
  }),
  z.object({
    kind: z.literal('text'),
    text: SafeTextSchema('approval text', 8_000),
  }),
  z.object({
    kind: z.literal('keys'),
    keys: z.array(NonEmptyIdentifierSchema).min(1).max(32),
  }),
  z.object({ kind: z.literal('submit') }),
  z.object({ kind: z.literal('cancel') }),
])

export const ProjectMemoryParamsSchema = z.discriminatedUnion('action', [
  z.object({
    method: z.literal('memory'),
    action: z.literal('list'),
    projectSlug: ProjectSlugSchema.optional(),
    layer: ProjectMemoryLayerSchema.optional(),
    includeAccount: z.boolean().optional(),
  }),
  z.object({
    method: z.literal('memory'),
    action: z.literal('read'),
    projectSlug: ProjectSlugSchema.optional(),
    layer: ProjectMemoryLayerSchema.optional(),
    filename: NonEmptyIdentifierSchema,
    touchReadAt: z.boolean().optional(),
  }),
  z.object({
    method: z.literal('memory'),
    action: z.literal('search'),
    projectSlug: ProjectSlugSchema.optional(),
    layer: ProjectMemoryLayerSchema.optional(),
    query: NonEmptyTextSchema('memory query', 2_000),
    topK: z.number().int().min(1).max(50).optional(),
    includeAccount: z.boolean().optional(),
  }),
  z.object({
    method: z.literal('memory'),
    action: z.literal('save'),
    projectSlug: ProjectSlugSchema.optional(),
    layer: ProjectMemoryLayerSchema.optional(),
    name: NonEmptyTextSchema('memory name', 256),
    description: SafeTextSchema('memory description', 1_000).optional(),
    type: ProjectMemoryTypeSchema,
    content: NonEmptyTextSchema(
      'memory content',
      PROJECT_MEMORY_MAX_NOTE_CHARS,
    ),
    filename: NonEmptyIdentifierSchema.optional(),
    sourceThreadId: NonEmptyIdentifierSchema.optional(),
    sources: z.array(NonEmptyIdentifierSchema).max(32).optional(),
  }),
  z.object({
    method: z.literal('memory'),
    action: z.literal('quickAdd'),
    projectSlug: ProjectSlugSchema.optional(),
    layer: ProjectMemoryLayerSchema.optional(),
    text: NonEmptyTextSchema('memory note', PROJECT_MEMORY_MAX_NOTE_CHARS),
    name: NonEmptyTextSchema('memory name', 256).optional(),
    description: SafeTextSchema('memory description', 1_000).optional(),
    type: ProjectMemoryTypeSchema.optional(),
    sourceThreadId: NonEmptyIdentifierSchema.optional(),
  }),
  z.object({
    method: z.literal('memory'),
    action: z.literal('delete'),
    projectSlug: ProjectSlugSchema.optional(),
    layer: ProjectMemoryLayerSchema.optional(),
    filename: NonEmptyIdentifierSchema,
  }),
  z.object({
    method: z.literal('memory'),
    action: z.literal('lint'),
    projectSlug: ProjectSlugSchema.optional(),
    layer: ProjectMemoryLayerSchema.optional(),
    includeAccount: z.boolean().optional(),
  }),
  z.object({
    method: z.literal('memory'),
    action: z.literal('dream'),
    projectSlug: ProjectSlugSchema.optional(),
    layer: ProjectMemoryLayerSchema.optional(),
    dryRun: z.boolean().optional(),
  }),
])

export const ProjectLibraryParamsSchema = z.discriminatedUnion('action', [
  z.object({
    method: z.literal('library'),
    action: z.literal('listTree'),
    projectSlug: ProjectSlugSchema.optional(),
    type: ProjectLibraryFileTypeFilterSchema.optional(),
    sortBy: ProjectLibrarySortFieldSchema.optional(),
    sortDir: ProjectLibrarySortDirectionSchema.optional(),
    includeLinkedContents: z.boolean().optional(),
    maxDepth: z.number().int().min(1).max(32).optional(),
  }),
  z.object({
    method: z.literal('library'),
    action: z.literal('upload'),
    projectSlug: ProjectSlugSchema.optional(),
    relativePath: NonEmptyTextSchema('relativePath', 1_024).optional(),
    targetDir: NonEmptyTextSchema('targetDir', 1_024).optional(),
    sourcePath: NonEmptyTextSchema('sourcePath', 4_096).optional(),
    content: SafeTextSchema('content', 8 * 1024 * 1024).optional(),
    encoding: ProjectLibraryEncodingSchema.optional(),
    overwrite: z.boolean().optional(),
  }),
  z.object({
    method: z.literal('library'),
    action: z.literal('createFolder'),
    projectSlug: ProjectSlugSchema.optional(),
    relativePath: NonEmptyTextSchema('relativePath', 1_024),
  }),
  z.object({
    method: z.literal('library'),
    action: z.literal('linkFolder'),
    projectSlug: ProjectSlugSchema.optional(),
    hostPath: NonEmptyTextSchema('hostPath', 4_096),
    name: NonEmptyIdentifierSchema.optional(),
  }),
  z.object({
    method: z.literal('library'),
    action: z.literal('unlinkFolder'),
    projectSlug: ProjectSlugSchema.optional(),
    idOrTarget: NonEmptyTextSchema('idOrTarget', 4_096),
  }),
  z.object({
    method: z.literal('library'),
    action: z.literal('registerArtifact'),
    projectSlug: ProjectSlugSchema.optional(),
    relativePath: NonEmptyTextSchema('relativePath', 1_024),
    content: SafeTextSchema('content', 8 * 1024 * 1024).optional(),
    encoding: ProjectLibraryEncodingSchema.optional(),
    sourcePath: NonEmptyTextSchema('sourcePath', 4_096).optional(),
    sourceThreadId: NonEmptyIdentifierSchema.optional(),
    sourceThreadTitle: NonEmptyTextSchema('sourceThreadTitle', 256).optional(),
    description: NonEmptyTextSchema('description', 1_000).optional(),
    overwrite: z.boolean().optional(),
  }),
  z.object({
    method: z.literal('library'),
    action: z.literal('readFile'),
    projectSlug: ProjectSlugSchema.optional(),
    targetPath: NonEmptyTextSchema('targetPath', 2_048),
    offset: z.number().int().min(0).optional(),
    maxBytes: z
      .number()
      .int()
      .min(LIBRARY_MIN_READ_CHUNK_BYTES)
      .max(LIBRARY_MAX_READ_CHUNK_BYTES)
      .optional(),
    linkedFolderId: NonEmptyIdentifierSchema.optional(),
  }),
  z.object({
    method: z.literal('library'),
    action: z.literal('removeEntry'),
    projectSlug: ProjectSlugSchema.optional(),
    targetPath: NonEmptyTextSchema('targetPath', 2_048),
  }),
])

export const ProjectMessageParamsSchema = z.discriminatedUnion('action', [
  z.object({
    method: z.literal('message'),
    action: z.literal('notify'),
    fromProjectSlug: ProjectSlugSchema.optional(),
    toProjectSlug: ProjectSlugSchema,
    body: NonEmptyTextSchema('message body', P2P_MAX_BODY_CHARS),
    correlationId: NonEmptyIdentifierSchema.optional(),
    hop: z.number().int().min(1).max(32).optional(),
    fromThreadId: NonEmptyIdentifierSchema.optional(),
  }),
  z.object({
    method: z.literal('message'),
    action: z.literal('ask'),
    fromProjectSlug: ProjectSlugSchema.optional(),
    toProjectSlug: ProjectSlugSchema,
    body: NonEmptyTextSchema('message body', P2P_MAX_BODY_CHARS),
    correlationId: NonEmptyIdentifierSchema.optional(),
    hop: z.number().int().min(1).max(32).optional(),
    timeoutMs: z.number().int().min(50).max(600_000).optional(),
    fromThreadId: NonEmptyIdentifierSchema.optional(),
  }),
  z.object({
    method: z.literal('message'),
    action: z.literal('reply'),
    fromProjectSlug: ProjectSlugSchema.optional(),
    correlationId: NonEmptyIdentifierSchema,
    body: NonEmptyTextSchema('reply body', P2P_MAX_BODY_CHARS),
    fromThreadId: NonEmptyIdentifierSchema.optional(),
  }),
  z.object({
    method: z.literal('message'),
    action: z.literal('listPendingApprovals'),
    projectSlug: ProjectSlugSchema.optional(),
  }),
  z.object({
    method: z.literal('message'),
    action: z.literal('resolveApproval'),
    approvalId: NonEmptyIdentifierSchema,
    decision: ProjectP2PApprovalDecisionSchema,
  }),
  z.object({
    method: z.literal('message'),
    action: z.literal('listGrants'),
    projectSlug: ProjectSlugSchema.optional(),
  }),
  z.object({
    method: z.literal('message'),
    action: z.literal('revokeGrant'),
    projectSlugA: ProjectSlugSchema,
    projectSlugB: ProjectSlugSchema,
  }),
])

const ProjectRoutineTriggerSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('cron'),
    expression: NonEmptyTextSchema('cron expression', 128),
    timezone: NonEmptyIdentifierSchema.optional(),
  }),
  z.object({
    kind: z.literal('webhook'),
    event: NonEmptyIdentifierSchema,
    repo: NonEmptyIdentifierSchema.optional(),
    filter: SafeTextSchema('webhook filter', 1_024).optional(),
  }),
])

export const ProjectRoutineUpsertInputSchema = z
  .object({
    id: NonEmptyIdentifierSchema.optional(),
    name: NonEmptyTextSchema('routine name', 256),
    prompt: NonEmptyTextSchema('routine prompt', 32_000),
    enabled: z.boolean().optional().default(true),
    trigger: ProjectRoutineTriggerSchema,
    engine: ProjectEngineTargetSchema.optional(),
    target: ProjectRoutineTargetSchema.optional(),
  })
  .meta({ id: 'ProjectRoutineUpsertInput' })

export const ProjectRoutinesParamsSchema = z.discriminatedUnion('action', [
  z.object({
    method: z.literal('routines'),
    action: z.literal('list'),
    projectSlug: ProjectSlugSchema.optional(),
    includeRecentRuns: z.boolean().optional(),
  }),
  z.object({
    method: z.literal('routines'),
    action: z.literal('upsert'),
    projectSlug: ProjectSlugSchema.optional(),
    routine: ProjectRoutineUpsertInputSchema,
  }),
  z.object({
    method: z.literal('routines'),
    action: z.literal('delete'),
    projectSlug: ProjectSlugSchema.optional(),
    routineId: NonEmptyIdentifierSchema,
  }),
  z.object({
    method: z.literal('routines'),
    action: z.literal('runNow'),
    projectSlug: ProjectSlugSchema.optional(),
    routineId: NonEmptyIdentifierSchema,
  }),
])

export const ProjectInstructionsParamsSchema = z.discriminatedUnion('action', [
  z.object({
    method: z.literal('instructions'),
    action: z.literal('read'),
    projectSlug: ProjectSlugSchema.optional(),
  }),
  z.object({
    method: z.literal('instructions'),
    action: z.literal('write'),
    projectSlug: ProjectSlugSchema.optional(),
    content: SafeTextSchema('instructions', PROJECT_INSTRUCTIONS_MAX_CHARS),
  }),
])

export const ProjectAttachedOutputParamSchema = z.object({
  kind: z.enum(['artifact', 'file', 'url']),
  label: NonEmptyTextSchema('attached output label', 256),
  pathOrUrl: NonEmptyTextSchema('attached output pathOrUrl', 4_096),
  description: SafeTextSchema('attached output description', 1_000).optional(),
})

export const ProjectPresenceViewSchema = z
  .enum(['channel', 'thread', 'none'])
  .meta({ id: 'ProjectPresenceViewKind' })

const PROJECT_GOAL_SCHEMA = SafeTextSchema('goal', PROJECT_GOAL_MAX_CHARS)

export const PROJECT_MUTABLE_FIELDS = {
  goal: PROJECT_GOAL_SCHEMA.optional(),
  repos: z.array(ProjectRepoSchema).max(64).optional(),
  engineDefaults: ProjectEngineDefaultsPatchSchema.optional(),
  useAccountMemory: z.boolean().optional(),
  p2pEnabled: z.boolean().optional(),
  autoSleepIdleThreads: z.boolean().optional(),
  worktreeSetupScript: SafeTextSchema('worktreeSetupScript', 1_024).optional(),
  pinned: z.boolean().optional(),
}

export const ProjectUpdatePatchSchema = z
  .object({
    name: NonEmptyTextSchema('project name', 256).optional(),
    ...PROJECT_MUTABLE_FIELDS,
    archived: z.boolean().optional(),
  })
  .meta({ id: 'ProjectUpdatePatch' })
