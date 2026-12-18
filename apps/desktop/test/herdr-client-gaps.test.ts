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
  buildHerdrStatusSidebarView,
  findAdjacentLiveAgent,
  findNextAttentionAgent,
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
      bypassPermissionsByDefault: true,
      notifyOnTurnComplete: true,
      mutedTerminals: [],
      mutedSpaces: [],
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
