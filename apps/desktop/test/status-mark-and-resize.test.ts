import { afterEach, describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { StateMark } from '../src/renderer/components/state-mark.tsx'
import { ThinkingBlock } from '../src/renderer/components/thinking-block.tsx'
import {
  clampSidebarWidth,
  defaultSidebarWidth,
  loadSidebarWidth,
  maxSidebarWidth,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_NARROW_DEFAULT_WIDTH,
  SIDEBAR_WIDTH_STORAGE_KEY,
  saveSidebarWidth,
} from '../src/renderer/frame/ui-persistence.ts'
import {
  buildNewSpaceShellInput,
  herdrDrawerConnectionLabel,
  pickSmartSpaceTerminalAddress,
  resolveActiveDrawerTerminalAddress,
  resolveHerdrSpaceContext,
} from '../src/renderer/herdr/herdr-drawer-terminal-tabs.tsx'
import {
  clampHerdrDrawerWidth,
  HERDR_DRAWER_DEFAULT_WIDTH,
  HERDR_DRAWER_MIN_WIDTH,
  HERDR_DRAWER_WIDTH_STORAGE_KEY,
  loadHerdrDrawerWidth,
  maxHerdrDrawerWidth,
  saveHerdrDrawerWidth,
} from '../src/renderer/herdr/view-helpers.ts'
import {
  resolveHerdrLiveStatus,
  StatusMark,
  type StatusMarkState,
} from '../src/renderer/ui/status-mark.tsx'
import type { HerdrSnapshot, HerdrTerminal } from '../src/shared/herdr.ts'

const originalLocalStorage = Object.getOwnPropertyDescriptor(
  globalThis,
  'localStorage',
)

function installMockLocalStorage() {
  const store = new Map<string, string>()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value)
      },
      removeItem: (key: string) => {
        store.delete(key)
      },
    },
  })
  return store
}

function makeTerminal(overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address: 't1',
    machine: null,
    engine: 'claude',
    name: null,
    title: '',
    labels: {},
    argv: ['claude'],
    cwd: '/work/vela',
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
    status: { state: 'idle', app: 'claude' },
    status_ms: 2_000,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: 'id-t1',
    ...overrides,
  }
}

afterEach(() => {
  if (originalLocalStorage) {
    Object.defineProperty(globalThis, 'localStorage', originalLocalStorage)
  } else {
    Reflect.deleteProperty(globalThis, 'localStorage')
  }
})

describe('Pack A StatusMark 6-state taxonomy (4A)', () => {
  test('renders all 6 semantic states cleanly and restricts 3x3 ThinkingMark exclusively to thinking', () => {
    const states: StatusMarkState[] = [
      'thinking',
      'working',
      'blocked',
      'thought',
      'done',
      'loading',
    ]
    const rendered = Object.fromEntries(
      states.map((state) => [
        state,
        renderToStaticMarkup(createElement(StatusMark, { state })),
      ]),
    ) as Record<StatusMarkState, string>

    expect(rendered.thinking).toContain('data-status-mark="thinking"')
    expect(rendered.thinking).toContain('data-thinking-mark="active"')
    expect(rendered.thinking).toContain('vela-thinking-mark')

    expect(rendered.working).toContain('data-status-mark="working"')
    expect(rendered.working).toContain('vela-status-mark-working')
    expect(rendered.working).toContain('text-teal')
    expect(rendered.working).not.toContain('vela-thinking-mark')
    expect(rendered.working).not.toContain('data-thinking-mark')

    expect(rendered.blocked).toContain('data-status-mark="blocked"')
    expect(rendered.blocked).toContain('vela-status-mark-blocked-ring')
    expect(rendered.blocked).toContain('text-accent')
    expect(rendered.blocked).not.toContain('vela-thinking-mark')

    expect(rendered.thought).toContain('data-status-mark="thought"')
    expect(rendered.thought).toContain('text-subtle')
    expect(rendered.thought).toContain('<path')
    expect(rendered.thought).not.toContain('vela-thinking-mark')
    expect(rendered.thought).not.toContain('data-thinking-mark')
    expect(rendered.thought).not.toContain('vela-status-mark-working')
    expect(rendered.thought).not.toContain('vela-status-mark-loading')

    expect(rendered.done).toContain('data-status-mark="done"')
    expect(rendered.done).toContain('text-teal')
    expect(rendered.done).toContain('<path')
    expect(rendered.done).not.toContain('vela-thinking-mark')

    expect(rendered.loading).toContain('data-status-mark="loading"')
    expect(rendered.loading).toContain('vela-status-mark-loading')
    expect(rendered.loading).toContain('text-subtle')
    expect(rendered.loading).not.toContain('vela-thinking-mark')
  })

  test('ThinkingBlock uses thinking while active and static 4-point thought spark when collapsed', () => {
    const activeHtml = renderToStaticMarkup(
      createElement(ThinkingBlock, {
        text: 'Tracing layout constraints',
        active: true,
        sessionId: 's1',
        blockId: 'live',
      }),
    )
    expect(activeHtml).toContain('data-status-mark="thinking"')
    expect(activeHtml).toContain('data-thinking-mark="active"')

    const collapsedHtml = renderToStaticMarkup(
      createElement(ThinkingBlock, {
        text: 'Completed reasoning',
        active: false,
        sessionId: 's1',
        blockId: 'm1',
      }),
    )
    expect(collapsedHtml).toContain('data-status-mark="thought"')
    expect(collapsedHtml).not.toContain('data-thinking-mark')
    expect(collapsedHtml).not.toContain('vela-thinking-mark')
  })

  test('StateMark maps running, waiting, and done cleanly with quiet tone suppression', () => {
    const running = renderToStaticMarkup(
      createElement(StateMark, { state: 'running' }),
    )
    expect(running).toContain('data-status-mark="working"')
    expect(running).toContain('text-teal')

    const waitingLoud = renderToStaticMarkup(
      createElement(StateMark, { state: 'waiting' }),
    )
    expect(waitingLoud).toContain('data-status-mark="blocked"')
    expect(waitingLoud).toContain('text-accent')

    const waitingQuiet = renderToStaticMarkup(
      createElement(StateMark, { state: 'waiting', quiet: true }),
    )
    expect(waitingQuiet).toContain('data-status-mark="blocked"')
    expect(waitingQuiet).toContain('text-subtle')
    expect(waitingQuiet).not.toContain('text-accent')

    const done = renderToStaticMarkup(
      createElement(StateMark, { state: 'done' }),
    )
    expect(done).toContain('data-status-mark="done"')
    expect(done).toContain('text-teal')
  })

  test('resolveHerdrLiveStatus cleanly distinguishes thinking vs active working', () => {
    expect(resolveHerdrLiveStatus({}, 0, 'Refactor tokens')).toEqual({
      state: 'thinking',
      label: 'Thinking · Refactor tokens',
    })
    expect(
      resolveHerdrLiveStatus({ msg: 'Reasoning…' }, 0, 'Refactor tokens'),
    ).toEqual({
      state: 'thinking',
      label: 'Reasoning…',
    })
    expect(
      resolveHerdrLiveStatus({ msg: 'Running bun test' }, 0, 'Refactor tokens'),
    ).toEqual({
      state: 'working',
      label: 'Running bun test',
    })
    expect(
      resolveHerdrLiveStatus({ progress: 45 }, 0, 'Build desktop'),
    ).toEqual({
      state: 'working',
      label: 'Working · Build desktop',
    })
    expect(resolveHerdrLiveStatus({}, 2, '')).toEqual({
      state: 'working',
      label: 'Working…',
    })
    expect(resolveHerdrLiveStatus({ kind: 'tool' }, 0, 'Verify')).toEqual({
      state: 'working',
      label: 'Working · Verify',
    })
    expect(
      resolveHerdrLiveStatus({ msg: 'Thinking…' }, 2, 'Refactor tokens'),
    ).toEqual({
      state: 'thinking',
      label: 'Thinking…',
    })
  })
})

describe('Right drawer dynamic width, persistence, and space terminals (6A)', () => {
  test('clamps right drawer dynamically without 480px cap and persists width safely', () => {
    expect(HERDR_DRAWER_MIN_WIDTH).toBe(280)
    expect(HERDR_DRAWER_DEFAULT_WIDTH).toBe(448)
    expect(maxHerdrDrawerWidth(1040)).toBe(740)
    expect(maxHerdrDrawerWidth(1680)).toBe(1344)
    expect(maxHerdrDrawerWidth(580)).toBe(280)

    expect(clampHerdrDrawerWidth(200, 1040)).toBe(280)
    expect(clampHerdrDrawerWidth(680, 1040)).toBe(680)
    expect(clampHerdrDrawerWidth(950, 1040)).toBe(740)
    expect(clampHerdrDrawerWidth(1600, 1680)).toBe(1344)
    expect(clampHerdrDrawerWidth(640, 580)).toBe(280)

    const store = installMockLocalStorage()
    expect(loadHerdrDrawerWidth()).toBe(HERDR_DRAWER_DEFAULT_WIDTH)
    saveHerdrDrawerWidth(680)
    expect(store.get(HERDR_DRAWER_WIDTH_STORAGE_KEY)).toBe('680')
    expect(loadHerdrDrawerWidth()).toBe(680)
    saveHerdrDrawerWidth(null)
    expect(store.has(HERDR_DRAWER_WIDTH_STORAGE_KEY)).toBe(false)
    expect(loadHerdrDrawerWidth()).toBe(HERDR_DRAWER_DEFAULT_WIDTH)

    store.set(HERDR_DRAWER_WIDTH_STORAGE_KEY, 'not-a-number')
    expect(loadHerdrDrawerWidth()).toBe(HERDR_DRAWER_DEFAULT_WIDTH)
    expect(store.has(HERDR_DRAWER_WIDTH_STORAGE_KEY)).toBe(false)
    store.set(HERDR_DRAWER_WIDTH_STORAGE_KEY, '300abc')
    expect(loadHerdrDrawerWidth()).toBe(HERDR_DRAWER_DEFAULT_WIDTH)
    expect(store.has(HERDR_DRAWER_WIDTH_STORAGE_KEY)).toBe(false)
    store.set(HERDR_DRAWER_WIDTH_STORAGE_KEY, '999999')
    expect(loadHerdrDrawerWidth()).toBe(HERDR_DRAWER_DEFAULT_WIDTH)
    expect(store.has(HERDR_DRAWER_WIDTH_STORAGE_KEY)).toBe(false)
    store.set(HERDR_DRAWER_WIDTH_STORAGE_KEY, '120')
    expect(loadHerdrDrawerWidth()).toBe(HERDR_DRAWER_DEFAULT_WIDTH)
    expect(store.has(HERDR_DRAWER_WIDTH_STORAGE_KEY)).toBe(false)
  })

  test('resolves space terminals, smart ⌘J selection, dead-tab fallback, and new shell payload', () => {
    const agent = makeTerminal({
      address: 't1',
      engine: 'agy',
      title: 'Polish UI',
      cwd: '/work/vela',
    })
    const proc = makeTerminal({
      address: 't31',
      engine: null,
      status: null,
      argv: ['node', '/usr/local/bin/nr', 'dev'],
      foreground: {
        pid: 310,
        name: 'node',
        argv: ['node', '/usr/local/bin/nr', 'dev'],
        cwd: '/work/vela',
      },
      cwd: '/work/vela',
    })
    const shell = makeTerminal({
      address: 't30',
      engine: null,
      status: null,
      argv: ['/bin/zsh', '-l'],
      foreground: { pid: 300, name: 'zsh', argv: ['-zsh'], cwd: '/work/vela' },
      cwd: '/work/vela',
    })
    const snapshot: HerdrSnapshot = {
      connection: 'connected',
      socketPath: '/tmp/test.sock',
      version: '0.1.23',
      coreName: 'default',
      features: [],
      herdrAppAvailable: true,
      sessionTitles: {},
      machines: [],
      templates: [],
      docs: {
        '': {
          machine: null,
          version: 1,
          spaces: [
            {
              id: 'sp-vela',
              name: 'vela',
              folder: '/work/vela',
              tabs: [{ id: 'tab-1', name: 'main', terminals: ['t1'] }],
            },
          ],
        },
      },
      terminals: [agent, shell, proc],
    }

    const ctx = resolveHerdrSpaceContext(agent, snapshot)
    expect(ctx.spaceName).toBe('vela')
    expect(ctx.cwd).toBe('/work/vela')
    expect(ctx.realSpaceId).toBe('sp-vela')
    expect(ctx.machine).toBeNull()
    expect(ctx.spaceTerminals.map((item) => item.terminal.address)).toEqual([
      't31',
      't30',
    ])

    // Smart ⌘J prefers last active if alive, else first space terminal (process before shell), else agent.
    expect(pickSmartSpaceTerminalAddress('t1', ctx.spaceTerminals, null)).toBe(
      't31',
    )
    expect(pickSmartSpaceTerminalAddress('t1', ctx.spaceTerminals, 't30')).toBe(
      't30',
    )
    expect(
      pickSmartSpaceTerminalAddress('t1', ctx.spaceTerminals, 't-dead'),
    ).toBe('t31')
    expect(pickSmartSpaceTerminalAddress('t1', [], null)).toBe('t1')

    // Active terminal resolution preserves live/pending drawer tabs and falls back to Tab 1
    // when removed OR promoted out of space.terminals (e.g. launching claude in a shell).
    expect(
      resolveActiveDrawerTerminalAddress('t1', 't31', ctx.spaceTerminals),
    ).toBe('t31')
    expect(
      resolveActiveDrawerTerminalAddress('t1', 't-gone', ctx.spaceTerminals),
    ).toBe('t1')
    expect(
      resolveActiveDrawerTerminalAddress(
        't1',
        't31',
        ctx.spaceTerminals.filter((item) => item.terminal.address !== 't31'),
      ),
    ).toBe('t1')
    expect(
      resolveActiveDrawerTerminalAddress(
        't1',
        't-new',
        ctx.spaceTerminals,
        't-new',
      ),
    ).toBe('t-new')

    expect(herdrDrawerConnectionLabel('connected')).toBe('Connected')
    expect(herdrDrawerConnectionLabel('disconnected')).toBe('Offline')
    expect(herdrDrawerConnectionLabel('unavailable')).toBe('Unavailable')
    expect(herdrDrawerConnectionLabel('disabled')).toBe('Disabled')

    expect(buildNewSpaceShellInput(ctx)).toEqual({
      cwd: '/work/vela',
      spaceId: 'sp-vela',
      argv: ['zsh'],
      keep: true,
    })
    expect(
      buildNewSpaceShellInput({
        machine: 'buildbox',
        cwd: '/srv/api',
        realSpaceId: 'sp-api',
      }),
    ).toEqual({
      on: 'buildbox',
      cwd: '/srv/api',
      spaceId: 'sp-api',
      argv: ['zsh'],
      keep: true,
    })
  })
})

describe('Left sidebar drag-to-resize persistence and clamping (7A)', () => {
  test('preserves 240px desktop default, clamps narrow/wide bounds, and persists cleanly', () => {
    expect(SIDEBAR_MIN_WIDTH).toBe(180)
    expect(SIDEBAR_DEFAULT_WIDTH).toBe(240)
    expect(SIDEBAR_NARROW_DEFAULT_WIDTH).toBe(220)
    expect(SIDEBAR_MAX_WIDTH).toBe(420)

    expect(defaultSidebarWidth(1280)).toBe(240)
    expect(defaultSidebarWidth(900)).toBe(220)
    expect(maxSidebarWidth(1280)).toBe(420)
    expect(maxSidebarWidth(800)).toBe(280)

    expect(clampSidebarWidth(120, 1280)).toBe(180)
    expect(clampSidebarWidth(340, 1280)).toBe(340)
    expect(clampSidebarWidth(600, 1280)).toBe(420)
    expect(clampSidebarWidth(340, 800)).toBe(280)

    const store = installMockLocalStorage()
    expect(loadSidebarWidth()).toBeNull()
    saveSidebarWidth(312)
    expect(store.get(SIDEBAR_WIDTH_STORAGE_KEY)).toBe('312')
    expect(loadSidebarWidth()).toBe(312)
    saveSidebarWidth(null)
    expect(store.has(SIDEBAR_WIDTH_STORAGE_KEY)).toBe(false)
    expect(loadSidebarWidth()).toBeNull()

    // Out-of-range and trailing-garbage persisted values clean themselves up and fall back to default.
    store.set(SIDEBAR_WIDTH_STORAGE_KEY, '999')
    expect(loadSidebarWidth()).toBeNull()
    expect(store.has(SIDEBAR_WIDTH_STORAGE_KEY)).toBe(false)
    store.set(SIDEBAR_WIDTH_STORAGE_KEY, '300px')
    expect(loadSidebarWidth()).toBeNull()
    expect(store.has(SIDEBAR_WIDTH_STORAGE_KEY)).toBe(false)
  })
})
