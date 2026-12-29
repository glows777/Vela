/**
 * Pure stateless PR-polling, validation, and schema helpers for `ProjectEventWatcher`.
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { URL_FETCH_TIMEOUT_MS } from './event-watcher-ssrf.ts'

const execFileAsync = promisify(execFile)

export const MIN_WATCH_INTERVAL_SEC = 30
export const MAX_WATCH_INTERVAL_SEC = 3600
export const DEFAULT_WATCH_INTERVAL_SEC = 60
export const DEFAULT_PR_POLL_INTERVAL_SEC = 45
export const SUBSCRIPTIONS_FILE_VERSION = 1

const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/
const THREAD_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/

export const PR_ACTIVITY_EVENT_KINDS = [
  'ci_status',
  'review_comment',
  'issue_comment',
  'review_state',
  'merged',
  'closed',
] as const

export type PrActivityEventKind = (typeof PR_ACTIVITY_EVENT_KINDS)[number]

export type PrActivitySnapshot = {
  state: string
  merged: boolean
  headSha: string | null
  title: string
  ciStatus: string | null
  ciSummary: string
  reviewState: string | null
  latestReviewId: number | null
  reviewCommentCount: number
  latestReviewCommentId: number | null
  latestReviewCommentPreview: string | null
  issueCommentCount: number
  latestIssueCommentId: number | null
  latestIssueCommentPreview: string | null
}

export type PrActivityChange = {
  kind: PrActivityEventKind
  summary: string
}

export type PrActivitySubscription = {
  id: string
  kind: 'pr'
  projectSlug: string
  threadId: string
  repo: string
  prNumber: number
  events: PrActivityEventKind[]
  intervalSec: number
  createdAt: number
  lastPolledAt: number | null
  etags: Record<string, string>
  snapshot: PrActivitySnapshot
}

export type UrlWatchSubscription = {
  id: string
  kind: 'url'
  projectSlug: string
  threadId: string
  url: string
  intervalSec: number
  matchHint?: string
  createdAt: number
  lastPolledAt: number | null
  lastStatus: number
  lastEtag?: string
  lastHash: string
}

export type ProjectSubscriptionRecord =
  | PrActivitySubscription
  | UrlWatchSubscription

export type ProjectWatcherEvent =
  | {
      kind: 'pr_activity'
      projectSlug: string
      threadId: string
      subscriptionId: string
      repo: string
      prNumber: number
      changes: PrActivityChange[]
      snapshot: PrActivitySnapshot
      timestamp: number
    }
  | {
      kind: 'url_changed'
      projectSlug: string
      threadId: string
      subscriptionId: string
      url: string
      matchHint?: string
      previousStatus: number
      status: number
      previousHash: string
      hash: string
      etag?: string
      timestamp: number
    }

export type GhApiRequest = {
  endpoint: string
  etag?: string
}

export type GhApiResponse = {
  status: number
  etag?: string
  data?: unknown
}

type PersistedSubscriptionsFile = {
  version: 1
  subscriptions: ProjectSubscriptionRecord[]
}

const VALID_PR_EVENTS = new Set<string>(PR_ACTIVITY_EVENT_KINDS)

function assertValidPersistedSubscription(
  item: unknown,
  filePath: string,
  index: number,
): ProjectSubscriptionRecord {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new Error(
      `Invalid subscription entry #${index} in ${filePath}: expected object.`,
    )
  }
  const s = item as Record<string, unknown>
  if (
    typeof s.id !== 'string' ||
    !s.id.trim() ||
    typeof s.projectSlug !== 'string' ||
    typeof s.threadId !== 'string' ||
    typeof s.intervalSec !== 'number' ||
    !Number.isFinite(s.intervalSec) ||
    s.intervalSec < MIN_WATCH_INTERVAL_SEC ||
    s.intervalSec > MAX_WATCH_INTERVAL_SEC
  ) {
    throw new Error(
      `Invalid subscription entry #${index} in ${filePath}: missing or out-of-range core fields.`,
    )
  }
  assertValidThreadId(s.threadId)
  if (s.kind === 'pr') {
    if (
      typeof s.repo !== 'string' ||
      typeof s.prNumber !== 'number' ||
      !Array.isArray(s.events) ||
      !s.snapshot ||
      typeof s.snapshot !== 'object' ||
      !s.etags ||
      typeof s.etags !== 'object'
    ) {
      throw new Error(`Invalid PR subscription entry #${index} in ${filePath}.`)
    }
    assertValidRepo(s.repo)
    assertValidPrNumber(s.prNumber)
    normalizePrEvents(s.events.map(String))
    return s as unknown as PrActivitySubscription
  }
  if (s.kind === 'url') {
    if (
      typeof s.url !== 'string' ||
      typeof s.lastStatus !== 'number' ||
      typeof s.lastHash !== 'string'
    ) {
      throw new Error(
        `Invalid URL subscription entry #${index} in ${filePath}.`,
      )
    }
    return s as unknown as UrlWatchSubscription
  }
  throw new Error(
    `Invalid subscription entry #${index} in ${filePath}: unknown kind "${String(s.kind)}".`,
  )
}

export function validatePersistedSubscriptionsFile(
  raw: unknown,
  filePath: string,
): PersistedSubscriptionsFile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(
      `Invalid subscriptions file at ${filePath}: expected JSON object.`,
    )
  }
  const rec = raw as Record<string, unknown>
  if (
    rec.version !== SUBSCRIPTIONS_FILE_VERSION ||
    !Array.isArray(rec.subscriptions)
  ) {
    throw new Error(
      `Invalid subscriptions file at ${filePath}: expected { version: 1, subscriptions: [] }.`,
    )
  }
  const subscriptions = rec.subscriptions.map((entry, idx) =>
    assertValidPersistedSubscription(entry, filePath, idx),
  )
  return { version: 1, subscriptions }
}

export function assertValidThreadId(threadId: string): string {
  const trimmed = threadId.trim()
  if (!THREAD_ID_RE.test(trimmed)) {
    throw new Error(`Invalid threadId "${threadId}".`)
  }
  return trimmed
}

export function assertValidRepo(repo: string): string {
  const trimmed = repo.trim()
  if (!REPO_RE.test(trimmed)) {
    throw new Error(`Invalid GitHub repo "${repo}": expected "owner/name".`)
  }
  return trimmed
}

export function assertValidPrNumber(prNumber: number): number {
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    throw new Error(
      `Invalid prNumber "${prNumber}": expected a positive integer.`,
    )
  }
  return prNumber
}

export function normalizePrEvents(
  events?: readonly string[],
): PrActivityEventKind[] {
  if (!events || events.length === 0) return [...PR_ACTIVITY_EVENT_KINDS]
  const out: PrActivityEventKind[] = []
  const seen = new Set<string>()
  for (const ev of events) {
    if (!VALID_PR_EVENTS.has(ev)) {
      throw new Error(
        `Invalid PR event "${ev}": expected one of ${PR_ACTIVITY_EVENT_KINDS.join(', ')}.`,
      )
    }
    if (!seen.has(ev)) {
      seen.add(ev)
      out.push(ev as PrActivityEventKind)
    }
  }
  return out
}

export function clampIntervalSec(
  raw: number | undefined,
  fallback: number,
): number {
  if (raw === undefined) return fallback
  if (!Number.isFinite(raw)) {
    throw new Error(`Invalid intervalSec "${raw}": expected a finite number.`)
  }
  return Math.max(
    MIN_WATCH_INTERVAL_SEC,
    Math.min(MAX_WATCH_INTERVAL_SEC, Math.round(raw)),
  )
}

export async function defaultRunGhApi(
  req: GhApiRequest,
  signal: AbortSignal,
): Promise<GhApiResponse> {
  const args = ['api', '-i', req.endpoint]
  if (req.etag) args.push('-H', `If-None-Match: ${req.etag}`)
  let stdout: string
  try {
    const res = await execFileAsync('gh', args, {
      signal,
      timeout: URL_FETCH_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      encoding: 'utf8',
    })
    stdout = res.stdout
  } catch (error) {
    const errObj = error as {
      stdout?: string
      stderr?: string
      message?: string
    }
    const combined = `${errObj.stdout ?? ''}\n${errObj.stderr ?? ''}`
    if (/HTTP\/[0-9.]+ 304\b/i.test(combined)) {
      return { status: 304, etag: req.etag }
    }
    throw new Error(
      `gh api ${req.endpoint} failed: ${(errObj.stderr || errObj.message || String(error)).trim()}`,
    )
  }
  const split = stdout.match(/\r?\n\r?\n/)
  const headerBlock = split ? stdout.slice(0, split.index) : stdout
  const body = split ? stdout.slice((split.index ?? 0) + split[0].length) : ''
  const statusMatch = /^HTTP\/[0-9.]+\s+(\d{3})\b/m.exec(headerBlock)
  const status = statusMatch ? Number(statusMatch[1]) : 200
  const etagMatch = /^etag:\s*(.+)$/im.exec(headerBlock)
  const etag = etagMatch ? etagMatch[1]!.trim() : req.etag
  if (status === 304) return { status: 304, etag }
  const data = body.trim() ? JSON.parse(body) : undefined
  return { status, etag, data }
}

function summarizeCheckRuns(raw: unknown): {
  ciStatus: string
  ciSummary: string
} {
  const runs = Array.isArray((raw as { check_runs?: unknown })?.check_runs)
    ? (raw as { check_runs: Array<Record<string, unknown>> }).check_runs
    : []
  if (runs.length === 0) return { ciStatus: 'none', ciSummary: 'no check runs' }
  let pending = 0
  let failed = 0
  let passed = 0
  const failedNames: string[] = []
  for (const run of runs) {
    const status = String(run.status ?? '')
    const conclusion = run.conclusion == null ? '' : String(run.conclusion)
    if (status !== 'completed') {
      pending++
    } else if (
      conclusion === 'failure' ||
      conclusion === 'timed_out' ||
      conclusion === 'cancelled' ||
      conclusion === 'action_required'
    ) {
      failed++
      failedNames.push(String(run.name ?? 'check'))
    } else {
      passed++
    }
  }
  const ciStatus = failed > 0 ? 'failure' : pending > 0 ? 'pending' : 'success'
  const detail =
    failedNames.length > 0 ? ` (${failedNames.slice(0, 3).join(', ')})` : ''
  return {
    ciStatus,
    ciSummary: `${ciStatus}: ${passed} passed, ${failed} failed, ${pending} pending${detail}`,
  }
}

function snippet(text: unknown, max = 140): string | null {
  if (typeof text !== 'string') return null
  const flat = text.replace(/\s+/g, ' ').trim()
  if (!flat) return null
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}...`
}

function summarizeCommentList(raw: unknown): {
  count: number
  latestId: number | null
  latestPreview: string | null
} {
  const list = Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : []
  if (list.length === 0)
    return { count: 0, latestId: null, latestPreview: null }
  const last = list.at(-1)!
  const author =
    typeof (last.user as { login?: unknown } | undefined)?.login === 'string'
      ? (last.user as { login: string }).login
      : 'unknown'
  const body = snippet(last.body)
  return {
    count: list.length,
    latestId: typeof last.id === 'number' ? last.id : null,
    latestPreview: body ? `${author}: ${body}` : `${author} commented`,
  }
}

function summarizeReviews(raw: unknown): {
  reviewState: string | null
  latestReviewId: number | null
} {
  const list = Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : []
  if (list.length === 0) return { reviewState: null, latestReviewId: null }
  const last = list.at(-1)!
  return {
    reviewState: typeof last.state === 'string' ? last.state : null,
    latestReviewId: typeof last.id === 'number' ? last.id : null,
  }
}

export async function fetchPrActivitySnapshot(params: {
  repo: string
  prNumber: number
  events: readonly PrActivityEventKind[]
  prevEtags: Record<string, string>
  prev?: PrActivitySnapshot
  runGhApi: (req: GhApiRequest, signal: AbortSignal) => Promise<GhApiResponse>
  signal: AbortSignal
}): Promise<{ snapshot: PrActivitySnapshot; etags: Record<string, string> }> {
  const { repo, prNumber, events, prev, runGhApi, signal } = params
  const etags: Record<string, string> = { ...params.prevEtags }
  const subscribed = new Set(events)
  const callGh = async (endpoint: string) => {
    const res = await runGhApi({ endpoint, etag: etags[endpoint] }, signal)
    if (res.etag) etags[endpoint] = res.etag
    return res
  }

  const prRes = await callGh(`repos/${repo}/pulls/${prNumber}`)
  const prData =
    prRes.status === 304
      ? null
      : ((prRes.data ?? {}) as Record<string, unknown>)

  const state =
    prData && typeof prData.state === 'string'
      ? prData.state
      : (prev?.state ?? 'open')
  const merged =
    prData && typeof prData.merged === 'boolean'
      ? prData.merged
      : (prev?.merged ?? false)
  const headSha =
    prData &&
    typeof (prData.head as { sha?: unknown } | undefined)?.sha === 'string'
      ? (prData.head as { sha: string }).sha
      : (prev?.headSha ?? null)
  const title =
    prData && typeof prData.title === 'string'
      ? prData.title
      : (prev?.title ?? '')

  let ciStatus = prev?.ciStatus ?? null
  let ciSummary = prev?.ciSummary ?? 'no check runs'
  if (subscribed.has('ci_status') && headSha) {
    const ciRes = await callGh(
      `repos/${repo}/commits/${headSha}/check-runs?per_page=100`,
    )
    if (ciRes.status !== 304) {
      ;({ ciStatus, ciSummary } = summarizeCheckRuns(ciRes.data))
    }
  }

  let reviewState = prev?.reviewState ?? null
  let latestReviewId = prev?.latestReviewId ?? null
  if (subscribed.has('review_state')) {
    const revRes = await callGh(
      `repos/${repo}/pulls/${prNumber}/reviews?per_page=100`,
    )
    if (revRes.status !== 304) {
      ;({ reviewState, latestReviewId } = summarizeReviews(revRes.data))
    }
  }

  let reviewCommentCount = prev?.reviewCommentCount ?? 0
  let latestReviewCommentId = prev?.latestReviewCommentId ?? null
  let latestReviewCommentPreview = prev?.latestReviewCommentPreview ?? null
  if (subscribed.has('review_comment')) {
    const rcRes = await callGh(
      `repos/${repo}/pulls/${prNumber}/comments?per_page=100`,
    )
    if (rcRes.status !== 304) {
      const rc = summarizeCommentList(rcRes.data)
      reviewCommentCount = rc.count
      latestReviewCommentId = rc.latestId
      latestReviewCommentPreview = rc.latestPreview
    }
  }

  let issueCommentCount = prev?.issueCommentCount ?? 0
  let latestIssueCommentId = prev?.latestIssueCommentId ?? null
  let latestIssueCommentPreview = prev?.latestIssueCommentPreview ?? null
  if (subscribed.has('issue_comment')) {
    const icRes = await callGh(
      `repos/${repo}/issues/${prNumber}/comments?per_page=100`,
    )
    if (icRes.status !== 304) {
      const ic = summarizeCommentList(icRes.data)
      issueCommentCount = ic.count
      latestIssueCommentId = ic.latestId
      latestIssueCommentPreview = ic.latestPreview
    }
  }

  return {
    snapshot: {
      state,
      merged,
      headSha,
      title,
      ciStatus,
      ciSummary,
      reviewState,
      latestReviewId,
      reviewCommentCount,
      latestReviewCommentId,
      latestReviewCommentPreview,
      issueCommentCount,
      latestIssueCommentId,
      latestIssueCommentPreview,
    },
    etags,
  }
}

export function diffPrSnapshots(
  prev: PrActivitySnapshot,
  next: PrActivitySnapshot,
  subscribed: readonly PrActivityEventKind[],
): PrActivityChange[] {
  const allowed = new Set(subscribed)
  const changes: PrActivityChange[] = []
  if (allowed.has('merged') && !prev.merged && next.merged) {
    changes.push({
      kind: 'merged',
      summary: `PR merged (${next.title || 'pull request'})`,
    })
  }
  if (
    allowed.has('closed') &&
    prev.state === 'open' &&
    next.state === 'closed' &&
    !next.merged
  ) {
    changes.push({
      kind: 'closed',
      summary: `PR closed without merging (${next.title || 'pull request'})`,
    })
  }
  if (
    allowed.has('ci_status') &&
    (prev.ciStatus !== next.ciStatus || prev.ciSummary !== next.ciSummary)
  ) {
    changes.push({
      kind: 'ci_status',
      summary: `CI status changed (${prev.ciStatus ?? 'none'} -> ${next.ciStatus ?? 'none'}): ${next.ciSummary}`,
    })
  }
  if (
    allowed.has('review_state') &&
    (prev.latestReviewId !== next.latestReviewId ||
      prev.reviewState !== next.reviewState)
  ) {
    changes.push({
      kind: 'review_state',
      summary: `Review state updated: ${next.reviewState ?? 'unknown'}`,
    })
  }
  if (
    allowed.has('review_comment') &&
    (next.latestReviewCommentId !== prev.latestReviewCommentId ||
      next.reviewCommentCount > prev.reviewCommentCount)
  ) {
    const delta = Math.max(1, next.reviewCommentCount - prev.reviewCommentCount)
    changes.push({
      kind: 'review_comment',
      summary: `${delta} new review comment(s)${next.latestReviewCommentPreview ? ` - ${next.latestReviewCommentPreview}` : ''}`,
    })
  }
  if (
    allowed.has('issue_comment') &&
    (next.latestIssueCommentId !== prev.latestIssueCommentId ||
      next.issueCommentCount > prev.issueCommentCount)
  ) {
    const delta = Math.max(1, next.issueCommentCount - prev.issueCommentCount)
    changes.push({
      kind: 'issue_comment',
      summary: `${delta} new PR comment(s)${next.latestIssueCommentPreview ? ` - ${next.latestIssueCommentPreview}` : ''}`,
    })
  }
  return changes
}
