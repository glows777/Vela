/**
 * Zod v4 wire DTO schemas & routed RPC methods for Projects v3 Overview
 * maintenance (`inspectCleanableLandedWorktrees`, `cleanupLandedWorktrees`,
 * `flushMemoryAndCompact`) and read-only `activeWork` projection.
 * Split from `projects-wire-results.ts` so every protocol module stays `< 550`L.
 */

import { z } from 'zod'
import { timestampMs } from './common.ts'
import { ProjectSlugSchema } from './projects-schemas.ts'
import { routeByProjectKey } from './routing.ts'

export const ProjectActiveWorkProjectionSchema = z
  .object({
    filename: z.string(),
    name: z.string(),
    description: z.string(),
    preview: z.string(),
    updatedAt: timestampMs(),
    totalLines: z.number().int(),
  })
  .meta({ id: 'ProjectActiveWorkProjection' })

const ProjectCleanableLandedWorktreeItemSchema = z
  .object({
    projectSlug: z.string(),
    threadId: z.string(),
    worktreePath: z.string(),
    branch: z.string().optional(),
    estimatedBytes: z.number().int(),
  })
  .meta({ id: 'ProjectCleanableLandedWorktreeItem' })

const ProjectInspectCleanableLandedWorktreesResultSchema = z
  .object({
    projectSlug: z.string(),
    count: z.number().int(),
    estimatedBytes: z.number().int(),
    items: z.array(ProjectCleanableLandedWorktreeItemSchema),
  })
  .meta({ id: 'ProjectInspectCleanableLandedWorktreesResult' })

const ProjectCleanedLandedWorktreeItemSchema = z
  .object({
    projectSlug: z.string(),
    threadId: z.string(),
    worktreePath: z.string(),
    branch: z.string().optional(),
    reclaimedBytes: z.number().int(),
  })
  .meta({ id: 'ProjectCleanedLandedWorktreeItem' })

const ProjectSkippedLandedWorktreeItemSchema = z
  .object({
    projectSlug: z.string(),
    threadId: z.string(),
    reason: z.string(),
  })
  .meta({ id: 'ProjectSkippedLandedWorktreeItem' })

const ProjectErroredLandedWorktreeItemSchema = z
  .object({
    projectSlug: z.string(),
    threadId: z.string(),
    error: z.string(),
  })
  .meta({ id: 'ProjectErroredLandedWorktreeItem' })

const ProjectCleanupLandedWorktreesResultSchema = z
  .object({
    projectSlug: z.string(),
    cleanedCount: z.number().int(),
    skippedCount: z.number().int(),
    errorCount: z.number().int(),
    reclaimedBytes: z.number().int(),
    cleaned: z.array(ProjectCleanedLandedWorktreeItemSchema),
    skipped: z.array(ProjectSkippedLandedWorktreeItemSchema),
    errors: z.array(ProjectErroredLandedWorktreeItemSchema),
  })
  .meta({ id: 'ProjectCleanupLandedWorktreesResult' })

const ProjectMemoryDreamSummarySchema = z
  .object({
    scannedCount: z.number().int(),
    mergedGroupCount: z.number().int(),
    deletedFiles: z.array(z.string()),
    updatedFiles: z.array(z.string()),
    repairedIndex: z.boolean(),
    indexLines: z.number().int(),
    remainingLintCount: z.number().int(),
    durationMs: z.number().int(),
  })
  .meta({ id: 'ProjectMemoryDreamSummary' })

const ProjectFlushCoordinatorActionSchema = z
  .enum([
    'notified',
    'queued',
    'skipped_blocked',
    'skipped_paused',
    'skipped_offline',
    'skipped',
  ])
  .meta({ id: 'ProjectFlushCoordinatorAction' })

const ProjectFlushMemoryCompactResultSchema = z
  .object({
    projectSlug: z.string(),
    dreamReport: ProjectMemoryDreamSummarySchema,
    coordinatorAction: ProjectFlushCoordinatorActionSchema,
  })
  .meta({ id: 'ProjectFlushMemoryCompactResult' })

export const PROJECTS_MAINTENANCE_MODELS = {
  ProjectActiveWorkProjection: ProjectActiveWorkProjectionSchema,
  ProjectCleanableLandedWorktreeItem: ProjectCleanableLandedWorktreeItemSchema,
  ProjectInspectCleanableLandedWorktreesResult:
    ProjectInspectCleanableLandedWorktreesResultSchema,
  ProjectCleanedLandedWorktreeItem: ProjectCleanedLandedWorktreeItemSchema,
  ProjectSkippedLandedWorktreeItem: ProjectSkippedLandedWorktreeItemSchema,
  ProjectErroredLandedWorktreeItem: ProjectErroredLandedWorktreeItemSchema,
  ProjectCleanupLandedWorktreesResult:
    ProjectCleanupLandedWorktreesResultSchema,
  ProjectMemoryDreamSummary: ProjectMemoryDreamSummarySchema,
  ProjectFlushCoordinatorAction: ProjectFlushCoordinatorActionSchema,
  ProjectFlushMemoryCompactResult: ProjectFlushMemoryCompactResultSchema,
} as const

const LOCAL_AND_BRIDGE = ['local-electron-only', 'bridge'] as const

export const PROJECTS_MAINTENANCE_METHODS = {
  inspectCleanableLandedWorktrees: {
    exposure: LOCAL_AND_BRIDGE,
    routing: routeByProjectKey(),
    swift: { name: 'inspectCleanableLandedWorktrees' },
    params: z.object({
      method: z.literal('inspectCleanableLandedWorktrees'),
      projectSlug: ProjectSlugSchema,
    }),
    result: ProjectInspectCleanableLandedWorktreesResultSchema,
  },
  cleanupLandedWorktrees: {
    exposure: LOCAL_AND_BRIDGE,
    routing: routeByProjectKey(),
    swift: { name: 'cleanupLandedWorktrees', timeoutSeconds: 45 },
    params: z.object({
      method: z.literal('cleanupLandedWorktrees'),
      projectSlug: ProjectSlugSchema,
    }),
    result: ProjectCleanupLandedWorktreesResultSchema,
  },
  flushMemoryAndCompact: {
    exposure: LOCAL_AND_BRIDGE,
    routing: routeByProjectKey(),
    swift: { name: 'flushMemoryAndCompact', timeoutSeconds: 45 },
    params: z.object({
      method: z.literal('flushMemoryAndCompact'),
      projectSlug: ProjectSlugSchema,
      requestCoordinatorFlush: z.boolean().optional(),
    }),
    result: ProjectFlushMemoryCompactResultSchema,
  },
} as const
