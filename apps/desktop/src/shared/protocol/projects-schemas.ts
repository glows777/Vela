/**
 * Shared Zod v4 input & sub-action schemas for the `projects` Control Plane RPC
 * contract (`apps/desktop/src/shared/protocol/projects-contract.ts`).
 *
 * Strictly free of Node, Electron, and Bun imports.
 */

import { z } from 'zod'
import { PROTOCOL_CONTROL_CHARS_RE } from './common.ts'
import type { SwiftClientBindingMeta } from './contract.ts'
import {
  LIBRARY_MAX_READ_CHUNK_BYTES,
  LIBRARY_MIN_READ_CHUNK_BYTES,
  P2P_MAX_BODY_CHARS,
  PROJECT_GOAL_MAX_CHARS,
  PROJECT_INSTRUCTIONS_MAX_CHARS,
  PROJECT_MEMORY_MAX_NOTE_CHARS,
} from './methods.ts'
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
const SWIFT_EXCLUDE = { 'x-swift-exclude': true } as const
const SWIFT_SCOPE_ONLY = { 'x-swift-binding': false } as const
const swiftBind = (
  name: string,
  returnType: string,
  extra?: Omit<SwiftClientBindingMeta, 'name' | 'returnType'>,
) => ({ 'x-swift-binding': { name, returnType, ...extra } })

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

const ProjectEngineTargetSchema = z
  .object({
    engine: ProjectEngineIdSchema,
    model: NonEmptyIdentifierSchema.optional(),
    effort: NonEmptyIdentifierSchema.optional(),
  })
  .meta({ 'x-swift-type': 'ProjectEngineTarget' })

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

const ProjectRepoSchema = z
  .object({
    id: NonEmptyIdentifierSchema,
    path: NonEmptyTextSchema('repo path', 4_096),
    machine: NonEmptyIdentifierSchema.nullable().optional().default(null),
    defaultBranch: NonEmptyIdentifierSchema,
    label: NonEmptyIdentifierSchema.optional(),
  })
  .meta({ 'x-swift-type': 'ProjectRepo' })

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

export const ThreadApprovalActionSchema = z
  .discriminatedUnion('kind', [
    z.object({
      kind: z.literal('select'),
      optionIndex: z.number().int().min(0),
    }),
    z.object({
      kind: z.literal('toggle'),
      optionIndex: z.number().int().min(0),
    }),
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
  .meta({ 'x-swift-type': 'HerdrApprovalAction', 'x-swift-optional': false })

const OPT_SLUG = { projectSlug: ProjectSlugSchema.optional() }
const OPT_MEM = { ...OPT_SLUG, layer: ProjectMemoryLayerSchema.optional() }

function subAction<M extends string, A extends string, T extends z.ZodRawShape>(
  method: M,
  action: A,
  shape: T,
  meta: Record<string, unknown>,
) {
  return z
    .object({ method: z.literal(method), action: z.literal(action), ...shape })
    .meta(meta)
}

export const ProjectMemoryParamsSchema = z.discriminatedUnion('action', [
  subAction(
    'memory',
    'list',
    { ...OPT_MEM, includeAccount: z.boolean().optional() },
    swiftBind('listProjectMemory', '[ProjectMemoryFileSummary]'),
  ),
  subAction(
    'memory',
    'read',
    {
      ...OPT_MEM,
      filename: NonEmptyIdentifierSchema,
      touchReadAt: z.boolean().optional(),
    },
    SWIFT_SCOPE_ONLY,
  ),
  subAction(
    'memory',
    'search',
    {
      ...OPT_MEM,
      query: NonEmptyTextSchema('memory query', 2_000),
      topK: z.number().int().min(1).max(50).optional(),
      includeAccount: z.boolean().optional(),
    },
    SWIFT_EXCLUDE,
  ),
  subAction(
    'memory',
    'save',
    {
      ...OPT_MEM,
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
    },
    SWIFT_EXCLUDE,
  ),
  subAction(
    'memory',
    'quickAdd',
    {
      ...OPT_MEM,
      text: NonEmptyTextSchema('memory note', PROJECT_MEMORY_MAX_NOTE_CHARS),
      name: NonEmptyTextSchema('memory name', 256).optional(),
      description: SafeTextSchema('memory description', 1_000).optional(),
      type: ProjectMemoryTypeSchema.optional(),
      sourceThreadId: NonEmptyIdentifierSchema.optional(),
    },
    SWIFT_SCOPE_ONLY,
  ),
  subAction(
    'memory',
    'delete',
    { ...OPT_MEM, filename: NonEmptyIdentifierSchema },
    SWIFT_SCOPE_ONLY,
  ),
  subAction(
    'memory',
    'lint',
    { ...OPT_MEM, includeAccount: z.boolean().optional() },
    SWIFT_EXCLUDE,
  ),
  subAction(
    'memory',
    'dream',
    { ...OPT_MEM, dryRun: z.boolean().optional() },
    SWIFT_EXCLUDE,
  ),
])

export const ProjectLibraryParamsSchema = z.discriminatedUnion('action', [
  subAction(
    'library',
    'listTree',
    {
      ...OPT_SLUG,
      type: ProjectLibraryFileTypeFilterSchema.optional(),
      sortBy: ProjectLibrarySortFieldSchema.optional(),
      sortDir: ProjectLibrarySortDirectionSchema.optional(),
      includeLinkedContents: z.boolean().optional(),
      maxDepth: z.number().int().min(1).max(32).optional(),
    },
    swiftBind('listProjectLibraryTree', 'ProjectLibraryTreeResult', {
      paramDefaults: { includeLinkedContents: 'true', maxDepth: '6' },
    }),
  ),
  subAction(
    'library',
    'upload',
    {
      ...OPT_SLUG,
      relativePath: NonEmptyTextSchema('relativePath', 1_024).optional(),
      targetDir: NonEmptyTextSchema('targetDir', 1_024)
        .optional()
        .meta(SWIFT_EXCLUDE),
      sourcePath: NonEmptyTextSchema('sourcePath', 4_096)
        .optional()
        .meta(SWIFT_EXCLUDE),
      content: SafeTextSchema('content', 8 * 1024 * 1024).optional(),
      encoding: ProjectLibraryEncodingSchema.optional(),
      overwrite: z.boolean().optional(),
    },
    SWIFT_SCOPE_ONLY,
  ),
  subAction(
    'library',
    'createFolder',
    { ...OPT_SLUG, relativePath: NonEmptyTextSchema('relativePath', 1_024) },
    swiftBind('createProjectLibraryFolder', 'ProjectLibraryNode'),
  ),
  subAction(
    'library',
    'linkFolder',
    {
      ...OPT_SLUG,
      hostPath: NonEmptyTextSchema('hostPath', 4_096),
      name: NonEmptyIdentifierSchema.optional(),
    },
    SWIFT_EXCLUDE,
  ),
  subAction(
    'library',
    'unlinkFolder',
    { ...OPT_SLUG, idOrTarget: NonEmptyTextSchema('idOrTarget', 4_096) },
    SWIFT_EXCLUDE,
  ),
  subAction(
    'library',
    'registerArtifact',
    {
      ...OPT_SLUG,
      relativePath: NonEmptyTextSchema('relativePath', 1_024),
      content: SafeTextSchema('content', 8 * 1024 * 1024).optional(),
      encoding: ProjectLibraryEncodingSchema.optional(),
      sourcePath: NonEmptyTextSchema('sourcePath', 4_096)
        .optional()
        .meta(SWIFT_EXCLUDE),
      sourceThreadId: NonEmptyIdentifierSchema.optional(),
      sourceThreadTitle: NonEmptyTextSchema(
        'sourceThreadTitle',
        256,
      ).optional(),
      description: NonEmptyTextSchema('description', 1_000).optional(),
      overwrite: z.boolean().optional(),
    },
    SWIFT_SCOPE_ONLY,
  ),
  subAction(
    'library',
    'readFile',
    {
      ...OPT_SLUG,
      targetPath: NonEmptyTextSchema('targetPath', 2_048),
      offset: z.number().int().min(0).optional(),
      maxBytes: z
        .number()
        .int()
        .min(LIBRARY_MIN_READ_CHUNK_BYTES)
        .max(LIBRARY_MAX_READ_CHUNK_BYTES)
        .optional(),
      linkedFolderId: NonEmptyIdentifierSchema.optional(),
    },
    swiftBind('readProjectLibraryFile', 'ProjectLibraryReadFileResult', {
      paramDefaults: {
        maxBytes: 'ProjectsHelpers.defaultLibraryReadChunkBytes',
      },
    }),
  ),
  subAction(
    'library',
    'removeEntry',
    { ...OPT_SLUG, targetPath: NonEmptyTextSchema('targetPath', 2_048) },
    swiftBind('removeProjectLibraryEntry', 'ProjectRemovedResult'),
  ),
])

export const ProjectMessageParamsSchema = z.discriminatedUnion('action', [
  subAction(
    'message',
    'notify',
    {
      fromProjectSlug: ProjectSlugSchema.optional(),
      toProjectSlug: ProjectSlugSchema,
      body: NonEmptyTextSchema('message body', P2P_MAX_BODY_CHARS),
      correlationId: NonEmptyIdentifierSchema.optional(),
      hop: z.number().int().min(1).max(32).optional(),
      fromThreadId: NonEmptyIdentifierSchema.optional(),
    },
    swiftBind('sendProjectP2PNotify', 'ProjectP2PDeliveryReceipt', {
      timeoutSeconds: 45,
      excludeParams: ['correlationId', 'hop', 'fromThreadId'],
    }),
  ),
  subAction(
    'message',
    'ask',
    {
      fromProjectSlug: ProjectSlugSchema.optional(),
      toProjectSlug: ProjectSlugSchema,
      body: NonEmptyTextSchema('message body', P2P_MAX_BODY_CHARS),
      correlationId: NonEmptyIdentifierSchema.optional(),
      hop: z.number().int().min(1).max(32).optional(),
      timeoutMs: z.number().int().min(50).max(600_000).optional(),
      fromThreadId: NonEmptyIdentifierSchema.optional(),
    },
    swiftBind('sendProjectP2PAsk', 'ProjectP2PDeliveryReceipt', {
      timeoutSeconds: 60,
      excludeParams: ['correlationId', 'hop', 'fromThreadId'],
    }),
  ),
  subAction(
    'message',
    'reply',
    {
      fromProjectSlug: ProjectSlugSchema.optional(),
      correlationId: NonEmptyIdentifierSchema,
      body: NonEmptyTextSchema('reply body', P2P_MAX_BODY_CHARS),
      fromThreadId: NonEmptyIdentifierSchema.optional(),
    },
    SWIFT_EXCLUDE,
  ),
  subAction(
    'message',
    'listPendingApprovals',
    { ...OPT_SLUG },
    swiftBind('listPendingP2PApprovals', '[ProjectP2PApprovalRequest]', {
      optionalSlug: true,
    }),
  ),
  subAction(
    'message',
    'resolveApproval',
    {
      approvalId: NonEmptyIdentifierSchema,
      decision: ProjectP2PApprovalDecisionSchema,
    },
    swiftBind('resolveP2PApproval', 'ProjectP2PResolveApprovalResult', {
      timeoutSeconds: 45,
    }),
  ),
  subAction(
    'message',
    'listGrants',
    { ...OPT_SLUG },
    swiftBind('listP2PGrants', '[ProjectP2PGrant]', { optionalSlug: true }),
  ),
  subAction(
    'message',
    'revokeGrant',
    { projectSlugA: ProjectSlugSchema, projectSlugB: ProjectSlugSchema },
    swiftBind('revokeP2PGrant', 'ProjectRevokedResult'),
  ),
])

const ProjectRoutineTriggerSchema = z
  .discriminatedUnion('kind', [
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
  .meta({ 'x-swift-type': 'ProjectRoutineTrigger', 'x-swift-optional': false })

export const ProjectRoutineUpsertInputSchema = z
  .object({
    id: NonEmptyIdentifierSchema.optional(),
    name: NonEmptyTextSchema('routine name', 256),
    prompt: NonEmptyTextSchema('routine prompt', 32_000),
    enabled: z
      .boolean()
      .optional()
      .default(true)
      .meta({ 'x-swift-type': 'Bool', 'x-swift-optional': false }),
    trigger: ProjectRoutineTriggerSchema,
    engine: ProjectEngineTargetSchema.optional(),
    target: ProjectRoutineTargetSchema.optional(),
  })
  .meta({ id: 'ProjectRoutineUpsertInput' })

export const ProjectRoutinesParamsSchema = z.discriminatedUnion('action', [
  subAction(
    'routines',
    'list',
    { ...OPT_SLUG, includeRecentRuns: z.boolean().optional() },
    swiftBind('listProjectRoutines', 'ProjectRoutinesListResult', {
      fixedArgs: { includeRecentRuns: 'true' },
    }),
  ),
  subAction(
    'routines',
    'upsert',
    { ...OPT_SLUG, routine: ProjectRoutineUpsertInputSchema },
    swiftBind('upsertProjectRoutine', 'ProjectRoutine'),
  ),
  subAction(
    'routines',
    'delete',
    { ...OPT_SLUG, routineId: NonEmptyIdentifierSchema },
    swiftBind('deleteProjectRoutine', 'ProjectDeletedResult'),
  ),
  subAction(
    'routines',
    'runNow',
    { ...OPT_SLUG, routineId: NonEmptyIdentifierSchema },
    swiftBind('runProjectRoutineNow', 'ProjectRoutineRunRecord', {
      timeoutSeconds: 60,
    }),
  ),
])

export const ProjectInstructionsParamsSchema = z.discriminatedUnion('action', [
  subAction(
    'instructions',
    'read',
    { ...OPT_SLUG },
    swiftBind('readProjectInstructions', 'ProjectInstructionsReadResult'),
  ),
  subAction(
    'instructions',
    'write',
    {
      ...OPT_SLUG,
      content: SafeTextSchema('instructions', PROJECT_INSTRUCTIONS_MAX_CHARS),
    },
    swiftBind('writeProjectInstructions', 'ProjectInstructionsWriteResult'),
  ),
])

export const ProjectAttachedOutputParamSchema = z
  .object({
    kind: z.enum(['artifact', 'file', 'url']),
    label: NonEmptyTextSchema('attached output label', 256),
    pathOrUrl: NonEmptyTextSchema('attached output pathOrUrl', 4_096),
    description: SafeTextSchema(
      'attached output description',
      1_000,
    ).optional(),
  })
  .meta({ 'x-swift-type': 'ProjectAttachedOutput' })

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
