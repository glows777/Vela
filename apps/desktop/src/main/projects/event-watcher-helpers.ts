/**
 * Pure stateless validation, schema, and cap helpers for `ProjectEventWatcher`.
 */

import { lstat } from 'node:fs/promises'
import {
  assertSafeHeaderValue,
  parseSafeWatchUrlSyntax,
} from './event-watcher-ssrf.ts'
import { assertContainedPath } from './paths.ts'

export const MIN_WATCH_INTERVAL_SEC = 30
export const MAX_WATCH_INTERVAL_SEC = 3600
export const DEFAULT_WATCH_INTERVAL_SEC = 60
export const DEFAULT_PR_POLL_INTERVAL_SEC = 45
export const SUBSCRIPTIONS_FILE_VERSION = 1
export const MAX_SUBSCRIPTIONS_PER_THREAD = 10
export const MAX_SUBSCRIPTIONS_PER_PROJECT = 30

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
  hasNextPage?: boolean
}

type PersistedSubscriptionsFile = {
  version: 1
  subscriptions: ProjectSubscriptionRecord[]
}

const VALID_PR_EVENTS = new Set<string>(PR_ACTIVITY_EVENT_KINDS)

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

function isNullableString(v: unknown): v is string | null {
  return v === null || typeof v === 'string'
}

function isNullableFiniteNumber(v: unknown): v is number | null {
  return v === null || (typeof v === 'number' && Number.isFinite(v))
}

function assertValidPrSnapshot(
  raw: unknown,
  filePath: string,
  index: number,
): void {
  if (!isPlainObject(raw)) {
    throw new Error(
      `Invalid PR subscription entry #${index} in ${filePath}: snapshot must be an object.`,
    )
  }
  const ok =
    typeof raw.state === 'string' &&
    typeof raw.merged === 'boolean' &&
    isNullableString(raw.headSha) &&
    typeof raw.title === 'string' &&
    isNullableString(raw.ciStatus) &&
    typeof raw.ciSummary === 'string' &&
    isNullableString(raw.reviewState) &&
    isNullableFiniteNumber(raw.latestReviewId) &&
    typeof raw.reviewCommentCount === 'number' &&
    Number.isFinite(raw.reviewCommentCount) &&
    raw.reviewCommentCount >= 0 &&
    isNullableFiniteNumber(raw.latestReviewCommentId) &&
    isNullableString(raw.latestReviewCommentPreview) &&
    typeof raw.issueCommentCount === 'number' &&
    Number.isFinite(raw.issueCommentCount) &&
    raw.issueCommentCount >= 0 &&
    isNullableFiniteNumber(raw.latestIssueCommentId) &&
    isNullableString(raw.latestIssueCommentPreview)
  if (!ok) {
    throw new Error(
      `Invalid PR subscription entry #${index} in ${filePath}: malformed snapshot fields.`,
    )
  }
}

function assertValidPersistedSubscription(
  item: unknown,
  filePath: string,
  index: number,
  expectedProjectSlug?: string,
): ProjectSubscriptionRecord {
  if (!isPlainObject(item)) {
    throw new Error(
      `Invalid subscription entry #${index} in ${filePath}: expected object.`,
    )
  }
  const s = item
  if (
    typeof s.id !== 'string' ||
    !s.id.trim() ||
    typeof s.projectSlug !== 'string' ||
    !s.projectSlug.trim() ||
    typeof s.threadId !== 'string' ||
    typeof s.intervalSec !== 'number' ||
    !Number.isFinite(s.intervalSec) ||
    s.intervalSec < MIN_WATCH_INTERVAL_SEC ||
    s.intervalSec > MAX_WATCH_INTERVAL_SEC ||
    typeof s.createdAt !== 'number' ||
    !Number.isFinite(s.createdAt) ||
    !isNullableFiniteNumber(s.lastPolledAt)
  ) {
    throw new Error(
      `Invalid subscription entry #${index} in ${filePath}: missing or out-of-range core fields.`,
    )
  }
  if (
    expectedProjectSlug !== undefined &&
    s.projectSlug !== expectedProjectSlug
  ) {
    throw new Error(
      `Invalid subscription entry #${index} in ${filePath}: mismatched projectSlug "${s.projectSlug}" (expected "${expectedProjectSlug}").`,
    )
  }
  assertValidThreadId(s.threadId)
  if (s.kind === 'pr') {
    if (
      typeof s.repo !== 'string' ||
      typeof s.prNumber !== 'number' ||
      !Array.isArray(s.events) ||
      !s.events.every((ev) => typeof ev === 'string') ||
      !isPlainObject(s.etags)
    ) {
      throw new Error(`Invalid PR subscription entry #${index} in ${filePath}.`)
    }
    assertValidRepo(s.repo)
    assertValidPrNumber(s.prNumber)
    normalizePrEvents(s.events)
    for (const [k, v] of Object.entries(s.etags)) {
      if (typeof v !== 'string') {
        throw new Error(
          `Invalid PR subscription entry #${index} in ${filePath}: etag for "${k}" must be a string.`,
        )
      }
      assertSafeHeaderValue(v, `persisted etag "${k}"`)
    }
    assertValidPrSnapshot(s.snapshot, filePath, index)
    return s as unknown as PrActivitySubscription
  }
  if (s.kind === 'url') {
    if (
      typeof s.url !== 'string' ||
      typeof s.lastStatus !== 'number' ||
      !Number.isInteger(s.lastStatus) ||
      s.lastStatus < 0 ||
      typeof s.lastHash !== 'string' ||
      (s.matchHint !== undefined && typeof s.matchHint !== 'string') ||
      (s.lastEtag !== undefined && typeof s.lastEtag !== 'string')
    ) {
      throw new Error(
        `Invalid URL subscription entry #${index} in ${filePath}.`,
      )
    }
    parseSafeWatchUrlSyntax(s.url)
    if (s.lastEtag !== undefined) {
      assertSafeHeaderValue(s.lastEtag, 'persisted lastEtag')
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
  expectedProjectSlug?: string,
): PersistedSubscriptionsFile {
  if (!isPlainObject(raw)) {
    throw new Error(
      `Invalid subscriptions file at ${filePath}: expected JSON object.`,
    )
  }
  const rec = raw
  if (
    rec.version !== SUBSCRIPTIONS_FILE_VERSION ||
    !Array.isArray(rec.subscriptions)
  ) {
    throw new Error(
      `Invalid subscriptions file at ${filePath}: expected { version: 1, subscriptions: [] }.`,
    )
  }
  const subscriptions = rec.subscriptions.map((entry, idx) =>
    assertValidPersistedSubscription(entry, filePath, idx, expectedProjectSlug),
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

export async function assertExistingProjectDir(
  projectsRoot: string,
  projectDir: string,
  projectSlug: string,
): Promise<void> {
  assertContainedPath(projectsRoot, projectDir)
  let stat: Awaited<ReturnType<typeof lstat>>
  try {
    stat = await lstat(projectDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new Error(
        `Project "${projectSlug}" does not exist at ${projectDir}.`,
      )
    }
    throw error
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Project path "${projectDir}" is not a regular directory.`)
  }
}

export function assertSubscriptionCaps(
  subscriptions: readonly ProjectSubscriptionRecord[],
  threadId: string,
  replacingId?: string,
): void {
  const active = replacingId
    ? subscriptions.filter((s) => s.id !== replacingId)
    : subscriptions
  if (active.length >= MAX_SUBSCRIPTIONS_PER_PROJECT) {
    throw new Error(
      `Project subscription limit reached (max ${MAX_SUBSCRIPTIONS_PER_PROJECT} active subscriptions per project). Unsubscribe unused watches first.`,
    )
  }
  if (
    active.filter((s) => s.threadId === threadId).length >=
    MAX_SUBSCRIPTIONS_PER_THREAD
  ) {
    throw new Error(
      `Thread subscription limit reached (max ${MAX_SUBSCRIPTIONS_PER_THREAD} active subscriptions per thread). Unsubscribe unused watches first.`,
    )
  }
}

export function buildPrActivityEvent(
  current: PrActivitySubscription,
  changes: PrActivityChange[],
  snapshot: PrActivitySnapshot,
  timestamp: number,
): ProjectWatcherEvent | null {
  if (changes.length === 0) return null
  return {
    kind: 'pr_activity',
    projectSlug: current.projectSlug,
    threadId: current.threadId,
    subscriptionId: current.id,
    repo: current.repo,
    prNumber: current.prNumber,
    changes,
    snapshot,
    timestamp,
  }
}

export function buildUrlChangedEvent(
  current: UrlWatchSubscription,
  res: { status: number; etag?: string; hash?: string },
  timestamp: number,
): { event: ProjectWatcherEvent | null; nextHash: string } {
  const nextHash = res.hash ?? current.lastHash
  const changed =
    res.status !== current.lastStatus || nextHash !== current.lastHash
  if (!changed) return { event: null, nextHash }
  return {
    nextHash,
    event: {
      kind: 'url_changed',
      projectSlug: current.projectSlug,
      threadId: current.threadId,
      subscriptionId: current.id,
      url: current.url,
      ...(current.matchHint ? { matchHint: current.matchHint } : {}),
      previousStatus: current.lastStatus,
      status: res.status,
      previousHash: current.lastHash,
      hash: nextHash,
      ...(res.etag ? { etag: res.etag } : {}),
      timestamp,
    },
  }
}

export function applyUrlPollPatch(
  sub: ProjectSubscriptionRecord,
  update: {
    timestamp: number
    status: number
    etag?: string
    nextHash: string
  },
): ProjectSubscriptionRecord {
  if (sub.kind !== 'url') return sub
  const { lastEtag: _staleEtag, ...rest } = sub
  return {
    ...rest,
    lastPolledAt: update.timestamp,
    lastStatus: update.status,
    ...(update.etag ? { lastEtag: update.etag } : {}),
    lastHash: update.nextHash,
  }
}
