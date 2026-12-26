/**
 * Pure request validation and dispatch for the Workspace Inspector.
 * Kept free of `electron` imports so headless bridges and unit tests can execute it directly.
 */

import { parseContractRequest } from '../../shared/protocol/contract.ts'
import {
  type WorkspaceContractRequest,
  workspaceRpcContract,
} from '../../shared/protocol/workspace-contract.ts'
import {
  listWorkspaceDir,
  readWorkspaceFile,
  searchWorkspaceFiles,
} from './files.ts'
import {
  commitWorkspaceChanges,
  discardWorkspacePath,
  pushWorkspaceBranch,
  readWorkspaceCommitDetail,
  readWorkspaceCommitDiff,
  readWorkspaceGitDiff,
  readWorkspaceGitLog,
  readWorkspaceGitStatus,
  stageWorkspacePaths,
  unstageWorkspacePaths,
} from './git.ts'
import { readWorkspaceBranchDiff } from './git-branch-diff.ts'
import {
  resolveWorkspaceTarget,
  type WorkspaceResolverDeps,
} from './resolve.ts'

/** Executes an already Zod-validated Workspace Inspector request. */
export async function dispatchValidatedWorkspaceInspectorRequest(
  req: WorkspaceContractRequest,
  deps: WorkspaceResolverDeps,
): Promise<unknown> {
  const resolved = await resolveWorkspaceTarget(req.target, deps)
  try {
    switch (req.method) {
      case 'gitStatus':
        return await readWorkspaceGitStatus(resolved)
      case 'gitDiff':
        return await readWorkspaceGitDiff(resolved, req.options)
      case 'gitBranchDiff':
        return await readWorkspaceBranchDiff(resolved, req.options)
      case 'stage':
        return await stageWorkspacePaths(resolved, req.paths)
      case 'unstage':
        return await unstageWorkspacePaths(resolved, req.paths)
      case 'discard':
        return await discardWorkspacePath(resolved, req.path, req.untracked)
      case 'commit':
        return await commitWorkspaceChanges(resolved, req.message, {
          ...(req.stageAll !== undefined ? { stageAll: req.stageAll } : {}),
        })
      case 'push':
        return await pushWorkspaceBranch(resolved)
      case 'gitLog':
        return await readWorkspaceGitLog(resolved, req.limit)
      case 'gitCommitDetail':
        return await readWorkspaceCommitDetail(resolved, req.sha)
      case 'gitCommitDiff':
        return await readWorkspaceCommitDiff(resolved, req.sha, req.path)
      case 'listDir':
        return await listWorkspaceDir(resolved, req.dir)
      case 'searchFiles':
        return await searchWorkspaceFiles(resolved, req.query)
      case 'readFile':
        return await readWorkspaceFile(resolved, req.path)
    }
  } finally {
    await resolved.cleanup()
  }
}

/** Validates and executes a single Workspace Inspector request. */
export async function dispatchWorkspaceInspectorRequest(
  request: unknown,
  deps: WorkspaceResolverDeps,
): Promise<unknown> {
  const req = parseContractRequest(workspaceRpcContract, request)
  return dispatchValidatedWorkspaceInspectorRequest(req, deps)
}
