import { afterEach, beforeEach, expect, test } from 'bun:test'
import { buildAppPaletteItems } from '../src/renderer/frame/app-palette.ts'
import {
  loadLastView,
  loadPersistedDrafts,
  saveLastView,
  savePersistedDrafts,
} from '../src/renderer/frame/ui-persistence.ts'
import {
  buildHerdrSidebarModel,
  herdrActiveAgents,
  herdrDependentChildCount,
  herdrDisplayTitle,
  herdrEngineTag,
  herdrFooterSummary,
  herdrNeedsYou,
  herdrTerminalTone,
  isHerdrPinned,
  isHerdrShell,
} from '../src/renderer/herdr/herdr-sidebar-model.ts'
import { buildHerdrRunInput } from '../src/renderer/herdr/new-agent-dialog.tsx'
import {
  HERDR_GUI_LAUNCH_LABEL,
  type HerdrMachine,
  type HerdrSnapshot,
  type HerdrTerminal,
} from '../src/shared/herdr.ts'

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
    title: '',
    labels: {},
    argv: ['claude'],
    cwd: '/repo/default',
    state: 'live',
    created_ms: 1_700_000_000_000,
    finished_ms: null,
    pid: 1000,
    parent: null,
    cols: 120,
    rows: 40,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 0,
    reported: false,
    status: null,
    status_ms: null,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: 'id',
    ...overrides,
  }
}

function makeMachine(
  name: string,
  overrides: Partial<HerdrMachine> = {},
): HerdrMachine {
  return {
    name,
    target: `dev@${name}`,
    id: `m-${name}`,
    host: `${name}.internal`,
    version: '0.1.23',
    state: 'connected',
    session: 'default',
    temporary: false,
    via: false,
    since_ms: 1_700_000_000_000,
    why: null,
    ...overrides,
  }
}

function makeSnapshot(overrides: Partial<HerdrSnapshot> = {}): HerdrSnapshot {
  return {
    connection: 'connected',
    socketPath: '/tmp/herdr.sock',
    version: '0.1.23',
    coreName: 'default',
    features: ['automatic_input'],
    terminals: [],
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: true,
    ...overrides,
  }
}

test('herdrTerminalTone strictly enforces labels.md priority and missing herdr.seen !== 0', () => {
  // Missing herdr.seen with turn > 0 must be idle, NEVER unread.
  expect(herdrTerminalTone(makeTerminal('t1', { turn: 5, labels: {} }))).toBe(
    'idle',
  )
  expect(
    herdrTerminalTone(
      makeTerminal('t1', { turn: 5, labels: { 'herdr.seen': '' } }),
    ),
  ).toBe('idle')

  // Explicit herdr.seen < turn is unread; equal or greater is idle.
  expect(
    herdrTerminalTone(
      makeTerminal('t1', { turn: 1, labels: { 'herdr.seen': '0' } }),
    ),
  ).toBe('unread')
  expect(
    herdrTerminalTone(
      makeTerminal('t1', { turn: 4, labels: { 'herdr.seen': '3' } }),
    ),
  ).toBe('unread')
  expect(
    herdrTerminalTone(
      makeTerminal('t1', { turn: 4, labels: { 'herdr.seen': '4' } }),
    ),
  ).toBe('idle')

  // blocked/error > working > unread > idle.
  expect(
    herdrTerminalTone(
      makeTerminal('t1', {
        turn: 4,
        labels: { 'herdr.seen': '2' },
        status: { state: 'working' },
      }),
    ),
  ).toBe('running')
  expect(
    herdrTerminalTone(
      makeTerminal('t1', {
        turn: 4,
        labels: { 'herdr.seen': '4' },
        status: { state: 'blocked', kind: 'permission' },
      }),
    ),
  ).toBe('waiting')
  expect(
    herdrTerminalTone(
      makeTerminal('t1', {
        turn: 0,
        status: { state: 'error', msg: 'boom' },
      }),
    ),
  ).toBe('waiting')
})

test('herdrDisplayTitle, isHerdrPinned, isHerdrShell, and herdrEngineTag normalize metadata', () => {
  expect(
    herdrDisplayTitle(
      makeTerminal('t1', {
        title: '  Fix parser  ',
        name: 'worker',
        cwd: '/a/b',
      }),
    ),
  ).toBe('Fix parser')
  expect(
    herdrDisplayTitle(
      makeTerminal('t1', { title: '', name: 'reviewer', cwd: '/a/b' }),
    ),
  ).toBe('reviewer')
  expect(
    herdrDisplayTitle(
      makeTerminal('t1', {
        title: '',
        name: null,
        cwd: '/a/old',
        foreground: {
          pid: 1,
          name: 'claude',
          argv: ['claude'],
          cwd: '/a/actual-repo',
        },
      }),
    ),
  ).toBe('actual-repo')
  expect(
    herdrDisplayTitle(
      makeTerminal('rohan/t7', { title: '', name: null, cwd: '' }),
    ),
  ).toBe('rohan/t7')

  expect(isHerdrPinned(makeTerminal('t1', { labels: {} }))).toBe(false)
  expect(
    isHerdrPinned(makeTerminal('t1', { labels: { 'herdr.pinned': '' } })),
  ).toBe(false)
  expect(
    isHerdrPinned(makeTerminal('t1', { labels: { 'herdr.pinned': '0' } })),
  ).toBe(false)
  expect(
    isHerdrPinned(makeTerminal('t1', { labels: { 'herdr.pinned': '1' } })),
  ).toBe(true)

  expect(isHerdrShell(makeTerminal('t1', { engine: 'shell', argv: [] }))).toBe(
    true,
  )
  expect(
    isHerdrShell(
      makeTerminal('t1', {
        engine: 'zsh',
        argv: ['/bin/zsh', '-l'],
        foreground: { pid: 2, name: 'zsh', argv: ['-zsh'], cwd: '/tmp' },
      }),
    ),
  ).toBe(true)
  expect(
    isHerdrShell(
      makeTerminal('t1', {
        engine: 'claude-code',
        status: { state: 'working', app: 'claude-code' },
      }),
    ),
  ).toBe(false)
  expect(
    herdrEngineTag(
      makeTerminal('t1', {
        engine: 'antigravity',
        status: { state: 'idle', app: 'antigravity' },
      }),
    ),
  ).toBe('agy')
})

test('buildHerdrSidebarModel groups Machine -> Space, flattens multi-pane tabs, pins first, nests children, and splits Background & Shells', () => {
  const localPinned = makeTerminal('t2', {
    title: 'Pinned agent',
    engine: 'agy',
    labels: { 'herdr.space': 'sp-local', 'herdr.pinned': '1' },
    cwd: '/work/vela',
    created_ms: 100,
  })
  const localRegular = makeTerminal('t1', {
    title: 'First tab pane',
    engine: 'claude',
    labels: { 'herdr.space': 'sp-local', where: 'vela-app / 1' },
    cwd: '/work/vela',
    created_ms: 200,
  })
  const localPane2 = makeTerminal('t3', {
    title: 'Second pane same tab',
    engine: 'codex',
    labels: { where: 'vela-app / 1' },
    cwd: '/work/vela',
    created_ms: 150,
  })
  const remoteParent = makeTerminal('buildbox/t10', {
    title: 'Remote lead',
    engine: 'claude',
    labels: { 'herdr.space': 'sp-remote' },
    cwd: '/srv/api',
    status: { state: 'blocked', msg: 'Approve cargo test?' },
    status_ms: 500,
  })
  const remoteChild = makeTerminal('buildbox/t11', {
    title: 'Child verifier',
    engine: 'pi',
    parent: 'buildbox/t10',
    labels: { 'herdr.space': 'sp-remote' },
    cwd: '/srv/api',
    status: { state: 'working' },
    status_ms: 600,
  })
  const bgWorker = makeTerminal('t20', {
    title: 'Background worker',
    engine: 'claude',
    labels: {},
    cwd: '/work/vela',
    status: { state: 'working' },
    status_ms: 300,
  })
  const shellTerm = makeTerminal('t30', {
    title: 'zsh',
    engine: 'shell',
    argv: ['/bin/zsh', '-l'],
    labels: { 'herdr.space': 'sp-local' },
    cwd: '/work/vela',
  })
  const finishedTerm = makeTerminal('t99', {
    title: 'Finished run',
    state: 'finished',
    finished_ms: 900,
    labels: { 'herdr.space': 'sp-local' },
  })

  const snapshot = makeSnapshot({
    machines: [makeMachine('buildbox', { state: 'connected' })],
    docs: {
      '': {
        machine: null,
        version: 1,
        spaces: [
          {
            id: 'sp-local',
            name: '',
            folder: '/Users/example',
            tabs: [{ id: 'tab-1', name: '1', terminals: ['t1', 't3', 't2'] }],
          },
        ],
      },
      buildbox: {
        machine: 'buildbox',
        version: 1,
        spaces: [
          {
            id: 'sp-remote',
            name: 'api-server',
            folder: '/srv/api',
            tabs: [
              {
                id: 'tab-r1',
                name: 'main',
                terminals: ['buildbox/t10', 'buildbox/t11'],
              },
            ],
          },
        ],
      },
    },
    terminals: [
      localRegular,
      localPinned,
      localPane2,
      remoteParent,
      remoteChild,
      bgWorker,
      shellTerm,
      finishedTerm,
    ],
  })

  const model = buildHerdrSidebarModel(snapshot)
  expect(model.totalLive).toBe(7)
  expect(model.machines.map((m) => m.machine)).toEqual([null, 'buildbox'])
  expect(model.machines[0]!.isLocal).toBe(true)
  expect(model.machines[1]!.state).toBe('connected')

  // Local space uses labels.where first segment when doc space.name is blank, flattens multi-pane tab, pinned sorted first.
  const localSpace = model.machines[0]!.spaces[0]!
  expect(localSpace.name).toBe('vela-app')
  expect(localSpace.folder).toBe('/work/vela')
  expect(localSpace.items.map((i) => i.terminal.address)).toEqual([
    't2',
    't1',
    't3',
  ])
  expect(localSpace.items[0]!.pinned).toBe(true)

  // Remote space nests child 1 level directly beneath parent.
  const remoteSpace = model.machines[1]!.spaces[0]!
  expect(remoteSpace.name).toBe('api-server')
  expect(
    remoteSpace.items.map((i) => ({
      address: i.terminal.address,
      depth: i.depth,
      tone: i.tone,
    })),
  ).toEqual([
    { address: 'buildbox/t10', depth: 0, tone: 'waiting' },
    { address: 'buildbox/t11', depth: 1, tone: 'running' },
  ])

  // Background and Shells split cleanly; finished terminals excluded from sidebar.
  expect(model.background.map((i) => i.terminal.address)).toEqual(['t20'])
  expect(model.shells.map((i) => i.terminal.address)).toEqual(['t30'])

  // Needs you, dependent child count, active agents, footer summary.
  expect(herdrNeedsYou(snapshot).map((t) => t.address)).toEqual([
    'buildbox/t10',
  ])
  expect(herdrDependentChildCount(snapshot, 'buildbox/t10')).toBe(1)
  expect(herdrDependentChildCount(snapshot, 't1')).toBe(0)
  expect(herdrFooterSummary(snapshot)).toEqual({ liveCount: 7, hostCount: 2 })
  const activeAddrs = herdrActiveAgents(snapshot).map((t) => t.address)
  expect(activeAddrs).not.toContain('buildbox/t10')
  expect(activeAddrs).not.toContain('t30')
  expect(activeAddrs[0]).toBe('buildbox/t11')
})

test('buildHerdrSidebarModel handles cyclic parent pointers without infinite recursion', () => {
  const a = makeTerminal('t1', {
    parent: 't2',
    labels: { 'herdr.space': 's1' },
  })
  const b = makeTerminal('t2', {
    parent: 't1',
    labels: { 'herdr.space': 's1' },
  })
  const model = buildHerdrSidebarModel(makeSnapshot({ terminals: [a, b] }))
  expect(model.machines[0]!.spaces[0]!.items.map((i) => i.depth)).toEqual([
    0, 0,
  ])
})

test('buildHerdrSidebarModel promotes vela.gui=1 roots into foreground spaces while keeping external workers in Background', () => {
  const guiMatchedDoc = makeTerminal('t-gui-doc', {
    title: 'Matched space chat',
    cwd: '/work/vela/',
    labels: { [HERDR_GUI_LAUNCH_LABEL]: '1' },
  })
  const guiNoDoc = makeTerminal('t-gui-fresh', {
    title: 'Fresh folder chat',
    cwd: '/tmp/scratch-repo',
    labels: { [HERDR_GUI_LAUNCH_LABEL]: '1' },
  })
  const guiChild = makeTerminal('t-gui-child', {
    title: 'Spawned worker',
    parent: 't-ext-bg',
    cwd: '/tmp/scratch-repo',
    labels: { [HERDR_GUI_LAUNCH_LABEL]: '1' },
  })
  const externalBg = makeTerminal('t-ext-bg', {
    title: 'External worker',
    cwd: '/tmp/scratch-repo',
    labels: {},
  })

  const model = buildHerdrSidebarModel(
    makeSnapshot({
      docs: {
        '': {
          machine: null,
          version: 1,
          spaces: [
            {
              id: 'sp-vela',
              name: 'vela-app',
              folder: '/work/vela',
              tabs: [],
            },
          ],
        },
      },
      terminals: [guiMatchedDoc, guiNoDoc, guiChild, externalBg],
    }),
  )

  expect(model.machines).toHaveLength(1)
  expect(
    model.machines[0]!.spaces.map((s) => ({
      id: s.spaceId,
      name: s.name,
      addrs: s.items.map((i) => i.terminal.address),
    })),
  ).toEqual([
    { id: 'sp-vela', name: 'vela-app', addrs: ['t-gui-doc'] },
    {
      id: 'folder:/tmp/scratch-repo',
      name: 'scratch-repo',
      addrs: ['t-gui-fresh'],
    },
  ])
  expect(model.background.map((i) => i.terminal.address)).toEqual([
    't-ext-bg',
    't-gui-child',
  ])
})

test('buildHerdrRunInput maps local/remote, agy/claude/codex/pi/vela, templates, leading-dash prompts, and shell safely', () => {
  expect(
    buildHerdrRunInput({
      machine: '__local__',
      agent: 'codex',
      folder: '/work/vela',
      name: 'audit',
      firstMessage: '- Check parser edge cases',
    }),
  ).toEqual({
    argv: ['codex', '--', '- Check parser edge cases'],
    keep: true,
    cwd: '/work/vela',
    name: 'audit',
  })

  expect(
    buildHerdrRunInput({
      machine: '__local__',
      agent: 'claude',
      folder: '/work/vela',
      name: '',
      firstMessage: '- Fix auth race',
    }),
  ).toEqual({
    argv: ['claude', '--', '- Fix auth race'],
    keep: true,
    cwd: '/work/vela',
  })

  expect(
    buildHerdrRunInput({
      machine: '__local__',
      agent: 'pi',
      folder: '',
      name: '',
      firstMessage: '- Inspect diff',
    }),
  ).toEqual({
    argv: ['pi', '--', '- Inspect diff'],
    keep: true,
  })

  expect(
    buildHerdrRunInput({
      machine: '__local__',
      agent: 'agy',
      folder: '/work/vela',
      name: '',
      firstMessage: 'Refactor sidebar navigation',
    }),
  ).toEqual({
    argv: ['agy', '--prompt-interactive=Refactor sidebar navigation'],
    keep: true,
    cwd: '/work/vela',
  })

  expect(
    buildHerdrRunInput({
      machine: '__local__',
      agent: 'agy',
      folder: '/work/vela',
      name: '',
      firstMessage: '',
    }),
  ).toEqual({
    argv: ['agy'],
    keep: true,
    cwd: '/work/vela',
  })

  expect(
    buildHerdrRunInput({
      machine: '__local__',
      agent: 'vela',
      folder: '/work/vela',
      name: '',
      firstMessage: 'Summarize repo status',
    }),
  ).toEqual({
    argv: ['vela', 'Summarize repo status'],
    keep: true,
    cwd: '/work/vela',
  })

  expect(
    buildHerdrRunInput({
      machine: 'buildbox',
      agent: 'template:reviewer',
      folder: '/srv/api',
      name: '',
      firstMessage: 'Review PR #42',
    }),
  ).toEqual({
    argv: ['reviewer', 'Review PR #42'],
    keep: true,
    on: 'buildbox',
    cwd: '/srv/api',
  })

  expect(
    buildHerdrRunInput({
      machine: '__local__',
      agent: 'zsh',
      folder: '',
      name: '',
      firstMessage: 'ignored for shell',
    }),
  ).toEqual({
    argv: ['zsh'],
    keep: true,
  })
})

test('buildAppPaletteItems includes Agents group (live + recent finished) and Herdr commands when connected', () => {
  const noop = () => {}
  const live = makeTerminal('buildbox/t1', {
    title: 'OAuth fix',
    engine: 'claude',
    status: { state: 'blocked' },
    cwd: '/srv/api',
  })
  const finished = makeTerminal('t9', {
    title: 'Past refactor',
    engine: 'agy',
    state: 'finished',
    finished_ms: 2_000,
    cwd: '/work/vela',
  })
  const snapshot = makeSnapshot({ terminals: [live, finished] })
  const items = buildAppPaletteItems({
    projects: [],
    sessions: {},
    herdrSnapshot: snapshot,
    activeAgent: live,
    hasSessionsRail: false,
    panelOpen: false,
    sidebarCollapsed: false,
    canInspect: false,
    inspectorOpen: false,
    mod: '⌘',
    shiftMod: '⇧⌘',
    openProjectPage: noop,
    openSession: noop,
    openAgent: noop,
    openNewAgent: noop,
    openAgentInHerdr: noop,
    newSession: noop,
    openNewProject: noop,
    goHome: noop,
    goRoutines: noop,
    goMemory: noop,
    toggleSidebar: noop,
    togglePanel: noop,
    toggleInspector: noop,
    openProjectSettings: noop,
    openGeneralSettings: noop,
    openSettingsSection: noop,
    setTheme: noop,
  })

  const agents = items.filter((i) => i.group === 'Agents')
  expect(agents.map((a) => a.id)).toEqual(['agent:buildbox/t1', 'agent:t9'])
  expect(agents[0]!.tone).toBe('waiting')
  expect(agents[0]!.keywords).toContain('buildbox')
  expect(agents[1]!.detail).toContain('Finished')
  expect(items.some((i) => i.id === 'cmd:new-agent')).toBe(true)
  expect(items.some((i) => i.id === 'cmd:open-in-herdr')).toBe(true)
  expect(items.some((i) => i.id === 'cmd:settings-herdr')).toBe(true)
})

const originalLocalStorage = Object.getOwnPropertyDescriptor(
  globalThis,
  'localStorage',
)

describeStoragePersistence()

function describeStoragePersistence() {
  let backing: Map<string, string>

  beforeEach(() => {
    backing = new Map<string, string>()
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => backing.get(key) ?? null,
        setItem: (key: string, value: string) => {
          backing.set(key, value)
        },
        removeItem: (key: string) => {
          backing.delete(key)
        },
      },
    })
  })

  afterEach(() => {
    if (originalLocalStorage) {
      Object.defineProperty(globalThis, 'localStorage', originalLocalStorage)
    } else {
      Reflect.deleteProperty(globalThis, 'localStorage')
    }
  })

  test('ui-persistence round-trips agent last-view and herdr composer drafts', () => {
    saveLastView({ name: 'agent', address: 'buildbox/t1' }, undefined, '/data')
    expect(loadLastView()).toEqual({
      view: { name: 'agent', address: 'buildbox/t1' },
      folder: '/data',
    })

    savePersistedDrafts(new Map([['herdr:buildbox/t1', 'Follow up on tests']]))
    expect(loadPersistedDrafts().get('herdr:buildbox/t1')).toBe(
      'Follow up on tests',
    )
  })
}
