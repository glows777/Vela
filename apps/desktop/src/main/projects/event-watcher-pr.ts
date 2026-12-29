/**
 * Paginated GitHub PR polling (`gh api` + per-page `If-None-Match` ETags)
 * and monotonic snapshot diffing for `ProjectEventWatcher`.
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type {
  GhApiRequest,
  GhApiResponse,
  PrActivityChange,
  PrActivityEventKind,
  PrActivitySnapshot,
} from './event-watcher-helpers.ts'
import {
  assertSafeHeaderValue,
  URL_FETCH_TIMEOUT_MS,
} from './event-watcher-ssrf.ts'

const execFileAsync = promisify(execFile)

const GH_PAGE_SIZE = 100
const MAX_GH_PAGES = 20

export async function defaultRunGhApi(
  req: GhApiRequest,
  signal: AbortSignal,
): Promise<GhApiResponse> {
  const args = ['api', '-i', req.endpoint]
  if (req.etag) {
    args.push('-H', `If-None-Match: ${assertSafeHeaderValue(req.etag, 'etag')}`)
  }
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
  const etag = etagMatch
    ? assertSafeHeaderValue(etagMatch[1]!.trim(), 'gh response etag')
    : status === 304
      ? req.etag
      : undefined
  if (status === 304) return { status: 304, etag }
  const hasNextPage = /^link:[^\r\n]*<[^>]+>\s*;\s*rel="next"/im.test(
    headerBlock,
  )
  const data = body.trim() ? JSON.parse(body) : undefined
  return { status, etag, data, hasNextPage }
}

function pageEndpoint(baseEndpoint: string, page: number): string {
  return page === 1 ? baseEndpoint : `${baseEndpoint}&page=${page}`
}

function highestCachedPage(
  etags: Record<string, string>,
  baseEndpoint: string,
): number {
  const prefix = `${baseEndpoint}&page=`
  let maxPage = 1
  for (const key of Object.keys(etags)) {
    if (!key.startsWith(prefix)) continue
    const n = Number(key.slice(prefix.length))
    if (Number.isInteger(n) && n > maxPage && n <= MAX_GH_PAGES) {
      maxPage = n
    }
  }
  return maxPage
}

function pruneStalePageEtags(
  etags: Record<string, string>,
  baseEndpoint: string,
  keepThroughPage: number,
): void {
  const prefix = `${baseEndpoint}&page=`
  for (const key of Object.keys(etags)) {
    if (!key.startsWith(prefix)) continue
    const n = Number(key.slice(prefix.length))
    if (Number.isInteger(n) && n > keepThroughPage) {
      delete etags[key]
    }
  }
}

async function fetchPaginatedGhPages(params: {
  baseEndpoint: string
  etags: Record<string, string>
  extractItems: (data: unknown) => Array<Record<string, unknown>>
  needAllPagesOnChange: boolean
  prevCount?: number
  callGh: (
    endpoint: string,
    opts?: { skipEtag?: boolean },
  ) => Promise<GhApiResponse>
}): Promise<
  | { changed: false }
  | {
      changed: true
      allItems: Array<Record<string, unknown>>
      totalCount: number
      lastItem: Record<string, unknown> | null
    }
> {
  const {
    baseEndpoint,
    etags,
    extractItems,
    needAllPagesOnChange,
    prevCount,
    callGh,
  } = params
  const cachedMaxPage = highestCachedPage(etags, baseEndpoint)
  const boundaryPage =
    prevCount !== undefined &&
    prevCount >= GH_PAGE_SIZE &&
    prevCount % GH_PAGE_SIZE === 0
      ? Math.min(MAX_GH_PAGES, prevCount / GH_PAGE_SIZE + 1)
      : 1
  const probeThroughPage = Math.max(cachedMaxPage, boundaryPage)

  let anyChanged = false
  let lastNonEmptyPage = 0
  let lastPageVisited = 0
  const pagesByNumber = new Map<number, Array<Record<string, unknown>>>()

  for (let page = 1; page <= MAX_GH_PAGES; page++) {
    const ep = pageEndpoint(baseEndpoint, page)
    const hadCachedPage = page <= cachedMaxPage
    const res = await callGh(ep, { skipEtag: anyChanged })
    if (res.status === 304) {
      lastPageVisited = page
      if (page < probeThroughPage) continue
      break
    }
    const items = extractItems(res.data)
    if (page > 1 && items.length === 0 && !anyChanged && !hadCachedPage) {
      delete etags[ep]
      break
    }
    anyChanged = true
    lastPageVisited = page
    pagesByNumber.set(page, items)
    if (items.length > 0) {
      lastNonEmptyPage = page
    } else if (page > 1) {
      delete etags[ep]
    }
    const hasMore = res.hasNextPage ?? items.length >= GH_PAGE_SIZE
    if (hasMore && page < MAX_GH_PAGES) continue
    break
  }

  if (!anyChanged) return { changed: false }

  // If the last page became empty after deletions while earlier pages were 304, fetch the preceding page
  if (lastNonEmptyPage === 0 && lastPageVisited > 1) {
    for (let q = lastPageVisited - 1; q >= 1; q--) {
      if (!pagesByNumber.has(q)) {
        const res = await callGh(pageEndpoint(baseEndpoint, q), {
          skipEtag: true,
        })
        pagesByNumber.set(q, extractItems(res.data))
      }
      if ((pagesByNumber.get(q)?.length ?? 0) > 0) {
        lastNonEmptyPage = q
        break
      }
    }
  }

  pruneStalePageEtags(
    etags,
    baseEndpoint,
    lastNonEmptyPage > 0 ? lastNonEmptyPage : 1,
  )
  // If multi-page responses omitted a tail ETag, drop page-1 ETag so the next poll walks all pages
  if (
    lastNonEmptyPage > 1 &&
    !etags[pageEndpoint(baseEndpoint, lastNonEmptyPage)]
  ) {
    delete etags[baseEndpoint]
  }

  if (needAllPagesOnChange) {
    const allItems: Array<Record<string, unknown>> = []
    for (let q = 1; q <= lastNonEmptyPage; q++) {
      let pageItems = pagesByNumber.get(q)
      if (!pageItems) {
        const res = await callGh(pageEndpoint(baseEndpoint, q), {
          skipEtag: true,
        })
        pageItems = extractItems(res.data)
        pagesByNumber.set(q, pageItems)
      }
      allItems.push(...pageItems)
    }
    return {
      changed: true,
      allItems,
      totalCount: allItems.length,
      lastItem: allItems.at(-1) ?? null,
    }
  }

  let totalCount = 0
  for (let q = 1; q <= lastNonEmptyPage; q++) {
    totalCount += pagesByNumber.get(q)?.length ?? GH_PAGE_SIZE
  }
  const tailItems =
    lastNonEmptyPage > 0 ? (pagesByNumber.get(lastNonEmptyPage) ?? []) : []
  return {
    changed: true,
    allItems: tailItems,
    totalCount,
    lastItem: tailItems.at(-1) ?? null,
  }
}

function extractArrayItems(raw: unknown): Array<Record<string, unknown>> {
  return Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : []
}

function extractCheckRuns(raw: unknown): Array<Record<string, unknown>> {
  return Array.isArray((raw as { check_runs?: unknown })?.check_runs)
    ? (raw as { check_runs: Array<Record<string, unknown>> }).check_runs
    : []
}

function summarizeCheckRuns(runs: Array<Record<string, unknown>>): {
  ciStatus: string
  ciSummary: string
} {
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

function summarizeLatestComment(
  count: number,
  last: Record<string, unknown> | null,
): {
  count: number
  latestId: number | null
  latestPreview: string | null
} {
  if (count === 0 || !last) {
    return { count: 0, latestId: null, latestPreview: null }
  }
  const author =
    typeof (last.user as { login?: unknown } | undefined)?.login === 'string'
      ? (last.user as { login: string }).login
      : 'unknown'
  const body = snippet(last.body)
  return {
    count,
    latestId: typeof last.id === 'number' ? last.id : null,
    latestPreview: body ? `${author}: ${body}` : `${author} commented`,
  }
}

function summarizeLatestReview(last: Record<string, unknown> | null): {
  reviewState: string | null
  latestReviewId: number | null
} {
  if (!last) return { reviewState: null, latestReviewId: null }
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
  const callGh = async (endpoint: string, opts?: { skipEtag?: boolean }) => {
    const res = await runGhApi(
      { endpoint, etag: opts?.skipEtag ? undefined : etags[endpoint] },
      signal,
    )
    if (res.etag) {
      etags[endpoint] = assertSafeHeaderValue(res.etag, 'gh response etag')
    } else if (res.status !== 304) {
      delete etags[endpoint]
    }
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
    const ciPages = await fetchPaginatedGhPages({
      baseEndpoint: `repos/${repo}/commits/${headSha}/check-runs?per_page=${GH_PAGE_SIZE}`,
      etags,
      extractItems: extractCheckRuns,
      needAllPagesOnChange: true,
      callGh,
    })
    if (ciPages.changed) {
      ;({ ciStatus, ciSummary } = summarizeCheckRuns(ciPages.allItems))
    }
  }

  let reviewState = prev?.reviewState ?? null
  let latestReviewId = prev?.latestReviewId ?? null
  if (subscribed.has('review_state')) {
    const revPages = await fetchPaginatedGhPages({
      baseEndpoint: `repos/${repo}/pulls/${prNumber}/reviews?per_page=${GH_PAGE_SIZE}`,
      etags,
      extractItems: extractArrayItems,
      needAllPagesOnChange: false,
      callGh,
    })
    if (revPages.changed) {
      ;({ reviewState, latestReviewId } = summarizeLatestReview(
        revPages.lastItem,
      ))
    }
  }

  let reviewCommentCount = prev?.reviewCommentCount ?? 0
  let latestReviewCommentId = prev?.latestReviewCommentId ?? null
  let latestReviewCommentPreview = prev?.latestReviewCommentPreview ?? null
  if (subscribed.has('review_comment')) {
    const rcPages = await fetchPaginatedGhPages({
      baseEndpoint: `repos/${repo}/pulls/${prNumber}/comments?per_page=${GH_PAGE_SIZE}`,
      etags,
      extractItems: extractArrayItems,
      needAllPagesOnChange: false,
      prevCount: prev?.reviewCommentCount,
      callGh,
    })
    if (rcPages.changed) {
      const rc = summarizeLatestComment(rcPages.totalCount, rcPages.lastItem)
      reviewCommentCount = rc.count
      latestReviewCommentId = rc.latestId
      latestReviewCommentPreview = rc.latestPreview
    }
  }

  let issueCommentCount = prev?.issueCommentCount ?? 0
  let latestIssueCommentId = prev?.latestIssueCommentId ?? null
  let latestIssueCommentPreview = prev?.latestIssueCommentPreview ?? null
  if (subscribed.has('issue_comment')) {
    const icPages = await fetchPaginatedGhPages({
      baseEndpoint: `repos/${repo}/issues/${prNumber}/comments?per_page=${GH_PAGE_SIZE}`,
      etags,
      extractItems: extractArrayItems,
      needAllPagesOnChange: false,
      prevCount: prev?.issueCommentCount,
      callGh,
    })
    if (icPages.changed) {
      const ic = summarizeLatestComment(icPages.totalCount, icPages.lastItem)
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
  const hasNewReview =
    next.latestReviewId !== null &&
    (prev.latestReviewId === null || next.latestReviewId > prev.latestReviewId)
  const sameReviewStateChanged =
    next.latestReviewId !== null &&
    next.latestReviewId === prev.latestReviewId &&
    next.reviewState !== prev.reviewState
  const unindexedReviewStateChanged =
    next.latestReviewId === null &&
    prev.latestReviewId === null &&
    next.reviewState !== prev.reviewState
  if (
    allowed.has('review_state') &&
    (hasNewReview || sameReviewStateChanged || unindexedReviewStateChanged)
  ) {
    changes.push({
      kind: 'review_state',
      summary: `Review state updated: ${next.reviewState ?? 'unknown'}`,
    })
  }
  const hasNewReviewComment =
    (next.latestReviewCommentId !== null &&
      (prev.latestReviewCommentId === null ||
        next.latestReviewCommentId > prev.latestReviewCommentId)) ||
    next.reviewCommentCount > prev.reviewCommentCount
  if (allowed.has('review_comment') && hasNewReviewComment) {
    const delta = Math.max(1, next.reviewCommentCount - prev.reviewCommentCount)
    changes.push({
      kind: 'review_comment',
      summary: `${delta} new review comment(s)${next.latestReviewCommentPreview ? ` - ${next.latestReviewCommentPreview}` : ''}`,
    })
  }
  const hasNewIssueComment =
    (next.latestIssueCommentId !== null &&
      (prev.latestIssueCommentId === null ||
        next.latestIssueCommentId > prev.latestIssueCommentId)) ||
    next.issueCommentCount > prev.issueCommentCount
  if (allowed.has('issue_comment') && hasNewIssueComment) {
    const delta = Math.max(1, next.issueCommentCount - prev.issueCommentCount)
    changes.push({
      kind: 'issue_comment',
      summary: `${delta} new PR comment(s)${next.latestIssueCommentPreview ? ` - ${next.latestIssueCommentPreview}` : ''}`,
    })
  }
  return changes
}
