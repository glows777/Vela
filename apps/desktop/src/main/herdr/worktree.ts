/**
 * Isolated Git worktree creation helper for Herdr launches.
 * Delegates to the unified stateless local + remote `GitWorktreeService`.
 */

import type { HerdrExecOptions, HerdrExecResult } from '../../shared/herdr.ts'
import {
  GitWorktreeService,
  type LocalGitCommandRunner,
} from './worktree-service.ts'

export type GitCommandRunner = LocalGitCommandRunner

export type CreatedHerdrWorktree = {
  repoRoot: string
  worktreePath: string
  branchName: string
}

/**
 * Creates a fresh isolated Git worktree and branch (local or remote) for a Herdr agent launch.
 * Throws a clear actionable error if `cwd` is not a Git repository or the base ref is invalid.
 */
export async function createHerdrLaunchWorktree(
  cwd: string,
  agentName: string,
  options?: {
    machine?: string | null
    baseRef?: string
    branchName?: string
    runSetupScript?: boolean
    home?: string
    env?: Record<string, string | undefined>
    runGit?: GitCommandRunner
    machineExec?: (opts: HerdrExecOptions) => Promise<HerdrExecResult>
    idSuffix?: string
  },
): Promise<CreatedHerdrWorktree> {
  const service = new GitWorktreeService({
    home: options?.home,
    env: options?.env,
    runGit: options?.runGit,
    machineExec: options?.machineExec,
    allowHcCliFallback: false,
  })
  try {
    const created = await service.createWorktree({
      machine: options?.machine ?? null,
      repoPath: cwd,
      baseRef: options?.baseRef,
      branchName: options?.branchName,
      agentHint: agentName,
      runSetupScript: options?.runSetupScript ?? true,
      idSuffix: options?.idSuffix,
    })
    return {
      repoRoot: created.repoRoot,
      worktreePath: created.worktreePath,
      branchName: created.branchName,
    }
  } finally {
    service.dispose()
  }
}
