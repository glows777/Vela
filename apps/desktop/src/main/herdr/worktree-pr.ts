/**
 * Throttled `gh pr` status lookup per `(machine, repoRoot, branch)` with bounded
 * concurrency, single-flight deduplication, TTL cache, and backoff when `gh` is
 * unavailable, unauthenticated, or GitHub API rate-limited. Electron-free.
 */

import { lstatSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type {
  HerdrGetWorktreePrStatusInput,
  HerdrWorktreeCiState,
  HerdrWorktreePrInfo,
  HerdrWorktreePrReason,
  HerdrWorktreePrState,
  HerdrWorktreePrStatus,
} from '../../shared/herdr-worktree.ts'
import type { WorktreeGitExecResult } from './worktree-landed.ts'

export type WorktreeCommandExecResult = WorktreeGitExecResult & {
  spawnErrorCode?: string
}

export type WorktreeCommandExec = (input: {
  machine: string | null
  cwd: string
  argv: readonly string[]
  env?: Record<string, string>
  timeoutMs?: number
}) => Promise<WorktreeCommandExecResult>

export type WorktreePrServiceOptions = {
  exec: WorktreeCommandExec
  maxConcurrency?: number
  openTtlMs?: number
  closedTtlMs?: number
  noPrTtlMs?: number
  unavailableBackoffMs?: number
  unauthBackoffMs?: number
  notGithubBackoffMs?: number
  rateLimitBaseBackoffMs?: number
  rateLimitMaxBackoffMs?: number
  commandTimeoutMs?: number
  now?: () => number
}

const DEFAULT_MAX_CONCURRENCY = 3
const DEFAULT_OPEN_TTL_MS = 60_000
const DEFAULT_CLOSED_TTL_MS = 300_000
const DEFAULT_NO_PR_TTL_MS = 60_000
const DEFAULT_UNAVAILABLE_BACKOFF_MS = 300_000
const DEFAULT_UNAUTH_BACKOFF_MS = 120_000
const DEFAULT_NOT_GITHUB_BACKOFF_MS = 300_000
const DEFAULT_RATE_LIMIT_BASE_MS = 60_000
const DEFAULT_RATE_LIMIT_MAX_MS = 600_000
const DEFAULT_COMMAND_TIMEOUT_MS = 15_000
const MAX_CACHE_ENTRIES = 256

const PR_JSON_FIELDS =
  'number,url,title,state,isDraft,statusCheckRollup,headRefName,baseRefName'

const FAILING_CONCLUSIONS = new Set([
  'FAILURE',
  'TIMED_OUT',
  'CANCELLED',
  'ACTION_REQUIRED',
  'STARTUP_FAILURE',
  'STALE',
])
const PASSING_CONCLUSIONS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED'])
const PENDING_STATUSES = new Set([
  'QUEUED',
  'IN_PROGRESS',
  'WAITING',
  'PENDING',
  'REQUESTED',
])

const STATE_PRIORITY: Record<HerdrWorktreePrState, number> = {
  OPEN: 0,
  MERGED: 1,
  CLOSED: 2,
}

type CachedPrRecord = {
  status: HerdrWorktreePrStatus
  expiresAtMs: number
}

type MachineBackoffState = {
  untilMs: number
  reason: Extract<
    HerdrWorktreePrReason,
    'gh_unavailable' | 'unauthenticated' | 'rate_limited'
  >
  error: string
  consecutiveRateLimits: number
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** Aggregates GitHub `statusCheckRollup` entries into a single CI summary state. */
export function rollupCiState(checks: unknown): HerdrWorktreeCiState {
  if (!Array.isArray(checks) || checks.length === 0) return 'none'
  let hasPending = false
  let hasPassing = false
  for (const raw of checks) {
    const item = asRecord(raw)
    if (!item) continue
    const state =
      typeof item.state === 'string' ? item.state.toUpperCase() : undefined
    const status =
      typeof item.status === 'string' ? item.status.toUpperCase() : undefined
    const conclusion =
      typeof item.conclusion === 'string'
        ? item.conclusion.toUpperCase()
        : undefined

    // StatusContext shape: `{ state: 'SUCCESS' | 'PENDING' | 'FAILURE' | 'ERROR' | 'EXPECTED' }`
    if (state !== undefined && status === undefined) {
      if (state === 'FAILURE' || state === 'ERROR') return 'failing'
      if (state === 'PENDING' || state === 'EXPECTED') {
        hasPending = true
      } else if (state === 'SUCCESS') {
        hasPassing = true
      }
      continue
    }

    // CheckRun shape: `{ status, conclusion }`
    if (conclusion) {
      if (FAILING_CONCLUSIONS.has(conclusion)) return 'failing'
      if (PASSING_CONCLUSIONS.has(conclusion)) {
        hasPassing = true
        continue
      }
    }
    if (!status || PENDING_STATUSES.has(status) || !conclusion) {
      hasPending = true
    }
  }
  if (hasPending) return 'pending'
  if (hasPassing) return 'passing'
  return 'none'
}

export function normalizePrState(raw: unknown): HerdrWorktreePrState | null {
  if (typeof raw !== 'string') return null
  const upper = raw.trim().toUpperCase()
  if (upper === 'OPEN' || upper === 'MERGED' || upper === 'CLOSED') {
    return upper
  }
  return null
}

/** Parses `gh pr list --json ...` stdout and picks the highest-priority PR for `branch`. */
export function parseGhPrListOutput(
  stdout: string,
  branch: string,
): HerdrWorktreePrInfo | null {
  const trimmed = stdout.trim()
  if (!trimmed) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch (error) {
    throw new Error(
      `Failed to parse gh pr list JSON output: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
  if (!Array.isArray(parsed)) {
    throw new Error('Unexpected gh pr list output: expected JSON array')
  }
  const candidates: HerdrWorktreePrInfo[] = []
  for (const item of parsed) {
    const rec = asRecord(item)
    if (!rec) continue
    const num = rec.number
    const url = typeof rec.url === 'string' ? rec.url.trim() : ''
    const state = normalizePrState(rec.state)
    if (typeof num !== 'number' || !Number.isInteger(num) || num <= 0) continue
    if (!url || !state) continue
    const headRefName =
      typeof rec.headRefName === 'string' && rec.headRefName.trim()
        ? rec.headRefName.trim()
        : undefined
    if (headRefName && headRefName !== branch) continue
    const baseRefName =
      typeof rec.baseRefName === 'string' && rec.baseRefName.trim()
        ? rec.baseRefName.trim()
        : undefined
    candidates.push({
      number: num,
      url,
      title: typeof rec.title === 'string' ? rec.title : '',
      state,
      isDraft: rec.isDraft === true,
      ci: rollupCiState(rec.statusCheckRollup),
      ...(headRefName ? { headRefName } : {}),
      ...(baseRefName ? { baseRefName } : {}),
    })
  }
  if (candidates.length === 0) return null
  candidates.sort((a, b) => {
    const prio = STATE_PRIORITY[a.state] - STATE_PRIORITY[b.state]
    if (prio !== 0) return prio
    return b.number - a.number
  })
  return candidates[0]!
}

export function classifyGhFailure(result: WorktreeCommandExecResult): {
  reason: Extract<
    HerdrWorktreePrReason,
    | 'gh_unavailable'
    | 'unauthenticated'
    | 'rate_limited'
    | 'not_github'
    | 'error'
  >
  error: string
} {
  const stderr = result.stderr.trim()
  const lower = stderr.toLowerCase()
  if (
    result.spawnErrorCode === 'ENOENT' ||
    result.code === 127 ||
    lower.includes('command not found') ||
    lower.includes('no such file or directory')
  ) {
    return {
      reason: 'gh_unavailable',
      error: stderr || 'GitHub CLI (`gh`) is not installed or not in PATH',
    }
  }
  if (result.timedOut) {
    return { reason: 'error', error: 'Timed out querying GitHub PR status' }
  }
  if (
    lower.includes('not a git repository') ||
    lower.includes('no git remotes') ||
    lower.includes('none of the git remotes') ||
    lower.includes('could not determine base repository')
  ) {
    return {
      reason: 'not_github',
      error: stderr || 'Repository has no configured GitHub remote',
    }
  }
  if (
    lower.includes('not logged into any github hosts') ||
    lower.includes('gh auth login') ||
    lower.includes('authentication required') ||
    lower.includes('http 401') ||
    lower.includes('bad credentials')
  ) {
    return {
      reason: 'unauthenticated',
      error: stderr || 'GitHub CLI (`gh`) is not authenticated',
    }
  }
  if (
    lower.includes('rate limit') ||
    lower.includes('http 429') ||
    lower.includes('secondary rate') ||
    (lower.includes('http 403') && lower.includes('limit'))
  ) {
    return {
      reason: 'rate_limited',
      error: stderr || 'GitHub API rate limit exceeded',
    }
  }
  return {
    reason: 'error',
    error: stderr || `gh pr list failed with exit code ${result.code ?? 1}`,
  }
}

/** Converts a rejected command execution into a structured `WorktreeCommandExecResult`. */
export function execErrorToCommandResult(
  error: unknown,
): WorktreeCommandExecResult {
  const message = error instanceof Error ? error.message : String(error)
  const lower = message.toLowerCase()
  const missingBinary =
    lower.includes('enoent') ||
    lower.includes('no such file or directory') ||
    lower.includes('executable file not found') ||
    lower.includes('command not found')
  return {
    stdout: '',
    stderr: message,
    code: missingBinary ? 127 : null,
    timedOut: lower.includes('timed out') || lower.includes('timeout'),
    ...(missingBinary ? { spawnErrorCode: 'ENOENT' } : {}),
  }
}

export class WorktreePrService {
  private readonly exec: WorktreeCommandExec
  private readonly maxConcurrency: number
  private readonly openTtlMs: number
  private readonly closedTtlMs: number
  private readonly noPrTtlMs: number
  private readonly unavailableBackoffMs: number
  private readonly unauthBackoffMs: number
  private readonly notGithubBackoffMs: number
  private readonly rateLimitBaseBackoffMs: number
  private readonly rateLimitMaxBackoffMs: number
  private readonly commandTimeoutMs: number
  private readonly now: () => number

  private readonly cache = new Map<string, CachedPrRecord>()
  private readonly inFlight = new Map<string, Promise<HerdrWorktreePrStatus>>()
  private readonly machineBackoff = new Map<string, MachineBackoffState>()
  private readonly notGithubUntil = new Map<
    string,
    { untilMs: number; error: string }
  >()
  private activeCount = 0
  private readonly waitQueue: Array<{
    resolve: () => void
    reject: (error: Error) => void
  }> = []
  private disposed = false

  constructor(options: WorktreePrServiceOptions) {
    this.exec = options.exec
    this.maxConcurrency = Math.max(
      1,
      options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY,
    )
    this.openTtlMs = options.openTtlMs ?? DEFAULT_OPEN_TTL_MS
    this.closedTtlMs = options.closedTtlMs ?? DEFAULT_CLOSED_TTL_MS
    this.noPrTtlMs = options.noPrTtlMs ?? DEFAULT_NO_PR_TTL_MS
    this.unavailableBackoffMs =
      options.unavailableBackoffMs ?? DEFAULT_UNAVAILABLE_BACKOFF_MS
    this.unauthBackoffMs = options.unauthBackoffMs ?? DEFAULT_UNAUTH_BACKOFF_MS
    this.notGithubBackoffMs =
      options.notGithubBackoffMs ?? DEFAULT_NOT_GITHUB_BACKOFF_MS
    this.rateLimitBaseBackoffMs =
      options.rateLimitBaseBackoffMs ?? DEFAULT_RATE_LIMIT_BASE_MS
    this.rateLimitMaxBackoffMs =
      options.rateLimitMaxBackoffMs ?? DEFAULT_RATE_LIMIT_MAX_MS
    this.commandTimeoutMs =
      options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS
    this.now = options.now ?? Date.now
  }

  private async withSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.disposed) {
      throw new Error('WorktreePrService is disposed')
    }
    while (this.activeCount >= this.maxConcurrency) {
      await new Promise<void>((resolve, reject) => {
        this.waitQueue.push({ resolve, reject })
      })
      if (this.disposed) {
        throw new Error('WorktreePrService is disposed')
      }
    }
    this.activeCount++
    try {
      return await fn()
    } finally {
      this.activeCount--
      if (!this.disposed) {
        const next = this.waitQueue.shift()
        if (next) next.resolve()
      }
    }
  }

  private putCache(
    key: string,
    status: HerdrWorktreePrStatus,
    ttlMs: number,
  ): void {
    if (this.cache.has(key)) this.cache.delete(key)
    else if (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value
      if (oldest !== undefined) this.cache.delete(oldest)
    }
    this.cache.set(key, { status, expiresAtMs: this.now() + ttlMs })
  }

  private readCachedOrBackoff(
    input: HerdrGetWorktreePrStatusInput,
    machineKey: string,
    repoKey: string,
    key: string,
    branch: string,
    now: number,
  ): HerdrWorktreePrStatus | null {
    const backoff = this.machineBackoff.get(machineKey)
    if (backoff && backoff.untilMs > now) {
      return {
        available: false,
        reason: backoff.reason,
        error: backoff.error,
        branch,
        pr: null,
        checkedAtMs: now,
        cached: true,
      }
    }

    const notGh = this.notGithubUntil.get(repoKey)
    if (!input.refresh && notGh && notGh.untilMs > now) {
      return {
        available: false,
        reason: 'not_github',
        error: notGh.error,
        branch,
        pr: null,
        checkedAtMs: now,
        cached: true,
      }
    }

    if (!input.refresh) {
      const cached = this.cache.get(key)
      if (cached && cached.expiresAtMs > now) {
        return { ...cached.status, cached: true }
      }
    }
    return null
  }

  async getPrStatus(
    input: HerdrGetWorktreePrStatusInput,
    resolved: {
      machine: string | null
      repoRoot: string
      branch: string | null
    },
  ): Promise<HerdrWorktreePrStatus> {
    if (this.disposed) {
      throw new Error('WorktreePrService is disposed')
    }
    const { machine, repoRoot, branch } = resolved
    const now = this.now()
    if (!branch) {
      return {
        available: true,
        reason: 'detached',
        branch: null,
        pr: null,
        checkedAtMs: now,
        cached: false,
      }
    }

    const machineKey = machine ?? ''
    const repoKey = `${machineKey}\0${repoRoot}`
    const key = `${repoKey}\0${branch}`
    const immediate = this.readCachedOrBackoff(
      input,
      machineKey,
      repoKey,
      key,
      branch,
      now,
    )
    if (immediate) return immediate

    const existingFlight = this.inFlight.get(key)
    if (existingFlight) return existingFlight

    const promise = this.withSlot(async () => {
      const rechecked = this.readCachedOrBackoff(
        input,
        machineKey,
        repoKey,
        key,
        branch,
        this.now(),
      )
      if (rechecked) return rechecked
      return this.fetchPrStatus(
        machine,
        machineKey,
        repoRoot,
        repoKey,
        key,
        branch,
      )
    }).finally(() => {
      if (this.inFlight.get(key) === promise) {
        this.inFlight.delete(key)
      }
    })
    this.inFlight.set(key, promise)
    return promise
  }

  private async fetchPrStatus(
    machine: string | null,
    machineKey: string,
    repoRoot: string,
    repoKey: string,
    key: string,
    branch: string,
  ): Promise<HerdrWorktreePrStatus> {
    let res: WorktreeCommandExecResult
    try {
      res = await this.exec({
        machine,
        cwd: repoRoot,
        argv: [
          'gh',
          'pr',
          'list',
          '--head',
          branch,
          '--state',
          'all',
          '--limit',
          '5',
          '--json',
          PR_JSON_FIELDS,
        ],
        env: {
          GH_PROMPT_DISABLED: '1',
          NO_COLOR: '1',
          GIT_TERMINAL_PROMPT: '0',
        },
        timeoutMs: this.commandTimeoutMs,
      })
    } catch (error) {
      if (this.disposed) {
        throw new Error('WorktreePrService is disposed')
      }
      res = execErrorToCommandResult(error)
    }

    if (this.disposed) {
      throw new Error('WorktreePrService is disposed')
    }

    const checkedAtMs = this.now()
    if (res.timedOut || res.code !== 0) {
      const failure = classifyGhFailure(res)
      if (failure.reason === 'gh_unavailable') {
        this.machineBackoff.set(machineKey, {
          untilMs: checkedAtMs + this.unavailableBackoffMs,
          reason: 'gh_unavailable',
          error: failure.error,
          consecutiveRateLimits: 0,
        })
      } else if (failure.reason === 'unauthenticated') {
        this.machineBackoff.set(machineKey, {
          untilMs: checkedAtMs + this.unauthBackoffMs,
          reason: 'unauthenticated',
          error: failure.error,
          consecutiveRateLimits: 0,
        })
      } else if (failure.reason === 'rate_limited') {
        const prev =
          this.machineBackoff.get(machineKey)?.consecutiveRateLimits ?? 0
        const nextCount = prev + 1
        const delay = Math.min(
          this.rateLimitMaxBackoffMs,
          this.rateLimitBaseBackoffMs * 2 ** Math.min(nextCount - 1, 6),
        )
        this.machineBackoff.set(machineKey, {
          untilMs: checkedAtMs + delay,
          reason: 'rate_limited',
          error: failure.error,
          consecutiveRateLimits: nextCount,
        })
      } else if (failure.reason === 'not_github') {
        this.notGithubUntil.set(repoKey, {
          untilMs: checkedAtMs + this.notGithubBackoffMs,
          error: failure.error,
        })
      }
      return {
        available: false,
        reason: failure.reason,
        error: failure.error,
        branch,
        pr: null,
        checkedAtMs,
        cached: false,
      }
    }

    // Successful `gh` call clears transient machine backoff.
    this.machineBackoff.delete(machineKey)
    this.notGithubUntil.delete(repoKey)

    let pr: HerdrWorktreePrInfo | null
    try {
      pr = parseGhPrListOutput(res.stdout, branch)
    } catch (error) {
      return {
        available: false,
        reason: 'error',
        error: error instanceof Error ? error.message : String(error),
        branch,
        pr: null,
        checkedAtMs,
        cached: false,
      }
    }

    const status: HerdrWorktreePrStatus = {
      available: true,
      ...(pr ? {} : { reason: 'no_pr' as const }),
      branch,
      pr,
      checkedAtMs,
      cached: false,
    }
    const ttl = !pr
      ? this.noPrTtlMs
      : pr.state === 'OPEN'
        ? this.openTtlMs
        : this.closedTtlMs
    this.putCache(key, status, ttl)
    return status
  }

  clearCache(): void {
    this.cache.clear()
    this.machineBackoff.clear()
    this.notGithubUntil.clear()
  }

  dispose(): void {
    this.disposed = true
    this.clearCache()
    this.inFlight.clear()
    const error = new Error('WorktreePrService is disposed')
    while (this.waitQueue.length > 0) {
      this.waitQueue.shift()?.reject(error)
    }
  }
}

/** Marker stored inside a PR worktree's private Git metadata dir (outside the working tree). */
export const UNTRUSTED_PR_WORKTREE_SENTINEL = 'vela-untrusted-pr'

/** Writes the private untrusted-PR sentinel inside `<gitDir>` (local or remote SSH). */
export async function markPrWorktreeUntrusted(
  exec: WorktreeCommandExec,
  input: {
    machine: string | null
    worktreePath: string
    resolvedGitDir: string
    prNumber: number
    timeoutMs: number
  },
): Promise<void> {
  const pathImpl = input.machine === null ? path : path.posix
  const sentinelPath = pathImpl.join(
    input.resolvedGitDir,
    UNTRUSTED_PR_WORKTREE_SENTINEL,
  )
  if (input.machine === null) {
    writeFileSync(sentinelPath, `pr:${input.prNumber}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    })
    return
  }
  const markRes = await exec({
    machine: input.machine,
    cwd: input.worktreePath,
    argv: ['sh', '-c', 'printf "pr\\n" > "$1"', '_', sentinelPath],
    timeoutMs: input.timeoutMs,
  })
  if (markRes.timedOut || markRes.code !== 0) {
    throw new Error(
      `Failed to mark pull request #${input.prNumber} worktree untrusted`,
    )
  }
}

/**
 * Returns true if `<gitDir>` carries the untrusted-PR sentinel (or if a remote
 * check cannot prove its absence, failing closed).
 */
export async function hasUntrustedPrWorktreeSentinel(
  exec: WorktreeCommandExec,
  input: {
    machine: string | null
    worktreePath: string
    resolvedGitDir: string
  },
): Promise<boolean> {
  if (input.machine === null) {
    return Boolean(
      lstatSync(
        path.join(input.resolvedGitDir, UNTRUSTED_PR_WORKTREE_SENTINEL),
        { throwIfNoEntry: false },
      ),
    )
  }
  const sentinel = path.posix.join(
    input.resolvedGitDir,
    UNTRUSTED_PR_WORKTREE_SENTINEL,
  )
  const checkRes = await exec({
    machine: input.machine,
    cwd: input.worktreePath,
    argv: [
      'sh',
      '-c',
      'if [ -e "$1" ]; then printf untrusted; else printf ok; fi',
      '_',
      sentinel,
    ],
    timeoutMs: 5_000,
  })
  return (
    checkRes.timedOut || checkRes.code !== 0 || checkRes.stdout.trim() !== 'ok'
  )
}
