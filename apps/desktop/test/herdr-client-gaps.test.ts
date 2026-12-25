import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  buildRelaunchPrefill,
  formatFinishedSummary,
  HerdrFinishedBar,
} from '../src/renderer/herdr/herdr-finished-bar.tsx'
import {
  createHerdrSettingsStore,
  normalizeHerdrSettings,
  toggleMutedEntry,
} from '../src/renderer/herdr/herdr-settings-store.ts'
import { buildHerdrSidebarModel } from '../src/renderer/herdr/herdr-sidebar-model.ts'
import {
  autoExpandHerdrCollapsed,
  buildHerdrStatusSidebarView,
  buildHerdrTimeSidebarView,
  findAdjacentLiveAgent,
  findHerdrSelectedCollapseKey,
  findNextAttentionAgent,
  formatHerdrRelativeTime,
  HERDR_OTHER_COLLAPSE_KEY,
  HERDR_SIDEBAR_SORT_OPTIONS,
  HERDR_STATUS_TERMS_COLLAPSE_KEY,
  HERDR_TIME_TERMS_COLLAPSE_KEY,
  herdrStatusCollapseKey,
  herdrTimeCollapseKey,
  loadHerdrSidebarSortMode,
  saveHerdrSidebarSortMode,
  sortHerdrSidebarModel,
} from '../src/renderer/herdr/herdr-sidebar-sort.ts'
import { buildSafeMachineCommands } from '../src/renderer/settings/herdr-machines-section.tsx'
import type {
  HerdrSettings,
  HerdrSnapshot,
  HerdrTerminal,
} from '../src/shared/herdr.ts'

function makeTerminal(overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address: 't1',
    machine: null,
    engine: 'claude',
    name: null,
    title: 'Agent',
    labels: { 'herdr.space': 'sp-b' },
    argv: ['claude'],
    cwd: '/work/beta',
    state: 'live',
    created_ms: 1_000,
    finished_ms: null,
    pid: 100,
    parent: null,
    cols: 120,
    rows: 40,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 1,
    reported: true,
    status: { state: 'idle', app: 'claude-code' },
    status_ms: 1_000,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: 'id-1',
    ...overrides,
  }
}

function makeSnapshot(terminals: HerdrTerminal[]): HerdrSnapshot {
  return {
    connection: 'connected',
    socketPath: '/tmp/test.sock',
    version: '0.1.23',
    coreName: 'default',
    features: [],
    terminals,
    machines: [],
    docs: {
      '': {
        machine: null,
        version: 1,
        spaces: [
          {
            id: 'sp-b',
            name: 'zebra',
            folder: '/work/zebra',
            tabs: [{ id: 'tab-1', name: '1', terminals: ['t-idle', 't-work'] }],
          },
          {
            id: 'sp-a',
            name: 'alpha',
            folder: '/work/alpha',
            tabs: [
              {
                id: 'tab-2',
                name: '1',
                terminals: ['t-blocked', 't-unread', 't-shell'],
              },
            ],
          },
        ],
      },
    },
    templates: [],
    herdrAppAvailable: true,
    sessionTitles: {},
  }
}

describe('Herdr sidebar sorting, status grouping, and attention navigation', () => {
  const terminals = [
    makeTerminal({
      address: 't-idle',
      title: 'Zeta idle',
      labels: { 'herdr.space': 'sp-b', 'herdr.seen': '1' },
      status: { state: 'idle', app: 'claude-code' },
      status_ms: 2_000,
    }),
    makeTerminal({
      address: 't-work',
      title: 'Beta work',
      labels: { 'herdr.space': 'sp-b', 'herdr.pinned': '1' },
      status: { state: 'working', app: 'claude-code' },
      status_ms: 5_000,
    }),
    makeTerminal({
      address: 't-blocked',
      title: 'Needs approval',
      labels: { 'herdr.space': 'sp-a', 'herdr.seen': '1' },
      status: { state: 'blocked', kind: 'permission', msg: 'Allow?' },
      status_ms: 6_000,
    }),
    makeTerminal({
      address: 't-unread',
      title: 'Finished turn',
      labels: { 'herdr.space': 'sp-a', 'herdr.seen': '0' },
      turn: 3,
      status: { state: 'idle', app: 'codex' },
      engine: 'codex',
      status_ms: 4_000,
    }),
    makeTerminal({
      address: 't-shell',
      engine: null,
      title: 'zsh',
      argv: ['/bin/zsh'],
      status: null,
      labels: { 'herdr.space': 'sp-a' },
      foreground: { pid: 50, name: 'zsh', argv: ['-zsh'], cwd: '/work/alpha' },
    }),
    makeTerminal({
      address: 't-dead',
      title: 'Old finished',
      state: 'finished',
      exit_code: 0,
      finished_ms: 3_000,
      status: { state: 'blocked', msg: 'stale' },
    }),
  ]
  const snapshot = makeSnapshot(terminals)

  test('sortHerdrSidebarModel sorts spaces & items alphabetically in name mode and keeps doc order in space mode', () => {
    const raw = buildHerdrSidebarModel(snapshot)
    expect(raw.machines[0]!.spaces.map((s) => s.name)).toEqual([
      'zebra',
      'alpha',
    ])

    const byName = sortHerdrSidebarModel(raw, 'name')
    expect(byName.machines[0]!.spaces.map((s) => s.name)).toEqual([
      'alpha',
      'zebra',
    ])
    // Pinned items stay first inside a space.
    expect(
      byName.machines[0]!.spaces[1]!.items.map((i) => i.terminal.address),
    ).toEqual(['t-work', 't-idle'])
  })

  test('buildHerdrStatusSidebarView groups live agents by Needs input -> Working -> Unread -> Idle and separates non-AI terminals', () => {
    const raw = buildHerdrSidebarModel(snapshot)
    const view = buildHerdrStatusSidebarView(raw)
    expect(view.sections.map((s) => [s.tone, s.label])).toEqual([
      ['waiting', 'Needs input'],
      ['running', 'Working'],
      ['unread', 'Unread'],
      ['idle', 'Idle'],
    ])
    expect(view.sections[0]!.items.map((e) => e.item.terminal.address)).toEqual(
      ['t-blocked'],
    )
    expect(view.sections[1]!.items.map((e) => e.item.terminal.address)).toEqual(
      ['t-work'],
    )
    expect(view.sections[2]!.items.map((e) => e.item.terminal.address)).toEqual(
      ['t-unread'],
    )
    expect(view.sections[3]!.items.map((e) => e.item.terminal.address)).toEqual(
      ['t-idle'],
    )
    expect(view.terminals.map((e) => e.item.terminal.address)).toEqual([
      't-shell',
    ])
  })

  test('findNextAttentionAgent prioritizes blocked/error over unread, cycles cleanly, and ignores dead terminals', () => {
    expect(findNextAttentionAgent(snapshot, null)).toBe('t-blocked')
    expect(findNextAttentionAgent(snapshot, 't-blocked')).toBe('t-unread')
    expect(findNextAttentionAgent(snapshot, 't-unread')).toBe('t-blocked')
    expect(findNextAttentionAgent(snapshot, 't-idle')).toBe('t-blocked')
  })

  test('findAdjacentLiveAgent cycles forward and backward across live AI agents', () => {
    expect(findAdjacentLiveAgent(snapshot, null, 1)).toBe('t-work')
    expect(findAdjacentLiveAgent(snapshot, 't-work', 1)).toBe('t-idle')
    expect(findAdjacentLiveAgent(snapshot, 't-work', -1)).toBe('t-unread')
  })

  test('buildHerdrTimeSidebarView buckets Pinned / Today / Yesterday / Earlier across local calendar boundaries, ties by address, and isolates Terminals', () => {
    const now = new Date(2026, 5, 15, 14, 30, 0).getTime()
    const startOfToday = new Date(2026, 5, 15, 0, 0, 0).getTime()
    const startOfYesterday = new Date(2026, 5, 14, 0, 0, 0).getTime()

    const timeSnap = makeSnapshot([
      // Old pinned agent must appear ONLY in Pinned, never duplicated in Earlier.
      makeTerminal({
        address: 't-pin-old',
        title: 'Old pinned',
        labels: { 'herdr.space': 'sp-b', 'herdr.pinned': '1' },
        status_ms: startOfYesterday - 5 * 86_400_000,
      }),
      makeTerminal({
        address: 't-pin-new',
        title: 'New pinned',
        labels: { 'herdr.space': 'sp-a', 'herdr.pinned': '1' },
        status_ms: now - 120_000,
      }),
      // Future-skewed timestamp lands cleanly in Today.
      makeTerminal({
        address: 't-future',
        title: 'Future skew',
        labels: { 'herdr.space': 'sp-a' },
        status_ms: now + 90_000,
      }),
      // Equal activity timestamps tie-break deterministically by address ascending.
      makeTerminal({
        address: 't-tie-b',
        title: 'Tie B',
        labels: { 'herdr.space': 'sp-b' },
        status_ms: startOfToday,
      }),
      makeTerminal({
        address: 't-tie-a',
        title: 'Tie A',
        labels: { 'herdr.space': 'sp-b' },
        status_ms: null,
        created_ms: startOfToday,
      }),
      // Exact local midnight boundary: 1ms before today belongs to Yesterday.
      makeTerminal({
        address: 't-yest-late',
        title: 'Yesterday late',
        labels: { 'herdr.space': 'sp-a' },
        status_ms: startOfToday - 1,
      }),
      makeTerminal({
        address: 't-yest-start',
        title: 'Yesterday start',
        labels: { 'herdr.space': 'sp-a' },
        status_ms: startOfYesterday,
      }),
      // 1ms before yesterday belongs to Earlier.
      makeTerminal({
        address: 't-earlier',
        title: 'Earlier agent',
        labels: {},
        cwd: null,
        status_ms: startOfYesterday - 1,
      }),
      // Non-AI shells (in space and in Other) belong exclusively to Terminals.
      makeTerminal({
        address: 't-shell-space',
        engine: null,
        title: 'zsh',
        argv: ['/bin/zsh'],
        status: null,
        labels: { 'herdr.space': 'sp-a' },
        foreground: {
          pid: 51,
          name: 'zsh',
          argv: ['-zsh'],
          cwd: '/work/alpha',
        },
        created_ms: now - 5_000,
        status_ms: null,
      }),
      makeTerminal({
        address: 't-shell-other',
        engine: null,
        title: 'bash',
        argv: ['/bin/bash'],
        status: null,
        cwd: null,
        labels: {},
        foreground: null,
        created_ms: now - 10_000,
        status_ms: null,
      }),
    ])
    timeSnap.docs['']!.spaces[0]!.tabs[0]!.terminals = [
      't-pin-old',
      't-tie-b',
      't-tie-a',
    ]
    timeSnap.docs['']!.spaces[1]!.tabs[0]!.terminals = [
      't-pin-new',
      't-future',
      't-yest-late',
      't-yest-start',
      't-shell-space',
    ]

    const model = buildHerdrSidebarModel(timeSnap)
    const view = buildHerdrTimeSidebarView(model, now)

    expect(view.sections.map((s) => [s.bucket, s.label])).toEqual([
      ['pinned', 'Pinned'],
      ['today', 'Today'],
      ['yesterday', 'Yesterday'],
      ['earlier', 'Earlier'],
    ])
    expect(view.sections[0]!.items.map((e) => e.item.terminal.address)).toEqual(
      ['t-pin-new', 't-pin-old'],
    )
    expect(view.sections[1]!.items.map((e) => e.item.terminal.address)).toEqual(
      ['t-future', 't-tie-a', 't-tie-b'],
    )
    expect(view.sections[2]!.items.map((e) => e.item.terminal.address)).toEqual(
      ['t-yest-late', 't-yest-start'],
    )
    expect(view.sections[3]!.items.map((e) => e.item.terminal.address)).toEqual(
      ['t-earlier'],
    )
    expect(view.sections[3]!.items[0]!.spaceName).toBe('Other')
    expect(view.terminals.map((e) => e.item.terminal.address)).toEqual([
      't-shell-space',
      't-shell-other',
    ])

    // Empty buckets are omitted completely.
    const todayOnlyModel = buildHerdrSidebarModel(
      makeSnapshot([
        makeTerminal({
          address: 't-only-today',
          labels: { 'herdr.space': 'sp-a' },
          status_ms: now - 30_000,
        }),
      ]),
    )
    const todayOnlyView = buildHerdrTimeSidebarView(todayOnlyModel, now)
    expect(todayOnlyView.sections.map((s) => s.bucket)).toEqual(['today'])
    expect(todayOnlyView.terminals).toEqual([])

    // Auto-expand collapse key lookup covers time, status, mode-isolated terminals, space, and Other.
    const statusView = buildHerdrStatusSidebarView(model)
    expect(HERDR_TIME_TERMS_COLLAPSE_KEY).not.toBe(
      HERDR_STATUS_TERMS_COLLAPSE_KEY,
    )
    expect(
      findHerdrSelectedCollapseKey({
        current: 'agent:t-yest-late',
        model,
        statusView: null,
        timeView: view,
      }),
    ).toBe(herdrTimeCollapseKey('yesterday'))
    expect(
      findHerdrSelectedCollapseKey({
        current: 'agent:t-shell-other',
        model,
        statusView: null,
        timeView: view,
      }),
    ).toBe(HERDR_TIME_TERMS_COLLAPSE_KEY)
    expect(
      findHerdrSelectedCollapseKey({
        current: 'agent:t-shell-other',
        model,
        statusView,
        timeView: null,
      }),
    ).toBe(HERDR_STATUS_TERMS_COLLAPSE_KEY)
    expect(
      findHerdrSelectedCollapseKey({
        current: 'agent:t-future',
        model,
        statusView,
        timeView: null,
      }),
    ).toBe(herdrStatusCollapseKey('idle'))
    expect(
      findHerdrSelectedCollapseKey({
        current: 'agent:t-earlier',
        model,
        statusView: null,
        timeView: null,
      }),
    ).toBe(HERDR_OTHER_COLLAPSE_KEY)

    // autoExpandHerdrCollapsed clears explicit `true` collapses but preserves explicit `false`
    // expansions (so clicking a terminal inside an opened Terminals/Other bucket and clicking away
    // never slams it shut).
    const explicitOpen = {
      [HERDR_TIME_TERMS_COLLAPSE_KEY]: false,
      [HERDR_OTHER_COLLAPSE_KEY]: false,
    }
    expect(
      autoExpandHerdrCollapsed(explicitOpen, HERDR_TIME_TERMS_COLLAPSE_KEY),
    ).toBe(explicitOpen)
    expect(
      autoExpandHerdrCollapsed(explicitOpen, HERDR_OTHER_COLLAPSE_KEY),
    ).toBe(explicitOpen)
    const absent = { [HERDR_STATUS_TERMS_COLLAPSE_KEY]: true }
    expect(
      autoExpandHerdrCollapsed(absent, HERDR_TIME_TERMS_COLLAPSE_KEY),
    ).toBe(absent)
    expect(
      autoExpandHerdrCollapsed(
        {
          [HERDR_TIME_TERMS_COLLAPSE_KEY]: true,
          [HERDR_STATUS_TERMS_COLLAPSE_KEY]: true,
        },
        HERDR_TIME_TERMS_COLLAPSE_KEY,
      ),
    ).toEqual({ [HERDR_STATUS_TERMS_COLLAPSE_KEY]: true })
  })

  test('formatHerdrRelativeTime and sort mode persistence support Recent (time)', () => {
    const now = 1_750_000_000_000
    expect(formatHerdrRelativeTime(now + 30_000, now)).toBe('now')
    expect(formatHerdrRelativeTime(now, now)).toBe('now')
    expect(formatHerdrRelativeTime(now - 59_999, now)).toBe('now')
    expect(formatHerdrRelativeTime(now - 60_000, now)).toBe('1m')
    expect(formatHerdrRelativeTime(now - 59 * 60_000 - 59_000, now)).toBe('59m')
    expect(formatHerdrRelativeTime(now - 60 * 60_000, now)).toBe('1h')
    expect(formatHerdrRelativeTime(now - 23 * 3_600_000 - 59_000, now)).toBe(
      '23h',
    )
    expect(formatHerdrRelativeTime(now - 24 * 3_600_000, now)).toBe('1d')
    expect(formatHerdrRelativeTime(now - 4.8 * 86_400_000, now)).toBe('4d')

    expect(HERDR_SIDEBAR_SORT_OPTIONS.map((o) => [o.value, o.label])).toEqual([
      ['space', 'By space'],
      ['time', 'By recent'],
      ['status', 'By status'],
      ['name', 'By name'],
    ])

    const orig = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    const store = new Map<string, string>()
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, String(v)),
        removeItem: (k: string) => store.delete(k),
      },
    })
    try {
      expect(loadHerdrSidebarSortMode()).toBe('space')
      saveHerdrSidebarSortMode('time')
      expect(loadHerdrSidebarSortMode()).toBe('time')
      store.set('vela:herdr-sidebar-sort', 'invalid')
      expect(loadHerdrSidebarSortMode()).toBe('space')
    } finally {
      if (orig) Object.defineProperty(globalThis, 'localStorage', orig)
      else delete (globalThis as { localStorage?: unknown }).localStorage
    }
  })
})

describe('Herdr finished terminal lifecycle & settings helpers', () => {
  test('formats exit code, signal, and reason summaries and builds relaunch prefill', () => {
    expect(
      formatFinishedSummary(
        makeTerminal({ state: 'finished', exit_code: 0, finished_ms: null }),
      ),
    ).toEqual({ label: 'Finished · exit 0', failed: false })

    expect(
      formatFinishedSummary(
        makeTerminal({ state: 'finished', exit_code: 137, finished_ms: null }),
      ),
    ).toEqual({ label: 'Exited · code 137', failed: true })

    expect(
      formatFinishedSummary(
        makeTerminal({
          state: 'finished',
          exit_code: null,
          signal: 'SIGTERM',
          finished_ms: null,
        }),
      ),
    ).toEqual({ label: 'Stopped · signal SIGTERM', failed: true })

    const finishedWithDoc = makeTerminal({
      address: 't-fin-doc',
      engine: 'claude',
      status: { state: 'idle', app: 'claude-code' },
      cwd: '/work/alpha',
      labels: {},
      state: 'finished',
    })
    const finishedWithLabel = makeTerminal({
      address: 'gpu/t9',
      machine: 'gpu',
      engine: 'codex',
      status: { state: 'idle', app: 'codex' },
      cwd: '/srv/repo',
      labels: { 'herdr.space': 'sp-remote-api' },
      state: 'finished',
    })
    const finishedSnap = makeSnapshot([finishedWithDoc, finishedWithLabel])
    finishedSnap.docs['']!.spaces[1]!.tabs[0]!.terminals.push('t-fin-doc')

    expect(buildRelaunchPrefill(finishedWithDoc, finishedSnap)).toMatchObject({
      machine: null,
      cwd: '/work/alpha',
      spaceId: 'sp-a',
      agent: 'claude',
    })
    expect(buildRelaunchPrefill(finishedWithLabel, finishedSnap)).toMatchObject(
      {
        machine: 'gpu',
        cwd: '/srv/repo',
        spaceId: 'sp-remote-api',
        agent: 'codex',
      },
    )

    const markup = renderToStaticMarkup(
      createElement(HerdrFinishedBar, {
        terminal: makeTerminal({
          address: 't-done',
          state: 'finished',
          exit_code: 0,
        }),
        onNewAgent: () => {},
      }),
    )
    expect(markup).toContain('Finished · exit 0')
    expect(markup).toContain('New agent here')
    expect(markup).toContain('Remove')
  })

  test('normalizes partial HerdrSettings and toggles muted entries cleanly', () => {
    expect(normalizeHerdrSettings(undefined)).toEqual({
      suppressWhenHerdrFrontmost: true,
      bypassPermissionsByDefault: false,
      injectHostContext: false,
      notifyOnTurnComplete: true,
      autoSleepMinutes: 30,
      autoRetryTransport: true,
      mutedTerminals: [],
      mutedSpaces: [],
      defaultAgent: null,
    })
    expect(toggleMutedEntry(['t1'], 't2')).toEqual(['t1', 't2'])
    expect(toggleMutedEntry(['t1', 't2'], 't1')).toEqual(['t2'])
  })

  test('buildSafeMachineCommands sanitizes remote logout_linger_user and machine name against shell injection', () => {
    expect(
      buildSafeMachineCommands({
        name: 'gpu-box.1',
        logout_linger_user: 'dev_user-1',
      }),
    ).toEqual({
      loginCmd: 'hc machine login gpu-box.1',
      lingerCmd: 'sudo loginctl enable-linger -- dev_user-1',
    })

    for (const badUser of [
      'dev; rm -rf /',
      '$(whoami)',
      'dev`id`',
      '-flag',
      'user name',
      '',
    ]) {
      expect(
        buildSafeMachineCommands({
          name: 'gpu',
          logout_linger_user: badUser,
        }).lingerCmd,
      ).toBe('sudo loginctl enable-linger -- <user>')
    }

    expect(
      buildSafeMachineCommands({
        name: 'bad;id',
        logout_linger_user: 'dev',
      }).loginCmd,
    ).toBe('hc machine login <machine>')
  })

  test('createHerdrSettingsStore guards against stale refresh overwrites and preserves sibling updates on failure', async () => {
    let resolveSlowRefresh!: (value: HerdrSettings) => void
    let serverState: HerdrSettings = {
      suppressWhenHerdrFrontmost: true,
      bypassPermissionsByDefault: true,
      injectHostContext: false,
      notifyOnTurnComplete: true,
      mutedTerminals: [],
      mutedSpaces: [],
    }
    let failNextSave = false
    const store = createHerdrSettingsStore(() => ({
      getSettings: () =>
        new Promise<HerdrSettings>((resolve) => {
          resolveSlowRefresh = resolve
        }),
      saveSettings: async (patch) => {
        if (failNextSave) {
          failNextSave = false
          throw new Error('disk full')
        }
        serverState = { ...serverState, ...patch }
        return structuredClone(serverState)
      },
    }))

    // Start slow initial refresh, then mutate before refresh settles -> stale refresh must NOT clobber mutation.
    const refreshP = store.refresh()
    await store.update({ notifyOnTurnComplete: false })
    expect(store.getSnapshot().notifyOnTurnComplete).toBe(false)
    resolveSlowRefresh({
      suppressWhenHerdrFrontmost: true,
      bypassPermissionsByDefault: true,
      injectHostContext: false,
      notifyOnTurnComplete: true,
      mutedTerminals: [],
      mutedSpaces: [],
    })
    await refreshP
    expect(store.getSnapshot().notifyOnTurnComplete).toBe(false)

    // Sibling save succeeds while a subsequent queued save fails -> only the failed patch rolls back.
    const p1 = store.update({ mutedTerminals: ['t1'] })
    failNextSave = false
    const p2 = p1.then(() => {
      failNextSave = true
      return store.update({ mutedSpaces: ['::sp-1'] })
    })
    await p1
    await expect(p2).rejects.toThrow('disk full')
    expect(store.getSnapshot().mutedTerminals).toEqual(['t1'])
    expect(store.getSnapshot().mutedSpaces).toEqual([])
  })
})
