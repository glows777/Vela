/**
 * Main-process branch-vs-base diff for local and remote workspaces (including
 * Herdr Git worktrees). Uses argv-only Git commands with strict ref/path guards.
 */

import type {
  WorkspaceBranchDiff,
  WorkspaceBranchDiffFile,
  WorkspaceBranchDiffOptions,
} from '../../shared/workspace-inspector.ts'
import {
  execGit,
  GIT_DIFF_FLAGS,
  GIT_READ_PREFIX,
  isBinaryDiffOutput,
  isUnbornRepoError,
  parseNameStatusZ,
  parseNumstatZ,
  resolveGitRoot,
  statLocalUntrackedFile,
  statRemoteUntrackedFile,
} from './git-helpers.ts'
import { type ResolvedWorkspace, validateRelativePath } from './resolve.ts'

const MAX_PATCH_BYTES = 256 * 1024
const MAX_LOCAL_UNTRACKED_STAT_FILES = 50
const MAX_REMOTE_UNTRACKED_STAT_FILES = 25
const DEFAULT_BASE_CANDIDATES = [
  'origin/main',
  'origin/master',
  'main',
  'master',
] as const

async function resolveCommitSha(
  resolved: ResolvedWorkspace,
  repoRoot: string,
  ref: string,
): Promise<string | null> {
  const res = await execGit(
    resolved,
    [
      ...GIT_READ_PREFIX,
      'rev-parse',
      '--verify',
      '--end-of-options',
      `${ref}^{commit}`,
    ],
    { cwd: repoRoot },
  )
  if (res.code !== 0) return null
  return res.stdout.trim() || null
}

async function resolveBranchBaseRef(
  resolved: ResolvedWorkspace,
  repoRoot: string,
  requestedBaseRef?: string,
): Promise<{ baseRef: string; tipSha: string } | null> {
  const trimmed = requestedBaseRef?.trim()
  if (trimmed) {
    const tipSha = await resolveCommitSha(resolved, repoRoot, trimmed)
    if (!tipSha) {
      throw new Error(`Base ref "${trimmed}" could not be resolved`)
    }
    return { baseRef: trimmed, tipSha }
  }

  const originHead = await execGit(
    resolved,
    [
      ...GIT_READ_PREFIX,
      'symbolic-ref',
      '--quiet',
      '--short',
      'refs/remotes/origin/HEAD',
    ],
    { cwd: repoRoot },
  )
  if (originHead.code === 0 && originHead.stdout.trim()) {
    const ref = originHead.stdout.trim()
    const tipSha = await resolveCommitSha(resolved, repoRoot, ref)
    if (tipSha) return { baseRef: ref, tipSha }
  }

  for (const candidate of DEFAULT_BASE_CANDIDATES) {
    const tipSha = await resolveCommitSha(resolved, repoRoot, candidate)
    if (tipSha) return { baseRef: candidate, tipSha }
  }
  return null
}

/**
 * Reads branch-level changed files or a single file's unified diff against the
 * merge-base with the worktree/repository base branch (including uncommitted edits).
 */
export async function readWorkspaceBranchDiff(
  resolved: ResolvedWorkspace,
  options?: WorkspaceBranchDiffOptions,
): Promise<WorkspaceBranchDiff> {
  const repoRoot = await resolveGitRoot(resolved)
  const resolvedBase = await resolveBranchBaseRef(
    resolved,
    repoRoot,
    options?.baseRef,
  )
  if (!resolvedBase) {
    return { baseRef: options?.baseRef?.trim() || 'HEAD', files: [] }
  }

  const mergeBaseRes = await execGit(
    resolved,
    [...GIT_READ_PREFIX, 'merge-base', resolvedBase.tipSha, 'HEAD'],
    { cwd: repoRoot },
  )
  if (mergeBaseRes.code !== 0) {
    if (
      isUnbornRepoError(mergeBaseRes.stderr) ||
      (mergeBaseRes.code === 1 && !mergeBaseRes.stderr.trim())
    ) {
      return { baseRef: resolvedBase.baseRef, files: [] }
    }
    throw new Error(
      `Git merge-base failed against ${resolvedBase.baseRef}: ${mergeBaseRes.stderr.trim() || `exit ${mergeBaseRes.code}`}`,
    )
  }
  const mergeBase = mergeBaseRes.stdout.trim()
  if (!mergeBase) {
    return { baseRef: resolvedBase.baseRef, files: [] }
  }

  if (options?.path) {
    const relPath = validateRelativePath(options.path, 'branch diff path')
    const untrackedCheck = await execGit(
      resolved,
      [
        ...GIT_READ_PREFIX,
        'ls-files',
        '--others',
        '--exclude-standard',
        '-z',
        '--',
        relPath,
      ],
      { cwd: repoRoot },
    )
    const isUntracked =
      untrackedCheck.code === 0 &&
      untrackedCheck.stdout.split('\0').some((entry) => entry === relPath)

    const diffArgs = isUntracked
      ? [
          ...GIT_READ_PREFIX,
          'diff',
          ...GIT_DIFF_FLAGS,
          '--no-index',
          '--',
          '/dev/null',
          relPath === '-' ? './-' : relPath,
        ]
      : [
          ...GIT_READ_PREFIX,
          'diff',
          ...GIT_DIFF_FLAGS,
          '-M',
          mergeBase,
          '--',
          relPath,
        ]
    const patchRes = await execGit(resolved, diffArgs, {
      cwd: repoRoot,
      maxStdoutBytes: MAX_PATCH_BYTES,
    })
    const okNoIndex =
      isUntracked &&
      patchRes.code === 1 &&
      (patchRes.stdout.length > 0 || patchRes.hasNul) &&
      !patchRes.stderr.trim()
    if (patchRes.code !== 0 && !okNoIndex) {
      throw new Error(
        `Git branch diff failed for ${relPath}: ${patchRes.stderr.trim() || `exit ${patchRes.code}`}`,
      )
    }
    const binary = isBinaryDiffOutput(patchRes.stdout, patchRes.hasNul)
    return {
      baseRef: resolvedBase.baseRef,
      files: [],
      patch: {
        path: relPath,
        text: binary ? '' : patchRes.stdout,
        binary,
        truncated: binary ? false : patchRes.truncated,
      },
    }
  }

  const [nameStatusRes, numstatRes, untrackedRes] = await Promise.all([
    execGit(
      resolved,
      [
        ...GIT_READ_PREFIX,
        'diff',
        ...GIT_DIFF_FLAGS,
        '--name-status',
        '-z',
        '-M',
        mergeBase,
      ],
      { cwd: repoRoot },
    ),
    execGit(
      resolved,
      [
        ...GIT_READ_PREFIX,
        'diff',
        ...GIT_DIFF_FLAGS,
        '--numstat',
        '-z',
        '-M',
        mergeBase,
      ],
      { cwd: repoRoot },
    ),
    execGit(
      resolved,
      [...GIT_READ_PREFIX, 'ls-files', '--others', '--exclude-standard', '-z'],
      { cwd: repoRoot },
    ),
  ])

  if (nameStatusRes.code !== 0) {
    throw new Error(
      `Git branch diff failed: ${nameStatusRes.stderr.trim() || `exit ${nameStatusRes.code}`}`,
    )
  }

  const numstats =
    numstatRes.code === 0 ? parseNumstatZ(numstatRes.stdout) : new Map()
  const byPath = new Map<string, WorkspaceBranchDiffFile>()
  for (const entry of parseNameStatusZ(nameStatusRes.stdout)) {
    const stat = numstats.get(entry.path)
    byPath.set(entry.path, {
      path: entry.path,
      status: entry.status,
      additions: stat ? stat.additions : null,
      deletions: stat ? stat.deletions : null,
      binary: stat ? stat.binary : false,
    })
  }

  const untrackedPaths =
    untrackedRes.code === 0
      ? untrackedRes.stdout
          .split('\0')
          .filter(
            (rel) => Boolean(rel) && !rel.endsWith('/') && !byPath.has(rel),
          )
      : []

  for (const rel of untrackedPaths) {
    byPath.set(rel, {
      path: rel,
      status: '?',
      additions: null,
      deletions: null,
      binary: false,
    })
  }

  const maxUntracked = resolved.isRemote
    ? MAX_REMOTE_UNTRACKED_STAT_FILES
    : MAX_LOCAL_UNTRACKED_STAT_FILES
  const toStat = untrackedPaths.slice(0, maxUntracked)
  const batchSize = resolved.isRemote ? 5 : 16
  for (let i = 0; i < toStat.length; i += batchSize) {
    await Promise.all(
      toStat.slice(i, i + batchSize).map(async (rel) => {
        const stat = resolved.isRemote
          ? await statRemoteUntrackedFile(resolved, repoRoot, rel)
          : await statLocalUntrackedFile(repoRoot, rel)
        const existing = byPath.get(rel)
        if (existing) {
          existing.additions = stat.additions
          existing.deletions = stat.deletions
          existing.binary = stat.binary
        }
      }),
    )
  }

  const files = [...byPath.values()].sort((a, b) =>
    a.path.localeCompare(b.path),
  )
  return { baseRef: resolvedBase.baseRef, files }
}
