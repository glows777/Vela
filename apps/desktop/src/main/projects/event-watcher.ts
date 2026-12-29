/**
 * Electron-free cross-turn external event watcher for Vela Projects v3:
 * - GitHub PR polling (`gh api` + per-endpoint `If-None-Match` ETag caching)
 * - Public HTTP/HTTPS URL watching with strict SSRF guards, 64 KiB body cap, 10s timeout
 * - Atomic `<projectDir>/subscriptions.json` persistence, 10/thread & 30/project caps,
 *   `.unref()` timers, and clean disposal.
 */

import { randomUUID } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { readJsonStrict, withFileLock, writeJsonAtomic } from './atomic-fs.ts'
import {
  assertExistingProjectDir,
  assertSubscriptionCaps,
  assertValidPrNumber,
  assertValidRepo,
  assertValidThreadId,
  clampIntervalSec,
  DEFAULT_PR_POLL_INTERVAL_SEC,
  DEFAULT_WATCH_INTERVAL_SEC,
  defaultRunGhApi,
  diffPrSnapshots,
  fetchPrActivitySnapshot,
  type GhApiRequest,
  type GhApiResponse,
  MAX_SUBSCRIPTIONS_PER_PROJECT,
  MAX_SUBSCRIPTIONS_PER_THREAD,
  MAX_WATCH_INTERVAL_SEC,
  MIN_WATCH_INTERVAL_SEC,
  normalizePrEvents,
  PR_ACTIVITY_EVENT_KINDS,
  type PrActivityChange,
  type PrActivityEventKind,
  type PrActivitySnapshot,
  type PrActivitySubscription,
  type ProjectSubscriptionRecord,
  type ProjectWatcherEvent,
  SUBSCRIPTIONS_FILE_VERSION,
  type UrlWatchSubscription,
  validatePersistedSubscriptionsFile,
} from './event-watcher-helpers.ts'
import {
  assertSafeWatchUrl,
  createPinnedLookup,
  type DnsLookupFn,
  fetchSafeWatchUrl,
  isPrivateOrReservedIp,
  MAX_URL_BODY_BYTES,
  parseSafeWatchUrlSyntax,
  URL_FETCH_TIMEOUT_MS,
} from './event-watcher-ssrf.ts'
import {
  assertContainedPath,
  assertValidProjectSlug,
  type ProjectPathsOptions,
  resolveContainedPath,
  resolveProjectLayout,
  resolveProjectsRootLayout,
  type VelaProjectsRootLayout,
} from './paths.ts'

export type {
  DnsLookupFn,
  GhApiRequest,
  GhApiResponse,
  PrActivityChange,
  PrActivityEventKind,
  PrActivitySnapshot,
  PrActivitySubscription,
  ProjectSubscriptionRecord,
  ProjectWatcherEvent,
  UrlWatchSubscription,
}
export {
  assertSafeWatchUrl,
  createPinnedLookup,
  DEFAULT_PR_POLL_INTERVAL_SEC,
  DEFAULT_WATCH_INTERVAL_SEC,
  isPrivateOrReservedIp,
  MAX_SUBSCRIPTIONS_PER_PROJECT,
  MAX_SUBSCRIPTIONS_PER_THREAD,
  MAX_URL_BODY_BYTES,
  MAX_WATCH_INTERVAL_SEC,
  MIN_WATCH_INTERVAL_SEC,
  PR_ACTIVITY_EVENT_KINDS,
  URL_FETCH_TIMEOUT_MS,
}

const MAX_SUBSCRIPTIONS_FILE_BYTES = 1024 * 1024

export type ProjectEventWatcherOptions = {
  root?: VelaProjectsRootLayout | ProjectPathsOptions
  onEvent?: (event: ProjectWatcherEvent) => void | Promise<void>
  onError?: (
    error: Error,
    context: { projectSlug: string; subscriptionId: string },
  ) => void
  runGhApi?: (req: GhApiRequest, signal: AbortSignal) => Promise<GhApiResponse>
  fetchFn?: typeof fetch
  dnsLookup?: DnsLookupFn
  prPollIntervalSec?: number
  urlFetchTimeoutMs?: number
  now?: () => number
}

export class ProjectEventWatcher {
  private readonly rootLayout: VelaProjectsRootLayout
  private readonly onEvent?: ProjectEventWatcherOptions['onEvent']
  private readonly onError?: ProjectEventWatcherOptions['onError']
  private readonly runGhApi: NonNullable<ProjectEventWatcherOptions['runGhApi']>
  private readonly fetchFn?: typeof fetch
  private readonly dnsLookup?: DnsLookupFn
  private readonly prPollIntervalSec: number
  private readonly urlFetchTimeoutMs: number
  private readonly now: () => number

  private readonly timers = new Map<string, ReturnType<typeof setInterval>>()
  private readonly inFlightPolls = new Set<string>()
  private readonly abortController = new AbortController()
  private disposed = false

  constructor(options: ProjectEventWatcherOptions = {}) {
    this.rootLayout =
      options.root && 'projectsRoot' in options.root
        ? options.root
        : resolveProjectsRootLayout(options.root)
    this.onEvent = options.onEvent
    this.onError = options.onError
    this.runGhApi = options.runGhApi ?? defaultRunGhApi
    this.fetchFn = options.fetchFn
    this.dnsLookup = options.dnsLookup
    this.prPollIntervalSec = clampIntervalSec(
      options.prPollIntervalSec,
      DEFAULT_PR_POLL_INTERVAL_SEC,
    )
    this.urlFetchTimeoutMs = options.urlFetchTimeoutMs ?? URL_FETCH_TIMEOUT_MS
    this.now = options.now ?? (() => Date.now())
  }

  private projectPaths(rawSlug: string) {
    const projectSlug = assertValidProjectSlug(rawSlug)
    const layout = resolveProjectLayout(this.rootLayout, projectSlug)
    return {
      projectSlug,
      projectDir: layout.projectDir,
      subscriptionsFile: resolveContainedPath(
        layout.projectDir,
        'subscriptions.json',
      ),
      lockFile: resolveContainedPath(
        this.rootLayout.projectsRoot,
        `.subscriptions-${projectSlug}.lock`,
      ),
    }
  }

  private timerKey(projectSlug: string, subscriptionId: string): string {
    return `${projectSlug}:${subscriptionId}`
  }

  private async withLockedSubs<T>(
    rawSlug: string,
    fn: (
      subs: ProjectSubscriptionRecord[],
      write: (next: ProjectSubscriptionRecord[]) => Promise<void>,
      projectSlug: string,
    ) => Promise<T>,
    opts?: { requireProjectDir?: boolean },
  ): Promise<T> {
    const { projectSlug, projectDir, subscriptionsFile, lockFile } =
      this.projectPaths(rawSlug)
    const root = this.rootLayout.projectsRoot
    if (opts?.requireProjectDir) {
      await assertExistingProjectDir(root, projectDir, projectSlug)
    }
    return await withFileLock(
      lockFile,
      async () => {
        if (opts?.requireProjectDir) {
          await assertExistingProjectDir(root, projectDir, projectSlug)
        }
        const parsed = await readJsonStrict(
          subscriptionsFile,
          (raw, filePath) =>
            validatePersistedSubscriptionsFile(raw, filePath, projectSlug),
          { rootBoundary: root, maxBytes: MAX_SUBSCRIPTIONS_FILE_BYTES },
        )
        const subs = parsed ? parsed.subscriptions : []
        const write = async (next: ProjectSubscriptionRecord[]) => {
          await assertExistingProjectDir(root, projectDir, projectSlug)
          await writeJsonAtomic(
            subscriptionsFile,
            { version: SUBSCRIPTIONS_FILE_VERSION, subscriptions: next },
            { rootBoundary: root },
          )
        }
        return await fn(subs, write, projectSlug)
      },
      { rootBoundary: root },
    )
  }

  private scheduleTimer(sub: ProjectSubscriptionRecord): void {
    if (this.disposed) return
    const key = this.timerKey(sub.projectSlug, sub.id)
    const existing = this.timers.get(key)
    if (existing) clearInterval(existing)
    const handle = setInterval(() => {
      void this.pollSubscriptionNow(sub.projectSlug, sub.id).catch((error) => {
        this.onError?.(
          error instanceof Error ? error : new Error(String(error)),
          { projectSlug: sub.projectSlug, subscriptionId: sub.id },
        )
      })
    }, sub.intervalSec * 1000)
    handle.unref?.()
    this.timers.set(key, handle)
  }

  private clearTimer(projectSlug: string, subscriptionId: string): void {
    const key = this.timerKey(projectSlug, subscriptionId)
    const existing = this.timers.get(key)
    if (existing) {
      clearInterval(existing)
      this.timers.delete(key)
    }
  }

  private async precheckBeforeOutbound(
    rawSlug: string,
    threadId: string,
    match: (sub: ProjectSubscriptionRecord) => boolean,
  ): Promise<void> {
    if (this.disposed) {
      throw new Error('ProjectEventWatcher has been disposed.')
    }
    await this.withLockedSubs(
      rawSlug,
      async (subs) => {
        const existing = subs.find(match)
        assertSubscriptionCaps(subs, threadId, existing?.id)
      },
      { requireProjectDir: true },
    )
  }

  private async upsertSubscription<T extends ProjectSubscriptionRecord>(
    rawSlug: string,
    threadId: string,
    match: (sub: ProjectSubscriptionRecord) => sub is T,
    build: (existing: T | undefined, projectSlug: string) => T,
  ): Promise<T> {
    if (this.disposed) {
      throw new Error('ProjectEventWatcher has been disposed.')
    }
    const subscription = await this.withLockedSubs(
      rawSlug,
      async (subs, write, projectSlug) => {
        if (this.disposed) {
          throw new Error('ProjectEventWatcher has been disposed.')
        }
        const existing = subs.find(match)
        assertSubscriptionCaps(subs, threadId, existing?.id)
        const record = build(existing, projectSlug)
        await write(
          existing
            ? subs.map((s) => (s.id === existing.id ? record : s))
            : [...subs, record],
        )
        return record
      },
      { requireProjectDir: true },
    )
    this.scheduleTimer(subscription)
    return subscription
  }

  private async patchSubscription(
    projectSlug: string,
    subscriptionId: string,
    patch: (sub: ProjectSubscriptionRecord) => ProjectSubscriptionRecord,
  ): Promise<boolean> {
    return await this.withLockedSubs(projectSlug, async (subs, write) => {
      if (!subs.some((s) => s.id === subscriptionId)) return false
      await write(subs.map((s) => (s.id === subscriptionId ? patch(s) : s)))
      return true
    })
  }

  /** Restores all persisted subscriptions across projects and arms their poll timers. */
  async start(): Promise<void> {
    if (this.disposed) return
    assertContainedPath(this.rootLayout.agentDir, this.rootLayout.projectsRoot)
    const entries = await readdir(this.rootLayout.projectsRoot, {
      withFileTypes: true,
    }).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return []
      throw error
    })
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      if (entry.isSymbolicLink()) {
        throw new Error(
          `Refusing symbolic link "${entry.name}" inside ${this.rootLayout.projectsRoot}.`,
        )
      }
      if (!entry.isDirectory()) continue
      let slug: string
      try {
        slug = assertValidProjectSlug(entry.name)
      } catch {
        continue
      }
      const subs = await this.listSubscriptions(slug)
      for (const sub of subs) this.scheduleTimer(sub)
    }
  }

  async subscribePrActivity(input: {
    projectSlug: string
    threadId: string
    repo: string
    prNumber: number
    events?: readonly PrActivityEventKind[]
  }): Promise<{
    subscription: PrActivitySubscription
    currentSnapshot: PrActivitySnapshot
  }> {
    const threadId = assertValidThreadId(input.threadId)
    const repo = assertValidRepo(input.repo)
    const prNumber = assertValidPrNumber(input.prNumber)
    const events = normalizePrEvents(input.events)
    const matchPr = (
      s: ProjectSubscriptionRecord,
    ): s is PrActivitySubscription =>
      s.kind === 'pr' &&
      s.threadId === threadId &&
      s.repo === repo &&
      s.prNumber === prNumber
    await this.precheckBeforeOutbound(input.projectSlug, threadId, matchPr)
    const initial = await fetchPrActivitySnapshot({
      repo,
      prNumber,
      events,
      prevEtags: {},
      runGhApi: this.runGhApi,
      signal: this.abortController.signal,
    })
    const now = this.now()
    const subscription = await this.upsertSubscription<PrActivitySubscription>(
      input.projectSlug,
      threadId,
      matchPr,
      (existing, projectSlug) => ({
        id: existing?.id ?? `prsub_${randomUUID().slice(0, 12)}`,
        kind: 'pr',
        projectSlug,
        threadId,
        repo,
        prNumber,
        events,
        intervalSec: this.prPollIntervalSec,
        createdAt: existing?.createdAt ?? now,
        lastPolledAt: now,
        etags: initial.etags,
        snapshot: initial.snapshot,
      }),
    )
    return { subscription, currentSnapshot: subscription.snapshot }
  }

  async unsubscribePrActivity(
    projectSlug: string,
    threadId: string,
    subscriptionId: string,
  ): Promise<boolean> {
    return await this.removeByKind(projectSlug, threadId, subscriptionId, 'pr')
  }

  async watchUrl(input: {
    projectSlug: string
    threadId: string
    url: string
    intervalSec?: number
    matchHint?: string
  }): Promise<{
    subscription: UrlWatchSubscription
    initialStatus: number
    initialEtagOrHash: string
  }> {
    const threadId = assertValidThreadId(input.threadId)
    const normalizedUrl = parseSafeWatchUrlSyntax(input.url).url.toString()
    const intervalSec = clampIntervalSec(
      input.intervalSec,
      DEFAULT_WATCH_INTERVAL_SEC,
    )
    const matchHint = input.matchHint?.trim() || undefined
    const matchUrl = (
      s: ProjectSubscriptionRecord,
    ): s is UrlWatchSubscription =>
      s.kind === 'url' && s.threadId === threadId && s.url === normalizedUrl
    await this.precheckBeforeOutbound(input.projectSlug, threadId, matchUrl)
    const initial = await fetchSafeWatchUrl({
      rawUrl: normalizedUrl,
      fetchFn: this.fetchFn,
      dnsLookup: this.dnsLookup,
      timeoutMs: this.urlFetchTimeoutMs,
      abortSignal: this.abortController.signal,
    })
    const now = this.now()
    const subscription = await this.upsertSubscription<UrlWatchSubscription>(
      input.projectSlug,
      threadId,
      matchUrl,
      (existing, projectSlug) => ({
        id: existing?.id ?? `urlw_${randomUUID().slice(0, 12)}`,
        kind: 'url',
        projectSlug,
        threadId,
        url: normalizedUrl,
        intervalSec,
        ...(matchHint ? { matchHint } : {}),
        createdAt: existing?.createdAt ?? now,
        lastPolledAt: now,
        lastStatus: initial.status,
        ...(initial.etag ? { lastEtag: initial.etag } : {}),
        lastHash: initial.hash ?? '',
      }),
    )
    return {
      subscription,
      initialStatus: subscription.lastStatus,
      initialEtagOrHash: subscription.lastEtag ?? subscription.lastHash,
    }
  }

  async unwatchUrl(
    projectSlug: string,
    threadId: string,
    watchId: string,
  ): Promise<boolean> {
    return await this.removeByKind(projectSlug, threadId, watchId, 'url')
  }

  private async removeByKind(
    rawSlug: string,
    rawThreadId: string,
    subscriptionId: string,
    kind: 'pr' | 'url',
  ): Promise<boolean> {
    const threadId = assertValidThreadId(rawThreadId)
    const res = await this.withLockedSubs(
      rawSlug,
      async (subs, write, projectSlug) => {
        const hit = subs.some(
          (s) =>
            s.id === subscriptionId &&
            s.threadId === threadId &&
            s.kind === kind,
        )
        if (!hit) return { removed: false, projectSlug }
        await write(subs.filter((s) => s.id !== subscriptionId))
        return { removed: true, projectSlug }
      },
    )
    if (res.removed) this.clearTimer(res.projectSlug, subscriptionId)
    return res.removed
  }

  async listSubscriptions(
    rawSlug: string,
    threadId?: string,
  ): Promise<ProjectSubscriptionRecord[]> {
    const safeThreadId =
      threadId !== undefined ? assertValidThreadId(threadId) : undefined
    return await this.withLockedSubs(rawSlug, async (subs) =>
      safeThreadId ? subs.filter((s) => s.threadId === safeThreadId) : subs,
    )
  }

  async clearThreadSubscriptions(
    rawSlug: string,
    rawThreadId: string,
  ): Promise<number> {
    const threadId = assertValidThreadId(rawThreadId)
    const { ids, projectSlug } = await this.withLockedSubs(
      rawSlug,
      async (subs, write, slug) => {
        const matching = subs
          .filter((s) => s.threadId === threadId)
          .map((s) => s.id)
        if (matching.length > 0)
          await write(subs.filter((s) => s.threadId !== threadId))
        return { ids: matching, projectSlug: slug }
      },
    )
    for (const id of ids) this.clearTimer(projectSlug, id)
    return ids.length
  }

  async clearProjectSubscriptions(rawSlug: string): Promise<number> {
    const { ids, projectSlug } = await this.withLockedSubs(
      rawSlug,
      async (subs, write, slug) => {
        const all = subs.map((s) => s.id)
        if (all.length > 0) await write([])
        return { ids: all, projectSlug: slug }
      },
    )
    for (const id of ids) this.clearTimer(projectSlug, id)
    return ids.length
  }

  /** Runs one deterministic poll cycle for a subscription and emits an event if state changed. */
  async pollSubscriptionNow(
    rawSlug: string,
    subscriptionId: string,
  ): Promise<ProjectWatcherEvent | null> {
    if (this.disposed) return null
    const projectSlug = assertValidProjectSlug(rawSlug)
    const key = this.timerKey(projectSlug, subscriptionId)
    if (this.inFlightPolls.has(key)) return null
    this.inFlightPolls.add(key)

    try {
      const current = (await this.listSubscriptions(projectSlug)).find(
        (s) => s.id === subscriptionId,
      )
      if (!current) {
        this.clearTimer(projectSlug, subscriptionId)
        return null
      }
      const timestamp = this.now()
      let emitted: ProjectWatcherEvent | null = null

      if (current.kind === 'pr') {
        const polled = await fetchPrActivitySnapshot({
          repo: current.repo,
          prNumber: current.prNumber,
          events: current.events,
          prevEtags: current.etags,
          prev: current.snapshot,
          runGhApi: this.runGhApi,
          signal: this.abortController.signal,
        })
        const changes = diffPrSnapshots(
          current.snapshot,
          polled.snapshot,
          current.events,
        )
        const updated = await this.patchSubscription(
          projectSlug,
          subscriptionId,
          (s) =>
            s.kind === 'pr'
              ? {
                  ...s,
                  lastPolledAt: timestamp,
                  etags: polled.etags,
                  snapshot: polled.snapshot,
                }
              : s,
        )
        if (updated && changes.length > 0) {
          emitted = {
            kind: 'pr_activity',
            projectSlug,
            threadId: current.threadId,
            subscriptionId,
            repo: current.repo,
            prNumber: current.prNumber,
            changes,
            snapshot: polled.snapshot,
            timestamp,
          }
        }
      } else {
        const res = await fetchSafeWatchUrl({
          rawUrl: current.url,
          etag: current.lastEtag,
          fetchFn: this.fetchFn,
          dnsLookup: this.dnsLookup,
          timeoutMs: this.urlFetchTimeoutMs,
          abortSignal: this.abortController.signal,
        })
        if (res.status === 304) return null
        const nextHash = res.hash ?? current.lastHash
        const changed =
          res.status !== current.lastStatus || nextHash !== current.lastHash
        const updated = await this.patchSubscription(
          projectSlug,
          subscriptionId,
          (s) => {
            if (s.kind !== 'url') return s
            const { lastEtag: _staleEtag, ...rest } = s
            return {
              ...rest,
              lastPolledAt: timestamp,
              lastStatus: res.status,
              ...(res.etag ? { lastEtag: res.etag } : {}),
              lastHash: nextHash,
            }
          },
        )
        if (updated && changed) {
          emitted = {
            kind: 'url_changed',
            projectSlug,
            threadId: current.threadId,
            subscriptionId,
            url: current.url,
            ...(current.matchHint ? { matchHint: current.matchHint } : {}),
            previousStatus: current.lastStatus,
            status: res.status,
            previousHash: current.lastHash,
            hash: nextHash,
            ...(res.etag ? { etag: res.etag } : {}),
            timestamp,
          }
        }
      }

      if (emitted && !this.disposed) await this.onEvent?.(emitted)
      return emitted
    } finally {
      this.inFlightPolls.delete(key)
    }
  }

  /** Stops all poll timers and aborts any in-flight HTTP or `gh` requests. */
  dispose(): void {
    this.disposed = true
    for (const timer of this.timers.values()) clearInterval(timer)
    this.timers.clear()
    if (!this.abortController.signal.aborted) {
      this.abortController.abort(
        new DOMException('ProjectEventWatcher disposed', 'AbortError'),
      )
    }
  }
}
