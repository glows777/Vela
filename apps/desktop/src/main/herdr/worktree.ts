/**
 * Isolated Git worktree creation for local Herdr launches (`Tab` worktree toggle in
 * Fast Keyboard `Cmd+N` Launcher). Uses `execFile('git', ...)` with argv arrays only
 * and places worktrees under `~/.vela/herdr-worktrees/` so the source repo stays clean.
 */

import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const GIT_TIMEOUT_MS = 10_000

export type GitCommandRunner = (
  args: readonly string[],
  cwd: string,
) => Promise<{ stdout: string; stderr: string }>

const defaultGitRunner: GitCommandRunner = async (args, cwd) => {
  const { stdout, stderr } = await execFileAsync('git', [...args], {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
  })
  return { stdout, stderr }
}

function sanitizeSlug(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  return cleaned || fallback
}

export type CreatedHerdrWorktree = {
  repoRoot: string
  worktreePath: string
  branchName: string
}

/**
 * Creates a fresh isolated Git worktree and branch from `HEAD` for a local Herdr agent launch.
 * Throws a clear actionable error if `cwd` is not a Git repository or `HEAD` is unborn.
 */
export async function createHerdrLaunchWorktree(
  cwd: string,
  agentName: string,
  options?: {
    home?: string
    runGit?: GitCommandRunner
    idSuffix?: string
  },
): Promise<CreatedHerdrWorktree> {
  const trimmedCwd = cwd.trim()
  if (!trimmedCwd) {
    throw new Error('Cannot create a Git worktree without a workspace folder')
  }
  const runGit = options?.runGit ?? defaultGitRunner

  let repoRoot: string
  try {
    const top = await runGit(['rev-parse', '--show-toplevel'], trimmedCwd)
    repoRoot = top.stdout.trim()
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`Selected folder is not a Git repository (${detail})`, {
      cause: error,
    })
  }
  if (!repoRoot) {
    throw new Error('Selected folder is not a Git repository')
  }

  try {
    await runGit(['rev-parse', '--verify', 'HEAD'], repoRoot)
  } catch (error) {
    throw new Error(
      'Cannot create a Git worktree before the repository has an initial commit',
      { cause: error },
    )
  }

  const repoSlug = sanitizeSlug(path.basename(repoRoot), 'repo')
  const agentSlug = sanitizeSlug(agentName, 'agent')
  const suffix =
    options?.idSuffix?.trim() ||
    `${Date.now().toString(36).slice(-4)}-${randomBytes(2).toString('hex')}`
  const branchName = `herdr/${agentSlug}-${suffix}`
  const worktreesRoot = path.join(
    options?.home ?? homedir(),
    '.vela',
    'herdr-worktrees',
  )
  await mkdir(worktreesRoot, { recursive: true })
  const worktreePath = path.join(
    worktreesRoot,
    `${repoSlug}-${agentSlug}-${suffix}`,
  )

  try {
    await runGit(
      ['worktree', 'add', '-b', branchName, worktreePath, 'HEAD'],
      repoRoot,
    )
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`Failed to create Git worktree: ${detail}`, {
      cause: error,
    })
  }

  return { repoRoot, worktreePath, branchName }
}
