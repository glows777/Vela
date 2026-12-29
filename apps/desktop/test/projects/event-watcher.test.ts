import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_PR_POLL_INTERVAL_SEC,
  DEFAULT_WATCH_INTERVAL_SEC,
  type GhApiRequest,
  type GhApiResponse,
  MAX_SUBSCRIPTIONS_PER_PROJECT,
  MAX_SUBSCRIPTIONS_PER_THREAD,
  MAX_URL_BODY_BYTES,
  MAX_WATCH_INTERVAL_SEC,
  MIN_WATCH_INTERVAL_SEC,
  PR_ACTIVITY_EVENT_KINDS,
  type PrActivityChange,
  ProjectEventWatcher,
  type ProjectWatcherEvent,
  URL_FETCH_TIMEOUT_MS,
} from '../../src/main/projects/event-watcher.ts'

const cleanupDirs: string[] = []
const activeWatchers: ProjectEventWatcher[] = []

afterEach(() => {
  for (const w of activeWatchers.splice(0)) {
    w.dispose()
  }
  for (const d of cleanupDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true })
  }
})

function createTempAgentDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vela-event-watcher-'))
  cleanupDirs.push(dir)
  mkdirSync(join(dir, 'projects', 'alpha'), { recursive: true })
  return dir
}

const publicDns = async () => [{ address: '93.184.216.34', family: 4 }]

describe('ProjectEventWatcher PR activity & URL watching', () => {
  test('PR polling caches per-endpoint ETags, handles 304, and diffs CI/reviews/comments/merge/close', async () => {
    const agentDir = createTempAgentDir()
    const events: ProjectWatcherEvent[] = []
    const ghCalls: GhApiRequest[] = []

    let phase = 0
    const runGhApi = async (req: GhApiRequest): Promise<GhApiResponse> => {
      ghCalls.push(req)
      if (req.endpoint === 'repos/acme/vela/pulls/42') {
        if (phase === 0) {
          return {
            status: 200,
            etag: '"pr-v1"',
            data: {
              state: 'open',
              merged: false,
              head: { sha: 'abc123' },
              title: 'Ship v3',
            },
          }
        }
        if (phase === 1 && req.etag === '"pr-v1"')
          return { status: 304, etag: '"pr-v1"' }
        if (phase === 2) {
          return {
            status: 200,
            etag: '"pr-v2"',
            data: {
              state: 'closed',
              merged: true,
              head: { sha: 'abc123' },
              title: 'Ship v3',
            },
          }
        }
      }
      if (
        req.endpoint ===
        'repos/acme/vela/commits/abc123/check-runs?per_page=100'
      ) {
        if (phase === 0) {
          return {
            status: 200,
            etag: '"ci-v1"',
            data: {
              check_runs: [
                { name: 'typecheck', status: 'in_progress', conclusion: null },
              ],
            },
          }
        }
        if (phase === 1 && req.etag === '"ci-v1"')
          return { status: 304, etag: '"ci-v1"' }
        return {
          status: 200,
          etag: '"ci-v2"',
          data: {
            check_runs: [
              { name: 'typecheck', status: 'completed', conclusion: 'failure' },
            ],
          },
        }
      }
      if (req.endpoint === 'repos/acme/vela/pulls/42/reviews?per_page=100') {
        if (phase < 2)
          return req.etag
            ? { status: 304, etag: req.etag }
            : { status: 200, etag: '"rev-v1"', data: [] }
        return {
          status: 200,
          etag: '"rev-v2"',
          data: [{ id: 700, state: 'APPROVED' }],
        }
      }
      if (req.endpoint === 'repos/acme/vela/pulls/42/comments?per_page=100') {
        if (phase < 2)
          return req.etag
            ? { status: 304, etag: req.etag }
            : { status: 200, etag: '"rc-v1"', data: [] }
        return {
          status: 200,
          etag: '"rc-v2"',
          data: [
            { id: 801, user: { login: 'liam' }, body: 'Fix null check here' },
          ],
        }
      }
      if (req.endpoint === 'repos/acme/vela/issues/42/comments?per_page=100') {
        if (phase < 2)
          return req.etag
            ? { status: 304, etag: req.etag }
            : { status: 200, etag: '"ic-v1"', data: [] }
        return {
          status: 200,
          etag: '"ic-v2"',
          data: [{ id: 901, user: { login: 'codex' }, body: 'LGTM after fix' }],
        }
      }
      throw new Error(`Unexpected gh endpoint: ${req.endpoint}`)
    }

    let nowMs = 1_700_000_000_000
    const watcher = new ProjectEventWatcher({
      root: { agentDir },
      runGhApi,
      onEvent: (ev) => {
        events.push(ev)
      },
      now: () => ++nowMs,
    })
    activeWatchers.push(watcher)

    expect(PR_ACTIVITY_EVENT_KINDS).toHaveLength(6)
    expect(DEFAULT_PR_POLL_INTERVAL_SEC).toBe(45)

    const { subscription, currentSnapshot } = await watcher.subscribePrActivity(
      {
        projectSlug: 'alpha',
        threadId: 'thr_1',
        repo: 'acme/vela',
        prNumber: 42,
      },
    )
    expect(currentSnapshot.ciStatus).toBe('pending')
    expect(subscription.etags['repos/acme/vela/pulls/42']).toBe('"pr-v1"')

    // Phase 1: all endpoints return 304 -> zero events emitted
    phase = 1
    const noChange = await watcher.pollSubscriptionNow('alpha', subscription.id)
    expect(noChange).toBeNull()
    expect(events).toHaveLength(0)
    expect(
      ghCalls.some(
        (c) =>
          c.endpoint === 'repos/acme/vela/pulls/42' && c.etag === '"pr-v1"',
      ),
    ).toBe(true)

    // Phase 2: CI fails, review approved, review + issue comments arrive, PR merged
    phase = 2
    const emitted = await watcher.pollSubscriptionNow('alpha', subscription.id)
    expect(emitted?.kind).toBe('pr_activity')
    expect(events).toHaveLength(1)
    if (emitted?.kind === 'pr_activity') {
      const changes: PrActivityChange[] = emitted.changes
      const kinds = changes.map((c) => c.kind).sort()
      expect(kinds).toEqual([
        'ci_status',
        'issue_comment',
        'merged',
        'review_comment',
        'review_state',
      ])
    }

    // P1 #4 regression: deleting a review/issue comment or review must NOT emit false "new comment" event
    let delPhase = 0
    const delEvents: ProjectWatcherEvent[] = []
    const delWatcher = new ProjectEventWatcher({
      root: { agentDir },
      onEvent: (ev) => {
        delEvents.push(ev)
      },
      runGhApi: async (req): Promise<GhApiResponse> => {
        if (req.endpoint.endsWith('/pulls/99')) {
          return {
            status: 200,
            data: {
              state: 'open',
              merged: false,
              head: { sha: 'sha99' },
              title: 'Delete test',
            },
          }
        }
        if (req.endpoint.includes('/check-runs')) {
          return { status: 200, data: { check_runs: [] } }
        }
        if (req.endpoint.includes('/reviews')) {
          return {
            status: 200,
            data:
              delPhase === 0
                ? [
                    { id: 10, state: 'COMMENTED' },
                    { id: 11, state: 'APPROVED' },
                  ]
                : [{ id: 10, state: 'COMMENTED' }],
          }
        }
        if (req.endpoint.includes('/pulls/99/comments')) {
          return {
            status: 200,
            data:
              delPhase === 0
                ? [
                    { id: 801, user: { login: 'u' }, body: 'older' },
                    { id: 802, user: { login: 'u' }, body: 'deleted-later' },
                  ]
                : [{ id: 801, user: { login: 'u' }, body: 'older' }],
          }
        }
        return {
          status: 200,
          data:
            delPhase === 0
              ? [
                  { id: 901, user: { login: 'u' }, body: 'first' },
                  { id: 902, user: { login: 'u' }, body: 'deleted-later' },
                ]
              : [{ id: 901, user: { login: 'u' }, body: 'first' }],
        }
      },
    })
    activeWatchers.push(delWatcher)
    const subDel = await delWatcher.subscribePrActivity({
      projectSlug: 'alpha',
      threadId: 'thr_del',
      repo: 'acme/vela',
      prNumber: 99,
    })
    delPhase = 1
    expect(
      await delWatcher.pollSubscriptionNow('alpha', subDel.subscription.id),
    ).toBeNull()
    expect(delEvents).toHaveLength(0)
    expect(
      await delWatcher.unsubscribePrActivity(
        'alpha',
        'thr_del',
        subDel.subscription.id,
      ),
    ).toBe(true)

    // Wrong threadId cannot unsubscribe
    expect(
      await watcher.unsubscribePrActivity(
        'alpha',
        'thr_other',
        subscription.id,
      ),
    ).toBe(false)
    expect(
      await watcher.unsubscribePrActivity('alpha', 'thr_1', subscription.id),
    ).toBe(true)
    expect(await watcher.listSubscriptions('alpha')).toHaveLength(0)
  })

  test('URL watch detects body/status changes, honors ETag 304, bounds body to 64 KiB, clamps interval, and blocks SSRF redirects', async () => {
    const agentDir = createTempAgentDir()
    const events: ProjectWatcherEvent[] = []
    let bodyPayload = 'v1-deploy-pending'
    let statusCode = 200
    let etagHeader: string | null = '"u-v1"'
    const seenHeaders: Array<string | null> = []

    const fetchFn = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = typeof input === 'string' ? input : input.toString()
      const headers = new Headers(init?.headers)
      seenHeaders.push(headers.get('if-none-match'))
      if (url === 'https://public.example/redirect-ssrf') {
        return new Response(null, {
          status: 302,
          headers: { location: 'http://169.254.169.254/latest/meta-data' },
        })
      }
      if (url === 'https://public.example/huge') {
        return new Response('A'.repeat(MAX_URL_BODY_BYTES + 40_000), {
          status: 200,
        })
      }
      if (etagHeader && headers.get('if-none-match') === etagHeader) {
        return new Response(null, {
          status: 304,
          headers: { etag: etagHeader },
        })
      }
      return new Response(bodyPayload, {
        status: statusCode,
        headers: etagHeader ? { etag: etagHeader } : {},
      })
    }) as typeof fetch

    const watcher = new ProjectEventWatcher({
      root: { agentDir },
      fetchFn,
      dnsLookup: publicDns,
      urlFetchTimeoutMs: URL_FETCH_TIMEOUT_MS,
      onEvent: (ev) => {
        events.push(ev)
      },
    })
    activeWatchers.push(watcher)

    // Redirect to metadata IP must fail loudly
    await expect(
      watcher.watchUrl({
        projectSlug: 'alpha',
        threadId: 'thr_1',
        url: 'https://public.example/redirect-ssrf',
      }),
    ).rejects.toThrow(/SSRF/i)

    // Interval clamping [30, 3600] & default 60
    const lowClamp = await watcher.watchUrl({
      projectSlug: 'alpha',
      threadId: 'thr_1',
      url: 'https://public.example/deploy',
      intervalSec: 5,
      matchHint: 'Wait for deploy ready',
    })
    expect(lowClamp.subscription.intervalSec).toBe(MIN_WATCH_INTERVAL_SEC)
    expect(lowClamp.initialStatus).toBe(200)
    expect(lowClamp.initialEtagOrHash).toBe('"u-v1"')

    const highClamp = await watcher.watchUrl({
      projectSlug: 'alpha',
      threadId: 'thr_1',
      url: 'https://public.example/huge',
      intervalSec: 99_999,
    })
    expect(highClamp.subscription.intervalSec).toBe(MAX_WATCH_INTERVAL_SEC)
    expect(highClamp.initialEtagOrHash.length).toBe(64) // bounded SHA-256 hex

    const defaultInt = await watcher.watchUrl({
      projectSlug: 'alpha',
      threadId: 'thr_2',
      url: 'https://public.example/default',
    })
    expect(defaultInt.subscription.intervalSec).toBe(DEFAULT_WATCH_INTERVAL_SEC)

    // Unchanged ETag -> 304 -> no event
    expect(
      await watcher.pollSubscriptionNow('alpha', lowClamp.subscription.id),
    ).toBeNull()
    expect(seenHeaders.includes('"u-v1"')).toBe(true)

    // Content & status change -> emits url_changed
    bodyPayload = 'v2-deploy-ready'
    statusCode = 201
    etagHeader = '"u-v2"'
    const ev = await watcher.pollSubscriptionNow(
      'alpha',
      lowClamp.subscription.id,
    )
    expect(ev?.kind).toBe('url_changed')
    expect(events).toHaveLength(1)
    if (ev?.kind === 'url_changed') {
      expect(ev.previousStatus).toBe(200)
      expect(ev.status).toBe(201)
      expect(ev.matchHint).toBe('Wait for deploy ready')
      expect(ev.hash).not.toBe(ev.previousHash)
    }

    // P1 #3 regression: when server stops returning ETag, stale lastEtag MUST be cleared
    bodyPayload = 'v3-no-etag'
    statusCode = 200
    etagHeader = null
    seenHeaders.length = 0
    const evNoEtag = await watcher.pollSubscriptionNow(
      'alpha',
      lowClamp.subscription.id,
    )
    expect(evNoEtag?.kind).toBe('url_changed')
    const afterNoEtag = (
      await watcher.listSubscriptions('alpha', 'thr_1')
    ).find((s) => s.id === lowClamp.subscription.id)
    expect(
      afterNoEtag?.kind === 'url' ? afterNoEtag.lastEtag : 'wrong',
    ).toBeUndefined()
    seenHeaders.length = 0
    await watcher.pollSubscriptionNow('alpha', lowClamp.subscription.id)
    expect(seenHeaders).toEqual([null])

    expect(
      await watcher.unwatchUrl('alpha', 'thr_wrong', lowClamp.subscription.id),
    ).toBe(false)
    expect(
      await watcher.unwatchUrl('alpha', 'thr_1', lowClamp.subscription.id),
    ).toBe(true)
  })

  test('enforces per-thread (10) & per-project (30) caps, restores on restart, and cleans up per thread/project', async () => {
    const agentDir = createTempAgentDir()
    const fetchFn = (async () =>
      new Response('ok', { status: 200 })) as typeof fetch

    const watcher1 = new ProjectEventWatcher({
      root: { agentDir },
      fetchFn,
      dnsLookup: publicDns,
    })
    activeWatchers.push(watcher1)

    // Fill 3 threads x 10 subscriptions = 30 (project cap)
    for (let t = 1; t <= 3; t++) {
      for (let i = 1; i <= MAX_SUBSCRIPTIONS_PER_THREAD; i++) {
        await watcher1.watchUrl({
          projectSlug: 'alpha',
          threadId: `thr_${t}`,
          url: `https://public.example/t${t}/item-${i}`,
        })
      }
      // 11th on same thread hits per-thread cap (or project cap on t=3)
      await expect(
        watcher1.watchUrl({
          projectSlug: 'alpha',
          threadId: `thr_${t}`,
          url: `https://public.example/t${t}/overflow`,
        }),
      ).rejects.toThrow(/subscription limit reached/i)
    }

    // 31st on a brand-new 4th thread hits per-project cap (30) BEFORE making outbound fetch
    let outboundCallsAfterCap = 0
    const cappedWatcher = new ProjectEventWatcher({
      root: { agentDir },
      fetchFn: (async () => {
        outboundCallsAfterCap++
        return new Response('ok', { status: 200 })
      }) as typeof fetch,
      dnsLookup: publicDns,
    })
    activeWatchers.push(cappedWatcher)
    expect(await watcher1.listSubscriptions('alpha')).toHaveLength(
      MAX_SUBSCRIPTIONS_PER_PROJECT,
    )
    await expect(
      cappedWatcher.watchUrl({
        projectSlug: 'alpha',
        threadId: 'thr_4',
        url: 'https://public.example/t4/item-1',
      }),
    ).rejects.toThrow(/Project subscription limit reached/i)
    expect(outboundCallsAfterCap).toBe(0)

    watcher1.dispose()

    // Restart into a fresh watcher instance -> restores persisted subscriptions.json
    const watcher2 = new ProjectEventWatcher({
      root: { agentDir },
      fetchFn,
      dnsLookup: publicDns,
    })
    activeWatchers.push(watcher2)
    await watcher2.start()

    expect(await watcher2.listSubscriptions('alpha')).toHaveLength(30)
    expect(await watcher2.listSubscriptions('alpha', 'thr_2')).toHaveLength(10)

    const removedThread = await watcher2.clearThreadSubscriptions(
      'alpha',
      'thr_2',
    )
    expect(removedThread).toBe(10)
    expect(await watcher2.listSubscriptions('alpha', 'thr_2')).toHaveLength(0)
    expect(await watcher2.listSubscriptions('alpha')).toHaveLength(20)

    const removedProject = await watcher2.clearProjectSubscriptions('alpha')
    expect(removedProject).toBe(20)
    expect(await watcher2.listSubscriptions('alpha')).toHaveLength(0)

    // After dispose, polling is a safe no-op and new watches are rejected
    watcher2.dispose()
    expect(
      await watcher2.pollSubscriptionNow('alpha', 'nonexistent'),
    ).toBeNull()
    await expect(
      watcher2.watchUrl({
        projectSlug: 'alpha',
        threadId: 'thr_1',
        url: 'https://public.example/after-dispose',
      }),
    ).rejects.toThrow(/disposed/i)
  })

  test('fails closed on symlinked projectsRoot and corrupt subscriptions.json entries', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vela-ew-sec-'))
    cleanupDirs.push(dir)
    const outside = mkdtempSync(join(tmpdir(), 'vela-ew-outside-'))
    cleanupDirs.push(outside)
    const watcher = new ProjectEventWatcher({
      root: { agentDir: dir },
      dnsLookup: publicDns,
    })
    activeWatchers.push(watcher)

    // Post-construction symlink replacement of projectsRoot must fail closed on start()
    symlinkSync(outside, join(dir, 'projects'))
    await expect(watcher.start()).rejects.toThrow(/symbolic link/i)

    // Corrupt subscriptions.json entry (negative intervalSec) must fail loudly
    const dir2 = createTempAgentDir()
    writeFileSync(
      join(dir2, 'projects', 'alpha', 'subscriptions.json'),
      JSON.stringify({
        version: 1,
        subscriptions: [
          {
            id: 'bad',
            kind: 'url',
            projectSlug: 'alpha',
            threadId: 'thr_1',
            url: 'https://public.example/',
            intervalSec: -5,
            lastStatus: 200,
            lastHash: 'abc',
          },
        ],
      }),
    )
    const watcher2 = new ProjectEventWatcher({ root: { agentDir: dir2 } })
    activeWatchers.push(watcher2)
    await expect(watcher2.listSubscriptions('alpha')).rejects.toThrow(
      /Invalid subscription entry/i,
    )

    // P1 #2 regressions: ghost project rejected (no dir resurrection), cross-project slug & CR/LF etag rejected, symlinked project subdir rejected on start()
    const dir3 = createTempAgentDir()
    let dnsLookupCalls = 0
    const watcher3 = new ProjectEventWatcher({
      root: { agentDir: dir3 },
      fetchFn: (async () =>
        new Response('ok', { status: 200 })) as typeof fetch,
      dnsLookup: async () => {
        dnsLookupCalls++
        return [{ address: '93.184.216.34', family: 4 }]
      },
    })
    activeWatchers.push(watcher3)
    await expect(
      watcher3.watchUrl({
        projectSlug: 'ghost-project',
        threadId: 'thr_1',
        url: 'https://public.example/status',
      }),
    ).rejects.toThrow(/does not exist/i)
    expect(existsSync(join(dir3, 'projects', 'ghost-project'))).toBe(false)
    expect(dnsLookupCalls).toBe(0)

    // Single DNS lookup per watchUrl (no redundant pre-fetch lookup)
    await watcher3.watchUrl({
      projectSlug: 'alpha',
      threadId: 'thr_1',
      url: 'https://public.example/single-dns',
    })
    expect(dnsLookupCalls).toBe(1)

    // Persisted private URL in subscriptions.json must fail validation
    writeFileSync(
      join(dir3, 'projects', 'alpha', 'subscriptions.json'),
      JSON.stringify({
        version: 1,
        subscriptions: [
          {
            id: 'x0',
            kind: 'url',
            projectSlug: 'alpha',
            threadId: 'thr_1',
            url: 'http://127.0.0.1:8080/internal',
            intervalSec: 60,
            createdAt: 1000,
            lastPolledAt: 1000,
            lastStatus: 200,
            lastHash: 'abc',
          },
        ],
      }),
    )
    await expect(watcher3.listSubscriptions('alpha')).rejects.toThrow(/SSRF/i)

    // Cross-project slug in alpha/subscriptions.json must fail validation
    writeFileSync(
      join(dir3, 'projects', 'alpha', 'subscriptions.json'),
      JSON.stringify({
        version: 1,
        subscriptions: [
          {
            id: 'x1',
            kind: 'url',
            projectSlug: 'beta',
            threadId: 'thr_1',
            url: 'https://public.example/ok',
            intervalSec: 60,
            createdAt: 1000,
            lastPolledAt: 1000,
            lastStatus: 200,
            lastHash: 'abc',
          },
        ],
      }),
    )
    await expect(watcher3.listSubscriptions('alpha')).rejects.toThrow(
      /mismatched projectSlug/i,
    )

    // CR/LF header injection in persisted lastEtag must fail validation
    writeFileSync(
      join(dir3, 'projects', 'alpha', 'subscriptions.json'),
      JSON.stringify({
        version: 1,
        subscriptions: [
          {
            id: 'x2',
            kind: 'url',
            projectSlug: 'alpha',
            threadId: 'thr_1',
            url: 'https://public.example/ok',
            intervalSec: 60,
            createdAt: 1000,
            lastPolledAt: 1000,
            lastStatus: 200,
            lastEtag: '"ok"\r\nX-Injected: 1',
            lastHash: 'abc',
          },
        ],
      }),
    )
    await expect(watcher3.listSubscriptions('alpha')).rejects.toThrow(
      /CR\/LF\/NUL/i,
    )

    // Symlinked subdirectory inside projectsRoot must fail closed on start()
    writeFileSync(
      join(dir3, 'projects', 'alpha', 'subscriptions.json'),
      JSON.stringify({ version: 1, subscriptions: [] }),
    )
    symlinkSync(outside, join(dir3, 'projects', 'evil-link'))
    await expect(watcher3.start()).rejects.toThrow(/Refusing symbolic link/i)

    // Deleting a project dir while a poll is in flight must not resurrect the directory
    const dir4 = createTempAgentDir()
    const alphaDir4 = join(dir4, 'projects', 'alpha')
    let deleteDuringFetch = false
    const watcher4 = new ProjectEventWatcher({
      root: { agentDir: dir4 },
      fetchFn: (async () => {
        if (deleteDuringFetch) {
          rmSync(alphaDir4, { recursive: true, force: true })
          return new Response('changed-after-delete', { status: 200 })
        }
        return new Response('initial', { status: 200 })
      }) as typeof fetch,
      dnsLookup: publicDns,
    })
    activeWatchers.push(watcher4)
    const { subscription: sub4 } = await watcher4.watchUrl({
      projectSlug: 'alpha',
      threadId: 'thr_1',
      url: 'https://public.example/mid-poll-delete',
    })
    deleteDuringFetch = true
    expect(await watcher4.pollSubscriptionNow('alpha', sub4.id)).toBeNull()
    expect(existsSync(alphaDir4)).toBe(false)
  })
})
