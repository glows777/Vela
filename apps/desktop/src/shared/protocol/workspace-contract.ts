/**
 * Zod v4 contract and wire schemas for the Desktop Workspace Inspector
 * (`window.vela.workspaceInspector`, Bridge `scope: "workspace"`).
 * Imported only by `main/`, `bridge/`, and `scripts/generate-host-protocol.ts`.
 */

import { z } from 'zod'
import { PROTOCOL_CONTROL_CHARS_RE } from './common.ts'
import {
  defineRoutedRpcContract,
  type InferContractParamsUnion,
} from './contract.ts'
import { safeGitRefSchema } from './herdr-input-schemas.ts'
import {
  type WORKSPACE_INSPECTOR_METHODS,
  WORKSPACE_INSPECTOR_REQUEST,
} from './methods.ts'
import { routeByTerminal, type WorkspaceRoutingPolicy } from './routing.ts'

const MAX_IDENTIFIER_LENGTH = 256
const MAX_RELATIVE_PATH_LENGTH = 4096
const MAX_STAGE_PATHS = 2000
const MAX_COMMIT_MESSAGE_LENGTH = 64 * 1024
const MAX_SEARCH_QUERY_LENGTH = 512
const MAX_LOG_LIMIT = 200
const GIT_SHA_RE = /^[0-9a-f]{4,40}$/i

function identifierSchema(label: string, maxLen = MAX_IDENTIFIER_LENGTH) {
  return z
    .string({ error: `${label} must be a string` })
    .superRefine((val, ctx) => {
      if (val.length === 0 || val.length > maxLen) {
        ctx.addIssue({
          code: 'custom',
          message: `${label} must be 1..${maxLen} characters`,
        })
        return
      }
      if (PROTOCOL_CONTROL_CHARS_RE.test(val)) {
        ctx.addIssue({
          code: 'custom',
          message: `${label} contains forbidden control characters`,
        })
      }
    })
}

function relativePathSchema(label = 'path') {
  return z
    .string({ error: `${label} must be a string` })
    .superRefine((raw, ctx) => {
      if (raw.length === 0 || raw.length > MAX_RELATIVE_PATH_LENGTH) {
        ctx.addIssue({
          code: 'custom',
          message: `${label} must be 1..${MAX_RELATIVE_PATH_LENGTH} characters`,
        })
        return
      }
      if (PROTOCOL_CONTROL_CHARS_RE.test(raw) || raw.includes('\\')) {
        ctx.addIssue({
          code: 'custom',
          message: `Invalid ${label}: contains forbidden characters`,
        })
        return
      }
      if (raw.startsWith('/')) {
        ctx.addIssue({
          code: 'custom',
          message: `Invalid ${label}: absolute paths are not allowed`,
        })
        return
      }
      const segments = raw.split('/')
      for (const segment of segments) {
        if (segment === '' || segment === '.' || segment === '..') {
          ctx.addIssue({
            code: 'custom',
            message: `Invalid ${label}: path traversal or empty segment`,
          })
          return
        }
      }
    })
}

const optionalRelativeDirSchema = z
  .unknown()
  .transform((raw, ctx): string => {
    if (raw === undefined || raw === '' || raw === '.') return ''
    if (typeof raw !== 'string') {
      ctx.addIssue({ code: 'custom', message: 'dir must be a string' })
      return z.NEVER
    }
    if (raw.length > MAX_RELATIVE_PATH_LENGTH) {
      ctx.addIssue({
        code: 'custom',
        message: `dir exceeds ${MAX_RELATIVE_PATH_LENGTH} characters`,
      })
      return z.NEVER
    }
    if (PROTOCOL_CONTROL_CHARS_RE.test(raw) || raw.includes('\\')) {
      ctx.addIssue({
        code: 'custom',
        message: 'Invalid directory: contains forbidden characters',
      })
      return z.NEVER
    }
    if (raw.startsWith('/')) {
      ctx.addIssue({
        code: 'custom',
        message: 'Invalid directory: absolute paths are not allowed',
      })
      return z.NEVER
    }
    const trimmed = raw.replace(/\/+$/, '')
    if (trimmed === '' || trimmed === '.') return ''
    const segments = trimmed.split('/')
    for (const segment of segments) {
      if (segment === '' || segment === '.' || segment === '..') {
        ctx.addIssue({
          code: 'custom',
          message: 'Invalid directory: path traversal or empty segment',
        })
        return z.NEVER
      }
    }
    return trimmed
  })
  .optional()

const gitShaSchema = z
  .string({ error: 'Invalid Git commit SHA' })
  .regex(GIT_SHA_RE, { error: 'Invalid Git commit SHA' })

const pathsOrAllSchema = z.union([
  z.literal('all'),
  z
    .array(relativePathSchema('paths'))
    .min(1, {
      error: `paths must be 'all' or a non-empty array of at most ${MAX_STAGE_PATHS} relative paths`,
    })
    .max(MAX_STAGE_PATHS, {
      error: `paths must be 'all' or a non-empty array of at most ${MAX_STAGE_PATHS} relative paths`,
    }),
])

const commitMessageSchema = z
  .string({ error: 'message must be a string' })
  .superRefine((value, ctx) => {
    if (value.length > MAX_COMMIT_MESSAGE_LENGTH) {
      ctx.addIssue({
        code: 'custom',
        message: `message exceeds ${MAX_COMMIT_MESSAGE_LENGTH} characters`,
      })
      return
    }
    if (value.includes('\0')) {
      ctx.addIssue({
        code: 'custom',
        message: 'message contains forbidden NUL byte',
      })
      return
    }
    if (value.trim().length === 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'Commit message cannot be empty',
      })
    }
  })

const searchQuerySchema = z
  .string({ error: 'query must be a string' })
  .superRefine((value, ctx) => {
    if (value.length > MAX_SEARCH_QUERY_LENGTH) {
      ctx.addIssue({
        code: 'custom',
        message: `query exceeds ${MAX_SEARCH_QUERY_LENGTH} characters`,
      })
      return
    }
    if (value.includes('\0')) {
      ctx.addIssue({
        code: 'custom',
        message: 'query contains forbidden NUL byte',
      })
    }
  })

const WorkspaceInspectorTargetSchema = z
  .discriminatedUnion('kind', [
    z.object({
      kind: z.literal('herdr'),
      address: identifierSchema('target.address'),
    }),
    z.object({
      kind: z.literal('session'),
      sessionId: identifierSchema('target.sessionId'),
    }),
  ])
  .meta({ id: 'WorkspaceInspectorTarget' })

const WorkspaceFileStatusCodeSchema = z
  .enum(['M', 'A', 'D', 'R', 'C', 'U', '?'])
  .meta({ id: 'WorkspaceFileStatusCode' })

const WorkspaceChangedFileSchema = z
  .object({
    path: z.string(),
    origPath: z.string().optional(),
    status: WorkspaceFileStatusCodeSchema,
    staged: z.boolean(),
    additions: z.number().int().nullable(),
    deletions: z.number().int().nullable(),
    binary: z.boolean(),
  })
  .meta({ id: 'WorkspaceChangedFile' })

const WorkspaceGitStatusSchema = z
  .object({
    isRepo: z.boolean(),
    branch: z.string(),
    upstream: z.string().optional(),
    ahead: z.number().int(),
    behind: z.number().int(),
    files: z.array(WorkspaceChangedFileSchema),
    totalAdditions: z.number().int(),
    totalDeletions: z.number().int(),
    error: z.string().optional(),
  })
  .meta({ id: 'WorkspaceGitStatus' })

const WorkspaceDiffPatchSchema = z
  .object({
    path: z.string(),
    text: z.string(),
    binary: z.boolean(),
    truncated: z.boolean(),
  })
  .meta({ id: 'WorkspaceDiffPatch' })

const WorkspaceCommitSummarySchema = z
  .object({
    sha: z.string(),
    shortSha: z.string(),
    subject: z.string(),
    body: z.string().optional(),
    author: z.string(),
    relativeTime: z.string(),
    unpushed: z.boolean(),
  })
  .meta({ id: 'WorkspaceCommitSummary' })

const WorkspaceCommitFileSchema = z
  .object({
    path: z.string(),
    status: WorkspaceFileStatusCodeSchema,
    additions: z.number().int().nullable(),
    deletions: z.number().int().nullable(),
    binary: z.boolean(),
  })
  .meta({ id: 'WorkspaceCommitFile' })

const WorkspaceCommitDetailSchema = z
  .object({
    commit: WorkspaceCommitSummarySchema,
    files: z.array(WorkspaceCommitFileSchema),
  })
  .meta({ id: 'WorkspaceCommitDetail' })

const WorkspaceCommitLogSchema = z
  .object({
    isRepo: z.boolean(),
    branch: z.string(),
    ahead: z.number().int(),
    behind: z.number().int(),
    commits: z.array(WorkspaceCommitSummarySchema),
  })
  .meta({ id: 'WorkspaceCommitLog' })

const WorkspaceFileEntryKindSchema = z
  .enum(['dir', 'file'])
  .meta({ id: 'WorkspaceFileEntryKind' })

const WorkspaceFileEntrySchema = z
  .object({
    name: z.string(),
    path: z.string(),
    kind: WorkspaceFileEntryKindSchema,
    size: z.number().int().optional(),
  })
  .meta({ id: 'WorkspaceFileEntry' })

const WorkspaceDirListingSchema = z
  .object({
    rootName: z.string(),
    dir: z.string(),
    entries: z.array(WorkspaceFileEntrySchema),
    truncated: z.boolean(),
  })
  .meta({ id: 'WorkspaceDirListing' })

const WorkspaceFileSearchResultSchema = z
  .object({
    rootName: z.string(),
    entries: z.array(WorkspaceFileEntrySchema),
    truncated: z.boolean(),
  })
  .meta({ id: 'WorkspaceFileSearchResult' })

const WorkspaceFilePreviewSchema = z
  .object({
    path: z.string(),
    content: z.string(),
    size: z.number().int(),
    binary: z.boolean(),
    truncated: z.boolean(),
    lineCount: z.number().int(),
  })
  .meta({ id: 'WorkspaceFilePreview' })

const WorkspaceCommitResultSchema = z
  .object({
    sha: z.string(),
    status: WorkspaceGitStatusSchema,
  })
  .meta({ id: 'WorkspaceCommitResult' })

const WorkspacePushResultSchema = z
  .object({
    summary: z.string(),
  })
  .meta({ id: 'WorkspacePushResult' })

const WorkspaceDiffOptionsSchema = z
  .object({
    path: relativePathSchema('options.path'),
    origPath: relativePathSchema('options.origPath').optional(),
    staged: z.boolean({ error: 'options.staged must be a boolean' }),
    untracked: z
      .boolean({ error: 'options.untracked must be a boolean' })
      .optional(),
  })
  .meta({ id: 'WorkspaceDiffOptions' })

const WorkspaceBranchDiffOptionsSchema = z
  .object({
    baseRef: safeGitRefSchema('options.baseRef').optional(),
    path: relativePathSchema('options.path').optional(),
  })
  .meta({ id: 'WorkspaceBranchDiffOptions' })

const WorkspaceBranchDiffFileSchema = z
  .object({
    path: z.string(),
    status: WorkspaceFileStatusCodeSchema,
    additions: z.number().int().nullable(),
    deletions: z.number().int().nullable(),
    binary: z.boolean(),
  })
  .meta({ id: 'WorkspaceBranchDiffFile' })

const WorkspaceBranchDiffSchema = z
  .object({
    baseRef: z.string(),
    files: z.array(WorkspaceBranchDiffFileSchema),
    patch: WorkspaceDiffPatchSchema.optional(),
  })
  .meta({ id: 'WorkspaceBranchDiff' })

const WORKSPACE_TERMINAL_ROUTING = routeByTerminal('target.address', 'none')

export const workspaceRpcContract =
  defineRoutedRpcContract<WorkspaceRoutingPolicy>()({
    scope: 'workspace',
    channel: WORKSPACE_INSPECTOR_REQUEST,
    label: 'Workspace Inspector IPC',
    methods: {
      gitStatus: {
        exposure: 'bridge' as const,
        routing: WORKSPACE_TERMINAL_ROUTING,
        params: z.object({
          method: z.literal('gitStatus'),
          target: WorkspaceInspectorTargetSchema,
        }),
        result: WorkspaceGitStatusSchema,
      },
      gitDiff: {
        exposure: 'bridge' as const,
        routing: WORKSPACE_TERMINAL_ROUTING,
        params: z.object({
          method: z.literal('gitDiff'),
          target: WorkspaceInspectorTargetSchema,
          options: WorkspaceDiffOptionsSchema,
        }),
        result: WorkspaceDiffPatchSchema,
      },
      gitBranchDiff: {
        exposure: 'bridge' as const,
        routing: WORKSPACE_TERMINAL_ROUTING,
        params: z.object({
          method: z.literal('gitBranchDiff'),
          target: WorkspaceInspectorTargetSchema,
          options: WorkspaceBranchDiffOptionsSchema.optional(),
        }),
        result: WorkspaceBranchDiffSchema,
      },
      stage: {
        exposure: 'bridge' as const,
        routing: WORKSPACE_TERMINAL_ROUTING,
        params: z.object({
          method: z.literal('stage'),
          target: WorkspaceInspectorTargetSchema,
          paths: pathsOrAllSchema,
        }),
        result: WorkspaceGitStatusSchema,
      },
      unstage: {
        exposure: 'bridge' as const,
        routing: WORKSPACE_TERMINAL_ROUTING,
        params: z.object({
          method: z.literal('unstage'),
          target: WorkspaceInspectorTargetSchema,
          paths: pathsOrAllSchema,
        }),
        result: WorkspaceGitStatusSchema,
      },
      discard: {
        exposure: 'bridge' as const,
        routing: WORKSPACE_TERMINAL_ROUTING,
        params: z.object({
          method: z.literal('discard'),
          target: WorkspaceInspectorTargetSchema,
          path: relativePathSchema('path'),
          untracked: z
            .boolean({ error: 'untracked must be a boolean' })
            .optional(),
        }),
        result: WorkspaceGitStatusSchema,
      },
      commit: {
        exposure: 'bridge' as const,
        routing: WORKSPACE_TERMINAL_ROUTING,
        params: z.object({
          method: z.literal('commit'),
          target: WorkspaceInspectorTargetSchema,
          message: commitMessageSchema,
          stageAll: z
            .boolean({ error: 'stageAll must be a boolean' })
            .optional(),
        }),
        result: WorkspaceCommitResultSchema,
      },
      push: {
        exposure: 'bridge' as const,
        routing: WORKSPACE_TERMINAL_ROUTING,
        params: z.object({
          method: z.literal('push'),
          target: WorkspaceInspectorTargetSchema,
        }),
        result: WorkspacePushResultSchema,
      },
      gitLog: {
        exposure: 'bridge' as const,
        routing: WORKSPACE_TERMINAL_ROUTING,
        params: z.object({
          method: z.literal('gitLog'),
          target: WorkspaceInspectorTargetSchema,
          limit: z
            .number({
              error: `limit must be an integer in [1, ${MAX_LOG_LIMIT}]`,
            })
            .int({ error: `limit must be an integer in [1, ${MAX_LOG_LIMIT}]` })
            .min(1, {
              error: `limit must be an integer in [1, ${MAX_LOG_LIMIT}]`,
            })
            .max(MAX_LOG_LIMIT, {
              error: `limit must be an integer in [1, ${MAX_LOG_LIMIT}]`,
            })
            .optional(),
        }),
        result: WorkspaceCommitLogSchema,
      },
      gitCommitDetail: {
        exposure: 'bridge' as const,
        routing: WORKSPACE_TERMINAL_ROUTING,
        params: z.object({
          method: z.literal('gitCommitDetail'),
          target: WorkspaceInspectorTargetSchema,
          sha: gitShaSchema,
        }),
        result: WorkspaceCommitDetailSchema,
      },
      gitCommitDiff: {
        exposure: 'bridge' as const,
        routing: WORKSPACE_TERMINAL_ROUTING,
        params: z.object({
          method: z.literal('gitCommitDiff'),
          target: WorkspaceInspectorTargetSchema,
          sha: gitShaSchema,
          path: relativePathSchema('path'),
        }),
        result: WorkspaceDiffPatchSchema,
      },
      listDir: {
        exposure: 'bridge' as const,
        routing: WORKSPACE_TERMINAL_ROUTING,
        params: z.object({
          method: z.literal('listDir'),
          target: WorkspaceInspectorTargetSchema,
          dir: optionalRelativeDirSchema,
        }),
        result: WorkspaceDirListingSchema,
      },
      searchFiles: {
        exposure: 'bridge' as const,
        routing: WORKSPACE_TERMINAL_ROUTING,
        params: z.object({
          method: z.literal('searchFiles'),
          target: WorkspaceInspectorTargetSchema,
          query: searchQuerySchema,
        }),
        result: WorkspaceFileSearchResultSchema,
      },
      readFile: {
        exposure: 'bridge' as const,
        routing: WORKSPACE_TERMINAL_ROUTING,
        params: z.object({
          method: z.literal('readFile'),
          target: WorkspaceInspectorTargetSchema,
          path: relativePathSchema('path'),
        }),
        result: WorkspaceFilePreviewSchema,
      },
    },
    models: {
      WorkspaceInspectorTarget: WorkspaceInspectorTargetSchema,
      WorkspaceFileStatusCode: WorkspaceFileStatusCodeSchema,
      WorkspaceChangedFile: WorkspaceChangedFileSchema,
      WorkspaceGitStatus: WorkspaceGitStatusSchema,
      WorkspaceDiffPatch: WorkspaceDiffPatchSchema,
      WorkspaceCommitSummary: WorkspaceCommitSummarySchema,
      WorkspaceCommitFile: WorkspaceCommitFileSchema,
      WorkspaceCommitDetail: WorkspaceCommitDetailSchema,
      WorkspaceCommitLog: WorkspaceCommitLogSchema,
      WorkspaceFileEntryKind: WorkspaceFileEntryKindSchema,
      WorkspaceFileEntry: WorkspaceFileEntrySchema,
      WorkspaceDirListing: WorkspaceDirListingSchema,
      WorkspaceFileSearchResult: WorkspaceFileSearchResultSchema,
      WorkspaceFilePreview: WorkspaceFilePreviewSchema,
      WorkspaceCommitResult: WorkspaceCommitResultSchema,
      WorkspacePushResult: WorkspacePushResultSchema,
      WorkspaceDiffOptions: WorkspaceDiffOptionsSchema,
      WorkspaceBranchDiffOptions: WorkspaceBranchDiffOptionsSchema,
      WorkspaceBranchDiffFile: WorkspaceBranchDiffFileSchema,
      WorkspaceBranchDiff: WorkspaceBranchDiffSchema,
    },
  })

export type WorkspaceContractRequest = InferContractParamsUnion<
  typeof workspaceRpcContract.methods
>

type _AssertWorkspaceMethodKeysAligned =
  Exclude<
    keyof typeof workspaceRpcContract.methods,
    (typeof WORKSPACE_INSPECTOR_METHODS)[number]
  > extends never
    ? Exclude<
        (typeof WORKSPACE_INSPECTOR_METHODS)[number],
        keyof typeof workspaceRpcContract.methods
      > extends never
      ? true
      : never
    : never
const _assertWorkspaceMethodKeysAligned: _AssertWorkspaceMethodKeysAligned = true
void _assertWorkspaceMethodKeysAligned
