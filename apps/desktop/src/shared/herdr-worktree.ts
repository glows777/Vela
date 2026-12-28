/**
 * Serializable types and bridge/request extensions for unified local + remote
 * Herdr Git worktree management, landed-commit verification, and throttled PR status.
 * Kept import-free so `shared/herdr-extras.ts` and `shared/herdr.ts` can
 * re-export cleanly with zero circular dependencies.
 */

export type HerdrWorktreeEntry = {
  path: string
  head: string | null
  branch: string | null
  bare: boolean
  detached: boolean
  locked: boolean
  lockReason?: string
  prunable: boolean
  pruneReason?: string
  isMain: boolean
}

type HerdrWorktreeBranchKind = 'local' | 'remote'

export type HerdrWorktreeBranch = {
  name: string
  kind: HerdrWorktreeBranchKind
  isCurrent: boolean
  isDefault: boolean
  commitSha: string | null
}

type HerdrListWorktreeBranchesInput = {
  machine?: string | null
  repoPath: string
}

export type HerdrListWorktreeBranchesResult = {
  repoRoot: string
  currentBranch: string | null
  defaultBranch: string | null
  branches: HerdrWorktreeBranch[]
  worktrees: HerdrWorktreeEntry[]
}

export type HerdrWorktreeLandedReason =
  | 'same_commit'
  | 'ancestor'
  | 'patch_equivalent'
  | 'dirty'
  | 'unmerged'
  | 'no_base'
  | 'unknown'

export type HerdrWorktreeLandedState = {
  landed: boolean
  reason: HerdrWorktreeLandedReason
  headSha: string | null
  baseRef: string | null
  baseSha: string | null
  cached: boolean
}

export type HerdrInspectWorktreeInput = {
  machine?: string | null
  worktreePath: string
}

export type HerdrWorktreeInspection = {
  machine: string | null
  isGitRepo: boolean
  isWorktree: boolean
  repoRoot: string | null
  worktreePath: string
  branchName: string | null
  detached: boolean
  defaultBranch: string | null
  headSha: string | null
  dirty: boolean
  dirtyCount: number
  stagedCount: number
  unstagedCount: number
  untrackedCount: number
  dirtyFiles: string[]
  unpushedCount: number
  aheadOfDefaultCount: number
  landed: boolean
  landedState: HerdrWorktreeLandedState
  safeToRemove: boolean
  warnings: string[]
}

export type HerdrRemoveWorktreeInput = {
  machine?: string | null
  worktreePath: string
  deleteBranch?: boolean
  force?: boolean
}

export type HerdrRemoveWorktreeResult = {
  removed: boolean
  worktreePath: string
  branchDeleted: boolean
  deletedBranch: string | null
  inspection: HerdrWorktreeInspection
}

export type HerdrWorktreePrState = 'OPEN' | 'MERGED' | 'CLOSED'

export type HerdrWorktreeCiState = 'passing' | 'failing' | 'pending' | 'none'

export type HerdrWorktreePrInfo = {
  number: number
  url: string
  title: string
  state: HerdrWorktreePrState
  isDraft: boolean
  ci: HerdrWorktreeCiState
  headRefName?: string
  baseRefName?: string
}

export type HerdrWorktreePrReason =
  | 'no_pr'
  | 'gh_unavailable'
  | 'unauthenticated'
  | 'rate_limited'
  | 'not_github'
  | 'detached'
  | 'error'

export type HerdrGetWorktreePrStatusInput = {
  machine?: string | null
  repoPath: string
  branch?: string
  refresh?: boolean
}

export type HerdrWorktreePrStatus = {
  available: boolean
  reason?: HerdrWorktreePrReason
  error?: string
  branch: string | null
  pr: HerdrWorktreePrInfo | null
  /** Lookup completion epoch timestamp in milliseconds (`Int64` in Swift). */
  checkedAtMs: number
  cached: boolean
}

export type HerdrLookupWorktreePrInput = {
  machine?: string | null
  repoPath: string
  prNumber: number
  /** Optional explicit repository target (`host/owner/repo`, `owner/repo`, or PR URL) to bind remote & lookup. */
  expectedRepo?: string
}

export type HerdrLookupWorktreePrInfo = {
  number: number
  url: string
  title: string
  state: HerdrWorktreePrState
  isDraft: boolean
  headRefName: string
  baseRefName: string
  authorLogin?: string
  isCrossRepository: boolean
}

export type HerdrLookupWorktreePrReason =
  | 'not_found'
  | 'repo_mismatch'
  | 'gh_unavailable'
  | 'unauthenticated'
  | 'rate_limited'
  | 'not_github'
  | 'error'

export type HerdrLookupWorktreePrResult = {
  available: boolean
  reason?: HerdrLookupWorktreePrReason
  error?: string
  /** Matched configured Git remote name (`origin`, `upstream`, etc.) bound to this PR. */
  remoteName?: string
  pr: HerdrLookupWorktreePrInfo | null
}

export type HerdrCheckoutPrWorktreeInput = {
  machine?: string | null
  repoPath: string
  prNumber: number
  /** Configured Git remote name to fetch `refs/pull/<N>/head` from (e.g. `origin` or `upstream`). */
  remoteName?: string
  /** Expected repository target (`host/owner/repo`, `owner/repo`, or PR URL) verified against configured remotes. */
  expectedRepo?: string
  headRefName?: string
  baseRefName?: string
  runSetupScript?: boolean
  idSuffix?: string
}

export type HerdrCheckoutPrWorktreeResult = {
  machine: string | null
  repoRoot: string
  worktreePath: string
  branchName: string
  prNumber: number
  commitSha: string
  setupRan: boolean
  setupScriptPath?: string
}

export interface HerdrWorktreeBridge {
  listWorktreeBranches?(
    input: HerdrListWorktreeBranchesInput,
  ): Promise<HerdrListWorktreeBranchesResult>
  inspectWorktree?(
    input: HerdrInspectWorktreeInput,
  ): Promise<HerdrWorktreeInspection>
  removeWorktree?(
    input: HerdrRemoveWorktreeInput,
  ): Promise<HerdrRemoveWorktreeResult>
  getWorktreePrStatus?(
    input: HerdrGetWorktreePrStatusInput,
  ): Promise<HerdrWorktreePrStatus>
  lookupWorktreePr?(
    input: HerdrLookupWorktreePrInput,
  ): Promise<HerdrLookupWorktreePrResult>
  checkoutPrWorktree?(
    input: HerdrCheckoutPrWorktreeInput,
  ): Promise<HerdrCheckoutPrWorktreeResult>
}
