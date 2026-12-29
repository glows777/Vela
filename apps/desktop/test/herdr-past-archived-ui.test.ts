import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Page } from 'playwright'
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
import type { DesktopBridge, SettingsState } from '../src/shared/bridge.ts'
import type {
  HerdrArchivedChat,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'
import {
  initialSettings,
  setupRendererHarness,
} from './renderer-test-harness.ts'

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

function makeTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  const slash = address.indexOf('/')
  return {
    address,
    machine: slash > 0 ? address.slice(0, slash) : null,
    engine: 'claude',
    name: null,
    title: address,
    labels: { 'herdr.space': 'sp-vela', 'vela.gui': '1' },
    argv: ['claude'],
    cwd: '/fixture/vela-app',
    state: 'live',
    created_ms: 1_700_000_000_000,
    finished_ms: null,
    pid: 100,
    parent: null,
    cols: 120,
    rows: 36,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 1,
    reported: true,
    status: { state: 'idle', app: 'claude-code' },
    status_ms: 1_700_000_050_000,
    records: {},
    foreground: {
      pid: 101,
      name: 'claude',
      argv: ['claude'],
      cwd: '/fixture/vela-app',
    },
    first_message: null,
    template: null,
    identity: `id-${address}`,
    ...overrides,
  }
}

describe('Slice 2 Past & Archived static guardrails and pure model', () => {
  afterEach(() => {
    resetArchivedChatsCacheForTest()
    resetHerdrStoreForTest()
    delete (globalThis as { window?: unknown }).window
  })

  test('all new and modified Past & Archived renderer files obey <= 800 lines, renderer isolation, and zero Loader2 spinners', () => {
    const desktopRoot = resolve(import.meta.dir, '..')
    const files = [
      'src/renderer/herdr/herdr-archived-cache.ts',
      'src/renderer/herdr/past-archived-model.ts',
      'src/renderer/herdr/past-archived-dialog.tsx',
      'src/renderer/herdr/past-archived-list.tsx',
      'src/renderer/herdr/herdr-archived-preview.tsx',
    ]
    for (const rel of files) {
      const src = readFileSync(resolve(desktopRoot, rel), 'utf8')
      const lineCount = src.endsWith('\n')
        ? src.split('\n').length - 1
        : src.split('\n').length
      expect(lineCount).toBeLessThanOrEqual(800)
      expect(src).not.toMatch(/from\s+['"](?:bun:|node:|electron['"/])/)
      expect(src).not.toMatch(/\bLoader2\b/)
    }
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

type PastArchivedUiHarness = {
  listCalls: number
  forgetCalls: string[]
  reopenCalls: string[]
  transcriptCalls: string[]
  emitSnapshot: (next: HerdrSnapshot) => void
  setPastItems: (next: HerdrArchivedChat[]) => void
  setNextListError: (message: string | null) => void
  setNextReopenBehavior: (
    behavior: { error?: string; delayMs?: number } | null,
  ) => void
  setNextForgetError: (message: string | null) => void
}

declare global {
  interface Window {
    __pastArchivedUiTest?: PastArchivedUiHarness
  }
}

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

test('Slice 2 real Electron E2E: compact sidebar count, PastArchivedDialog search/filter/group/preview/hide/reopen, and Cmd+K integration', async () => {
  const now = Date.UTC(2026, 11, 29, 4, 0, 0)
  const liveAgent = makeTerminal('t-live', {
    engine: 'claude',
    title: 'Active Gateway Agent',
    cwd: '/fixture/vela-app',
    labels: {
      'herdr.space': 'sp-vela',
      'vela.gui': '1',
      'vela.title': 'Active Gateway Agent',
    },
    status_ms: now - 30_000,
  })

  const manualArchived = makeArchivedChat('arch-manual-1', {
    title: 'Manual archived release notes',
    engine: 'pi',
    machine: null,
    cwd: '/fixture/vela-app',
    spaceId: 'sp-vela',
    spaceName: 'vela-app',
    archivedAt: now - 120_000,
    canReopen: true,
    source: 'archived',
  })

  const pastClaude = makeArchivedChat('past:claude:111111111111111111111111', {
    title: 'External Claude auth refactor',
    engine: 'claude',
    machine: null,
    cwd: '/fixture/vela-app',
    spaceId: 'sp-vela',
    spaceName: 'vela-app',
    archivedAt: now - 60_000,
    canReopen: true,
    source: 'past',
  })

  const pastCodexRemote = makeArchivedChat(
    'past:codex:222222222222222222222222',
    {
      title: 'Remote Codex CUDA profiler',
      engine: 'codex',
      machine: 'gpu-box',
      cwd: '/srv/ml-gateway',
      spaceId: 'sp-gpu',
      spaceName: 'ml-gateway',
      archivedAt: now - 90_000,
      canReopen: true,
      source: 'past',
    },
  )

  const pastAgy = makeArchivedChat('past:agy:333333333333333333333333', {
    title: 'Agy Mono palette audit',
    engine: 'agy',
    machine: null,
    cwd: '/fixture/design-kit',
    spaceName: 'design-kit',
    archivedAt: now - 180_000,
    canReopen: true,
    source: 'past',
  })

  const pastVela = makeArchivedChat('past:vela:444444444444444444444444', {
    title: 'Vela CLI offline smoke',
    engine: 'vela',
    machine: null,
    cwd: '/fixture/vela-app',
    spaceId: 'sp-vela',
    spaceName: 'vela-app',
    archivedAt: now - 240_000,
    canReopen: false,
    source: 'past',
  })

  const initialPastOnlySnapshot: HerdrSnapshot = {
    connection: 'connected',
    socketPath: '/tmp/herdr-past-ui.sock',
    version: '0.1.24',
    coreName: 'herdr-core',
    features: ['automatic_input'],
    terminals: [liveAgent],
    machines: [
      {
        name: 'gpu-box',
        host: 'gpu-box.internal',
        state: 'connected',
        version: '0.1.24',
      },
    ],
    docs: {
      '': {
        machine: null,
        version: 1,
        spaces: [
          {
            id: 'sp-vela',
            name: 'vela-app',
            folder: '/fixture/vela-app',
            tabs: [{ id: 'tab-1', name: 'Main', terminals: ['t-live'] }],
          },
        ],
      },
    },
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
    archivedChats: [manualArchived],
    pastChatsCount: 4,
  }

  const archivedTranscripts: Record<string, HerdrTranscriptState> = {
    [pastClaude.id]: {
      terminal: `archived:${pastClaude.id}`,
      binding: {
        kind: 'file',
        engine: 'claude',
        path: '/fixture/.claude/projects/vela/past-claude.jsonl',
        sessionId: 'sess-past-claude',
      },
      messages: [
        {
          id: 'pm-1',
          role: 'user',
          text: 'Inspect the OAuth session token rotation path.',
          at: new Date(now - 70_000).toISOString(),
        },
        {
          id: 'pm-2',
          role: 'assistant',
          text: 'Verified read-only past Claude transcript preview with zero CLI spawn.',
          at: new Date(now - 60_000).toISOString(),
        },
      ],
      totalLines: 2,
      hasEarlier: false,
    },
    [pastCodexRemote.id]: {
      terminal: `archived:${pastCodexRemote.id}`,
      binding: {
        kind: 'file',
        engine: 'codex',
        path: '/home/gpu/.codex/sessions/rollout-cuda.jsonl',
        sessionId: 'sess-past-codex',
      },
      messages: [
        {
          id: 'cm-1',
          role: 'assistant',
          text: 'CUDA kernel flamegraph captured cleanly on gpu-box.',
          at: new Date(now - 90_000).toISOString(),
        },
      ],
      totalLines: 1,
      hasEarlier: false,
    },
  }

  await page.addInitScript(
    ({
      initialSettings: settingsArg,
      snapshotArg,
      allArchivedArg,
      transcriptsArg,
    }: {
      initialSettings: SettingsState
      snapshotArg: HerdrSnapshot
      allArchivedArg: HerdrArchivedChat[]
      transcriptsArg: Record<string, HerdrTranscriptState>
    }) => {
      let liveSnap = structuredClone(snapshotArg)
      let allArchived = structuredClone(allArchivedArg)
      let nextListError: string | null = null
      let nextReopenBehavior: { error?: string; delayMs?: number } | null = null
      let nextForgetError: string | null = null
      const snapListeners = new Set<(snap: HerdrSnapshot) => void>()
      const forgetCalls: string[] = []
      const reopenCalls: string[] = []
      const transcriptCalls: string[] = []
      const harness: PastArchivedUiHarness = {
        listCalls: 0,
        forgetCalls,
        reopenCalls,
        transcriptCalls,
        emitSnapshot: (next) => {
          liveSnap = structuredClone(next)
          const clone = structuredClone(liveSnap)
          for (const fn of snapListeners) fn(clone)
        },
        setPastItems: (next) => {
          allArchived = structuredClone(next)
        },
        setNextListError: (message) => {
          nextListError = message
        },
        setNextReopenBehavior: (behavior) => {
          nextReopenBehavior = behavior
        },
        setNextForgetError: (message) => {
          nextForgetError = message
        },
      }

      const emitCurrent = () => {
        const clone = structuredClone(liveSnap)
        for (const fn of snapListeners) fn(clone)
      }

      const herdrBridge = {
        getSnapshot: async () => structuredClone(liveSnap),
        onSnapshot: (listener: (snap: HerdrSnapshot) => void) => {
          snapListeners.add(listener)
          return () => snapListeners.delete(listener)
        },
        reconnect: async () => structuredClone(liveSnap),
        run: async () => structuredClone(liveSnap.terminals[0]!),
        get: async (addr: string) =>
          structuredClone(
            liveSnap.terminals.find((t) => t.address === addr) ??
              liveSnap.terminals[0]!,
          ),
        kill: async () => structuredClone(liveSnap.terminals[0]!),
        rm: async () => {},
        interrupt: async () => ({ outcome: 'sent' as const, key: 'ctrl+c' }),
        label: async () => structuredClone(liveSnap.terminals[0]!),
        rename: async () => structuredClone(liveSnap.terminals[0]!),
        markSeen: async () => {},
        markUnread: async () => {},
        setPinned: async () => {},
        send: async () => ({ turn: 2, started: true, status: 'working' }),
        keys: async () => ({ turn: 2, status: 'idle' }),
        readScreen: async () => ({
          text: '',
          complete: true,
          how: 'screen',
          why: null,
        }),
        openInHerdr: async () => {},
        renameSpace: async () => {},
        machineConnect: async () => {
          throw new Error('unused')
        },
        machineAdd: async () => {
          throw new Error('unused')
        },
        machineRename: async () => {
          throw new Error('unused')
        },
        machineRm: async () => {},
        attach: async (opts: { terminal: string }) => ({
          terminal: structuredClone(
            liveSnap.terminals.find((t) => t.address === opts.terminal) ??
              liveSnap.terminals[0]!,
          ),
          automaticInput: true,
          resizeNotifications: true,
          write: () => {},
          resize: () => {},
          focus: () => {},
          ack: () => {},
          close: async () => {},
        }),
        getTranscript: async (addr: string) => ({
          terminal: addr,
          binding: {
            kind: 'file' as const,
            engine: 'claude',
            path: '/fixture/live.jsonl',
            sessionId: 'sess-live',
          },
          messages: [
            {
              id: `live-msg-${addr}`,
              role: 'assistant' as const,
              text: `Live resumed terminal ${addr}`,
              at: new Date().toISOString(),
            },
          ],
          totalLines: 1,
          hasEarlier: false,
        }),
        unwatchTranscript: async () => {},
        loadEarlierTranscript: async () => ({
          terminal: 't-live',
          binding: { kind: 'unbound' as const, engine: 'claude' },
          messages: [],
          totalLines: 0,
          hasEarlier: false,
        }),
        listTranscriptCandidates: async () => [],
        bindTranscript: async () => ({
          terminal: 't-live',
          binding: { kind: 'unbound' as const, engine: 'claude' },
          messages: [],
          totalLines: 0,
          hasEarlier: false,
        }),
        onTranscriptUpdate: () => () => {},
        onLivePreview: () => () => {},
        getApproval: async () => null,
        resolveApproval: async () => ({
          ok: true as const,
          via: 'keys' as const,
        }),
        setActiveTerminal: async () => {},
        onNavigateTerminal: () => () => {},
        getReplySuggestions: async () => ({ suggestions: [] }),
        onReplySuggestions: () => () => {},
        getStepSummaries: async () => ({ summaries: {} }),
        onStepSummary: () => () => {},
        getSubagentTranscript: async () => null,
        listRewindPoints: async () => ({ points: [] }),
        previewRewind: async () => ({ files: [] }),
        executeRewind: async () => ({ ok: true }),
        branchSession: async () => ({ ok: false }),
        listArchivedChats: async () => {
          harness.listCalls += 1
          if (nextListError) {
            const err = nextListError
            nextListError = null
            throw new Error(err)
          }
          return structuredClone(allArchived)
        },
        getArchivedTranscript: async (archiveId: string) => {
          transcriptCalls.push(archiveId)
          const hit = transcriptsArg[archiveId]
          if (hit) return structuredClone(hit)
          return {
            terminal: `archived:${archiveId}`,
            binding: { kind: 'unbound' as const, engine: 'claude' },
            messages: [],
            totalLines: 0,
            hasEarlier: false,
          }
        },
        loadEarlierArchivedTranscript: async (archiveId: string) =>
          structuredClone(transcriptsArg[archiveId]!),
        reopenArchivedChat: async (archiveId: string) => {
          reopenCalls.push(archiveId)
          const behavior = nextReopenBehavior
          nextReopenBehavior = null
          if (behavior?.delayMs) {
            await new Promise((r) => setTimeout(r, behavior.delayMs))
          }
          if (behavior?.error) {
            throw new Error(behavior.error)
          }
          const chat = allArchived.find((c) => c.id === archiveId)
          if (!chat) return { resumed: false as const, reason: 'not_found' }
          const resumedAddr = `resumed-${reopenCalls.length}`
          const created: HerdrTerminal = {
            ...structuredClone(liveSnap.terminals[0]!),
            address: resumedAddr,
            engine: chat.engine,
            machine: chat.machine,
            cwd: chat.cwd,
            title: chat.title,
            labels: {
              'herdr.space': chat.spaceId ?? 'sp-vela',
              'vela.gui': '1',
              'vela.title': chat.title,
            },
          }
          allArchived = allArchived.filter((c) => c.id !== archiveId)
          liveSnap = {
            ...liveSnap,
            terminals: [...liveSnap.terminals, created],
            archivedChats: (liveSnap.archivedChats ?? []).filter(
              (c) => c.id !== archiveId,
            ),
            pastChatsCount: allArchived.filter((c) => c.source === 'past')
              .length,
          }
          emitCurrent()
          return {
            resumed: true as const,
            terminal: structuredClone(created),
            reused: false,
          }
        },
        forgetArchivedChat: async (archiveId: string) => {
          forgetCalls.push(archiveId)
          if (nextForgetError) {
            const err = nextForgetError
            nextForgetError = null
            throw new Error(err)
          }
          allArchived = allArchived.filter((c) => c.id !== archiveId)
          liveSnap = {
            ...liveSnap,
            archivedChats: (liveSnap.archivedChats ?? []).filter(
              (c) => c.id !== archiveId,
            ),
            pastChatsCount: allArchived.filter((c) => c.source === 'past')
              .length,
          }
          emitCurrent()
          return true
        },
        searchTranscripts: async () => ({
          query: '',
          hits: [],
          truncated: false,
        }),
        sleepTerminal: async () => ({ slept: false }),
        wakeTerminal: async () => ({ woken: false }),
        resumeTerminal: async () => ({ resumed: false }),
        listWorktreeBranches: async () => ({
          branches: [],
          defaultBranch: null,
        }),
        inspectWorktree: async () => null,
        removeWorktree: async () => ({ ok: true }),
        getWorktreePrStatus: async () => null,
        getSettings: async () => ({
          notifyOnTurnComplete: true,
          suppressWhenHerdrFrontmost: true,
          injectHostContext: true,
          bypassPermissionsByDefault: false,
          defaultEngine: 'claude',
          autoSleepMinutes: 0,
          mutedTerminals: [],
          mutedSpaces: [],
        }),
        saveSettings: async () => ({
          notifyOnTurnComplete: true,
          suppressWhenHerdrFrontmost: true,
          injectHostContext: true,
          bypassPermissionsByDefault: false,
          defaultEngine: 'claude',
          autoSleepMinutes: 0,
          mutedTerminals: [],
          mutedSpaces: [],
        }),
        askSideChat: async () => ({
          ok: true as const,
          answer: 'ok',
          via: 'fork' as const,
          thread: null,
        }),
        cancelSideChat: async () => {},
        closeSideChat: async () => {},
        getModelControl: async () => null,
        applyModelChange: async () => ({
          ok: false as const,
          code: 'unsupported' as const,
          message: 'none',
        }),
        listCommands: async () => [],
      }

      const bridge: Partial<DesktopBridge> = {
        channels: async () => [{ name: 'local', description: 'Local' }],
        connection: async (channel) => ({
          channel,
          connected: channel === 'local',
        }),
        legacyProjects: async () => [],
        sessions: async () => [],
        messages: async () => ({ messages: [] }),
        listApprovals: async () => [],
        settings: async () => ({ ...settingsArg, homeDir: '/fixture/home' }),
        savePreferences: async (patch) => ({ ...settingsArg, ...patch }),
        listRoutines: async () => ({ timezone: 'UTC', routines: [] }),
        listMemory: async () => [],
        listDrivers: async () => [
          { id: 'vela', label: 'Vela', available: true },
        ],
        driverModels: async () => ({
          driver: 'vela',
          models: [{ id: 'test-provider/original', name: 'Original' }],
          thinkingLevels: ['off', 'medium', 'high'],
        }),
        listEnvironments: async () => [],
        showContextMenu: async () => null,
        searchMessages: async () => [],
        onEvent: () => () => {},
        onNavigateSession: () => () => {},
        onOpenSettings: () => () => {},
        herdr: herdrBridge as unknown as DesktopBridge['herdr'],
      }
      window.vela = { ...window.vela, ...bridge } as DesktopBridge
      window.__pastArchivedUiTest = harness
      localStorage.removeItem('vela:herdr-sidebar-collapsed')
    },
    {
      initialSettings,
      snapshotArg: initialPastOnlySnapshot,
      allArchivedArg: [
        pastClaude,
        pastCodexRemote,
        manualArchived,
        pastAgy,
        pastVela,
      ],
      transcriptsArg: archivedTranscripts,
    },
  )

  const pageErrors: string[] = []
  page.on('pageerror', (err) => pageErrors.push(err.message))

  await openRenderer()

  // 1. Compact 1-row sidebar trigger shows total count (1 manual + 4 past = 5).
  const shelf = page.locator('[data-herdr-archived-shelf="true"]')
  await shelf.waitFor({ state: 'visible' })
  const toggle = page.locator('[data-herdr-archived-toggle="true"]')
  expect(await toggle.textContent()).toContain('Past & Archived')
  expect(
    await page.locator('[data-herdr-archived-count="true"]').textContent(),
  ).toBe('5')

  // Verify count updates live when snapshot.pastChatsCount changes even with 0 manual archives.
  await page.evaluate((snap) => {
    window.__pastArchivedUiTest?.emitSnapshot({
      ...snap,
      archivedChats: [],
      pastChatsCount: 4,
    })
  }, initialPastOnlySnapshot)
  await page.waitForFunction(
    () =>
      document.querySelector('[data-herdr-archived-count="true"]')
        ?.textContent === '4',
  )
  // Restore original snapshot with 1 manual + 4 past = 5.
  await page.evaluate((snap) => {
    window.__pastArchivedUiTest?.emitSnapshot(snap)
  }, initialPastOnlySnapshot)
  await page.waitForFunction(
    () =>
      document.querySelector('[data-herdr-archived-count="true"]')
        ?.textContent === '5',
  )

  // 2. Click sidebar trigger -> opens PastArchivedDialog with search auto-focused, 5 engine pills, and workspace groups.
  await toggle.click()
  const dialog = page.locator('[data-past-archived-dialog="true"]')
  await dialog.waitFor({ state: 'visible' })
  const searchInput = dialog.locator('[data-past-archived-search="true"]')
  await expect(
    searchInput.evaluate((el) => document.activeElement === el),
  ).resolves.toBe(true)

  // Engine filter pills render All + all 5 engines.
  for (const eng of ['all', 'claude', 'codex', 'agy', 'pi', 'vela']) {
    await dialog
      .locator(`[data-past-archived-engine="${eng}"]`)
      .waitFor({ state: 'visible' })
  }
  // Remote workspace group shows gpu-box machine badge.
  await dialog
    .locator('[data-past-archived-machine-badge="gpu-box"]')
    .waitFor({ state: 'visible' })
  // Only `past:` items show the subtle `Past` tag.
  expect(
    await dialog
      .locator(`[data-past-archived-item="${pastClaude.id}"] [data-past-tag]`)
      .count(),
  ).toBe(1)
  expect(
    await dialog
      .locator(
        `[data-past-archived-item="${manualArchived.id}"] [data-past-tag]`,
      )
      .count(),
  ).toBe(0)

  // 3. Collapse remote group, then search -> verifies auto-expand while searching & two-step Escape!
  const remoteToggle = dialog.locator(
    '[data-past-archived-machine="gpu-box"] [data-past-archived-group-toggle]',
  )
  await remoteToggle.click()
  expect(await remoteToggle.getAttribute('aria-expanded')).toBe('false')

  await searchInput.fill('CUDA gpu-box')
  expect(await remoteToggle.getAttribute('aria-expanded')).toBe('true')
  await dialog
    .locator(`[data-past-archived-item="${pastCodexRemote.id}"]`)
    .waitFor({ state: 'visible' })
  expect(await dialog.locator('[data-past-archived-item]').count()).toBe(1)

  // First Escape clears query without closing dialog!
  // CJK IME keyCode 229 on Enter & Escape must NOT activate rows, clear query, or close dialog.
  await searchInput.evaluate((el) => {
    const mk = (key: string) => {
      const ev = new KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
      })
      Object.defineProperty(ev, 'keyCode', { value: 229 })
      el.dispatchEvent(ev)
    }
    mk('Enter')
    mk('Escape')
  })
  expect(await searchInput.inputValue()).toBe('CUDA gpu-box')
  expect(await dialog.isVisible()).toBe(true)

  await searchInput.press('Escape')
  expect(await searchInput.inputValue()).toBe('')
  expect(await dialog.isVisible()).toBe(true)

  // Second Escape closes dialog!
  await searchInput.press('Escape')
  await dialog.waitFor({ state: 'hidden' })

  // 4. Reopen dialog, filter by Codex pill, then click Past Claude item -> opens read-only preview (0 CLI spawn!).
  await toggle.click()
  await dialog.waitFor({ state: 'visible' })
  await dialog.locator('[data-past-archived-engine="codex"]').click()
  expect(await dialog.locator('[data-past-archived-item]').count()).toBe(1)
  await dialog.locator('[data-past-archived-engine="all"]').click()
  expect(await dialog.locator('[data-past-archived-item]').count()).toBe(5)

  await dialog
    .locator(`[data-past-archived-item="${pastClaude.id}"] [role="option"]`)
    .click()
  await dialog.waitFor({ state: 'hidden' })

  const preview = page.locator(
    `[data-herdr-archived-preview="${pastClaude.id}"]`,
  )
  await preview.waitFor({ state: 'visible' })
  expect(await preview.getAttribute('data-archived-source')).toBe('past')
  expect(
    await preview
      .locator('[data-archived-readonly-badge="true"]')
      .textContent(),
  ).toBe('Past session · Read-only')
  const hidePreviewBtn = preview.locator(
    '[data-archived-preview-action="hide"]',
  )
  await hidePreviewBtn.waitFor({ state: 'visible' })
  expect(await hidePreviewBtn.getAttribute('title')).toContain(
    'untouched on disk',
  )
  await preview
    .getByText('Verified read-only past Claude transcript preview')
    .waitFor({ state: 'visible' })

  // Verify 0 CLI reopen calls happened on preview!
  expect(
    await page.evaluate(() => window.__pastArchivedUiTest?.reopenCalls.length),
  ).toBe(0)

  // Emit another snapshot tick (archivedChats still does NOT contain pastClaude!) -> preview MUST stay open!
  await page.evaluate((snap) => {
    window.__pastArchivedUiTest?.emitSnapshot({
      ...snap,
      version: '0.1.25',
    })
  }, initialPastOnlySnapshot)
  await page.waitForTimeout(150)
  expect(await preview.isVisible()).toBe(true)

  // Blocking Fix #1 regression: Preview Reopen & Hide failures must keep HerdrArchivedPreview mounted and render inline alert + rollback!
  await page.evaluate(() => {
    window.__pastArchivedUiTest?.setNextReopenBehavior({
      delayMs: 60,
      error: 'SSH remote unreachable',
    })
  })
  await preview.locator('[data-archived-preview-action="reopen"]').click()
  const previewAlert = preview.getByRole('alert')
  await previewAlert.waitFor({ state: 'visible' })
  expect(await previewAlert.textContent()).toContain('SSH remote unreachable')
  expect(await preview.isVisible()).toBe(true)

  await page.evaluate(() => {
    window.__pastArchivedUiTest?.setNextForgetError('Disk locked')
  })
  await hidePreviewBtn.click()
  await page.waitForFunction(
    () =>
      document
        .querySelector(
          `[data-herdr-archived-preview="${CSS.escape('past:claude:111111111111111111111111')}"] [role="alert"]`,
        )
        ?.textContent?.includes('Disk locked') ?? false,
  )
  expect(await preview.isVisible()).toBe(true)

  // Blocking Fix #1 regression: Cmd+K Shift+Enter Reopen on the CURRENTLY previewed session (with delayed RPC) must NOT bounce Home or drop navigation!
  const modKey = process.platform === 'darwin' ? 'Meta' : 'Control'
  await page.evaluate(() => {
    window.__pastArchivedUiTest?.setNextReopenBehavior({ delayMs: 120 })
  })
  await page.keyboard.press(`${modKey}+k`)
  const paletteInput = page.getByRole('combobox', {
    name: 'Command palette search',
  })
  await paletteInput.waitFor({ state: 'visible' })
  await paletteInput.fill('External Claude auth')
  await page
    .getByRole('option', { name: /External Claude auth refactor/ })
    .waitFor({ state: 'visible' })
  // CJK IME keyCode 229 on Enter & Escape inside CommandPalette must not fire action or close palette!
  await paletteInput.evaluate((el) => {
    const mk = (key: string) => {
      const ev = new KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
      })
      Object.defineProperty(ev, 'keyCode', { value: 229 })
      el.dispatchEvent(ev)
    }
    mk('Enter')
    mk('Escape')
  })
  expect(await paletteInput.isVisible()).toBe(true)
  await paletteInput.press('Shift+Enter')
  // Wait for delayed reopen -> navigates straight into the resumed live terminal!
  await page
    .locator('[data-herdr-row="resumed-2"] [aria-current="page"]')
    .waitFor({ state: 'visible' })
  await page
    .getByText('Live resumed terminal resumed-2')
    .waitFor({ state: 'visible' })

  // 5. Open dialog -> Hide a `past:` item non-destructively (pastVela).
  await toggle.click()
  await dialog.waitFor({ state: 'visible' })
  const velaRow = dialog.locator(`[data-past-archived-item="${pastVela.id}"]`)
  await velaRow.hover()
  const hideRowBtn = velaRow.locator('[data-past-archived-action="hide"]')
  expect(await hideRowBtn.getAttribute('title')).toContain('untouched on disk')
  await hideRowBtn.click()
  await velaRow.waitFor({ state: 'detached' })
  expect(
    await page.evaluate(() => window.__pastArchivedUiTest?.forgetCalls),
  ).toEqual([pastClaude.id, pastVela.id])

  // Close dialog via Close button.
  await dialog.locator('[data-past-archived-close="true"]').click()
  await dialog.waitFor({ state: 'hidden' })

  // 6. Cmd+K integration: Open Past & Archived command + Past & Archived group Enter preview & Shift+Enter Reopen!
  await page.keyboard.press(`${modKey}+k`)
  await paletteInput.waitFor({ state: 'visible' })

  // Search for "Open Past & Archived" command and open the dialog directly from Cmd+K.
  await paletteInput.fill('Open Past')
  const openPastOption = page.getByRole('option', {
    name: /Open Past & Archived/,
  })
  await openPastOption.waitFor({ state: 'visible' })
  await openPastOption.click()
  await dialog.waitFor({ state: 'visible' })
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })

  // Reopen Cmd+K -> search for Remote Codex CUDA profiler -> Enter opens read-only preview (no extra reopen calls!).
  const reopensBeforePreview = await page.evaluate(
    () => window.__pastArchivedUiTest?.reopenCalls.length ?? 0,
  )
  await page.keyboard.press(`${modKey}+k`)
  await paletteInput.waitFor({ state: 'visible' })
  await paletteInput.fill('CUDA profiler')
  const codexOpt = page.getByRole('option', {
    name: /Remote Codex CUDA profiler/,
  })
  await codexOpt.waitFor({ state: 'visible' })
  await paletteInput.press('Enter')
  const codexPreview = page.locator(
    `[data-herdr-archived-preview="${pastCodexRemote.id}"]`,
  )
  await codexPreview.waitFor({ state: 'visible' })
  await codexPreview
    .getByText('CUDA kernel flamegraph captured cleanly on gpu-box.')
    .waitFor({ state: 'visible' })
  expect(
    await page.evaluate(() => window.__pastArchivedUiTest?.reopenCalls.length),
  ).toBe(reopensBeforePreview)

  // Reopen Cmd+K -> search for Agy Mono palette audit -> Shift+Enter triggers direct Reopen!
  await page.keyboard.press(`${modKey}+k`)
  await paletteInput.waitFor({ state: 'visible' })
  await paletteInput.fill('Agy Mono palette')
  await page
    .getByRole('option', { name: /Agy Mono palette audit/ })
    .waitFor({ state: 'visible' })
  await paletteInput.press('Shift+Enter')

  await page.waitForFunction(
    (expected) =>
      (window.__pastArchivedUiTest?.reopenCalls.length ?? 0) === expected,
    reopensBeforePreview + 1,
  )
  if (pageErrors.length > 0) {
    throw new Error(`Renderer pageerror: ${pageErrors.join(' | ')}`)
  }
  await page
    .locator('[data-herdr-row="resumed-3"] [aria-current="page"]')
    .waitFor({ state: 'visible' })
  await page
    .getByText('Live resumed terminal resumed-3')
    .waitFor({ state: 'visible' })

  // 7. Back navigation (Cmd+[ / Alt+Left) returns cleanly to the previously previewed `past:` session!
  await page.evaluate((isMacPlatform) => {
    window.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: isMacPlatform ? '[' : 'ArrowLeft',
        code: isMacPlatform ? 'BracketLeft' : 'ArrowLeft',
        metaKey: isMacPlatform,
        altKey: !isMacPlatform,
        bubbles: true,
        cancelable: true,
      }),
    )
  }, process.platform === 'darwin')
  await codexPreview.waitFor({ state: 'visible' })

  // 8. Refresh error surfaces inline error + Retry recovers cleanly, then Reopen keeps row visible with loading spinner before switching!
  await page.evaluate(() => {
    window.__pastArchivedUiTest?.setNextListError(
      'Temporary remote SSH timeout',
    )
  })
  await toggle.click()
  await dialog.waitFor({ state: 'visible' })
  const inlineError = dialog.locator('[data-past-archived-inline-error="true"]')
  await inlineError.waitFor({ state: 'visible' })
  expect(await inlineError.textContent()).toContain(
    'Temporary remote SSH timeout',
  )
  await inlineError.getByRole('button', { name: 'Retry' }).click()
  await inlineError.waitFor({ state: 'hidden' })

  await page.evaluate(() => {
    window.__pastArchivedUiTest?.setNextReopenBehavior({ delayMs: 180 })
  })
  const codexRow = dialog.locator(
    `[data-past-archived-item="${pastCodexRemote.id}"]`,
  )
  await codexRow.hover()
  await codexRow.locator('[data-past-archived-action="reopen"]').click()
  // Row stays visible with StatusMark loading spinner while Reopen is in flight!
  await codexRow
    .locator(
      '[data-past-archived-action="reopen"] [data-status-mark="loading"]',
    )
    .waitFor({ state: 'visible' })
  await dialog.waitFor({ state: 'hidden' })
  await page
    .locator('[data-herdr-row="resumed-4"] [aria-current="page"]')
    .waitFor({ state: 'visible' })

  expect(pageErrors).toEqual([])
}, 45_000)
