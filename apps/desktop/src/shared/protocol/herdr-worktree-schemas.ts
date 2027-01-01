/**
 * Zod v4 input and wire DTO schemas for unified local + remote Herdr Git worktree
 * operations (`listWorktreeBranches`, `inspectWorktree`, `removeWorktree`, `getWorktreePrStatus`).
 * Imported only by `main/`, `bridge/`, `shared/protocol/`, and `scripts/generate-host-protocol.ts`.
 */

import { z } from 'zod'
import { PROTOCOL_CONTROL_CHARS_RE, timestampMs } from './common.ts'
import type { RoutedRpcMethodMap } from './contract.ts'
import {
  boundedString,
  machineNameSchema,
  safeGitRefSchema,
} from './herdr-input-schemas.ts'
import { type HerdrRoutingPolicy, routeLocalOnly } from './routing.ts'

const MAX_PATH_LENGTH = 4096

function safePathSchema(field: string) {
  return boundedString(field, MAX_PATH_LENGTH).superRefine((raw, ctx) => {
    const trimmed = raw.trim()
    if (!trimmed) {
      ctx.addIssue({ code: 'custom', message: `${field} must not be empty` })
      return
    }
    if (PROTOCOL_CONTROL_CHARS_RE.test(trimmed)) {
      ctx.addIssue({
        code: 'custom',
        message: `${field} contains invalid control characters`,
      })
    }
  })
}

const optionalMachineSchema = machineNameSchema('machine').nullable().optional()

const HerdrListWorktreeBranchesInputSchema = z
  .object({
    machine: optionalMachineSchema,
    repoPath: safePathSchema('repoPath'),
  })
  .meta({ id: 'HerdrListWorktreeBranchesInput' })

const HerdrWorktreeEntrySchema = z
  .object({
    path: z.string(),
    head: z.string().nullable(),
    branch: z.string().nullable(),
    bare: z.boolean(),
    detached: z.boolean(),
    locked: z.boolean(),
    lockReason: z.string().optional(),
    prunable: z.boolean(),
    pruneReason: z.string().optional(),
    isMain: z.boolean(),
  })
  .meta({ id: 'HerdrWorktreeEntry' })

const HerdrWorktreeBranchKindSchema = z
  .enum(['local', 'remote'])
  .meta({ id: 'HerdrWorktreeBranchKind' })

const HerdrWorktreeBranchSchema = z
  .object({
    name: z.string(),
    kind: HerdrWorktreeBranchKindSchema,
    isCurrent: z.boolean(),
    isDefault: z.boolean(),
    commitSha: z.string().nullable(),
  })
  .meta({ id: 'HerdrWorktreeBranch' })

const HerdrListWorktreeBranchesResultSchema = z
  .object({
    repoRoot: z.string(),
    currentBranch: z.string().nullable(),
    defaultBranch: z.string().nullable(),
    branches: z.array(HerdrWorktreeBranchSchema),
    worktrees: z.array(HerdrWorktreeEntrySchema),
  })
  .meta({ id: 'HerdrListWorktreeBranchesResult' })

const HerdrWorktreeLandedReasonSchema = z
  .enum([
    'same_commit',
    'ancestor',
    'patch_equivalent',
    'dirty',
    'unmerged',
    'no_base',
    'unknown',
  ])
  .meta({ id: 'HerdrWorktreeLandedReason' })

const HerdrWorktreeLandedStateSchema = z
  .object({
    landed: z.boolean(),
    reason: HerdrWorktreeLandedReasonSchema,
    headSha: z.string().nullable(),
    baseRef: z.string().nullable(),
    baseSha: z.string().nullable(),
    cached: z.boolean(),
  })
  .meta({ id: 'HerdrWorktreeLandedState' })

const HerdrInspectWorktreeInputSchema = z
  .object({
    machine: optionalMachineSchema,
    worktreePath: safePathSchema('worktreePath'),
  })
  .meta({ id: 'HerdrInspectWorktreeInput' })

export const HerdrWorktreeInspectionSchema = z
  .object({
    machine: z.string().nullable(),
    isGitRepo: z.boolean(),
    isWorktree: z.boolean(),
    repoRoot: z.string().nullable(),
    worktreePath: z.string(),
    branchName: z.string().nullable(),
    detached: z.boolean(),
    defaultBranch: z.string().nullable(),
    headSha: z.string().nullable(),
    dirty: z.boolean(),
    dirtyCount: z.number().int(),
    stagedCount: z.number().int(),
    unstagedCount: z.number().int(),
    untrackedCount: z.number().int(),
    dirtyFiles: z.array(z.string()),
    unpushedCount: z.number().int(),
    aheadOfDefaultCount: z.number().int(),
    landed: z.boolean(),
    landedState: HerdrWorktreeLandedStateSchema,
    safeToRemove: z.boolean(),
    warnings: z.array(z.string()),
  })
  .meta({ id: 'HerdrWorktreeInspection' })

const HerdrRemoveWorktreeInputSchema = z
  .object({
    machine: optionalMachineSchema,
    worktreePath: safePathSchema('worktreePath'),
    deleteBranch: z
      .boolean({ error: 'deleteBranch must be a boolean' })
      .optional(),
    force: z.boolean({ error: 'force must be a boolean' }).optional(),
  })
  .meta({ id: 'HerdrRemoveWorktreeInput' })

const HerdrRemoveWorktreeResultSchema = z
  .object({
    removed: z.boolean(),
    worktreePath: z.string(),
    branchDeleted: z.boolean(),
    deletedBranch: z.string().nullable(),
    inspection: HerdrWorktreeInspectionSchema,
  })
  .meta({ id: 'HerdrRemoveWorktreeResult' })

const HerdrWorktreePrStateSchema = z
  .enum(['OPEN', 'MERGED', 'CLOSED'])
  .meta({ id: 'HerdrWorktreePrState' })

const HerdrWorktreeCiStateSchema = z
  .enum(['passing', 'failing', 'pending', 'none'])
  .meta({ id: 'HerdrWorktreeCiState' })

const HerdrWorktreePrInfoSchema = z
  .object({
    number: z.number().int(),
    url: z.string(),
    title: z.string(),
    state: HerdrWorktreePrStateSchema,
    isDraft: z.boolean(),
    ci: HerdrWorktreeCiStateSchema,
    headRefName: z.string().optional(),
    baseRefName: z.string().optional(),
  })
  .meta({ id: 'HerdrWorktreePrInfo' })

const HerdrWorktreePrReasonSchema = z
  .enum([
    'no_pr',
    'gh_unavailable',
    'unauthenticated',
    'rate_limited',
    'not_github',
    'detached',
    'error',
  ])
  .meta({ id: 'HerdrWorktreePrReason' })

const HerdrGetWorktreePrStatusInputSchema = z
  .object({
    machine: optionalMachineSchema,
    repoPath: safePathSchema('repoPath'),
    branch: safeGitRefSchema('branch').optional(),
    refresh: z.boolean({ error: 'refresh must be a boolean' }).optional(),
  })
  .meta({ id: 'HerdrGetWorktreePrStatusInput' })

const HerdrWorktreePrStatusSchema = z
  .object({
    available: z.boolean(),
    reason: HerdrWorktreePrReasonSchema.optional(),
    error: z.string().optional(),
    branch: z.string().nullable(),
    pr: HerdrWorktreePrInfoSchema.nullable(),
    checkedAtMs: timestampMs(),
    cached: z.boolean(),
  })
  .meta({ id: 'HerdrWorktreePrStatus' })

const prNumberSchema = z
  .number({ error: 'prNumber must be an integer' })
  .int({ error: 'prNumber must be an integer' })
  .min(1, { error: 'prNumber must be an integer in [1, 999999999]' })
  .max(999_999_999, { error: 'prNumber must be an integer in [1, 999999999]' })

const SAFE_REMOTE_NAME_RE = /^[A-Za-z0-9._/-]{1,128}$/

const safeRemoteNameSchema = z
  .string({ error: 'remoteName must be a string' })
  .refine(
    (value) => {
      const trimmed = value.trim()
      return (
        trimmed.length > 0 &&
        !trimmed.startsWith('-') &&
        !trimmed.includes('..') &&
        SAFE_REMOTE_NAME_RE.test(trimmed)
      )
    },
    { error: 'remoteName is not a valid Git remote name' },
  )

const HerdrLookupWorktreePrInputSchema = z
  .object({
    machine: optionalMachineSchema,
    repoPath: safePathSchema('repoPath'),
    prNumber: prNumberSchema,
    expectedRepo: boundedString('expectedRepo', 512).optional(),
  })
  .meta({ id: 'HerdrLookupWorktreePrInput' })

const HerdrLookupWorktreePrInfoSchema = z
  .object({
    number: z.number().int(),
    url: z.string(),
    title: z.string(),
    state: HerdrWorktreePrStateSchema,
    isDraft: z.boolean(),
    headRefName: z.string(),
    baseRefName: z.string(),
    authorLogin: z.string().optional(),
    isCrossRepository: z.boolean(),
  })
  .meta({ id: 'HerdrLookupWorktreePrInfo' })

const HerdrLookupWorktreePrReasonSchema = z
  .enum([
    'not_found',
    'repo_mismatch',
    'gh_unavailable',
    'unauthenticated',
    'rate_limited',
    'not_github',
    'error',
  ])
  .meta({ id: 'HerdrLookupWorktreePrReason' })

const HerdrLookupWorktreePrResultSchema = z
  .object({
    available: z.boolean(),
    reason: HerdrLookupWorktreePrReasonSchema.optional(),
    error: z.string().optional(),
    remoteName: z.string().optional(),
    pr: HerdrLookupWorktreePrInfoSchema.nullable(),
  })
  .meta({ id: 'HerdrLookupWorktreePrResult' })

const HerdrCheckoutPrWorktreeInputSchema = z
  .object({
    machine: optionalMachineSchema,
    repoPath: safePathSchema('repoPath'),
    prNumber: prNumberSchema,
    remoteName: safeRemoteNameSchema.optional(),
    expectedRepo: boundedString('expectedRepo', 512).optional(),
    headRefName: boundedString('headRefName', 256).optional(),
    baseRefName: safeGitRefSchema('baseRefName').optional(),
    runSetupScript: z
      .boolean({ error: 'runSetupScript must be a boolean' })
      .optional(),
    idSuffix: boundedString('idSuffix', 32).optional(),
  })
  .meta({ id: 'HerdrCheckoutPrWorktreeInput' })

const HerdrCheckoutPrWorktreeResultSchema = z
  .object({
    machine: z.string().nullable(),
    repoRoot: z.string(),
    worktreePath: z.string(),
    branchName: z.string(),
    prNumber: z.number().int(),
    commitSha: z.string(),
    setupRan: z.boolean(),
    setupScriptPath: z.string().optional(),
  })
  .meta({ id: 'HerdrCheckoutPrWorktreeResult' })

export const HERDR_WORKTREE_METHODS = {
  listWorktreeBranches: {
    exposure: 'local-electron-only' as const,
    routing: routeLocalOnly(),
    params: z.object({
      method: z.literal('listWorktreeBranches'),
      input: HerdrListWorktreeBranchesInputSchema,
    }),
    result: HerdrListWorktreeBranchesResultSchema,
  },
  inspectWorktree: {
    exposure: 'local-electron-only' as const,
    routing: routeLocalOnly(),
    params: z.object({
      method: z.literal('inspectWorktree'),
      input: HerdrInspectWorktreeInputSchema,
    }),
    result: HerdrWorktreeInspectionSchema,
  },
  removeWorktree: {
    exposure: 'local-electron-only' as const,
    routing: routeLocalOnly(),
    params: z.object({
      method: z.literal('removeWorktree'),
      input: HerdrRemoveWorktreeInputSchema,
    }),
    result: HerdrRemoveWorktreeResultSchema,
  },
  getWorktreePrStatus: {
    exposure: 'bridge' as const,
    routing: routeLocalOnly(),
    swift: {
      unwrapInput: true,
      paramDefaults: { machine: null, branch: null },
    },
    params: z.object({
      method: z.literal('getWorktreePrStatus'),
      input: HerdrGetWorktreePrStatusInputSchema,
    }),
    result: HerdrWorktreePrStatusSchema,
  },
  lookupWorktreePr: {
    exposure: 'local-electron-only' as const,
    routing: routeLocalOnly(),
    params: z.object({
      method: z.literal('lookupWorktreePr'),
      input: HerdrLookupWorktreePrInputSchema,
    }),
    result: HerdrLookupWorktreePrResultSchema,
  },
  checkoutPrWorktree: {
    exposure: 'local-electron-only' as const,
    routing: routeLocalOnly(),
    params: z.object({
      method: z.literal('checkoutPrWorktree'),
      input: HerdrCheckoutPrWorktreeInputSchema,
    }),
    result: HerdrCheckoutPrWorktreeResultSchema,
  },
} satisfies RoutedRpcMethodMap<HerdrRoutingPolicy>

export const HERDR_WORKTREE_MODELS = {
  HerdrListWorktreeBranchesInput: HerdrListWorktreeBranchesInputSchema,
  HerdrWorktreeEntry: HerdrWorktreeEntrySchema,
  HerdrWorktreeBranchKind: HerdrWorktreeBranchKindSchema,
  HerdrWorktreeBranch: HerdrWorktreeBranchSchema,
  HerdrListWorktreeBranchesResult: HerdrListWorktreeBranchesResultSchema,
  HerdrWorktreeLandedReason: HerdrWorktreeLandedReasonSchema,
  HerdrWorktreeLandedState: HerdrWorktreeLandedStateSchema,
  HerdrInspectWorktreeInput: HerdrInspectWorktreeInputSchema,
  HerdrWorktreeInspection: HerdrWorktreeInspectionSchema,
  HerdrRemoveWorktreeInput: HerdrRemoveWorktreeInputSchema,
  HerdrRemoveWorktreeResult: HerdrRemoveWorktreeResultSchema,
  HerdrWorktreePrState: HerdrWorktreePrStateSchema,
  HerdrWorktreeCiState: HerdrWorktreeCiStateSchema,
  HerdrWorktreePrInfo: HerdrWorktreePrInfoSchema,
  HerdrWorktreePrReason: HerdrWorktreePrReasonSchema,
  HerdrGetWorktreePrStatusInput: HerdrGetWorktreePrStatusInputSchema,
  HerdrWorktreePrStatus: HerdrWorktreePrStatusSchema,
  HerdrLookupWorktreePrInput: HerdrLookupWorktreePrInputSchema,
  HerdrLookupWorktreePrInfo: HerdrLookupWorktreePrInfoSchema,
  HerdrLookupWorktreePrReason: HerdrLookupWorktreePrReasonSchema,
  HerdrLookupWorktreePrResult: HerdrLookupWorktreePrResultSchema,
  HerdrCheckoutPrWorktreeInput: HerdrCheckoutPrWorktreeInputSchema,
  HerdrCheckoutPrWorktreeResult: HerdrCheckoutPrWorktreeResultSchema,
}
