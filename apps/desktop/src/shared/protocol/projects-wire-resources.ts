/**
 * Zod v4 wire DTO schemas for Projects Memory & Library resources.
 * Split from `projects-wire-schemas.ts` so every protocol module stays `< 550`L.
 */

import { z } from 'zod'
import { timestampMs } from './common.ts'
import { HerdrWorktreeInspectionSchema } from './herdr-worktree-schemas.ts'
import { ProjectThreadRefSchema } from './projects-wire-schemas.ts'

export const ProjectMemoryLayerSchema = z
  .enum(['project', 'account'])
  .meta({ id: 'ProjectMemoryLayer' })

export const ProjectMemoryTypeSchema = z
  .enum(['user', 'feedback', 'project', 'reference'])
  .meta({ id: 'ProjectMemoryType' })

const ProjectMemoryEntrySchema = z
  .object({
    filename: z.string(),
    layer: ProjectMemoryLayerSchema,
    name: z.string(),
    description: z.string(),
    type: ProjectMemoryTypeSchema,
    content: z.string(),
    filePath: z.string(),
    lastWriteAt: timestampMs().optional(),
    lastReadAt: timestampMs().optional(),
    sourceThreadId: z.string().optional(),
    sources: z.array(z.string()).optional(),
  })
  .meta({ id: 'ProjectMemoryEntry' })

const ProjectMemoryFileKindSchema = z
  .enum(['index', 'topic'])
  .meta({ id: 'ProjectMemoryFileKind' })

export const ProjectMemoryFileSummarySchema = z
  .object({
    filename: z.string(),
    layer: ProjectMemoryLayerSchema,
    kind: ProjectMemoryFileKindSchema,
    name: z.string(),
    description: z.string(),
    type: ProjectMemoryTypeSchema.optional(),
    entryCount: z.number().int().optional(),
    sizeBytes: z.number().int(),
    updatedAt: timestampMs(),
    sourceThreadId: z.string().optional(),
  })
  .meta({ id: 'ProjectMemoryFileSummary' })

const ProjectMemoryFileDetailSchema = z
  .object({
    filename: z.string(),
    layer: ProjectMemoryLayerSchema,
    kind: ProjectMemoryFileKindSchema,
    filePath: z.string(),
    rawContent: z.string(),
    entry: ProjectMemoryEntrySchema.nullable(),
    parseError: z.string().optional(),
    sizeBytes: z.number().int(),
    updatedAt: timestampMs(),
  })
  .meta({ id: 'ProjectMemoryFileDetail' })

const ProjectMemorySearchHitSchema = z
  .object({
    entry: ProjectMemoryEntrySchema,
    score: z.number(),
  })
  .meta({ id: 'ProjectMemorySearchHit', 'x-swift-exclude': true })

const ProjectMemoryLintIssueKindSchema = z
  .enum([
    'stale_path',
    'duplicate_name',
    'orphan_index',
    'missing_index',
    'oversized_index',
    'oversized_note',
    'malformed_frontmatter',
  ])
  .meta({ id: 'ProjectMemoryLintIssueKind', 'x-swift-exclude': true })

const ProjectMemoryLintIssueSchema = z
  .object({
    kind: ProjectMemoryLintIssueKindSchema,
    message: z.string(),
    filename: z.string().optional(),
  })
  .meta({ id: 'ProjectMemoryLintIssue', 'x-swift-exclude': true })

const ProjectMemoryLintReportSchema = z
  .object({
    layer: ProjectMemoryLayerSchema,
    filename: z.string(),
    name: z.string(),
    issues: z.array(ProjectMemoryLintIssueSchema),
  })
  .meta({ id: 'ProjectMemoryLintReport', 'x-swift-exclude': true })

const ProjectMemoryDreamMergeReasonSchema = z
  .enum(['duplicate_name', 'duplicate_content'])
  .meta({ id: 'ProjectMemoryDreamMergeReason', 'x-swift-exclude': true })

const ProjectMemoryDreamMergeGroupSchema = z
  .object({
    reason: ProjectMemoryDreamMergeReasonSchema,
    survivorFilename: z.string(),
    removedFilenames: z.array(z.string()),
    mergedName: z.string(),
  })
  .meta({ id: 'ProjectMemoryDreamMergeGroup', 'x-swift-exclude': true })

const ProjectMemoryDreamReportSchema = z
  .object({
    layer: ProjectMemoryLayerSchema,
    slug: z.string().optional(),
    dryRun: z.boolean(),
    scannedCount: z.number().int(),
    mergedGroups: z.array(ProjectMemoryDreamMergeGroupSchema),
    skippedOversizedGroups: z.number().int(),
    deletedFiles: z.array(z.string()),
    updatedFiles: z.array(z.string()),
    repairedIndex: z.boolean(),
    indexLines: z.number().int(),
    remainingLint: z.array(ProjectMemoryLintReportSchema),
    durationMs: z.number().int(),
  })
  .meta({ id: 'ProjectMemoryDreamReport', 'x-swift-exclude': true })

const ProjectLibraryNodeKindSchema = z
  .enum(['directory', 'file', 'linked_folder'])
  .meta({ id: 'ProjectLibraryNodeKind' })

const ProjectLibraryFileCategorySchema = z
  .enum(['markdown', 'json', 'code', 'image', 'other'])
  .meta({ id: 'ProjectLibraryFileCategory' })

export const ProjectLibraryFileTypeFilterSchema = z
  .enum(['all', 'folders', 'markdown', 'json', 'code', 'image', 'other'])
  .meta({ id: 'ProjectLibraryFileTypeFilter' })

export const ProjectLibrarySortFieldSchema = z
  .enum(['name', 'modifiedAt', 'size'])
  .meta({ id: 'ProjectLibrarySortField' })

export const ProjectLibrarySortDirectionSchema = z
  .enum(['asc', 'desc'])
  .meta({ id: 'ProjectLibrarySortDirection' })

const ProjectLibraryNodeFields = {
  path: z.string(),
  name: z.string(),
  kind: ProjectLibraryNodeKindSchema,
  sizeBytes: z.number().int(),
  updatedAt: timestampMs(),
  mimeType: z.string().optional(),
  fileCategory: ProjectLibraryFileCategorySchema.optional(),
  linkedHostPath: z.string().optional(),
  linkedFolderId: z.string().optional(),
  readOnly: z.boolean().optional(),
  broken: z.boolean().optional(),
  brokenReason: z.string().optional(),
  sourceThreadId: z.string().optional(),
  sourceThreadTitle: z.string().optional(),
  description: z.string().optional(),
  createdAt: timestampMs().optional(),
}

const ProjectLibraryNodeLeafSchema = z.object(ProjectLibraryNodeFields)

type ProjectLibraryNode = z.infer<typeof ProjectLibraryNodeLeafSchema> & {
  children?: ProjectLibraryNode[]
}

const ProjectLibraryNodeSchema: z.ZodType<ProjectLibraryNode> = z
  .lazy(() =>
    z.object({
      ...ProjectLibraryNodeFields,
      children: z.array(ProjectLibraryNodeSchema).optional(),
    }),
  )
  .meta({ id: 'ProjectLibraryNode' })

export const ProjectLibraryTreeResultSchema = z
  .object({
    rootPath: z.string(),
    totalFiles: z.number().int(),
    totalFolders: z.number().int(),
    linkedFolderCount: z.number().int(),
    brokenLinkedFolders: z.number().int(),
    nodes: z.array(ProjectLibraryNodeSchema),
  })
  .meta({ id: 'ProjectLibraryTreeResult' })

const ProjectLibraryReadSourceSchema = z
  .enum(['managed', 'linked'])
  .meta({ id: 'ProjectLibraryReadSource' })

export const ProjectLibraryEncodingSchema = z
  .enum(['utf8', 'base64'])
  .meta({ id: 'ProjectLibraryEncoding' })

const ProjectLibraryReadFileResultSchema = z
  .object({
    path: z.string(),
    name: z.string(),
    source: ProjectLibraryReadSourceSchema,
    linkedFolderId: z.string().optional(),
    mimeType: z.string(),
    isBinary: z.boolean(),
    encoding: ProjectLibraryEncodingSchema,
    content: z.string(),
    offset: z.number().int(),
    bytesRead: z.number().int(),
    totalBytes: z.number().int(),
    nextOffset: z.number().int(),
    hasMore: z.boolean(),
    truncated: z.boolean(),
    updatedAt: timestampMs(),
    sourceThreadId: z.string().optional(),
    sourceThreadTitle: z.string().optional(),
    description: z.string().optional(),
    createdAt: timestampMs().optional(),
  })
  .meta({ id: 'ProjectLibraryReadFileResult' })

const ProjectDeletedPreservedWorktreeSchema = z
  .object({
    worktreePath: z.string(),
    branch: z.string().optional(),
    reason: z.enum([
      'dirty',
      'unmerged',
      'in_use',
      'unmanaged_worktree',
      'inspect_failed',
      'remove_failed',
    ]),
  })
  .meta({ id: 'ProjectDeletedPreservedWorktree' })

const ProjectDeletedResultSchema = z
  .object({
    deleted: z.boolean(),
    removedWorktrees: z.array(z.string()).optional(),
    preservedWorktrees: z
      .array(ProjectDeletedPreservedWorktreeSchema)
      .optional(),
  })
  .meta({ id: 'ProjectDeletedResult' })

const ProjectCleanupWorktreeResultSchema = z
  .discriminatedUnion('cleaned', [
    z.object({
      cleaned: z.literal(true),
      projectSlug: z.string(),
      thread: ProjectThreadRefSchema,
      worktreePath: z.string(),
      alreadyMissing: z.boolean(),
      branchDeleted: z.boolean(),
      deletedBranch: z.string().nullable(),
    }),
    z.object({
      cleaned: z.literal(false),
      projectSlug: z.string(),
      thread: ProjectThreadRefSchema,
      reason: z.enum([
        'no_worktree',
        'unmanaged_worktree',
        'in_use',
        'thread_not_done',
        'dirty',
        'unmerged',
        'inspect_failed',
        'remove_failed',
      ]),
      inspection: HerdrWorktreeInspectionSchema.optional(),
      error: z.string().optional(),
    }),
  ])
  .meta({
    id: 'ProjectCleanupWorktreeResult',
    'x-swift-cases': { true: 'cleaned', false: 'skipped' },
  })

export const PROJECTS_RESOURCE_MODELS = {
  ProjectMemoryLayer: ProjectMemoryLayerSchema,
  ProjectMemoryType: ProjectMemoryTypeSchema,
  ProjectMemoryEntry: ProjectMemoryEntrySchema,
  ProjectMemoryFileKind: ProjectMemoryFileKindSchema,
  ProjectMemoryFileSummary: ProjectMemoryFileSummarySchema,
  ProjectMemoryFileDetail: ProjectMemoryFileDetailSchema,
  ProjectMemorySearchHit: ProjectMemorySearchHitSchema,
  ProjectMemoryLintIssueKind: ProjectMemoryLintIssueKindSchema,
  ProjectMemoryLintIssue: ProjectMemoryLintIssueSchema,
  ProjectMemoryLintReport: ProjectMemoryLintReportSchema,
  ProjectMemoryDreamMergeReason: ProjectMemoryDreamMergeReasonSchema,
  ProjectMemoryDreamMergeGroup: ProjectMemoryDreamMergeGroupSchema,
  ProjectMemoryDreamReport: ProjectMemoryDreamReportSchema,
  ProjectLibraryNodeKind: ProjectLibraryNodeKindSchema,
  ProjectLibraryFileCategory: ProjectLibraryFileCategorySchema,
  ProjectLibraryFileTypeFilter: ProjectLibraryFileTypeFilterSchema,
  ProjectLibrarySortField: ProjectLibrarySortFieldSchema,
  ProjectLibrarySortDirection: ProjectLibrarySortDirectionSchema,
  ProjectLibraryNode: ProjectLibraryNodeSchema,
  ProjectLibraryTreeResult: ProjectLibraryTreeResultSchema,
  ProjectLibraryReadSource: ProjectLibraryReadSourceSchema,
  ProjectLibraryEncoding: ProjectLibraryEncodingSchema,
  ProjectLibraryReadFileResult: ProjectLibraryReadFileResultSchema,
  ProjectDeletedPreservedWorktree: ProjectDeletedPreservedWorktreeSchema,
  ProjectDeletedResult: ProjectDeletedResultSchema,
  ProjectCleanupWorktreeResult: ProjectCleanupWorktreeResultSchema,
} as const
