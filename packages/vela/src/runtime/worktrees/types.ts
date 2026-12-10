import type { ExecutionLocation } from '../../shared/execution.ts'

export interface CreateWorktreeInput {
  projectId?: string
  location?: ExecutionLocation
  title?: string
  branch?: string
  baseRef?: string
}

export interface WorktreeRecord {
  notice?: string
  id: string
  projectId: string | null
  sessionId: string | null
  repoRoot: string
  /** Original pinned directory for standalone first-send attachment. */
  workspaceCwd?: string | null
  environment: string
  path: string
  branch: string
  currentBranch: string | null
  head: string | null
  branchUserChosen: boolean
  baseRef: string
  status: 'active' | 'archived' | 'removing'
  preserveBranchOnDelete: boolean
  linkedPrUrl: string | null
  createdAt: string
  updatedAt: string
  archivedAt: string | null
}

export interface SessionDiffOptions {
  scope: 'working' | 'branch'
  /** Select one file from the repository-relative inventory to load its unified patch. */
  path?: string
}

export interface GitDiffFile {
  path: string
  untracked: boolean
  additions: number | null
  deletions: number | null
  binary: boolean
}

export interface SessionDiff {
  files: GitDiffFile[]
  patch?: { path: string; text: string; binary: boolean; truncated: boolean }
}

export interface WorktreeStatus {
  changedPaths: string[]
  atRiskLocalFiles: string[]
  /** Compared to the locally available base ref. Destructive operations verify branch retention separately. */
  mergeState: 'merged' | 'unmerged' | 'unknown'
}
