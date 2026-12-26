/**
 * Shared IPC contract for the Desktop Workspace Inspector (Change, Commit, Files)
 * supporting both Herdr terminals (local + remote) and Vela Project sessions.
 */

export { WORKSPACE_INSPECTOR_REQUEST } from './protocol/methods.ts'

export type WorkspaceInspectorTarget =
  | { kind: 'herdr'; address: string }
  | { kind: 'session'; sessionId: string }

export type WorkspaceFileStatusCode = 'M' | 'A' | 'D' | 'R' | 'C' | 'U' | '?'

export type WorkspaceChangedFile = {
  /** Repo-relative POSIX path. */
  path: string
  /** Original path when renamed/copied. */
  origPath?: string
  status: WorkspaceFileStatusCode
  /** True when the entry belongs to the Git index (Staged Changes). */
  staged: boolean
  additions: number | null
  deletions: number | null
  binary: boolean
}

export type WorkspaceGitStatus = {
  isRepo: boolean
  branch: string
  upstream?: string
  ahead: number
  behind: number
  files: WorkspaceChangedFile[]
  totalAdditions: number
  totalDeletions: number
  error?: string
}

export type WorkspaceDiffPatch = {
  path: string
  text: string
  binary: boolean
  truncated: boolean
}

export type WorkspaceCommitSummary = {
  sha: string
  shortSha: string
  subject: string
  body?: string
  author: string
  relativeTime: string
  unpushed: boolean
}

export type WorkspaceCommitFile = {
  path: string
  status: WorkspaceFileStatusCode
  additions: number | null
  deletions: number | null
  binary: boolean
}

export type WorkspaceCommitDetail = {
  commit: WorkspaceCommitSummary
  files: WorkspaceCommitFile[]
}

export type WorkspaceCommitLog = {
  isRepo: boolean
  branch: string
  ahead: number
  behind: number
  commits: WorkspaceCommitSummary[]
}

export type WorkspaceFileEntry = {
  name: string
  /** Workspace-relative POSIX path. */
  path: string
  kind: 'dir' | 'file'
  size?: number
}

export type WorkspaceDirListing = {
  rootName: string
  dir: string
  entries: WorkspaceFileEntry[]
  truncated: boolean
}

export type WorkspaceFileSearchResult = {
  rootName: string
  entries: WorkspaceFileEntry[]
  truncated: boolean
}

export type WorkspaceFilePreview = {
  path: string
  content: string
  size: number
  binary: boolean
  truncated: boolean
  lineCount: number
}

export type WorkspaceCommitResult = {
  sha: string
  status: WorkspaceGitStatus
}

export type WorkspacePushResult = {
  summary: string
}

export type WorkspaceDiffOptions = {
  path: string
  origPath?: string
  staged: boolean
  untracked?: boolean
}

export type WorkspaceBranchDiffOptions = {
  baseRef?: string
  path?: string
}

export type WorkspaceBranchDiffFile = {
  path: string
  status: WorkspaceFileStatusCode
  additions: number | null
  deletions: number | null
  binary: boolean
}

export type WorkspaceBranchDiff = {
  baseRef: string
  files: WorkspaceBranchDiffFile[]
  patch?: WorkspaceDiffPatch
}

export type WorkspaceInspectorRequest =
  | { method: 'gitStatus'; target: WorkspaceInspectorTarget }
  | {
      method: 'gitDiff'
      target: WorkspaceInspectorTarget
      options: WorkspaceDiffOptions
    }
  | {
      method: 'gitBranchDiff'
      target: WorkspaceInspectorTarget
      options?: WorkspaceBranchDiffOptions
    }
  | {
      method: 'stage'
      target: WorkspaceInspectorTarget
      paths: string[] | 'all'
    }
  | {
      method: 'unstage'
      target: WorkspaceInspectorTarget
      paths: string[] | 'all'
    }
  | {
      method: 'discard'
      target: WorkspaceInspectorTarget
      path: string
      untracked?: boolean
    }
  | {
      method: 'commit'
      target: WorkspaceInspectorTarget
      message: string
      stageAll?: boolean
    }
  | { method: 'push'; target: WorkspaceInspectorTarget }
  | { method: 'gitLog'; target: WorkspaceInspectorTarget; limit?: number }
  | {
      method: 'gitCommitDetail'
      target: WorkspaceInspectorTarget
      sha: string
    }
  | {
      method: 'gitCommitDiff'
      target: WorkspaceInspectorTarget
      sha: string
      path: string
    }
  | { method: 'listDir'; target: WorkspaceInspectorTarget; dir?: string }
  | { method: 'searchFiles'; target: WorkspaceInspectorTarget; query: string }
  | { method: 'readFile'; target: WorkspaceInspectorTarget; path: string }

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
