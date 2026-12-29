import { afterEach, describe, expect, test } from 'bun:test'
import {
  commitArchivedChatRemoved,
  evaluateArchivedChatResolution,
  findCachedArchivedChat,
  getArchivedChatsCacheSnapshot,
  optimisticallyRemoveArchivedChat,
  refreshArchivedChats,
  resetArchivedChatsCacheForTest,
} from '../src/renderer/herdr/herdr-archived-cache.ts'
import { resetHerdrStoreForTest } from '../src/renderer/herdr/herdr-store.ts'
import {
  buildEngineFilterCounts,
  groupPastArchivedByWorkspace,
  matchesPastArchivedQuery,
} from '../src/renderer/herdr/past-archived-model.ts'
import type { HerdrArchivedChat, HerdrSnapshot } from '../src/shared/herdr.ts'

function makeArchivedChat(
  id: string,
  overrides: Partial<HerdrArchivedChat> = {},
): HerdrArchivedChat {
  return {
    id,
    title: `Session ${id}`,
    engine: 'claude',
    machine: null,
    cwd: '/fixture/vela-app',
    spaceName: 'vela-app',
    sessionId: `sess-${id}`,
    terminalAddress: id,
    archivedAt: 1_700_000_000_000,
    canReopen: true,
    source: id.startsWith('past:') ? 'past' : 'archived',
    ...overrides,
  }
}

describe('Past & Archived pure model and cache', () => {
  afterEach(() => {
    resetArchivedChatsCacheForTest()
    resetHerdrStoreForTest()
    delete (globalThis as { window?: unknown }).window
  })

  test('groupPastArchivedByWorkspace merges same-cwd manual + past items, isolates remote hosts, and sorts newest-first', () => {
    const items: HerdrArchivedChat[] = [
      makeArchivedChat('past:claude:a1', {
        title: 'Local Claude older',
        engine: 'claude',
        cwd: '/work/vela-app/',
        spaceName: undefined,
        archivedAt: 1_000,
      }),
      makeArchivedChat('arch-1', {
        title: 'Local Pi newer manual',
        engine: 'pi',
        cwd: '/work/vela-app',
        spaceName: 'vela-app',
        archivedAt: 3_000,
        source: 'archived',
      }),
      makeArchivedChat('past:codex:r1', {
        title: 'Remote Codex gpu job',
        engine: 'codex',
        machine: 'gpu-box',
        cwd: '/work/vela-app',
        spaceName: 'vela-app',
        archivedAt: 2_000,
      }),
      makeArchivedChat('past:agy:a2', {
        title: 'Antigravity design critique',
        engine: 'agy',
        cwd: '/work/design-lab',
        spaceName: 'design-lab',
        archivedAt: 5_000,
      }),
      makeArchivedChat('past:vela:v1', {
        title: 'Vela CLI release check',
        engine: 'vela',
        cwd: '/work/design-lab',
        spaceName: 'design-lab',
        archivedAt: 4_000,
      }),
    ]

    const groups = groupPastArchivedByWorkspace(items, {
      query: '',
      engineFilter: null,
    })
    expect(groups.map((g) => `${g.machine ?? 'local'}:${g.label}`)).toEqual([
      'local:design-lab',
      'local:vela-app',
      'gpu-box:vela-app',
    ])
    expect(groups[0]!.items.map((i) => i.id)).toEqual([
      'past:agy:a2',
      'past:vela:v1',
    ])
    expect(groups[1]!.items.map((i) => i.id)).toEqual([
      'arch-1',
      'past:claude:a1',
    ])

    // Engine filter pills stay in canonical order and reflect active search query.
    const countsAll = buildEngineFilterCounts(items, '', null)
    expect(countsAll.total).toBe(5)
    expect(
      countsAll.engines.map((e) => `${e.engine}:${e.label}:${e.count}`),
    ).toEqual([
      'claude:Claude:1',
      'codex:Codex:1',
      'agy:Agy:1',
      'pi:Pi:1',
      'vela:Vela:1',
    ])

    const countsSearch = buildEngineFilterCounts(items, 'gpu-box codex', 'pi')
    expect(countsSearch.total).toBe(1)
    expect(countsSearch.engines.find((e) => e.engine === 'codex')?.count).toBe(
      1,
    )
    expect(countsSearch.engines.find((e) => e.engine === 'pi')?.count).toBe(0)

    expect(matchesPastArchivedQuery(items[2]!, 'gpu-box codex')).toBe(true)
    expect(matchesPastArchivedQuery(items[3]!, 'antigravity design')).toBe(true)
    expect(matchesPastArchivedQuery(items[0]!, '本地 claude', 'zh-Hans')).toBe(
      true,
    )
  })

  test('herdr-archived-cache coalesces fetches, supports optimistic rollback, and blocks stale-fetch resurrection', async () => {
    const c1 = makeArchivedChat('past:claude:one', { archivedAt: 2_000 })
    const c2 = makeArchivedChat('past:codex:two', { archivedAt: 1_000 })
    let listCalls = 0
    let resolveFirst!: (items: HerdrArchivedChat[]) => void

    ;(globalThis as { window?: unknown }).window = {
      vela: {
        herdr: {
          listArchivedChats: () => {
            listCalls += 1
            if (listCalls === 1) {
              return new Promise<HerdrArchivedChat[]>((resolve) => {
                resolveFirst = resolve
              })
            }
            return Promise.reject(new Error('SSH timeout'))
          },
        },
      },
    }

    // Coalesce concurrent non-forced fetches.
    const p1 = refreshArchivedChats()
    const p2 = refreshArchivedChats()
    expect(p1).toBe(p2)
    expect(listCalls).toBe(1)

    // Commit removal of c1 while first fetch is still in flight -> must NOT resurrect!
    const removal = optimisticallyRemoveArchivedChat(c1.id)
    removal.commit()

    resolveFirst([c1, c2])
    const resolved = await p1
    expect(resolved.map((i) => i.id)).toEqual([c2.id])
    expect(findCachedArchivedChat(c1.id)).toBeUndefined()
    expect(findCachedArchivedChat(c2.id)?.id).toBe(c2.id)

    // Optimistic removal hides from list views while keeping active preview resolvable until commit/rollback.
    const rollbackHandle = optimisticallyRemoveArchivedChat(c2.id)
    expect(getArchivedChatsCacheSnapshot().items).toHaveLength(0)
    expect(findCachedArchivedChat(c2.id)?.id).toBe(c2.id)
    rollbackHandle.rollback()
    expect(getArchivedChatsCacheSnapshot().items.map((i) => i.id)).toEqual([
      c2.id,
    ])

    // Refresh error preserves warm cache items and surfaces error text.
    await refreshArchivedChats({ force: true })
    const afterErr = getArchivedChatsCacheSnapshot()
    expect(afterErr.error).toBe('SSH timeout')
    expect(afterErr.items.map((i) => i.id)).toEqual([c2.id])

    // commitArchivedChatRemoved drops the item from both list and preview resolution.
    commitArchivedChatRemoved(c2.id)
    expect(getArchivedChatsCacheSnapshot().items).toHaveLength(0)
    expect(findCachedArchivedChat(c2.id)).toBeUndefined()
  })

  test('evaluateArchivedChatResolution holds during initial Herdr handshake and settles cleanly on unavailable or error', () => {
    const baseSnap: HerdrSnapshot = {
      connection: 'disconnected',
      socketPath: null,
      version: null,
      coreName: null,
      features: [],
      terminals: [],
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
    }
    const archiveId = 'past:claude:111111111111111111111111'

    // 1. Before HerdrStore ready: hold without querying yet.
    expect(
      evaluateArchivedChatResolution({
        archiveId,
        herdrReady: false,
        herdrSnapshot: baseSnap,
        chat: undefined,
        attemptedArchiveId: null,
      }),
    ).toEqual({ needsColdLookup: false, resolving: true })

    // 2. Initial Unix socket handshake (`disconnected` with no error): defer cold lookup and hold.
    expect(
      evaluateArchivedChatResolution({
        archiveId,
        herdrReady: true,
        herdrSnapshot: baseSnap,
        chat: undefined,
        attemptedArchiveId: null,
      }),
    ).toEqual({ needsColdLookup: false, resolving: true })

    // 3. Connected without cached chat: perform one cold lookup and hold until it settles.
    expect(
      evaluateArchivedChatResolution({
        archiveId,
        herdrReady: true,
        herdrSnapshot: { ...baseSnap, connection: 'connected' },
        chat: undefined,
        attemptedArchiveId: null,
      }),
    ).toEqual({ needsColdLookup: true, resolving: true })

    // 4. After lookup fails to find the ID: stop resolving so App falls back to Home.
    expect(
      evaluateArchivedChatResolution({
        archiveId,
        herdrReady: true,
        herdrSnapshot: { ...baseSnap, connection: 'connected' },
        chat: undefined,
        attemptedArchiveId: archiveId,
      }),
    ).toEqual({ needsColdLookup: false, resolving: false })

    // 5. Genuine offline (`unavailable`) or errored `disconnected`: do NOT hang; attempt lookup & settle.
    expect(
      evaluateArchivedChatResolution({
        archiveId,
        herdrReady: true,
        herdrSnapshot: { ...baseSnap, connection: 'unavailable' },
        chat: undefined,
        attemptedArchiveId: null,
      }),
    ).toEqual({ needsColdLookup: true, resolving: true })
    expect(
      evaluateArchivedChatResolution({
        archiveId,
        herdrReady: true,
        herdrSnapshot: { ...baseSnap, connection: 'unavailable' },
        chat: undefined,
        attemptedArchiveId: archiveId,
      }),
    ).toEqual({ needsColdLookup: false, resolving: false })
    expect(
      evaluateArchivedChatResolution({
        archiveId,
        herdrReady: true,
        herdrSnapshot: {
          ...baseSnap,
          connection: 'disconnected',
          error: 'Socket ECONNREFUSED',
        },
        chat: undefined,
        attemptedArchiveId: archiveId,
      }),
    ).toEqual({ needsColdLookup: false, resolving: false })
  })
})
