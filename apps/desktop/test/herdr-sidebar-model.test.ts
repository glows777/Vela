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
  herdrSidebarStatusMark,
  herdrTabPanesForTerminal,
  herdrTerminalTone,
  isHerdrPinned,
  isHerdrShell,
} from '../src/renderer/herdr/herdr-sidebar-model.ts'
import {
  buildHerdrRunInput,
  supportsHerdrBypassPermissions,
} from '../src/renderer/herdr/new-agent-dialog.tsx'
import {
  CUSTOM_SPACE_VALUE,
  collectNewAgentSpaces,
  findSpaceForTerminal,
  LOCAL_MACHINE_VALUE,
  resolveInitialSpaceSelection,
} from '../src/renderer/herdr/new-agent-spaces.ts'
import {
  classifyHerdrTerminal,
  herdrProcessCommandLabel,
  herdrProcessRuntimeTag,
} from '../src/renderer/herdr/view-helpers.ts'
import {
  HERDR_GUI_LAUNCH_LABEL,
  HERDR_TITLE_LABEL,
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
    sessionTitles: {},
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

test('herdrSidebarStatusMark derives Pack A live states and hides calm idle/seen-done sessions', () => {
  // Missing herdr.seen with turn > 0 stays null (labels.md: missing !== 0).
  expect(
    herdrSidebarStatusMark(
      makeTerminal('t1', {
        turn: 4,
        labels: {},
        status: { state: 'done' },
      }),
    ),
  ).toBeNull()

  // Already-seen done or plain idle returns null.
  expect(
    herdrSidebarStatusMark(
      makeTerminal('t1', {
        turn: 4,
        labels: { 'herdr.seen': '4' },
        status: { state: 'done' },
      }),
    ),
  ).toBeNull()
  expect(
    herdrSidebarStatusMark(
      makeTerminal('t1', {
        turn: 0,
        labels: { 'herdr.seen': '0' },
        status: { state: 'idle' },
      }),
    ),
  ).toBeNull()
  expect(
    herdrSidebarStatusMark(makeTerminal('t1', { status: null })),
  ).toBeNull()

  // Unread finished turn (herdr.seen present && turn > seen) -> 'done'.
  expect(
    herdrSidebarStatusMark(
      makeTerminal('t1', {
        turn: 4,
        labels: { 'herdr.seen': '3' },
        status: { state: 'done' },
      }),
    ),
  ).toBe('done')
  expect(
    herdrSidebarStatusMark(
      makeTerminal('t1', {
        turn: 1,
        labels: { 'herdr.seen': '0' },
        status: { state: 'idle' },
      }),
    ),
  ).toBe('done')

  // Working splits cleanly into 'thinking' vs 'working' via resolveHerdrLiveStatus.
  expect(
    herdrSidebarStatusMark(
      makeTerminal('t1', {
        status: { state: 'working' },
        records: {},
      }),
    ),
  ).toBe('thinking')
  expect(
    herdrSidebarStatusMark(
      makeTerminal('t1', {
        status: { state: 'working', msg: 'Thinking…' },
        records: { r1: { state: 'working' } },
      }),
    ),
  ).toBe('thinking')
  expect(
    herdrSidebarStatusMark(
      makeTerminal('t1', {
        status: { state: 'working', msg: 'Running bun test' },
      }),
    ),
  ).toBe('working')
  expect(
    herdrSidebarStatusMark(
      makeTerminal('t1', {
        status: { state: 'working', kind: 'tool' },
      }),
    ),
  ).toBe('working')
  expect(
    herdrSidebarStatusMark(
      makeTerminal('t1', {
        status: { state: 'working', progress: 60 },
      }),
    ),
  ).toBe('working')
  expect(
    herdrSidebarStatusMark(
      makeTerminal('t1', {
        status: { state: 'working' },
        records: { r1: { state: 'working' } },
      }),
    ),
  ).toBe('working')

  // Blocked and error take highest priority (even over unread).
  expect(
    herdrSidebarStatusMark(
      makeTerminal('t1', {
        turn: 5,
        labels: { 'herdr.seen': '1' },
        status: { state: 'blocked', kind: 'permission' },
      }),
    ),
  ).toBe('blocked')
  expect(
    herdrSidebarStatusMark(
      makeTerminal('t1', {
        turn: 5,
        labels: { 'herdr.seen': '1' },
        status: { state: 'error', msg: 'boom' },
      }),
    ),
  ).toBe('blocked')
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

test('buildHerdrSidebarModel unifies agents, processes, and shells under Machine -> Space with cwd matching and per-project Terminals', () => {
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
  // Spaceless `hc run --bg` worker in a subdirectory of `/work/vela` joins `sp-local` via effectiveSpaceFolder (overriding stale docSpace.folder `/Users/example`).
  const bgWorker = makeTerminal('t20', {
    title: 'Background worker',
    engine: 'claude',
    labels: {},
    cwd: '/work/vela/apps/desktop',
    status: { state: 'working' },
    status_ms: 300,
  })
  // Non-AI process running inside `/work/vela/apps/desktop` joins `sp-local.terminals` sorted BEFORE shells.
  const devServerProc = makeTerminal('t25', {
    title: '',
    engine: 'nr',
    argv: ['/bin/zsh', '-l'],
    foreground: {
      pid: 4100,
      name: 'node',
      argv: ['node', '/Users/dev/.nvm/versions/node/v22/bin/nr', 'dev'],
      cwd: '/work/vela/apps/desktop',
    },
    labels: {},
    cwd: '/work/vela',
    created_ms: 180,
  })
  const shellTerm = makeTerminal('t30', {
    title: 'zsh',
    engine: 'shell',
    argv: ['/bin/zsh', '-l'],
    labels: { 'herdr.space': 'sp-local' },
    cwd: '/work/vela',
    created_ms: 250,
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
      devServerProc,
      shellTerm,
      finishedTerm,
    ],
  })

  const model = buildHerdrSidebarModel(snapshot)
  expect(model.totalLive).toBe(8)
  expect(model.machines.map((m) => m.machine)).toEqual([null, 'buildbox'])
  expect(model.machines[0]!.isLocal).toBe(true)
  expect(model.machines[1]!.state).toBe('connected')

  // Local space uses labels.where first segment when doc space.name is blank, absorbs spaceless cwd-matched bgWorker,
  // and places non-AI process (`nr dev`) before shell (`zsh`) inside per-project `terminals`.
  const localSpace = model.machines[0]!.spaces[0]!
  expect(localSpace.name).toBe('vela-app')
  expect(localSpace.folder).toBe('/work/vela')
  expect(localSpace.items.map((i) => i.terminal.address)).toEqual([
    't2',
    't1',
    't3',
    't20',
  ])
  expect(localSpace.items[0]!.pinned).toBe(true)
  expect(
    localSpace.terminals.map((t) => ({
      address: t.terminal.address,
      kind: t.kind,
      title: t.title,
      tag: t.engineTag,
    })),
  ).toEqual([
    { address: 't25', kind: 'process', title: 'nr dev', tag: 'node' },
    { address: 't30', kind: 'shell', title: 'zsh', tag: 'zsh' },
  ])

  // Remote space nests child 1 level directly beneath parent.
  const remoteSpace = model.machines[1]!.spaces[0]!
  expect(remoteSpace.name).toBe('api-server')
  expect(
    remoteSpace.items.map((i) => ({
      address: i.terminal.address,
      depth: i.depth,
      tone: i.tone,
      statusMark: i.statusMark,
    })),
  ).toEqual([
    {
      address: 'buildbox/t10',
      depth: 0,
      tone: 'waiting',
      statusMark: 'blocked',
    },
    {
      address: 'buildbox/t11',
      depth: 1,
      tone: 'running',
      statusMark: 'thinking',
    },
  ])

  // Zero detached orphan terminals when every terminal has a space or cwd.
  expect(model.other).toEqual([])

  // Needs you, dependent child count, active agents (excludes process & shell!), footer summary.
  expect(herdrNeedsYou(snapshot).map((t) => t.address)).toEqual([
    'buildbox/t10',
  ])
  expect(herdrDependentChildCount(snapshot, 'buildbox/t10')).toBe(1)
  expect(herdrDependentChildCount(snapshot, 't1')).toBe(0)
  expect(herdrFooterSummary(snapshot)).toEqual({ liveCount: 8, hostCount: 2 })
  const activeAddrs = herdrActiveAgents(snapshot).map((t) => t.address)
  expect(activeAddrs).not.toContain('buildbox/t10')
  expect(activeAddrs).not.toContain('t25')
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

test('buildHerdrSidebarModel matches deepest space boundary, groups folder spaces, sorts terminal-only spaces below AI spaces, and isolates truly cwd-less orphans in other', () => {
  const inParentRoot = makeTerminal('t-parent-root', {
    title: 'Workspace root agent',
    cwd: '/work',
    labels: { 'herdr.space': 'sp-root' },
  })
  const inVela = makeTerminal('t-vela', {
    title: 'Vela agent',
    cwd: '/work/vela/',
    labels: { [HERDR_GUI_LAUNCH_LABEL]: '1' },
  })
  const deepBg = makeTerminal('t-deep-bg', {
    title: 'Deep worker',
    cwd: '/work/vela/packages/vela',
    labels: {},
  })
  // Sibling prefix `/work/vela-website` must NOT match `/work/vela` (strict boundary),
  // but DOES match `/work` if `sp-root` is `/work`. Use `/other/vela-website` to verify new folder space,
  // plus check `/work/vela-website` lands in `sp-root`, not `sp-vela`!
  const siblingPrefix = makeTerminal('t-sibling', {
    title: 'Website agent',
    cwd: '/work/vela-website',
    labels: {},
  })
  const pyGateway = makeTerminal('t-py', {
    title: '',
    engine: 'python3',
    argv: ['/bin/zsh'],
    foreground: {
      pid: 5500,
      name: 'Python',
      argv: ['/usr/bin/python3', '-m', 'pipecat_gateway.app', '--port', '8080'],
      cwd: '/srv/gateway',
    },
    cwd: '/srv/gateway',
    labels: {},
  })
  const parentedNoCwd = makeTerminal('t-child-nocwd', {
    title: 'Spawned child',
    parent: 't-vela',
    cwd: '',
    labels: {},
  })
  const trueOrphan = makeTerminal('t-orphan', {
    title: 'No space no cwd',
    cwd: '',
    labels: {},
  })

  const model = buildHerdrSidebarModel(
    makeSnapshot({
      docs: {
        '': {
          machine: null,
          version: 1,
          spaces: [
            { id: 'sp-root', name: 'work-root', folder: '/work', tabs: [] },
            { id: 'sp-vela', name: 'vela-app', folder: '/work/vela', tabs: [] },
          ],
        },
      },
      terminals: [
        inParentRoot,
        inVela,
        deepBg,
        siblingPrefix,
        pyGateway,
        parentedNoCwd,
        trueOrphan,
      ],
    }),
  )

  expect(model.machines).toHaveLength(1)
  expect(
    model.machines[0]!.spaces.map((s) => ({
      id: s.spaceId,
      name: s.name,
      items: s.items.map((i) => i.terminal.address),
      terminals: s.terminals.map((t) => ({
        addr: t.terminal.address,
        title: t.title,
        tag: t.engineTag,
      })),
    })),
  ).toEqual([
    {
      id: 'sp-root',
      name: 'work-root',
      items: ['t-parent-root', 't-sibling'],
      terminals: [],
    },
    {
      id: 'sp-vela',
      name: 'vela-app',
      items: ['t-deep-bg', 't-vela', 't-child-nocwd'],
      terminals: [],
    },
    // Terminal-only space (`gateway`) sorted BELOW AI-agent spaces!
    {
      id: 'folder:/srv/gateway',
      name: 'gateway',
      items: [],
      terminals: [
        { addr: 't-py', title: 'pipecat_gateway.app', tag: 'python' },
      ],
    },
  ])
  expect(model.other.map((i) => i.terminal.address)).toEqual(['t-orphan'])
})

test('buildHerdrSidebarModel preserves valid docSpace.folder despite stray $HOME shell and prefers live Pass-1 spaces on equal-depth ties', () => {
  // Edge case (a): valid docSpace.folder `/Users/me/codes/Vela` has an agent inside it plus a stray shell in `/Users/me`.
  // Space root must stay `/Users/me/codes/Vela` (NOT widen to `/Users/me` and swallow unrelated `/Users/me/codes/other-repo`).
  const velaAgent = makeTerminal('t-vela', {
    title: 'Vela lead',
    cwd: '/Users/me/codes/Vela',
    labels: { 'herdr.space': 'sp-vela' },
  })
  const strayHomeShell = makeTerminal('t-home-shell', {
    title: 'zsh',
    engine: 'shell',
    argv: ['/bin/zsh'],
    cwd: '/Users/me',
    labels: { 'herdr.space': 'sp-vela' },
  })
  const unrelatedRepoAgent = makeTerminal('t-other', {
    title: 'Other repo agent',
    cwd: '/Users/me/codes/other-repo',
    labels: {},
  })

  // Edge case (b): earlier empty doc space has stale folder `/work/api`, while a later active Pass-1 space owns `/work/api`.
  // Spaceless worker at `/work/api/src` must join the active Pass-1 space, not the empty earlier doc space.
  const activeApiAgent = makeTerminal('t-api-live', {
    title: 'API lead',
    cwd: '/work/api',
    labels: { 'herdr.space': 'sp-api-live' },
  })
  const spacelessApiWorker = makeTerminal('t-api-bg', {
    title: 'API bg',
    cwd: '/work/api/src',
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
              name: 'Vela',
              folder: '/Users/me/codes/Vela',
              tabs: [],
            },
            {
              id: 'sp-api-empty',
              name: 'stale-api',
              folder: '/work/api',
              tabs: [],
            },
            {
              id: 'sp-api-live',
              name: 'api-live',
              folder: '/work/api',
              tabs: [],
            },
          ],
        },
      },
      terminals: [
        velaAgent,
        strayHomeShell,
        unrelatedRepoAgent,
        activeApiAgent,
        spacelessApiWorker,
      ],
    }),
  )

  expect(
    model.machines[0]!.spaces.map((s) => ({
      id: s.spaceId,
      folder: s.folder,
      items: s.items.map((i) => i.terminal.address),
      terminals: s.terminals.map((t) => t.terminal.address),
    })),
  ).toEqual([
    {
      id: 'sp-vela',
      folder: '/Users/me/codes/Vela',
      items: ['t-vela'],
      terminals: ['t-home-shell'],
    },
    {
      id: 'sp-api-live',
      folder: '/work/api',
      items: ['t-api-bg', 't-api-live'],
      terminals: [],
    },
    {
      id: 'folder:/Users/me/codes/other-repo',
      folder: '/Users/me/codes/other-repo',
      items: ['t-other'],
      terminals: [],
    },
  ])
})

test('classifyHerdrTerminal, herdrProcessCommandLabel, and herdrDisplayTitle priority chain work cleanly', () => {
  const pyMod = makeTerminal('t-py', {
    title: '',
    engine: 'python3',
    argv: ['/bin/zsh'],
    foreground: {
      pid: 10,
      name: 'Python',
      argv: ['python3', '-u', '-m', 'pipecat_gateway.app'],
      cwd: '/repo',
    },
  })
  expect(classifyHerdrTerminal(pyMod)).toBe('process')
  expect(herdrProcessCommandLabel(pyMod)).toBe('pipecat_gateway.app')
  expect(herdrProcessRuntimeTag(pyMod, 'pipecat_gateway.app')).toBe('python')

  const nodeNr = makeTerminal('t-nr', {
    title: '',
    engine: 'nr',
    argv: ['/bin/zsh'],
    foreground: {
      pid: 11,
      name: 'node',
      argv: ['node', '/Users/dev/.nvm/versions/node/v22/bin/nr'],
      cwd: '/repo',
    },
  })
  expect(classifyHerdrTerminal(nodeNr)).toBe('process')
  expect(herdrProcessCommandLabel(nodeNr)).toBe('nr')
  expect(herdrProcessRuntimeTag(nodeNr, 'nr')).toBe('node')

  const viteDev = makeTerminal('t-vite', {
    title: '',
    engine: 'vite',
    argv: ['node', '/repo/node_modules/.bin/vite.js', 'dev', '--host'],
    foreground: null,
  })
  expect(classifyHerdrTerminal(viteDev)).toBe('process')
  expect(herdrProcessCommandLabel(viteDev)).toBe('vite dev')

  const cargo = makeTerminal('t-cargo', {
    title: '',
    engine: 'cargo',
    argv: ['cargo', 'test'],
    foreground: {
      pid: 12,
      name: 'cargo',
      argv: ['cargo', 'test'],
      cwd: '/repo',
    },
  })
  expect(classifyHerdrTerminal(cargo)).toBe('process')
  expect(herdrProcessCommandLabel(cargo)).toBe('cargo')
  expect(herdrProcessRuntimeTag(cargo, 'cargo')).toBe('proc')

  // Title priority: vela.title > pane.title > single-pane tab.name (non-numeric) > sessionTitle > OSC title > name > process cmd > cwd
  const base = makeTerminal('t1', {
    title: 'OSC title',
    name: 'named-term',
    cwd: '/work/vela',
    labels: {},
  })
  const docWithPane = makeSnapshot({
    sessionTitles: { t1: 'Auto session title' },
    docs: {
      '': {
        machine: null,
        version: 1,
        spaces: [
          {
            id: 's1',
            name: 'vela',
            folder: '/work/vela',
            tabs: [
              {
                id: 'tab1',
                name: 'Single Tab Name',
                terminals: ['t1'],
                panes: { t1: { paneId: 'p1', title: 'Herdr Pane Title' } },
              },
            ],
          },
        ],
      },
    },
  })
  expect(
    herdrDisplayTitle(
      { ...base, labels: { [HERDR_TITLE_LABEL]: 'Vela Custom Title' } },
      docWithPane,
    ),
  ).toBe('Vela Custom Title')
  expect(herdrDisplayTitle(base, docWithPane)).toBe('Herdr Pane Title')

  // Without pane.title, single-pane custom tab.name wins over sessionTitle; numeric default tab.name ("1") falls through to sessionTitle!
  const singleTabCustom = makeSnapshot({
    sessionTitles: { t1: 'Auto session title' },
    docs: {
      '': {
        machine: null,
        version: 1,
        spaces: [
          {
            id: 's1',
            name: 'vela',
            folder: '/work/vela',
            tabs: [
              {
                id: 'tab1',
                name: 'Auth Tab',
                terminals: ['t1'],
                panes: { t1: { paneId: 'p1' } },
              },
            ],
          },
        ],
      },
    },
  })
  expect(herdrDisplayTitle(base, singleTabCustom)).toBe('Auth Tab')

  const singleTabNumeric = makeSnapshot({
    sessionTitles: { t1: 'Auto session title' },
    docs: {
      '': {
        machine: null,
        version: 1,
        spaces: [
          {
            id: 's1',
            name: 'vela',
            folder: '/work/vela',
            tabs: [
              {
                id: 'tab1',
                name: '1',
                terminals: ['t1'],
                panes: { t1: { paneId: 'p1' } },
              },
            ],
          },
        ],
      },
    },
  })
  expect(herdrDisplayTitle(base, singleTabNumeric)).toBe('Auto session title')

  // Multi-pane tab without pane.title falls through to sessionTitle (never clobbers panes with tab.name).
  const multiPaneDoc = makeSnapshot({
    sessionTitles: { t1: 'Auto session title' },
    docs: {
      '': {
        machine: null,
        version: 1,
        spaces: [
          {
            id: 's1',
            name: 'vela',
            folder: '/work/vela',
            tabs: [{ id: 'tab1', name: 'main', terminals: ['t1', 't2'] }],
          },
        ],
      },
    },
  })
  expect(herdrDisplayTitle(base, multiPaneDoc)).toBe('Auto session title')
  expect(herdrDisplayTitle(base, makeSnapshot())).toBe('OSC title')
  expect(herdrDisplayTitle({ ...base, title: '' }, makeSnapshot())).toBe(
    'named-term',
  )
  expect(herdrDisplayTitle(pyMod, makeSnapshot())).toBe('pipecat_gateway.app')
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
      agent: 'vela',
      folder: '/srv/vela',
      name: '',
      firstMessage: '- Check daemon logs',
    }),
  ).toEqual({
    argv: ['vela', '--', '- Check daemon logs'],
    keep: true,
    on: 'buildbox',
    cwd: '/srv/vela',
  })

  expect(
    buildHerdrRunInput({
      machine: '__local__',
      agent: 'vela',
      folder: '',
      name: '',
      firstMessage: '-',
    }),
  ).toEqual({
    argv: ['vela', '-'],
    keep: true,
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

  expect(
    buildHerdrRunInput({
      machine: 'buildbox',
      agent: 'claude',
      folder: '/srv/api',
      name: '',
      firstMessage: '',
      spaceId: 'sp-api',
    }),
  ).toEqual({
    argv: ['claude'],
    keep: true,
    on: 'buildbox',
    cwd: '/srv/api',
    spaceId: 'sp-api',
  })

  // Synthetic folder space IDs are never forwarded as Herdr.app spaceId.
  expect(
    buildHerdrRunInput({
      machine: '__local__',
      agent: 'claude',
      folder: '/work/new',
      name: '',
      firstMessage: '',
      spaceId: 'folder:/work/new',
    }),
  ).toEqual({
    argv: ['claude'],
    keep: true,
    cwd: '/work/new',
  })

  // supportsHerdrBypassPermissions is true for claude/codex/agy/pi and buildHerdrRunInput forwards bypassPermissions ONLY for those engines.
  expect(supportsHerdrBypassPermissions('claude')).toBe(true)
  expect(supportsHerdrBypassPermissions('codex')).toBe(true)
  expect(supportsHerdrBypassPermissions('agy')).toBe(true)
  expect(supportsHerdrBypassPermissions('pi')).toBe(true)
  expect(supportsHerdrBypassPermissions('vela')).toBe(false)
  expect(supportsHerdrBypassPermissions('zsh')).toBe(false)
  expect(supportsHerdrBypassPermissions('template:claude')).toBe(false)
  expect(supportsHerdrBypassPermissions('template:reviewer')).toBe(false)

  expect(
    buildHerdrRunInput({
      machine: '__local__',
      agent: 'claude',
      folder: '/work/vela',
      name: '',
      firstMessage: 'Check diff',
      bypassPermissions: true,
    }),
  ).toEqual({
    argv: ['claude', '--', 'Check diff'],
    keep: true,
    cwd: '/work/vela',
    bypassPermissions: true,
  })
  expect(
    buildHerdrRunInput({
      machine: '__local__',
      agent: 'codex',
      folder: '/work/vela',
      name: '',
      firstMessage: '',
      bypassPermissions: false,
    }),
  ).toEqual({
    argv: ['codex'],
    keep: true,
    cwd: '/work/vela',
    bypassPermissions: false,
  })
  expect(
    buildHerdrRunInput({
      machine: '__local__',
      agent: 'agy',
      folder: '/work/vela',
      name: '',
      firstMessage: 'Hi',
      bypassPermissions: true,
    }),
  ).toEqual({
    argv: ['agy', '--prompt-interactive=Hi'],
    keep: true,
    cwd: '/work/vela',
    bypassPermissions: true,
  })
  expect(
    buildHerdrRunInput({
      machine: '__local__',
      agent: 'pi',
      folder: '/work/vela',
      name: '',
      firstMessage: 'Hi',
      bypassPermissions: false,
    }),
  ).toEqual({
    argv: ['pi', '--', 'Hi'],
    keep: true,
    cwd: '/work/vela',
    bypassPermissions: false,
  })
  for (const agent of ['vela', 'zsh', 'template:reviewer', 'template:claude']) {
    const built = buildHerdrRunInput({
      machine: '__local__',
      agent,
      folder: '/work/vela',
      name: '',
      firstMessage: '',
      bypassPermissions: true,
    })
    expect('bypassPermissions' in built).toBe(false)
  }
})

test('collectNewAgentSpaces merges live spaces, synthetic folders, and idle Herdr.app doc spaces per machine while excluding offline hosts', () => {
  const snapshot = makeSnapshot({
    machines: [
      makeMachine('100.92.149.22', { state: 'connected', host: 'mac-studio' }),
      makeMachine('offline-box', { state: 'disconnected', host: 'offline' }),
    ],
    docs: {
      '': {
        machine: null,
        version: 1,
        spaces: [
          {
            id: 'sp-vela',
            name: 'Vela',
            folder: '/Users/dev/Vela',
            tabs: [{ id: 'tab-1', name: '1', terminals: ['t1'] }],
          },
          {
            id: 'sp-idle',
            name: 'vela-website',
            folder: '/Users/dev/vela-website',
            tabs: [],
          },
          // Mirrored remote space inside local doc must appear ONLY under its remote machine, never under This computer.
          {
            id: '100.92.149.22/sp-mirrored',
            name: 'mirrored-only',
            folder: '/srv/mirrored',
            tabs: [],
          },
        ],
      },
      '100.92.149.22': {
        machine: '100.92.149.22',
        version: 1,
        spaces: [
          {
            id: 'sp-leader',
            name: 'vela-leader',
            folder: '/Users/dev/vela-leader',
            tabs: [
              { id: 'tab-r1', name: '1', terminals: ['100.92.149.22/t10'] },
            ],
          },
          {
            id: 'sp-remote-idle',
            name: 'herdr-core',
            folder: '/Users/dev/herdr-core',
            tabs: [],
          },
          // Third-host mirrored entry inside a remote doc must be ignored (no cross-host leak).
          {
            id: 'other-host/sp-leak',
            name: 'third-host-leak',
            folder: '/srv/leak',
            tabs: [],
          },
        ],
      },
      'offline-box': {
        machine: 'offline-box',
        version: 1,
        spaces: [
          { id: 'sp-dead', name: 'dead-space', folder: '/srv/dead', tabs: [] },
        ],
      },
    },
    terminals: [
      makeTerminal('t1', {
        cwd: '/Users/dev/Vela',
        labels: { 'herdr.space': 'sp-vela' },
      }),
      // Same folder name (`home-user`) on both local and remote stays strictly separated by machine.
      makeTerminal('t2', {
        cwd: '/Users/dev/home-user',
        labels: {},
      }),
      makeTerminal('100.92.149.22/t10', {
        cwd: '/Users/dev/vela-leader',
        labels: { 'herdr.space': 'sp-leader' },
      }),
      makeTerminal('100.92.149.22/t11', {
        cwd: '/Users/dev/home-user',
        labels: {},
      }),
      makeTerminal('offline-box/t99', {
        cwd: '/srv/dead',
        labels: { 'herdr.space': 'sp-dead' },
      }),
    ],
  })

  const spaces = collectNewAgentSpaces(snapshot)
  expect(
    spaces.map((s) => ({
      key: s.key,
      machine: s.machine,
      machineLabel: s.machineLabel,
      realSpaceId: s.realSpaceId,
      name: s.name,
      folder: s.folder,
      inHerdrDoc: s.inHerdrDoc,
      empty: s.empty,
    })),
  ).toEqual([
    {
      key: '::sp-vela',
      machine: null,
      machineLabel: 'This computer',
      realSpaceId: 'sp-vela',
      name: 'Vela',
      folder: '/Users/dev/Vela',
      inHerdrDoc: true,
      empty: false,
    },
    {
      key: '::folder:/Users/dev/home-user',
      machine: null,
      machineLabel: 'This computer',
      realSpaceId: undefined,
      name: 'home-user',
      folder: '/Users/dev/home-user',
      inHerdrDoc: false,
      empty: false,
    },
    {
      key: '::sp-idle',
      machine: null,
      machineLabel: 'This computer',
      realSpaceId: 'sp-idle',
      name: 'vela-website',
      folder: '/Users/dev/vela-website',
      inHerdrDoc: true,
      empty: true,
    },
    {
      key: '100.92.149.22::sp-leader',
      machine: '100.92.149.22',
      machineLabel: '100.92.149.22',
      realSpaceId: 'sp-leader',
      name: 'vela-leader',
      folder: '/Users/dev/vela-leader',
      inHerdrDoc: true,
      empty: false,
    },
    {
      key: '100.92.149.22::folder:/Users/dev/home-user',
      machine: '100.92.149.22',
      machineLabel: '100.92.149.22',
      realSpaceId: undefined,
      name: 'home-user',
      folder: '/Users/dev/home-user',
      inHerdrDoc: false,
      empty: false,
    },
    {
      key: '100.92.149.22::sp-remote-idle',
      machine: '100.92.149.22',
      machineLabel: '100.92.149.22',
      realSpaceId: 'sp-remote-idle',
      name: 'herdr-core',
      folder: '/Users/dev/herdr-core',
      inHerdrDoc: true,
      empty: true,
    },
    {
      key: '100.92.149.22::sp-mirrored',
      machine: '100.92.149.22',
      machineLabel: '100.92.149.22',
      realSpaceId: 'sp-mirrored',
      name: 'mirrored-only',
      folder: '/srv/mirrored',
      inHerdrDoc: true,
      empty: true,
    },
  ])

  expect(
    collectNewAgentSpaces(makeSnapshot({ connection: 'disconnected' })),
  ).toEqual([])
})

test('resolveInitialSpaceSelection handles explicit prefill, active-agent default, first-space fallback, and empty custom mode', () => {
  const snapshot = makeSnapshot({
    machines: [makeMachine('buildbox', { state: 'connected' })],
    docs: {
      '': {
        machine: null,
        version: 1,
        spaces: [
          {
            id: 'sp-vela',
            name: 'Vela',
            folder: '/work/vela',
            tabs: [{ id: 'tab-1', name: '1', terminals: ['t1'] }],
          },
        ],
      },
      buildbox: {
        machine: 'buildbox',
        version: 1,
        spaces: [
          {
            id: 'sp-api',
            name: 'api-server',
            folder: '/srv/api',
            tabs: [{ id: 'tab-r1', name: '1', terminals: ['buildbox/t10'] }],
          },
        ],
      },
    },
    terminals: [
      makeTerminal('t1', {
        cwd: '/work/vela',
        labels: { 'herdr.space': 'sp-vela' },
      }),
      makeTerminal('buildbox/t10', {
        cwd: '/srv/api',
        labels: { 'herdr.space': 'sp-api' },
      }),
      makeTerminal('buildbox/t11', {
        cwd: '/srv/scripts',
        labels: {},
      }),
    ],
  })
  const spaces = collectNewAgentSpaces(snapshot)

  // 1. Unprefilled open while viewing a remote agent defaults to that remote agent's space.
  expect(findSpaceForTerminal(snapshot, spaces, 'buildbox/t10')?.key).toBe(
    'buildbox::sp-api',
  )
  expect(
    resolveInitialSpaceSelection({
      snapshot,
      spaces,
      activeAgentAddress: 'buildbox/t10',
    }),
  ).toEqual({
    spaceKey: 'buildbox::sp-api',
    machine: 'buildbox',
    folder: '/srv/api',
  })

  // 2. Unprefilled open with no active agent defaults to the first existing space.
  expect(resolveInitialSpaceSelection({ snapshot, spaces })).toEqual({
    spaceKey: '::sp-vela',
    machine: LOCAL_MACHINE_VALUE,
    folder: '/work/vela',
  })

  // 3. Explicit sidebar Space `+` prefill matches real remote space (including qualified ID) and synthetic folder space.
  expect(
    resolveInitialSpaceSelection({
      snapshot,
      spaces,
      prefill: {
        machine: 'buildbox',
        spaceId: 'buildbox/sp-api',
        cwd: '/srv/api',
      },
    }),
  ).toEqual({
    spaceKey: 'buildbox::sp-api',
    machine: 'buildbox',
    folder: '/srv/api',
  })
  expect(
    resolveInitialSpaceSelection({
      snapshot,
      spaces,
      prefill: { machine: 'buildbox', cwd: '/srv/scripts/' },
    }),
  ).toEqual({
    spaceKey: 'buildbox::folder:/srv/scripts',
    machine: 'buildbox',
    folder: '/srv/scripts',
  })

  // 4. Explicit prefill for an unknown folder opens custom mode preserving machine + cwd.
  expect(
    resolveInitialSpaceSelection({
      snapshot,
      spaces,
      prefill: { machine: 'buildbox', cwd: '/srv/brand-new' },
    }),
  ).toEqual({
    spaceKey: CUSTOM_SPACE_VALUE,
    machine: 'buildbox',
    folder: '/srv/brand-new',
  })

  // 5. Same-folder tie-breaking is monotonic: live Herdr.app doc > empty Herdr.app doc > synthetic folder.
  const tieSnap = makeSnapshot({
    docs: {
      '': {
        machine: null,
        version: 1,
        spaces: [
          {
            id: 'sp-empty-dup',
            name: 'Empty Dup',
            folder: '/work/dup',
            tabs: [],
          },
          {
            id: 'sp-live-dup',
            name: 'Live Dup',
            folder: '/work/dup',
            tabs: [{ id: 't-1', name: '1', terminals: ['t-dup'] }],
          },
        ],
      },
    },
    terminals: [
      makeTerminal('t-dup', {
        cwd: '/work/dup',
        labels: { 'herdr.space': 'sp-live-dup' },
      }),
    ],
  })
  const tieSpaces = collectNewAgentSpaces(tieSnap)
  expect(
    resolveInitialSpaceSelection({
      snapshot: tieSnap,
      spaces: tieSpaces,
      prefill: { machine: null, cwd: '/work/dup' },
    }).spaceKey,
  ).toBe('::sp-live-dup')

  // 6. When no spaces exist at all, unprefilled open falls back to custom mode on local machine.
  const emptySnap = makeSnapshot()
  expect(
    resolveInitialSpaceSelection({
      snapshot: emptySnap,
      spaces: [],
    }),
  ).toEqual({
    spaceKey: CUSTOM_SPACE_VALUE,
    machine: LOCAL_MACHINE_VALUE,
    folder: '',
  })
})

test('same-tab multi-pane sidebar hierarchy and herdrTabPanesForTerminal cover local docs, remote docs, herdr.tab fallback, and mixed AI/shell panes', () => {
  // Local doc tab with 3 AI panes + 1 shell pane + 1 finished pane.
  const a1 = makeTerminal('t1', {
    title: 'Pane 1 Agent',
    engine: 'claude',
    labels: { 'herdr.space': 'sp-vela' },
    cwd: '/work/vela',
    created_ms: 100,
  })
  const a2 = makeTerminal('t2', {
    title: 'Pane 2 Agent',
    engine: 'codex',
    labels: { 'herdr.space': 'sp-vela' },
    cwd: '/work/vela',
    created_ms: 200,
  })
  const sh = makeTerminal('t3', {
    title: 'zsh',
    engine: 'shell',
    argv: ['/bin/zsh', '-l'],
    labels: { 'herdr.space': 'sp-vela' },
    cwd: '/work/vela',
    created_ms: 250,
  })
  const a3 = makeTerminal('t4', {
    title: 'Pane 3 Agent',
    engine: 'pi',
    labels: { 'herdr.space': 'sp-vela' },
    cwd: '/work/vela',
    created_ms: 300,
  })
  const dead = makeTerminal('t-dead', {
    title: 'Closed pane',
    state: 'finished',
    labels: { 'herdr.space': 'sp-vela' },
    cwd: '/work/vela',
  })

  // Fallback via `herdr.tab` label (no doc entry) within same `(machine, space)`.
  const f1 = makeTerminal('t10', {
    title: 'Label Pane 1',
    engine: 'claude',
    labels: { 'herdr.space': 'sp-label', 'herdr.tab': 'tab-x' },
    cwd: '/work/label',
    created_ms: 100,
    status_ms: 100,
  })
  const f2 = makeTerminal('t11', {
    title: 'Label Pane 2',
    engine: 'agy',
    labels: { 'herdr.space': 'sp-label', 'herdr.tab': 'tab-x' },
    cwd: '/work/label',
    created_ms: 200,
    status_ms: 500,
  })
  // Same `herdr.tab: tab-x` in a DIFFERENT space must NEVER collide with sp-label!
  const otherSpaceSameTab = makeTerminal('t12', {
    title: 'Other Space Tab X',
    engine: 'claude',
    labels: { 'herdr.space': 'sp-other', 'herdr.tab': 'tab-x' },
    cwd: '/work/other',
    created_ms: 150,
  })

  // Remote multi-pane tab with mixed AI + non-AI process in `docs['buildbox']`.
  const r1 = makeTerminal('buildbox/t1', {
    title: 'Remote Agent',
    engine: 'claude',
    labels: { 'herdr.space': 'sp-api' },
    cwd: '/srv/api',
  })
  const rProc = makeTerminal('buildbox/t2', {
    title: '',
    engine: 'cargo',
    argv: ['cargo', 'watch'],
    foreground: {
      pid: 77,
      name: 'cargo',
      argv: ['cargo', 'watch'],
      cwd: '/srv/api',
    },
    labels: { 'herdr.space': 'sp-api' },
    cwd: '/srv/api',
  })

  const snapshot = makeSnapshot({
    machines: [makeMachine('buildbox', { state: 'connected' })],
    docs: {
      '': {
        machine: null,
        version: 1,
        spaces: [
          {
            id: 'sp-vela',
            name: 'vela',
            folder: '/work/vela',
            tabs: [
              {
                id: 'tab-split',
                name: 'main',
                terminals: ['t1', 't-dead', 't2', 't3', 't4'],
              },
            ],
          },
        ],
      },
      buildbox: {
        machine: 'buildbox',
        version: 1,
        spaces: [
          {
            id: 'sp-api',
            name: 'api',
            folder: '/srv/api',
            tabs: [
              {
                id: 'tab-r',
                name: 'dev',
                terminals: ['buildbox/t1', 'buildbox/t2'],
              },
            ],
          },
        ],
      },
    },
    terminals: [a1, a2, sh, a3, dead, f1, f2, otherSpaceSameTab, r1, rProc],
  })

  const model = buildHerdrSidebarModel(snapshot)
  const velaSpace = model.machines[0]!.spaces.find(
    (s) => s.spaceId === 'sp-vela',
  )!
  // Sidebar AI list nests panes 2 & 3 beneath pane 1 with paneDepth: 1, keeping shell in Terminals!
  expect(
    velaSpace.items.map((i) => ({
      addr: i.terminal.address,
      depth: i.depth,
      paneDepth: i.paneDepth,
      tabKey: i.tabKey,
    })),
  ).toEqual([
    { addr: 't1', depth: 0, paneDepth: 0, tabKey: 'doc::sp-vela:tab-split' },
    { addr: 't2', depth: 1, paneDepth: 1, tabKey: 'doc::sp-vela:tab-split' },
    { addr: 't4', depth: 1, paneDepth: 1, tabKey: 'doc::sp-vela:tab-split' },
  ])
  expect(velaSpace.terminals.map((t) => t.terminal.address)).toEqual(['t3'])

  // Topbar helper preserves full layout-tree order INCLUDING live shell pane while omitting finished t-dead!
  expect(herdrTabPanesForTerminal(a2, snapshot)).toEqual([
    { address: 't1', index: 1, title: 'Pane 1 Agent', kind: 'agent' },
    { address: 't2', index: 2, title: 'Pane 2 Agent', kind: 'agent' },
    { address: 't3', index: 3, title: 'zsh', kind: 'shell' },
    { address: 't4', index: 4, title: 'Pane 3 Agent', kind: 'agent' },
  ])
  // Viewing the shell pane still exposes all 4 sibling panes in topbar switcher!
  expect(herdrTabPanesForTerminal(sh, snapshot)).toHaveLength(4)

  // `herdr.tab` fallback groups f1 -> f2 within `sp-label` and does NOT mix `sp-other`!
  const labelSpace = model.machines[0]!.spaces.find(
    (s) => s.spaceId === 'sp-label',
  )!
  expect(
    labelSpace.items.map((i) => ({
      addr: i.terminal.address,
      depth: i.depth,
      paneDepth: i.paneDepth,
    })),
  ).toEqual([
    { addr: 't10', depth: 0, paneDepth: 0 },
    { addr: 't11', depth: 1, paneDepth: 1 },
  ])
  expect(herdrTabPanesForTerminal(f1, snapshot)).toEqual([
    { address: 't10', index: 1, title: 'Label Pane 1', kind: 'agent' },
    { address: 't11', index: 2, title: 'Label Pane 2', kind: 'agent' },
  ])
  expect(herdrTabPanesForTerminal(otherSpaceSameTab, snapshot)).toEqual([])

  // Remote mixed AI + process tab: sidebar keeps process in Terminals (1), topbar switcher shows [ 1 | 2 ]!
  const remoteSpace = model.machines[1]!.spaces[0]!
  expect(
    remoteSpace.items.map((i) => [i.terminal.address, i.paneDepth]),
  ).toEqual([['buildbox/t1', 0]])
  expect(remoteSpace.terminals.map((t) => t.terminal.address)).toEqual([
    'buildbox/t2',
  ])
  expect(herdrTabPanesForTerminal(r1, snapshot)).toEqual([
    { address: 'buildbox/t1', index: 1, title: 'Remote Agent', kind: 'agent' },
    { address: 'buildbox/t2', index: 2, title: 'cargo', kind: 'process' },
  ])
  expect(herdrTabPanesForTerminal(dead, snapshot)).toEqual([])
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
