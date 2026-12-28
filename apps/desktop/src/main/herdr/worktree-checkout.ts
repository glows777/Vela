/**
 * Isolated Git worktree creation, GitHub PR metadata lookup (`gh pr view`),
 * and safe fork-compatible PR worktree checkout (`git fetch origin
 * refs/pull/<N>/head:refs/heads/<local-branch>`) shared across local and remote
 * SSH hosts. Strictly Electron-free and argv-only (zero shell interpolation).
 */

import { randomBytes } from 'node:crypto'
import path from 'node:path'
import type {
  HerdrCheckoutPrWorktreeInput,
  HerdrCheckoutPrWorktreeResult,
  HerdrLookupWorktreePrInfo,
  HerdrLookupWorktreePrInput,
  HerdrLookupWorktreePrReason,
  HerdrLookupWorktreePrResult,
} from '../../shared/herdr-worktree.ts'
import {
  type ParsedConfiguredGitRemote,
  parseExpectedPrRepo,
  parseGitConfigRemotes,
  prRefMatchesResolvedUrl,
  remoteMatchesExpectedPrRepo,
  selectRemoteForExpectedPrRepo,
} from '../../shared/pr-ref.ts'
import {
  assertValidGitRef,
  assertValidMachineName,
  execWorktreeCommand,
  HEX_SHA_RE,
  normalizeResolvedPath,
  parseWorktreeListPorcelain,
  resolveWorktreesRootDir,
  runWorktreeSetupScript,
  sanitizeWorktreeSlug,
  type WorktreeExecContext,
  type WorktreeSetupResult,
} from './worktree-exec.ts'
import type { WorktreeGitExecResult } from './worktree-landed.ts'
import {
  classifyGhFailure,
  execErrorToCommandResult,
  markPrWorktreeUntrusted,
  normalizePrState,
  type WorktreeCommandExecResult,
} from './worktree-pr.ts'

const PR_VIEW_JSON_FIELDS =
  'number,url,title,state,isDraft,headRefName,baseRefName,author,isCrossRepository'
const PR_FETCH_MIN_TIMEOUT_MS = 45_000
const PR_LOOKUP_TIMEOUT_MS = 15_000
const SAFE_ID_SUFFIX_RE = /^[A-Za-z0-9._-]{1,32}$/
const SAFE_REMOTE_NAME_RE = /^[A-Za-z0-9._/-]{1,128}$/

export type CreateWorktreeInput = {
  machine?: string | null
  repoPath: string
  branchName?: string
  baseRef?: string
  agentHint?: string
  runSetupScript?: boolean
  idSuffix?: string
}

export type CreatedWorktreeResult = {
  machine: string | null
  repoRoot: string
  worktreePath: string
  branchName: string
  baseRef: string
  setup: WorktreeSetupResult
}

export type WorktreeCheckoutDeps = {
  execCtx: WorktreeExecContext
  resolveRepoTopLevel: (
    machine: string | null,
    repoPath: string,
  ) => Promise<string>
  runGit: (
    machine: string | null,
    cwd: string,
    args: readonly string[],
    options?: { timeoutMs?: number },
  ) => Promise<WorktreeGitExecResult>
  runGitStrict: (
    machine: string | null,
    cwd: string,
    args: readonly string[],
    errorPrefix: string,
    options?: { timeoutMs?: number },
  ) => Promise<WorktreeGitExecResult>
}

/**
 * Sanitizes an arbitrary branch/ref segment strictly for Git ref safety:
 * strips all characters outside `[a-z0-9_-]` (eliminating `.`, `..`, `.lock`,
 * slashes, and ref metacharacters), collapses dashes, clamps to `maxLen`, and
 * trims leading/trailing dashes after truncation.
 */
export function sanitizeGitRefSlug(
  raw: string,
  fallback: string,
  maxLen = 32,
): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
    .replace(/-+$/g, '')
  return cleaned || fallback
}

function makeUniqueSuffix(raw?: string): string {
  const trimmed = raw?.trim()
  if (trimmed) {
    if (
      !SAFE_ID_SUFFIX_RE.test(trimmed) ||
      trimmed.includes('..') ||
      trimmed.startsWith('.') ||
      trimmed.endsWith('.') ||
      trimmed.toLowerCase().endsWith('.lock')
    ) {
      throw new TypeError(`Invalid worktree idSuffix: ${raw}`)
    }
    return trimmed
  }
  return `${Date.now().toString(36).slice(-4)}-${randomBytes(2).toString('hex')}`
}

function assertValidRemoteName(raw: string): string {
  const trimmed = raw.trim()
  if (
    !trimmed ||
    trimmed.startsWith('-') ||
    trimmed.includes('..') ||
    !SAFE_REMOTE_NAME_RE.test(trimmed)
  ) {
    throw new TypeError(`Invalid Git remote name: ${raw}`)
  }
  return trimmed
}

/**
 * Resolves the primary non-bare repository checkout root from `git worktree list --porcelain`
 * so linked worktrees do not produce nested directory names or supply untrusted setup scripts.
 */
async function resolvePrimaryCheckoutRoot(
  deps: Pick<WorktreeCheckoutDeps, 'resolveRepoTopLevel' | 'runGit'>,
  machine: string | null,
  repoPath: string,
): Promise<string> {
  const topLevel = await deps.resolveRepoTopLevel(machine, repoPath)
  const listRes = await deps.runGit(machine, topLevel, [
    'worktree',
    'list',
    '--porcelain',
  ])
  if (listRes.timedOut || listRes.code !== 0 || !listRes.stdout.trim()) {
    return topLevel
  }
  const entries = parseWorktreeListPorcelain(listRes.stdout)
  const primary = entries.find((entry) => !entry.bare && entry.path.trim())
  return primary?.path.trim() || topLevel
}

async function listConfiguredRemotes(
  deps: Pick<WorktreeCheckoutDeps, 'runGit'>,
  machine: string | null,
  repoRoot: string,
): Promise<ParsedConfiguredGitRemote[]> {
  const res = await deps.runGit(machine, repoRoot, [
    'config',
    '--get-regexp',
    '^remote\\..*\\.url$',
  ])
  if (res.timedOut) {
    throw new Error(`Timed out reading Git remotes in ${repoRoot}`)
  }
  if (res.code !== 0 || !res.stdout.trim()) return []
  return parseGitConfigRemotes(res.stdout)
}

function assertValidPrNumber(prNumber: number): number {
  if (
    typeof prNumber !== 'number' ||
    !Number.isInteger(prNumber) ||
    prNumber < 1 ||
    prNumber > 999_999_999
  ) {
    throw new RangeError('prNumber must be an integer in [1, 999999999]')
  }
  return prNumber
}

async function rollbackWorktreeAndBranch(
  deps: Pick<WorktreeCheckoutDeps, 'runGit'>,
  machine: string | null,
  repoRoot: string,
  worktreePath: string | null,
  branchName: string,
): Promise<void> {
  if (worktreePath) {
    await deps
      .runGit(machine, repoRoot, [
        'worktree',
        'remove',
        '--force',
        worktreePath,
      ])
      .catch(() => undefined)
  }
  await deps
    .runGit(machine, repoRoot, ['branch', '-D', '--', branchName])
    .catch(() => undefined)
}

async function runSetupOrRollback(
  deps: Pick<WorktreeCheckoutDeps, 'execCtx' | 'runGit'>,
  input: {
    runSetupScript?: boolean
    trustedRepoRootOnly?: boolean
    machine: string | null
    repoRoot: string
    worktreePath: string
    branchName: string
    baseRef: string
  },
): Promise<WorktreeSetupResult> {
  if (input.runSetupScript === false) return { ran: false }
  try {
    return await runWorktreeSetupScript(deps.execCtx, {
      machine: input.machine,
      repoRoot: input.repoRoot,
      worktreePath: input.worktreePath,
      branchName: input.branchName,
      baseRef: input.baseRef,
      ...(input.trustedRepoRootOnly ? { trustedRepoRootOnly: true } : {}),
    })
  } catch (error) {
    await rollbackWorktreeAndBranch(
      deps,
      input.machine,
      input.repoRoot,
      input.worktreePath,
      input.branchName,
    )
    throw error
  }
}

/** Parses `gh pr view <N> --json ...` stdout into typed PR metadata. */
export function parseGhPrViewOutput(stdout: string): HerdrLookupWorktreePrInfo {
  const trimmed = stdout.trim()
  if (!trimmed) {
    throw new Error('Unexpected empty output from gh pr view')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch (error) {
    throw new Error(
      `Failed to parse gh pr view JSON output: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Unexpected gh pr view output: expected JSON object')
  }
  const rec = parsed as Record<string, unknown>
  const number = rec.number
  const url = typeof rec.url === 'string' ? rec.url.trim() : ''
  const title = typeof rec.title === 'string' ? rec.title.trim() : ''
  const state = normalizePrState(rec.state)
  const headRefName =
    typeof rec.headRefName === 'string' ? rec.headRefName.trim() : ''
  const baseRefName =
    typeof rec.baseRefName === 'string' ? rec.baseRefName.trim() : ''
  if (typeof number !== 'number' || !Number.isInteger(number) || number <= 0) {
    throw new Error('Unexpected gh pr view output: missing PR number')
  }
  if (!url || !state) {
    throw new Error('Unexpected gh pr view output: missing PR url or state')
  }
  const authorRec =
    typeof rec.author === 'object' &&
    rec.author !== null &&
    !Array.isArray(rec.author)
      ? (rec.author as Record<string, unknown>)
      : null
  const authorLogin =
    typeof authorRec?.login === 'string' && authorRec.login.trim()
      ? authorRec.login.trim()
      : undefined
  return {
    number,
    url,
    title: title || `PR #${number}`,
    state,
    isDraft: rec.isDraft === true,
    headRefName,
    baseRefName,
    ...(authorLogin ? { authorLogin } : {}),
    isCrossRepository: rec.isCrossRepository === true,
  }
}

function classifyPrViewFailure(
  res: WorktreeCommandExecResult,
  prNumber: number,
): { reason: HerdrLookupWorktreePrReason; error: string } {
  const stderr = res.stderr.trim()
  const lower = stderr.toLowerCase()
  if (
    lower.includes('could not resolve to a pullrequest') ||
    lower.includes('no pull requests found') ||
    lower.includes('http 404') ||
    (lower.includes('pull request') && lower.includes('not found'))
  ) {
    return {
      reason: 'not_found',
      error: `Pull request #${prNumber} was not found in this repository`,
    }
  }
  const base = classifyGhFailure(res)
  return {
    reason: base.reason,
    error: base.error,
  }
}

/** Looks up metadata for a specific GitHub PR `#N` via `gh pr view` (local or remote SSH). */
export async function lookupWorktreePr(
  deps: WorktreeCheckoutDeps,
  input: HerdrLookupWorktreePrInput,
): Promise<HerdrLookupWorktreePrResult> {
  const machine = assertValidMachineName(input.machine)
  const prNumber = assertValidPrNumber(input.prNumber)
  const repoRoot = await resolvePrimaryCheckoutRoot(
    deps,
    machine,
    input.repoPath,
  )
  const remotes = await listConfiguredRemotes(deps, machine, repoRoot)

  let matchedRemote: ParsedConfiguredGitRemote | null = null
  const expectedRaw = input.expectedRepo?.trim()
  const expectedTarget = expectedRaw ? parseExpectedPrRepo(expectedRaw) : null
  if (expectedRaw) {
    if (!expectedTarget) {
      return {
        available: false,
        reason: 'repo_mismatch',
        error: `Invalid repository reference: ${expectedRaw}`,
        pr: null,
      }
    }
    matchedRemote = selectRemoteForExpectedPrRepo(remotes, expectedTarget)
    if (!matchedRemote) {
      return {
        available: false,
        reason: 'repo_mismatch',
        error: `Repository at ${repoRoot} has no Git remote matching ${expectedTarget.owner}/${expectedTarget.repo}`,
        pr: null,
      }
    }
  }

  const ghRepoArg = matchedRemote?.parsed
    ? `${matchedRemote.parsed.host}/${matchedRemote.parsed.owner}/${matchedRemote.parsed.repo}`
    : expectedTarget
      ? `${expectedTarget.owner}/${expectedTarget.repo}`
      : undefined
  const ghArgv = [
    'gh',
    'pr',
    'view',
    String(prNumber),
    ...(ghRepoArg ? ['--repo', ghRepoArg] : []),
    '--json',
    PR_VIEW_JSON_FIELDS,
  ]

  let res: WorktreeCommandExecResult
  try {
    res = await execWorktreeCommand(deps.execCtx, {
      machine,
      cwd: repoRoot,
      argv: ghArgv,
      env: {
        GH_PROMPT_DISABLED: '1',
        NO_COLOR: '1',
        GIT_TERMINAL_PROMPT: '0',
      },
      timeoutMs: PR_LOOKUP_TIMEOUT_MS,
    })
  } catch (error) {
    res = execErrorToCommandResult(error)
  }

  if (res.timedOut || res.code !== 0) {
    const failure = classifyPrViewFailure(res, prNumber)
    return {
      available: false,
      reason: failure.reason,
      error: failure.error,
      ...(matchedRemote ? { remoteName: matchedRemote.name } : {}),
      pr: null,
    }
  }

  try {
    const pr = parseGhPrViewOutput(res.stdout)
    if (
      expectedTarget &&
      !prRefMatchesResolvedUrl({ number: prNumber, ...expectedTarget }, pr.url)
    ) {
      return {
        available: false,
        reason: 'repo_mismatch',
        error: `Resolved PR #${prNumber} does not belong to ${expectedTarget.owner}/${expectedTarget.repo}`,
        pr: null,
      }
    }
    let resolvedRemote = matchedRemote
    if (!resolvedRemote) {
      const prTarget = parseExpectedPrRepo(pr.url)
      if (prTarget) {
        resolvedRemote = selectRemoteForExpectedPrRepo(remotes, prTarget)
        if (!resolvedRemote) {
          return {
            available: false,
            reason: remotes.length === 0 ? 'not_github' : 'repo_mismatch',
            error:
              remotes.length === 0
                ? `No Git remote is configured in ${repoRoot}`
                : `Pull request #${prNumber} belongs to ${prTarget.owner}/${prTarget.repo}, which does not match any configured Git remote in ${repoRoot}`,
            pr: null,
          }
        }
      }
    }
    return {
      available: true,
      ...(resolvedRemote ? { remoteName: resolvedRemote.name } : {}),
      pr,
    }
  } catch (error) {
    return {
      available: false,
      reason: 'error',
      error: error instanceof Error ? error.message : String(error),
      pr: null,
    }
  }
}

/** Creates a fresh isolated linked worktree from a base ref (local or remote SSH). */
export async function createLinkedWorktree(
  deps: WorktreeCheckoutDeps,
  input: CreateWorktreeInput,
): Promise<CreatedWorktreeResult> {
  const machine = assertValidMachineName(input.machine)
  if (!input.repoPath?.trim()) {
    throw new Error('Cannot create a Git worktree without a workspace folder')
  }
  const repoRoot = await deps.resolveRepoTopLevel(machine, input.repoPath)
  const baseRef = input.baseRef?.trim()
    ? assertValidGitRef(input.baseRef, 'baseRef')
    : 'HEAD'

  const verifyBase = await deps.runGit(machine, repoRoot, [
    'rev-parse',
    '--verify',
    `${baseRef}^{commit}`,
  ])
  if (verifyBase.timedOut || verifyBase.code !== 0) {
    if (baseRef === 'HEAD') {
      throw new Error(
        'Cannot create a Git worktree before the repository has an initial commit',
      )
    }
    throw new Error(
      `Base ref "${baseRef}" does not resolve to a valid commit in ${repoRoot}`,
    )
  }

  const pathImpl = machine === null ? path : path.posix
  const repoSlug = sanitizeWorktreeSlug(pathImpl.basename(repoRoot), 'repo')
  const agentSlug = sanitizeWorktreeSlug(input.agentHint || 'agent', 'agent')
  const suffix = makeUniqueSuffix(input.idSuffix)
  const branchName = input.branchName?.trim()
    ? assertValidGitRef(input.branchName, 'branchName')
    : `herdr/${agentSlug}-${suffix}`

  const dirTag = input.branchName?.trim()
    ? sanitizeWorktreeSlug(branchName, agentSlug)
    : agentSlug
  const worktreesRoot = await resolveWorktreesRootDir(deps.execCtx, machine)
  const worktreePath = pathImpl.join(
    worktreesRoot,
    `${repoSlug}-${dirTag}-${suffix}`,
  )

  await deps.runGitStrict(
    machine,
    repoRoot,
    ['worktree', 'add', '-b', branchName, worktreePath, baseRef],
    'Failed to create Git worktree',
  )

  const setup = await runSetupOrRollback(deps, {
    runSetupScript: input.runSetupScript,
    machine,
    repoRoot,
    worktreePath,
    branchName,
    baseRef,
  })

  return {
    machine,
    repoRoot,
    worktreePath,
    branchName,
    baseRef,
    setup,
  }
}

async function pickNonCollidingPrBranch(
  deps: Pick<WorktreeCheckoutDeps, 'runGit'>,
  machine: string | null,
  repoRoot: string,
  prNumber: number,
  headRefName: string | undefined,
  suffix: string,
): Promise<string> {
  const headSlug = headRefName?.trim()
    ? sanitizeGitRefSlug(headRefName, '')
    : ''
  const refSuffix = sanitizeGitRefSlug(
    suffix,
    randomBytes(2).toString('hex'),
    24,
  )
  const baseCandidate = assertValidGitRef(
    headSlug ? `pr/${prNumber}-${headSlug}` : `pr/${prNumber}`,
    'branchName',
  )
  const candidates = [
    baseCandidate,
    assertValidGitRef(`${baseCandidate}-${refSuffix}`, 'branchName'),
    assertValidGitRef(
      `${baseCandidate}-${randomBytes(3).toString('hex')}`,
      'branchName',
    ),
  ]
  for (const candidate of candidates) {
    const check = await deps.runGit(machine, repoRoot, [
      'show-ref',
      '--verify',
      '--quiet',
      `refs/heads/${candidate}`,
    ])
    if (check.timedOut) {
      throw new Error(`Timed out checking local branch "${candidate}"`)
    }
    if (check.code !== 0) {
      return candidate
    }
  }
  return assertValidGitRef(
    `pr/${prNumber}-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
    'branchName',
  )
}

function resolveCheckoutRemoteName(
  remotes: readonly ParsedConfiguredGitRemote[],
  repoRoot: string,
  prNumber: number,
  requestedRemote: string | undefined,
  expectedRepoRaw: string | undefined,
): string {
  const explicitRemote = requestedRemote?.trim()
    ? assertValidRemoteName(requestedRemote)
    : undefined
  const expectedRaw = expectedRepoRaw?.trim()
  if (expectedRaw) {
    const expected = parseExpectedPrRepo(expectedRaw)
    if (!expected) {
      throw new TypeError(
        `Invalid expected repository reference: ${expectedRaw}`,
      )
    }
    if (explicitRemote) {
      const entry = remotes.find((r) => r.name === explicitRemote)
      if (
        !entry?.parsed ||
        !remoteMatchesExpectedPrRepo(entry.parsed, expected)
      ) {
        throw new Error(
          `Remote "${explicitRemote}" in ${repoRoot} does not match ${expected.owner}/${expected.repo}; cannot fetch PR #${prNumber}`,
        )
      }
      return entry.name
    }
    const matched = selectRemoteForExpectedPrRepo(remotes, expected)
    if (!matched) {
      throw new Error(
        `Repository at ${repoRoot} has no Git remote matching ${expected.owner}/${expected.repo}; cannot fetch PR #${prNumber}`,
      )
    }
    return matched.name
  }
  if (explicitRemote) {
    if (!remotes.some((r) => r.name === explicitRemote)) {
      throw new Error(
        `Remote "${explicitRemote}" is not configured in ${repoRoot}; cannot fetch PR #${prNumber}`,
      )
    }
    return explicitRemote
  }
  if (!remotes.some((r) => r.name === 'origin')) {
    throw new Error(
      `Remote "origin" is not configured in ${repoRoot}; cannot fetch PR #${prNumber}`,
    )
  }
  return 'origin'
}

/**
 * Fetches `refs/pull/<N>/head` from the matched Git remote into a fresh local
 * branch without touching the primary checkout, creates an isolated linked
 * worktree under `~/.vela/herdr-worktrees/`, and runs `.vela/worktree-setup.sh`
 * strictly from the trusted primary repository checkout if present.
 */
export async function checkoutPrWorktree(
  deps: WorktreeCheckoutDeps,
  input: HerdrCheckoutPrWorktreeInput,
): Promise<HerdrCheckoutPrWorktreeResult> {
  const machine = assertValidMachineName(input.machine)
  const prNumber = assertValidPrNumber(input.prNumber)
  if (!input.repoPath?.trim()) {
    throw new Error(
      'Cannot check out a pull request without a workspace folder',
    )
  }
  const repoRoot = await resolvePrimaryCheckoutRoot(
    deps,
    machine,
    input.repoPath,
  )
  const remotes = await listConfiguredRemotes(deps, machine, repoRoot)
  const remoteName = resolveCheckoutRemoteName(
    remotes,
    repoRoot,
    prNumber,
    input.remoteName,
    input.expectedRepo,
  )
  const baseRef = input.baseRefName?.trim()
    ? `${remoteName}/${assertValidGitRef(input.baseRefName, 'baseRefName')}`
    : `pull/${prNumber}/head`

  const suffix = makeUniqueSuffix(input.idSuffix)
  const branchName = await pickNonCollidingPrBranch(
    deps,
    machine,
    repoRoot,
    prNumber,
    input.headRefName,
    suffix,
  )

  // Prepare the worktrees root BEFORE fetching so remote/mkdir failures never leak a local branch.
  const pathImpl = machine === null ? path : path.posix
  const repoSlug = sanitizeWorktreeSlug(pathImpl.basename(repoRoot), 'repo')
  const worktreesRoot = await resolveWorktreesRootDir(deps.execCtx, machine)
  const worktreePath = pathImpl.join(
    worktreesRoot,
    `${repoSlug}-pr-${prNumber}-${suffix}`,
  )

  const fetchTimeoutMs = Math.max(
    deps.execCtx.gitTimeoutMs,
    PR_FETCH_MIN_TIMEOUT_MS,
  )
  await deps.runGitStrict(
    machine,
    repoRoot,
    [
      'fetch',
      '--no-tags',
      remoteName,
      `refs/pull/${prNumber}/head:refs/heads/${branchName}`,
    ],
    `Failed to fetch pull request #${prNumber} from ${remoteName}`,
    { timeoutMs: fetchTimeoutMs },
  )

  let commitSha = ''
  let createdWorktreePath: string | null = null
  try {
    const revRes = await deps.runGitStrict(
      machine,
      repoRoot,
      ['rev-parse', '--verify', `refs/heads/${branchName}^{commit}`],
      `Fetched pull request #${prNumber} did not resolve to a valid commit`,
    )
    commitSha = revRes.stdout.trim()
    if (!HEX_SHA_RE.test(commitSha)) {
      throw new Error(
        `Fetched pull request #${prNumber} resolved to an invalid commit SHA`,
      )
    }
    await deps.runGitStrict(
      machine,
      repoRoot,
      ['worktree', 'add', '--', worktreePath, branchName],
      `Failed to create worktree for pull request #${prNumber}`,
    )
    createdWorktreePath = worktreePath
    // Mark this worktree in its private Git metadata dir (unreachable from PR commits)
    // so auto-trust never inherits parent repo trust for untrusted PR code.
    const gitDirRes = await deps.runGitStrict(
      machine,
      worktreePath,
      ['rev-parse', '--git-dir'],
      `Failed to resolve git metadata dir for pull request #${prNumber}`,
    )
    const resolvedGitDir = normalizeResolvedPath(
      worktreePath,
      gitDirRes.stdout.trim() || '.git',
      machine,
    )
    await markPrWorktreeUntrusted(
      (req) => execWorktreeCommand(deps.execCtx, req),
      {
        machine,
        worktreePath,
        resolvedGitDir,
        prNumber,
        timeoutMs: deps.execCtx.gitTimeoutMs,
      },
    )
  } catch (error) {
    await rollbackWorktreeAndBranch(
      deps,
      machine,
      repoRoot,
      createdWorktreePath,
      branchName,
    )
    throw error
  }

  // SECURITY: Never execute `.vela/worktree-setup.sh` from an untrusted PR worktree;
  // only execute the setup script present in the trusted primary repository checkout.
  const setup = await runSetupOrRollback(deps, {
    runSetupScript: input.runSetupScript,
    trustedRepoRootOnly: true,
    machine,
    repoRoot,
    worktreePath,
    branchName,
    baseRef,
  })

  return {
    machine,
    repoRoot,
    worktreePath,
    branchName,
    prNumber,
    commitSha,
    setupRan: setup.ran,
    ...(setup.scriptPath ? { setupScriptPath: setup.scriptPath } : {}),
  }
}
