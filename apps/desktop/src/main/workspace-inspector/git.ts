/**
 * Main-process Git operations for the Desktop Workspace Inspector.
 * Every command runs through `ExecutionEnv.exec` with strict `argv` arrays
 * (never shell interpolation), `--` path guards, and explicit path/SHA validation.
 */

import type {
  WorkspaceChangedFile,
  WorkspaceCommitDetail,
  WorkspaceCommitFile,
  WorkspaceCommitLog,
  WorkspaceCommitResult,
  WorkspaceCommitSummary,
  WorkspaceDiffOptions,
  WorkspaceDiffPatch,
  WorkspaceGitStatus,
  WorkspacePushResult,
} from '../../shared/workspace-inspector.ts'
import {
  execGit,
  GIT_DIFF_FLAGS,
  GIT_READ_PREFIX,
  hasGitHead,
  isBinaryDiffOutput,
  isNotGitRepoError,
  isUnbornRepoError,
  parseNameStatusZ,
  parseNumstatZ,
  parsePorcelainV2Status,
  resolveGitRoot,
  statLocalUntrackedFile,
  statRemoteUntrackedFile,
} from './git-helpers.ts'
import {
  type ResolvedWorkspace,
  validateGitSha,
  validateRelativePath,
} from './resolve.ts'

const MAX_PATCH_BYTES = 256 * 1024
const MAX_LOCAL_UNTRACKED_STAT_FILES = 50
const MAX_REMOTE_UNTRACKED_STAT_FILES = 25
const DEFAULT_LOG_LIMIT = 50
const MAX_LOG_LIMIT = 200
/** Upper bound on changed file rows returned per `readWorkspaceGitStatus` IPC/Bridge payload. */
const MAX_STATUS_FILES = 2_000

/** Reads structured Git working-tree and index status for a resolved workspace. */
export async function readWorkspaceGitStatus(
  resolved: ResolvedWorkspace,
  options?: { maxFiles?: number },
): Promise<WorkspaceGitStatus> {
  const repoRoot = await resolveGitRoot(resolved, true)
  if (!repoRoot) {
    return {
      isRepo: false,
      branch: '',
      ahead: 0,
      behind: 0,
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
    }
  }

  const [statusRes, stagedStatRes, unstagedStatRes] = await Promise.all([
    execGit(
      resolved,
      [
        ...GIT_READ_PREFIX,
        'status',
        '--porcelain=v2',
        '--branch',
        '--untracked-files=all',
        '-z',
      ],
      { cwd: repoRoot },
    ),
    execGit(
      resolved,
      [
        ...GIT_READ_PREFIX,
        'diff',
        ...GIT_DIFF_FLAGS,
        '--cached',
        '--numstat',
        '-z',
      ],
      { cwd: repoRoot },
    ),
    execGit(
      resolved,
      [...GIT_READ_PREFIX, 'diff', ...GIT_DIFF_FLAGS, '--numstat', '-z'],
      { cwd: repoRoot },
    ),
  ])

  if (statusRes.code !== 0) {
    if (isNotGitRepoError(statusRes.stderr)) {
      return {
        isRepo: false,
        branch: '',
        ahead: 0,
        behind: 0,
        files: [],
        totalAdditions: 0,
        totalDeletions: 0,
      }
    }
    throw new Error(
      `Git status failed: ${statusRes.stderr.trim() || `exit ${statusRes.code}`}`,
    )
  }

  const parsed = parsePorcelainV2Status(statusRes.stdout, {
    truncated: statusRes.truncated,
  })
  const stagedStats =
    stagedStatRes.code === 0
      ? parseNumstatZ(stagedStatRes.stdout, {
          truncated: stagedStatRes.truncated,
        })
      : new Map()
  const unstagedStats =
    unstagedStatRes.code === 0
      ? parseNumstatZ(unstagedStatRes.stdout, {
          truncated: unstagedStatRes.truncated,
        })
      : new Map()

  for (const file of parsed.files) {
    if (file.status === '?') continue
    const stat = file.staged
      ? stagedStats.get(file.path)
      : unstagedStats.get(file.path)
    if (stat) {
      file.additions = stat.additions
      file.deletions = stat.deletions
      file.binary = stat.binary
    }
  }

  parsed.files.sort((a, b) => {
    const cmp = a.path.localeCompare(b.path)
    return cmp !== 0 ? cmp : Number(b.staged) - Number(a.staged)
  })

  const maxFiles = Math.max(
    1,
    Math.trunc(options?.maxFiles ?? MAX_STATUS_FILES),
  )
  const totalFiles = parsed.files.length
  const parsedStagedFiles = parsed.files.filter((file) => file.staged)
  let stagedCount: number | undefined = parsedStagedFiles.length
  if (statusRes.truncated) {
    if (stagedStats.size > 0) {
      stagedCount = Math.max(stagedCount, stagedStats.size)
    } else if (stagedCount === 0) {
      // Status stdout hit the cap before reaching staged entries; probe the index read-only (0 stdout bytes).
      const cachedCheck = await execGit(
        resolved,
        [...GIT_READ_PREFIX, 'diff', '--cached', '--quiet'],
        { cwd: repoRoot },
      )
      if (cachedCheck.code === 1) {
        stagedCount = 1
      } else if (cachedCheck.code !== 0) {
        stagedCount = undefined
      }
    }
  }
  const wasTruncated = statusRes.truncated || totalFiles > maxFiles
  let files: WorkspaceChangedFile[]
  if (totalFiles > maxFiles) {
    // Keep staged entries ahead of unstaged overflow so users retain visibility of staged work.
    const stagedPrefix = parsedStagedFiles.slice(0, maxFiles)
    const remaining = maxFiles - stagedPrefix.length
    const unstagedPrefix =
      remaining > 0
        ? parsed.files.filter((file) => !file.staged).slice(0, remaining)
        : []
    files = [...stagedPrefix, ...unstagedPrefix]
  } else {
    files = parsed.files
  }

  const untrackedFiles = files.filter((file) => file.status === '?')
  const maxUntracked = resolved.isRemote
    ? MAX_REMOTE_UNTRACKED_STAT_FILES
    : MAX_LOCAL_UNTRACKED_STAT_FILES
  const toStat = untrackedFiles.slice(0, maxUntracked)
  const batchSize = resolved.isRemote ? 5 : 16
  for (let i = 0; i < toStat.length; i += batchSize) {
    await Promise.all(
      toStat.slice(i, i + batchSize).map(async (file) => {
        const stat = resolved.isRemote
          ? await statRemoteUntrackedFile(resolved, repoRoot, file.path)
          : await statLocalUntrackedFile(repoRoot, file.path)
        file.additions = stat.additions
        file.deletions = stat.deletions
        file.binary = stat.binary
      }),
    )
  }

  let totalAdditions = 0
  let totalDeletions = 0
  for (const file of parsed.files) {
    if (file.additions !== null) totalAdditions += file.additions
    if (file.deletions !== null) totalDeletions += file.deletions
  }

  return {
    isRepo: true,
    branch: parsed.branch,
    ...(parsed.upstream ? { upstream: parsed.upstream } : {}),
    ahead: parsed.ahead,
    behind: parsed.behind,
    files,
    totalAdditions,
    totalDeletions,
    ...(stagedCount !== undefined ? { stagedCount } : {}),
    ...(wasTruncated ? { truncated: true, totalFiles } : {}),
  }
}

/** Reads a bounded unified diff patch for a staged, unstaged, or untracked path. */
export async function readWorkspaceGitDiff(
  resolved: ResolvedWorkspace,
  options: WorkspaceDiffOptions,
): Promise<WorkspaceDiffPatch> {
  const relPath = validateRelativePath(options.path, 'diff path')
  const repoRoot = await resolveGitRoot(resolved)

  let args: string[]
  if (options.untracked) {
    const safeTarget = relPath === '-' ? './-' : relPath
    args = [
      ...GIT_READ_PREFIX,
      'diff',
      ...GIT_DIFF_FLAGS,
      '--no-index',
      '--',
      '/dev/null',
      safeTarget,
    ]
  } else if (options.staged) {
    const origPath = options.origPath
      ? validateRelativePath(options.origPath, 'origPath')
      : undefined
    const diffPaths =
      origPath && origPath !== relPath ? [origPath, relPath] : [relPath]
    args = [
      ...GIT_READ_PREFIX,
      'diff',
      ...GIT_DIFF_FLAGS,
      '-M',
      '--cached',
      '--',
      ...diffPaths,
    ]
  } else {
    args = [...GIT_READ_PREFIX, 'diff', ...GIT_DIFF_FLAGS, '--', relPath]
  }

  const res = await execGit(resolved, args, {
    cwd: repoRoot,
    maxStdoutBytes: MAX_PATCH_BYTES,
  })

  const okNoIndex =
    options.untracked === true &&
    res.code === 1 &&
    (res.stdout.length > 0 || res.hasNul) &&
    !res.stderr.trim()
  if (res.code !== 0 && !okNoIndex) {
    throw new Error(
      `Git diff failed for ${relPath}: ${res.stderr.trim() || `exit ${res.code}`}`,
    )
  }

  if (isBinaryDiffOutput(res.stdout, res.hasNul)) {
    return { path: relPath, text: '', binary: true, truncated: false }
  }
  return {
    path: relPath,
    text: res.stdout,
    binary: false,
    truncated: res.truncated,
  }
}

/** Stages all changes or explicit repo-relative paths and returns refreshed status. */
export async function stageWorkspacePaths(
  resolved: ResolvedWorkspace,
  paths: string[] | 'all',
): Promise<WorkspaceGitStatus> {
  const repoRoot = await resolveGitRoot(resolved)
  if (paths === 'all') {
    const res = await execGit(resolved, ['add', '-A'], { cwd: repoRoot })
    if (res.code !== 0) {
      throw new Error(
        `Git stage failed: ${res.stderr.trim() || `exit ${res.code}`}`,
      )
    }
    return readWorkspaceGitStatus(resolved)
  }

  const validated = paths.map((item, i) =>
    validateRelativePath(item, `paths[${i}]`),
  )
  if (validated.length > 0) {
    const res = await execGit(
      resolved,
      ['--literal-pathspecs', 'add', '--', ...validated],
      { cwd: repoRoot },
    )
    if (res.code !== 0) {
      throw new Error(
        `Git stage failed: ${res.stderr.trim() || `exit ${res.code}`}`,
      )
    }
  }
  return readWorkspaceGitStatus(resolved)
}

/** Unstages all changes or explicit paths (handling unborn HEAD cleanly) and returns refreshed status. */
export async function unstageWorkspacePaths(
  resolved: ResolvedWorkspace,
  paths: string[] | 'all',
): Promise<WorkspaceGitStatus> {
  const repoRoot = await resolveGitRoot(resolved)
  const hasHead = await hasGitHead(resolved, repoRoot)

  if (paths === 'all') {
    const args = hasHead
      ? ['reset', 'HEAD']
      : ['rm', '-r', '-f', '--cached', '--ignore-unmatch', '--', '.']
    const res = await execGit(resolved, args, { cwd: repoRoot })
    if (res.code !== 0) {
      throw new Error(
        `Git unstage failed: ${res.stderr.trim() || `exit ${res.code}`}`,
      )
    }
    return readWorkspaceGitStatus(resolved)
  }

  const validated = paths.map((item, i) =>
    validateRelativePath(item, `paths[${i}]`),
  )
  if (validated.length > 0) {
    const args = hasHead
      ? ['--literal-pathspecs', 'reset', 'HEAD', '--', ...validated]
      : [
          '--literal-pathspecs',
          'rm',
          '-f',
          '--cached',
          '--ignore-unmatch',
          '--',
          ...validated,
        ]
    const res = await execGit(resolved, args, { cwd: repoRoot })
    if (res.code !== 0) {
      throw new Error(
        `Git unstage failed: ${res.stderr.trim() || `exit ${res.code}`}`,
      )
    }
  }
  return readWorkspaceGitStatus(resolved)
}

/** Discards unstaged edits for a tracked file or removes an untracked file. */
export async function discardWorkspacePath(
  resolved: ResolvedWorkspace,
  relPath: string,
  untracked = false,
): Promise<WorkspaceGitStatus> {
  const validated = validateRelativePath(relPath, 'discard path')
  const repoRoot = await resolveGitRoot(resolved)
  const args = untracked
    ? ['--literal-pathspecs', 'clean', '-f', '--', validated]
    : ['--literal-pathspecs', 'checkout', '--', validated]
  const res = await execGit(resolved, args, { cwd: repoRoot })
  if (res.code !== 0) {
    throw new Error(
      `Git discard failed for ${validated}: ${res.stderr.trim() || `exit ${res.code}`}`,
    )
  }
  return readWorkspaceGitStatus(resolved)
}

/** Commits staged changes (optionally staging all first) and returns the new SHA and refreshed status. */
export async function commitWorkspaceChanges(
  resolved: ResolvedWorkspace,
  message: string,
  options?: { stageAll?: boolean },
): Promise<WorkspaceCommitResult> {
  const trimmed = message.trim()
  if (!trimmed) {
    throw new Error('Commit message cannot be empty')
  }
  const repoRoot = await resolveGitRoot(resolved)
  if (options?.stageAll) {
    const stageRes = await execGit(resolved, ['add', '-A'], { cwd: repoRoot })
    if (stageRes.code !== 0) {
      throw new Error(
        `Git stage failed before commit: ${stageRes.stderr.trim() || `exit ${stageRes.code}`}`,
      )
    }
  }
  const commitRes = await execGit(resolved, ['commit', '-m', trimmed], {
    cwd: repoRoot,
  })
  if (commitRes.code !== 0) {
    const detail =
      commitRes.stderr.trim() ||
      commitRes.stdout.trim() ||
      `exit ${commitRes.code}`
    throw new Error(`Git commit failed: ${detail}`)
  }
  const shaRes = await execGit(
    resolved,
    ['--no-optional-locks', 'rev-parse', 'HEAD'],
    { cwd: repoRoot },
  )
  if (shaRes.code !== 0) {
    throw new Error(
      `Failed to read committed SHA: ${shaRes.stderr.trim() || `exit ${shaRes.code}`}`,
    )
  }
  const status = await readWorkspaceGitStatus(resolved)
  return { sha: shaRes.stdout.trim(), status }
}

/** Pushes the current branch to its configured remote with a 30s timeout. */
export async function pushWorkspaceBranch(
  resolved: ResolvedWorkspace,
): Promise<WorkspacePushResult> {
  const repoRoot = await resolveGitRoot(resolved)
  const res = await execGit(resolved, ['push'], {
    cwd: repoRoot,
    timeout: 30,
    env: { GIT_TERMINAL_PROMPT: '0' },
  })
  if (res.code !== 0) {
    const detail = res.stderr.trim() || res.stdout.trim() || `exit ${res.code}`
    throw new Error(`Git push failed: ${detail}`)
  }
  const summary =
    res.stdout.trim() || res.stderr.trim() || 'Pushed branch successfully'
  return { summary }
}

async function readUnpushedShas(
  resolved: ResolvedWorkspace,
  repoRoot: string,
): Promise<Set<string>> {
  const res = await execGit(
    resolved,
    ['--no-optional-locks', 'rev-list', '@{u}..HEAD'],
    { cwd: repoRoot },
  )
  if (res.code !== 0) return new Set()
  return new Set(
    res.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean),
  )
}

async function readBranchHeader(
  resolved: ResolvedWorkspace,
  repoRoot: string,
): Promise<{ branch: string; ahead: number; behind: number }> {
  const [symRes, abRes] = await Promise.all([
    execGit(
      resolved,
      ['--no-optional-locks', 'symbolic-ref', '--short', 'HEAD'],
      { cwd: repoRoot },
    ),
    execGit(
      resolved,
      [
        '--no-optional-locks',
        'rev-list',
        '--left-right',
        '--count',
        '@{u}...HEAD',
      ],
      { cwd: repoRoot },
    ),
  ])
  let branch = symRes.code === 0 ? symRes.stdout.trim() : ''
  if (!branch) {
    const shortRes = await execGit(
      resolved,
      ['--no-optional-locks', 'rev-parse', '--short', 'HEAD'],
      { cwd: repoRoot },
    )
    branch = shortRes.code === 0 ? shortRes.stdout.trim() : 'HEAD'
  }
  let ahead = 0
  let behind = 0
  if (abRes.code === 0) {
    const parts = abRes.stdout.trim().split(/\s+/)
    const parsedBehind = Number.parseInt(parts[0] ?? '0', 10)
    const parsedAhead = Number.parseInt(parts[1] ?? '0', 10)
    if (Number.isFinite(parsedBehind)) behind = parsedBehind
    if (Number.isFinite(parsedAhead)) ahead = parsedAhead
  }
  return { branch, ahead, behind }
}

/** Reads recent commit history and marks unpushed commits relative to upstream. */
export async function readWorkspaceGitLog(
  resolved: ResolvedWorkspace,
  limit = DEFAULT_LOG_LIMIT,
): Promise<WorkspaceCommitLog> {
  const safeLimit = Math.max(
    1,
    Math.min(MAX_LOG_LIMIT, Math.trunc(limit || DEFAULT_LOG_LIMIT)),
  )
  const repoRoot = await resolveGitRoot(resolved, true)
  if (!repoRoot) {
    return { isRepo: false, branch: '', ahead: 0, behind: 0, commits: [] }
  }

  const [header, unpushed, logRes] = await Promise.all([
    readBranchHeader(resolved, repoRoot),
    readUnpushedShas(resolved, repoRoot),
    execGit(
      resolved,
      [
        '--no-optional-locks',
        'log',
        '-n',
        String(safeLimit),
        '--format=%H%x1f%h%x1f%s%x1f%an%x1f%ar%x1e',
      ],
      { cwd: repoRoot },
    ),
  ])

  if (logRes.code !== 0) {
    if (isUnbornRepoError(logRes.stderr)) {
      return {
        isRepo: true,
        branch: header.branch,
        ahead: 0,
        behind: 0,
        commits: [],
      }
    }
    throw new Error(
      `Git log failed: ${logRes.stderr.trim() || `exit ${logRes.code}`}`,
    )
  }

  const commits: WorkspaceCommitSummary[] = []
  for (const rawRecord of logRes.stdout.split('\x1e')) {
    const record = rawRecord.replace(/^\r?\n+/, '')
    if (!record) continue
    const [sha, shortSha, subject, author, relativeTime] = record.split('\x1f')
    if (!sha || !shortSha) continue
    commits.push({
      sha,
      shortSha,
      subject: subject ?? '',
      author: author ?? '',
      relativeTime: (relativeTime ?? '').trim(),
      unpushed: unpushed.has(sha),
    })
  }

  return {
    isRepo: true,
    branch: header.branch,
    ahead: header.ahead,
    behind: header.behind,
    commits,
  }
}

/** Reads commit metadata and changed-file statistics for a validated SHA. */
export async function readWorkspaceCommitDetail(
  resolved: ResolvedWorkspace,
  sha: string,
): Promise<WorkspaceCommitDetail> {
  const validSha = validateGitSha(sha)
  const repoRoot = await resolveGitRoot(resolved)

  const [metaRes, nameStatusRes, numstatRes, unpushed] = await Promise.all([
    execGit(
      resolved,
      [
        '--no-optional-locks',
        'show',
        '-s',
        '--format=%H%x1f%h%x1f%s%x1f%b%x1f%an%x1f%ar',
        validSha,
      ],
      { cwd: repoRoot },
    ),
    execGit(
      resolved,
      [
        ...GIT_READ_PREFIX,
        'show',
        '--format=',
        '-m',
        '--first-parent',
        '--name-status',
        '-z',
        '-M',
        validSha,
      ],
      { cwd: repoRoot },
    ),
    execGit(
      resolved,
      [
        ...GIT_READ_PREFIX,
        'show',
        '--format=',
        '-m',
        '--first-parent',
        '--numstat',
        '-z',
        '-M',
        validSha,
      ],
      { cwd: repoRoot },
    ),
    readUnpushedShas(resolved, repoRoot),
  ])

  if (metaRes.code !== 0) {
    throw new Error(
      `Git commit lookup failed for ${validSha}: ${metaRes.stderr.trim() || `exit ${metaRes.code}`}`,
    )
  }
  const [fullSha, shortSha, subject, rawBody, author, relativeTime] =
    metaRes.stdout.split('\x1f')
  if (!fullSha || !shortSha) {
    throw new Error(`Malformed commit metadata for ${validSha}`)
  }
  const body = rawBody?.trim()
  const stats =
    numstatRes.code === 0 ? parseNumstatZ(numstatRes.stdout) : new Map()
  const files: WorkspaceCommitFile[] = parseNameStatusZ(
    nameStatusRes.code === 0 ? nameStatusRes.stdout : '',
  ).map((entry) => {
    const stat = stats.get(entry.path)
    return {
      path: entry.path,
      status: entry.status,
      additions: stat ? stat.additions : null,
      deletions: stat ? stat.deletions : null,
      binary: stat ? stat.binary : false,
    }
  })

  return {
    commit: {
      sha: fullSha,
      shortSha,
      subject: subject ?? '',
      ...(body ? { body } : {}),
      author: author ?? '',
      relativeTime: (relativeTime ?? '').trim(),
      unpushed: unpushed.has(fullSha),
    },
    files,
  }
}

/** Reads a bounded patch for a single file within a validated commit. */
export async function readWorkspaceCommitDiff(
  resolved: ResolvedWorkspace,
  sha: string,
  relPath: string,
): Promise<WorkspaceDiffPatch> {
  const validSha = validateGitSha(sha)
  const validPath = validateRelativePath(relPath, 'commit diff path')
  const repoRoot = await resolveGitRoot(resolved)

  const res = await execGit(
    resolved,
    [
      ...GIT_READ_PREFIX,
      'show',
      '--format=',
      ...GIT_DIFF_FLAGS,
      '--first-parent',
      validSha,
      '--',
      validPath,
    ],
    { cwd: repoRoot, maxStdoutBytes: MAX_PATCH_BYTES },
  )

  if (res.code !== 0) {
    throw new Error(
      `Git commit diff failed for ${validSha}:${validPath}: ${res.stderr.trim() || `exit ${res.code}`}`,
    )
  }

  if (isBinaryDiffOutput(res.stdout, res.hasNul)) {
    return { path: validPath, text: '', binary: true, truncated: false }
  }
  return {
    path: validPath,
    text: res.stdout,
    binary: false,
    truncated: res.truncated,
  }
}
