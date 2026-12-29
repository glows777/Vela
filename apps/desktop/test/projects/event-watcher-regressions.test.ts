import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type GhApiRequest,
  type GhApiResponse,
  ProjectEventWatcher,
  type ProjectWatcherEvent,
} from '../../src/main/projects/event-watcher.ts'

const cleanupDirs: string[] = []
const activeWatchers: ProjectEventWatcher[] = []

afterEach(() => {
  for (const w of activeWatchers.splice(0)) w.dispose()
  for (const d of cleanupDirs.splice(0))
    rmSync(d, { recursive: true, force: true })
})

function createTempAgentDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vela-ew-reg-'))
  cleanupDirs.push(dir)
  mkdirSync(join(dir, 'projects', 'alpha'), { recursive: true })
  return dir
}

const publicDns = async () => [{ address: '93.184.216.34', family: 4 }]

function makeItems(startId: number, count: number) {
  return Array.from({ length: count }, (_, idx) => ({
    id: startId + idx,
    user: { login: 'dev' },
    body: `item-${startId + idx}`,
    state: 'COMMENTED',
  }))
}

describe('ProjectEventWatcher Codex P2 regressions', () => {
  test('paginates PR reviews, review comments, issue comments, and check runs beyond 100 items with ETag 304 support', async () => {
    const agentDir = createTempAgentDir()
    const events: ProjectWatcherEvent[] = []
    const seenRequests: GhApiRequest[] = []
    let phase = 0

    const runGhApi = async (req: GhApiRequest): Promise<GhApiResponse> => {
      seenRequests.push(req)
      if (req.endpoint === 'repos/acme/vela/pulls/77') {
        return req.etag
          ? { status: 304, etag: req.etag }
          : {
              status: 200,
              etag: '"pr-77"',
              data: {
                state: 'open',
                merged: false,
                head: { sha: 'sha77' },
                title: 'Big PR',
              },
            }
      }
      // Check runs: 100 passed on page 1, 5 passed on page 2 (phase 2 flips one on page 2 to failure)
      if (
        req.endpoint === 'repos/acme/vela/commits/sha77/check-runs?per_page=100'
      ) {
        if (req.etag === '"ci-p1"') return { status: 304, etag: '"ci-p1"' }
        return {
          status: 200,
          etag: '"ci-p1"',
          hasNextPage: true,
          data: {
            check_runs: Array.from({ length: 100 }, (_, i) => ({
              name: `job-${i + 1}`,
              status: 'completed',
              conclusion: 'success',
            })),
          },
        }
      }
      if (
        req.endpoint ===
        'repos/acme/vela/commits/sha77/check-runs?per_page=100&page=2'
      ) {
        if (phase === 1 && req.etag === '"ci-p2-v1"') {
          return { status: 304, etag: '"ci-p2-v1"' }
        }
        return {
          status: 200,
          etag: phase < 2 ? '"ci-p2-v1"' : '"ci-p2-v2"',
          hasNextPage: false,
          data: {
            check_runs: Array.from({ length: 5 }, (_, i) => ({
              name: `job-${101 + i}`,
              status: 'completed',
              conclusion: phase === 2 && i === 4 ? 'failure' : 'success',
            })),
          },
        }
      }
      // Reviews: 100 on page 1, 5 on page 2 -> 6th review on page 2 in phase 2
      if (req.endpoint === 'repos/acme/vela/pulls/77/reviews?per_page=100') {
        if (req.etag === '"rev-p1"') return { status: 304, etag: '"rev-p1"' }
        return {
          status: 200,
          etag: '"rev-p1"',
          hasNextPage: true,
          data: makeItems(1001, 100),
        }
      }
      if (
        req.endpoint === 'repos/acme/vela/pulls/77/reviews?per_page=100&page=2'
      ) {
        if (phase === 1 && req.etag === '"rev-p2-v1"') {
          return { status: 304, etag: '"rev-p2-v1"' }
        }
        const items = makeItems(1101, phase < 2 ? 5 : 6)
        if (phase === 2) items.at(-1)!.state = 'APPROVED'
        return {
          status: 200,
          etag: phase < 2 ? '"rev-p2-v1"' : '"rev-p2-v2"',
          hasNextPage: false,
          data: items,
        }
      }
      // Review comments: 100 on page 1, 5 on page 2 -> 6th on page 2 in phase 2
      if (req.endpoint === 'repos/acme/vela/pulls/77/comments?per_page=100') {
        if (req.etag === '"rc-p1"') return { status: 304, etag: '"rc-p1"' }
        return {
          status: 200,
          etag: '"rc-p1"',
          hasNextPage: true,
          data: makeItems(2001, 100),
        }
      }
      if (
        req.endpoint === 'repos/acme/vela/pulls/77/comments?per_page=100&page=2'
      ) {
        if (phase === 1 && req.etag === '"rc-p2-v1"') {
          return { status: 304, etag: '"rc-p2-v1"' }
        }
        return {
          status: 200,
          etag: phase < 2 ? '"rc-p2-v1"' : '"rc-p2-v2"',
          hasNextPage: false,
          data: makeItems(2101, phase < 2 ? 5 : 6),
        }
      }
      // Issue comments: 100 on page 1, 5 on page 2 -> 6th on page 2 in phase 2
      if (req.endpoint === 'repos/acme/vela/issues/77/comments?per_page=100') {
        if (req.etag === '"ic-p1"') return { status: 304, etag: '"ic-p1"' }
        return {
          status: 200,
          etag: '"ic-p1"',
          hasNextPage: true,
          data: makeItems(3001, 100),
        }
      }
      if (
        req.endpoint ===
        'repos/acme/vela/issues/77/comments?per_page=100&page=2'
      ) {
        if (phase === 1 && req.etag === '"ic-p2-v1"') {
          return { status: 304, etag: '"ic-p2-v1"' }
        }
        return {
          status: 200,
          etag: phase < 2 ? '"ic-p2-v1"' : '"ic-p2-v2"',
          hasNextPage: false,
          data: makeItems(3101, phase < 2 ? 5 : 6),
        }
      }
      throw new Error(`Unexpected endpoint: ${req.endpoint}`)
    }

    const watcher = new ProjectEventWatcher({
      root: { agentDir },
      runGhApi,
      onEvent: (ev) => {
        events.push(ev)
      },
    })
    activeWatchers.push(watcher)

    const { subscription, currentSnapshot } = await watcher.subscribePrActivity(
      {
        projectSlug: 'alpha',
        threadId: 'thr_1',
        repo: 'acme/vela',
        prNumber: 77,
      },
    )
    expect(currentSnapshot.ciSummary).toBe(
      'success: 105 passed, 0 failed, 0 pending',
    )
    expect(currentSnapshot.latestReviewId).toBe(1105)
    expect(currentSnapshot.reviewCommentCount).toBe(105)
    expect(currentSnapshot.latestReviewCommentId).toBe(2105)
    expect(currentSnapshot.issueCommentCount).toBe(105)
    expect(currentSnapshot.latestIssueCommentId).toBe(3105)

    // Phase 1: every page returns 304 -> zero events
    phase = 1
    seenRequests.length = 0
    expect(
      await watcher.pollSubscriptionNow('alpha', subscription.id),
    ).toBeNull()
    expect(events).toHaveLength(0)
    expect(
      seenRequests.some(
        (r) =>
          r.endpoint.endsWith('/reviews?per_page=100&page=2') &&
          r.etag === '"rev-p2-v1"',
      ),
    ).toBe(true)

    // Phase 2: page 1 stays 304 while page 2 has 106th items + 1 failing check run
    phase = 2
    const emitted = await watcher.pollSubscriptionNow('alpha', subscription.id)
    expect(emitted?.kind).toBe('pr_activity')
    if (emitted?.kind === 'pr_activity') {
      expect(emitted.changes.map((c) => c.kind).sort()).toEqual([
        'ci_status',
        'issue_comment',
        'review_comment',
        'review_state',
      ])
      expect(emitted.snapshot.ciSummary).toBe(
        'failure: 104 passed, 1 failed, 0 pending (job-105)',
      )
      expect(emitted.snapshot.latestReviewId).toBe(1106)
      expect(emitted.snapshot.reviewState).toBe('APPROVED')
      expect(emitted.snapshot.reviewCommentCount).toBe(106)
      expect(emitted.snapshot.latestReviewCommentId).toBe(2106)
      expect(emitted.snapshot.issueCommentCount).toBe(106)
      expect(emitted.snapshot.latestIssueCommentId).toBe(3106)
    }
  })

  test('retains changed URL and PR events until onEvent delivery succeeds', async () => {
    const agentDir = createTempAgentDir()
    let failNextDelivery = true
    const delivered: ProjectWatcherEvent[] = []
    let urlBody = 'v1'
    let urlEtag = '"url-v1"'

    const watcher = new ProjectEventWatcher({
      root: { agentDir },
      dnsLookup: publicDns,
      fetchFn: (async (_input, init) => {
        const inm = new Headers(init?.headers).get('if-none-match')
        if (inm === urlEtag) {
          return new Response(null, { status: 304, headers: { etag: urlEtag } })
        }
        return new Response(urlBody, {
          status: 200,
          headers: { etag: urlEtag },
        })
      }) as typeof fetch,
      onEvent: async (ev) => {
        if (failNextDelivery) {
          failNextDelivery = false
          throw new Error('transient wake delivery failure')
        }
        delivered.push(ev)
      },
    })
    activeWatchers.push(watcher)

    const { subscription: urlSub } = await watcher.watchUrl({
      projectSlug: 'alpha',
      threadId: 'thr_1',
      url: 'https://public.example/retry-test',
    })

    // URL changes to v2, but onEvent throws on first attempt
    urlBody = 'v2'
    urlEtag = '"url-v2"'
    await expect(
      watcher.pollSubscriptionNow('alpha', urlSub.id),
    ).rejects.toThrow(/transient wake delivery failure/i)
    expect(delivered).toHaveLength(0)

    // Next poll must still observe v1 -> v2 and retry delivery
    const retried = await watcher.pollSubscriptionNow('alpha', urlSub.id)
    expect(retried?.kind).toBe('url_changed')
    expect(delivered).toHaveLength(1)

    // Subsequent poll after successful delivery now sees 304 -> null
    expect(await watcher.pollSubscriptionNow('alpha', urlSub.id)).toBeNull()
    expect(delivered).toHaveLength(1)

    // Same delivery-before-commit guarantee for PR activity
    let prMerged = false
    let prEtag = '"pr-open"'
    let failPrDelivery = true
    const prDelivered: ProjectWatcherEvent[] = []
    const prWatcher = new ProjectEventWatcher({
      root: { agentDir },
      runGhApi: async (req) => {
        if (req.endpoint === 'repos/acme/vela/pulls/88') {
          if (req.etag === prEtag) return { status: 304, etag: prEtag }
          return {
            status: 200,
            etag: prEtag,
            data: {
              state: prMerged ? 'closed' : 'open',
              merged: prMerged,
              head: { sha: 'sha88' },
              title: 'Retry PR',
            },
          }
        }
        return { status: 200, data: [] }
      },
      onEvent: async (ev) => {
        if (failPrDelivery) {
          failPrDelivery = false
          throw new Error('transient pr wake failure')
        }
        prDelivered.push(ev)
      },
    })
    activeWatchers.push(prWatcher)

    const { subscription: prSub } = await prWatcher.subscribePrActivity({
      projectSlug: 'alpha',
      threadId: 'thr_2',
      repo: 'acme/vela',
      prNumber: 88,
      events: ['merged'],
    })
    prMerged = true
    prEtag = '"pr-merged"'
    await expect(
      prWatcher.pollSubscriptionNow('alpha', prSub.id),
    ).rejects.toThrow(/transient pr wake failure/i)
    expect(prDelivered).toHaveLength(0)

    const prRetried = await prWatcher.pollSubscriptionNow('alpha', prSub.id)
    expect(prRetried?.kind).toBe('pr_activity')
    expect(prDelivered).toHaveLength(1)
    expect(await prWatcher.pollSubscriptionNow('alpha', prSub.id)).toBeNull()
  })

  test('logs actionable console.error when scheduled polling fails without an onError callback', async () => {
    const agentDir = createTempAgentDir()
    let failFetch = false
    const loggedErrors: unknown[][] = []
    let scheduledCallback: (() => void) | null = null

    const origSetInterval = globalThis.setInterval
    const origClearInterval = globalThis.clearInterval
    const origConsoleError = console.error

    globalThis.setInterval = ((fn: () => void) => {
      scheduledCallback = fn
      return { unref() {} } as unknown as ReturnType<typeof setInterval>
    }) as typeof setInterval
    globalThis.clearInterval = (() => {}) as typeof clearInterval
    console.error = (...args: unknown[]) => {
      loggedErrors.push(args)
    }

    try {
      const watcher = new ProjectEventWatcher({
        root: { agentDir },
        dnsLookup: publicDns,
        fetchFn: (async () => {
          if (failFetch) throw new Error('network unreachable')
          return new Response('ok', { status: 200 })
        }) as typeof fetch,
      })
      activeWatchers.push(watcher)

      await watcher.watchUrl({
        projectSlug: 'alpha',
        threadId: 'thr_1',
        url: 'https://public.example/error-fallback',
      })
      expect(scheduledCallback).not.toBeNull()

      failFetch = true
      scheduledCallback!()
      // Allow the async poll rejection to flush to the .catch fallback
      await new Promise((r) => setTimeout(r, 40))

      expect(loggedErrors.length).toBeGreaterThanOrEqual(1)
      expect(String(loggedErrors[0]?.[0] ?? '')).toMatch(
        /\[ProjectEventWatcher\] Scheduled poll failed for alpha\/urlw_.*network unreachable/,
      )
    } finally {
      globalThis.setInterval = origSetInterval
      globalThis.clearInterval = origClearInterval
      console.error = origConsoleError
    }
  })

  test('start() isolates a corrupt subscriptions.json per project via onError without aborting healthy project startup', async () => {
    const agentDir = createTempAgentDir()
    mkdirSync(join(agentDir, 'projects', 'corrupt-proj'), { recursive: true })
    mkdirSync(join(agentDir, 'projects', 'healthy-proj'), { recursive: true })
    // Corrupt / schema-mismatched subscriptions.json in one project
    writeFileSync(
      join(agentDir, 'projects', 'corrupt-proj', 'subscriptions.json'),
      '{not-valid-json',
      'utf8',
    )

    // Seed a valid subscription in the healthy project first
    const seedWatcher = new ProjectEventWatcher({
      root: { agentDir },
      dnsLookup: publicDns,
      fetchFn: (async () =>
        new Response('v1', { status: 200 })) as typeof fetch,
    })
    activeWatchers.push(seedWatcher)
    const { subscription: healthySub } = await seedWatcher.watchUrl({
      projectSlug: 'healthy-proj',
      threadId: 'thr_ok',
      url: 'https://public.example/healthy-feed',
    })
    seedWatcher.dispose()

    // Restart a fresh watcher: corrupt-proj fails into onError, healthy-proj still restores cleanly!
    const reportedErrors: Array<{ projectSlug?: string; message: string }> = []
    const restarted = new ProjectEventWatcher({
      root: { agentDir },
      dnsLookup: publicDns,
      fetchFn: (async () =>
        new Response('v2', { status: 200 })) as typeof fetch,
      onError: (err, ctx) => {
        reportedErrors.push({
          projectSlug: ctx?.projectSlug,
          message: err.message,
        })
      },
    })
    activeWatchers.push(restarted)

    await restarted.start()

    expect(reportedErrors).toHaveLength(1)
    expect(reportedErrors[0]!.projectSlug).toBe('corrupt-proj')
    const restored = await restarted.listSubscriptions('healthy-proj')
    expect(restored.map((s) => s.id)).toEqual([healthySub.id])
    const change = await restarted.pollSubscriptionNow(
      'healthy-proj',
      healthySub.id,
    )
    expect(change?.kind).toBe('url_changed')
  })
})
