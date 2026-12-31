/**
 * Shared IPC contract for the Desktop Workspace Inspector (Change, Commit, Files)
 * supporting Herdr terminals (local + remote).
 */

import type { InferModelMap } from './protocol/contract.ts'
import type {
  WorkspaceContractRequest,
  workspaceRpcContract,
} from './protocol/workspace-contract.ts'

export { WORKSPACE_INSPECTOR_REQUEST } from './protocol/methods.ts'

type M = InferModelMap<typeof workspaceRpcContract.models>

export type WorkspaceInspectorTarget = M['WorkspaceInspectorTarget']
export type WorkspaceFileStatusCode = M['WorkspaceFileStatusCode']
export type WorkspaceChangedFile = M['WorkspaceChangedFile']
export type WorkspaceGitStatus = M['WorkspaceGitStatus'] & {
  /** True when the returned `files` list was capped or Git status output hit the stdout cap. */
  truncated?: boolean
  /** Total dirty entries discovered before capping `files` (lower bound when Git status stdout truncated). */
  totalFiles?: number
  /** Repository-wide staged file count (or lower bound >= 1 when status stdout truncated with staged changes). */
  stagedCount?: number
}
export type WorkspaceDiffPatch = M['WorkspaceDiffPatch']
export type WorkspaceCommitSummary = M['WorkspaceCommitSummary']
export type WorkspaceCommitFile = M['WorkspaceCommitFile']
export type WorkspaceCommitDetail = M['WorkspaceCommitDetail']
export type WorkspaceCommitLog = M['WorkspaceCommitLog']
export type WorkspaceFileEntry = M['WorkspaceFileEntry']
export type WorkspaceDirListing = M['WorkspaceDirListing']
export type WorkspaceFileSearchResult = M['WorkspaceFileSearchResult']
export type WorkspaceFilePreview = M['WorkspaceFilePreview']
export type WorkspaceCommitResult = M['WorkspaceCommitResult']
export type WorkspacePushResult = M['WorkspacePushResult']
export type WorkspaceDiffOptions = M['WorkspaceDiffOptions']
export type WorkspaceBranchDiffOptions = M['WorkspaceBranchDiffOptions']
export type WorkspaceBranchDiffFile = M['WorkspaceBranchDiffFile']
export type WorkspaceBranchDiff = M['WorkspaceBranchDiff']

/** Single source of truth: derived via `z.infer` from `shared/protocol/workspace-contract.ts`. */
export type WorkspaceInspectorRequest = WorkspaceContractRequest

export interface WorkspaceInspectorBridge {
  gitStatus(target: WorkspaceInspectorTarget): Promise<WorkspaceGitStatus>
  gitDiff(
    target: WorkspaceInspectorTarget,
    options: WorkspaceDiffOptions,
  ): Promise<WorkspaceDiffPatch>
  gitBranchDiff?(
    target: WorkspaceInspectorTarget,
    options?: WorkspaceBranchDiffOptions,
  ): Promise<WorkspaceBranchDiff>
  stage(
    target: WorkspaceInspectorTarget,
    paths: string[] | 'all',
  ): Promise<WorkspaceGitStatus>
  unstage(
    target: WorkspaceInspectorTarget,
    paths: string[] | 'all',
  ): Promise<WorkspaceGitStatus>
  discard(
    target: WorkspaceInspectorTarget,
    path: string,
    untracked?: boolean,
  ): Promise<WorkspaceGitStatus>
  commit(
    target: WorkspaceInspectorTarget,
    message: string,
    options?: { stageAll?: boolean },
  ): Promise<WorkspaceCommitResult>
  push(target: WorkspaceInspectorTarget): Promise<WorkspacePushResult>
  gitLog(
    target: WorkspaceInspectorTarget,
    limit?: number,
  ): Promise<WorkspaceCommitLog>
  gitCommitDetail(
    target: WorkspaceInspectorTarget,
    sha: string,
  ): Promise<WorkspaceCommitDetail>
  gitCommitDiff(
    target: WorkspaceInspectorTarget,
    sha: string,
    path: string,
  ): Promise<WorkspaceDiffPatch>
  listDir(
    target: WorkspaceInspectorTarget,
    dir?: string,
  ): Promise<WorkspaceDirListing>
  searchFiles(
    target: WorkspaceInspectorTarget,
    query: string,
  ): Promise<WorkspaceFileSearchResult>
  readFile(
    target: WorkspaceInspectorTarget,
    path: string,
  ): Promise<WorkspaceFilePreview>
}
