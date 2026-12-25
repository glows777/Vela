import { afterEach, describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { AgentIcon } from '../src/renderer/components/agent-icon.tsx'
import { styles as conversationStyles } from '../src/renderer/components/conversation-styles.ts'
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
import { SidebarAgents } from '../src/renderer/herdr/sidebar-agents.tsx'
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
import { isCountdownTick } from '../src/renderer/ui/status-shimmer.tsx'
import { installWindowFocusSync } from '../src/renderer/window-focus.ts'
import type { Event } from '../src/shared/bridge.ts'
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

  test('SidebarAgents places AgentIcon left and Pack A StatusMark right with semantic live/accent tones and hides idle marks even when selected', () => {
    const snapshot: HerdrSnapshot = {
      connection: 'connected',
      socketPath: '/tmp/herdr.sock',
      version: '0.1.23',
      coreName: 'default',
      features: ['automatic_input'],
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
      terminals: [
        makeTerminal({
          address: 't-think',
          engine: 'claude',
          title: 'Think row',
          status: { state: 'working', app: 'claude' },
          status_ms: 5_000,
        }),
        makeTerminal({
          address: 't-work',
          engine: 'agy',
          title: 'Work row',
          status: { state: 'working', app: 'agy', msg: 'Running tests' },
          status_ms: 4_000,
        }),
        makeTerminal({
          address: 't-block',
          engine: 'codex',
          title: 'Blocked row',
          status: { state: 'blocked', app: 'codex', kind: 'permission' },
          status_ms: 3_000,
        }),
        makeTerminal({
          address: 't-unread',
          engine: 'pi',
          title: 'Unread done row',
          turn: 3,
          labels: { 'herdr.seen': '2' },
          status: { state: 'done', app: 'pi' },
          status_ms: 2_000,
        }),
        makeTerminal({
          address: 't-seen',
          engine: 'vela',
          title: 'Seen done row',
          turn: 3,
          labels: { 'herdr.seen': '3' },
          status: { state: 'done', app: 'vela' },
          status_ms: 1_500,
        }),
        makeTerminal({
          address: 't-custom',
          engine: 'aider',
          argv: ['aider'],
          title: 'Custom agent row',
          labels: { 'vela.gui': '1' },
          status: { state: 'idle' },
          status_ms: 1_000,
        }),
      ],
    }

    const html = renderToStaticMarkup(
      createElement(SidebarAgents, {
        snapshot,
        current: 'agent:t-seen',
        onSelectAgent: () => {},
        onNewAgent: () => {},
      }),
    )

    const buttonOf = (title: string) => {
      const match = html.match(
        new RegExp(
          `<button[^>]*title="${title} \\([^"]+\\)"[^>]*>.*?</button>`,
        ),
      )
      expect(match).not.toBeNull()
      return match![0]
    }

    // Active rows place brand AgentIcon BEFORE title and Pack A StatusMark AFTER title.
    const thinkBtn = buttonOf('Think row')
    expect(thinkBtn).toContain('data-agent-status="thinking"')
    expect(thinkBtn).toContain('data-agent-icon="claude"')
    expect(thinkBtn).toContain('data-status-mark="thinking"')
    expect(thinkBtn).toContain('text-live-dot')
    expect(thinkBtn).toContain('>Claude Code, Thinking<')
    expect(thinkBtn.indexOf('data-agent-icon="claude"')).toBeLessThan(
      thinkBtn.indexOf('>Think row<'),
    )
    expect(thinkBtn.indexOf('>Think row<')).toBeLessThan(
      thinkBtn.indexOf('data-status-mark="thinking"'),
    )

    const workBtn = buttonOf('Work row')
    expect(workBtn).toContain('data-agent-status="working"')
    expect(workBtn).toContain('data-agent-icon="agy"')
    expect(workBtn).toContain('data-status-mark="working"')
    expect(workBtn).toContain('text-live-dot')
    expect(workBtn).toContain('>Antigravity, Working<')
    expect(workBtn).not.toContain('text-teal')
    expect(workBtn).not.toContain('bg-teal')
    expect(workBtn.indexOf('data-agent-icon="agy"')).toBeLessThan(
      workBtn.indexOf('>Work row<'),
    )
    expect(workBtn.indexOf('>Work row<')).toBeLessThan(
      workBtn.indexOf('data-status-mark="working"'),
    )

    const blockBtn = buttonOf('Blocked row')
    expect(blockBtn).toContain('data-agent-status="blocked"')
    expect(blockBtn).toContain('data-agent-icon="codex"')
    expect(blockBtn).toContain('data-status-mark="blocked"')
    expect(blockBtn).toContain('text-accent')
    expect(blockBtn).toContain(
      'group-aria-[current=page]/nav-row:text-accent-ink',
    )
    expect(blockBtn).toContain('>Codex, Needs attention<')

    const unreadBtn = buttonOf('Unread done row')
    expect(unreadBtn).toContain('data-agent-status="done"')
    expect(unreadBtn).toContain('data-agent-icon="pi"')
    expect(unreadBtn).toContain('data-status-mark="done"')
    expect(unreadBtn).toContain('text-live-dot')
    expect(unreadBtn).toContain('>pi, Unread<')
    expect(unreadBtn).not.toContain('text-teal')
    expect(unreadBtn).not.toContain('bg-teal')

    // Selected already-seen `done` row renders ZERO right-side status indicator.
    const seenBtn = buttonOf('Seen done row')
    expect(seenBtn).toContain('aria-current="page"')
    expect(seenBtn).toContain('data-agent-status="idle"')
    expect(seenBtn).toContain('data-agent-icon="vela"')
    expect(seenBtn).toContain('>Vela<')
    expect(seenBtn).not.toContain('data-status-mark')

    // Unknown AI engine falls back cleanly to a left shell icon and omits status mark when idle.
    const customBtn = buttonOf('Custom agent row')
    expect(customBtn).toContain('data-agent-status="idle"')
    expect(customBtn).toContain('data-agent-icon="shell"')
    expect(customBtn).not.toContain('data-status-mark')
    expect(customBtn.indexOf('data-agent-icon="shell"')).toBeLessThan(
      customBtn.indexOf('>Custom agent row<'),
    )
  })

  test('AgentIcon renders monochrome-until-selected layers only when inactiveMuted is enabled across all 5 engines', () => {
    for (const engine of ['agy', 'claude', 'codex', 'pi'] as const) {
      const fullColor = renderToStaticMarkup(
        createElement(AgentIcon, { engine }),
      )
      expect(fullColor).toContain(`data-agent-icon="${engine}"`)
      expect(fullColor).toContain('<img')
      expect(fullColor).not.toContain('data-agent-icon-layer="mono"')
      expect(fullColor).not.toContain('<svg')

      const muted = renderToStaticMarkup(
        createElement(AgentIcon, { engine, inactiveMuted: true }),
      )
      expect(muted).toContain(`data-agent-icon="${engine}"`)
      expect(muted).toContain('data-inactive-muted="true"')
      expect(muted).toContain('data-agent-icon-layer="mono"')
      expect(muted).toContain('fill="currentColor"')
      expect(muted).toContain('text-subtle')
      expect(muted).toContain('group-hover/nav-row:text-muted')
      expect(muted).toContain('group-aria-[current=page]/nav-row:opacity-0')
      expect(muted).toContain('data-agent-icon-layer="brand"')
      expect(muted).toContain('group-aria-[current=page]/nav-row:opacity-100')
      // Keep single outer span with zero nested spans so nth-of-type title selectors stay intact.
      expect(muted.match(/<span\b/g)?.length).toBe(1)
    }

    const velaDefault = renderToStaticMarkup(
      createElement(AgentIcon, { engine: 'vela' }),
    )
    expect(velaDefault).toContain('data-agent-icon="vela"')
    expect(velaDefault).not.toContain('grayscale')

    const velaMuted = renderToStaticMarkup(
      createElement(AgentIcon, { engine: 'vela', inactiveMuted: true }),
    )
    expect(velaMuted).toContain('data-agent-icon="vela"')
    expect(velaMuted).toContain('data-inactive-muted="true"')
    expect(velaMuted).toContain('grayscale')
    expect(velaMuted).toContain('contrast-[0.95]')
    expect(velaMuted).toContain('opacity-70')
    expect(velaMuted).toContain('group-hover/nav-row:opacity-85')
    expect(velaMuted).toContain('group-aria-[current=page]/nav-row:grayscale-0')
    expect(velaMuted).toContain(
      'group-aria-[current=page]/nav-row:contrast-100',
    )
    expect(velaMuted).toContain('group-aria-[current=page]/nav-row:opacity-100')
  })

  test('SidebarAgents renders S1 flush-right sort icon trigger, Recent buckets with Pinned duplicate-pin suppression, and collapsible Status tree', () => {
    const store = installMockLocalStorage()
    const now = Date.now()
    const snapshot: HerdrSnapshot = {
      connection: 'connected',
      socketPath: '/tmp/herdr.sock',
      version: '0.1.23',
      coreName: 'default',
      features: ['automatic_input'],
      machines: [],
      docs: {
        '': {
          machine: null,
          version: 1,
          spaces: [
            {
              id: 'sp-vela',
              name: 'vela-app',
              folder: '/work/vela',
              tabs: [
                {
                  id: 'tab-1',
                  name: '1',
                  terminals: ['t-pin', 't-today', 't-shell'],
                },
              ],
            },
          ],
        },
      },
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
      terminals: [
        makeTerminal({
          address: 't-pin',
          engine: 'claude',
          title: 'Pinned task',
          labels: { 'herdr.space': 'sp-vela', 'herdr.pinned': '1' },
          status: { state: 'working', app: 'claude' },
          status_ms: now - 120_000,
        }),
        makeTerminal({
          address: 't-today',
          engine: 'agy',
          title: 'Active task',
          labels: { 'herdr.space': 'sp-vela' },
          status: { state: 'idle', app: 'agy' },
          status_ms: now - 30_000,
        }),
        makeTerminal({
          address: 't-shell',
          engine: null,
          title: 'zsh',
          argv: ['/bin/zsh'],
          status: null,
          labels: { 'herdr.space': 'sp-vela' },
          foreground: {
            pid: 99,
            name: 'zsh',
            argv: ['-zsh'],
            cwd: '/work/vela',
          },
          created_ms: now - 60_000,
          status_ms: null,
        }),
      ],
    }

    // Default Space view: New agent `+` sits to the LEFT of the flush-right S1 sort icon trigger.
    const spaceHtml = renderToStaticMarkup(
      createElement(SidebarAgents, {
        snapshot,
        current: 'agent:t-pin',
        onSelectAgent: () => {},
        onNewAgent: () => {},
      }),
    )
    expect(spaceHtml).toContain('role="combobox"')
    expect(spaceHtml).toContain('aria-label="Sort agents: Space"')
    expect(spaceHtml).toContain('data-sort-mode="space"')
    expect(spaceHtml).toContain('By recent')
    expect(spaceHtml.indexOf('aria-label="New agent"')).toBeLessThan(
      spaceHtml.indexOf('aria-label="Sort agents: Space"'),
    )
    // Space view retains inline Pin icon on pinned rows and uses inactiveMuted icons.
    expect(spaceHtml).toContain('aria-label="Pinned"')
    expect(spaceHtml).toContain('data-inactive-muted="true"')

    // Recent (`time`) view: sort icon lifts to text-ink, Pinned bucket suppresses redundant inline <Pin />.
    store.set('vela:herdr-sidebar-sort', 'time')
    const timeHtml = renderToStaticMarkup(
      createElement(SidebarAgents, {
        snapshot,
        current: 'agent:t-pin',
        onSelectAgent: () => {},
        onNewAgent: () => {},
      }),
    )
    expect(timeHtml).toContain('aria-label="Sort agents: Recent"')
    expect(timeHtml).toContain('data-sort-mode="time"')
    expect(timeHtml).toContain('data-time-section="pinned"')
    expect(timeHtml).toContain('data-time-section="today"')
    expect(timeHtml).toContain('data-terminals-section="true"')
    expect(timeHtml).toContain('vela-app · 2m')
    expect(timeHtml).toContain('vela-app · now')
    const pinnedSlice = timeHtml.slice(
      timeHtml.indexOf('data-time-section="pinned"'),
      timeHtml.indexOf('data-time-section="today"'),
    )
    expect(pinnedSlice).toContain('Pinned task')
    expect(pinnedSlice).not.toContain('aria-label="Pinned"')

    // Status view uses unified collapsible tree groups and preserves inline <Pin /> on pinned rows.
    store.set('vela:herdr-sidebar-sort', 'status')
    const statusHtml = renderToStaticMarkup(
      createElement(SidebarAgents, {
        snapshot,
        current: 'agent:t-pin',
        onSelectAgent: () => {},
        onNewAgent: () => {},
      }),
    )
    expect(statusHtml).toContain('aria-label="Sort agents: Status"')
    expect(statusHtml).toContain('data-status-section="running"')
    expect(statusHtml).toContain('aria-expanded="true"')
    expect(statusHtml).toContain('border-l-tree-guide')
    expect(statusHtml).toContain('aria-label="Pinned"')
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

describe('Slice A5 power, shimmer countdown, and JumpToBottom stopgaps', () => {
  test('isCountdownTick suppresses blur crossfades on numeric timer ticks while preserving phase transitions', () => {
    expect(isCountdownTick('Thinking · 12s', 'Thinking · 13s')).toBe(true)
    expect(isCountdownTick('12s', '13s')).toBe(true)
    expect(isCountdownTick('Resend in 29s', 'Resend in 28s')).toBe(true)
    expect(isCountdownTick('Working · 1m 09s', 'Working · 1m 10s')).toBe(true)
    expect(isCountdownTick('00:12', '00:13')).toBe(true)
    expect(isCountdownTick('思考中 · 5秒', '思考中 · 6秒')).toBe(true)
    expect(isCountdownTick('Thinking (12s)', 'Thinking (13s)')).toBe(true)

    expect(isCountdownTick('Thinking · 12s', 'Thinking · 12s')).toBe(false)
    expect(isCountdownTick('Thinking…', 'Working…')).toBe(false)
    expect(isCountdownTick('Step 1', 'Step 2')).toBe(false)
    expect(isCountdownTick('3 tools', '4 tools')).toBe(false)
    expect(isCountdownTick('Thinking · 59s', 'Thinking · 1m 0s')).toBe(false)
    expect(isCountdownTick('', '1s')).toBe(false)
  })

  test('JumpToBottom removes backdrop-blur-md in favor of opaque tinted paper + hairline', () => {
    expect(conversationStyles.jumpBottom).not.toContain('backdrop-blur')
    expect(conversationStyles.jumpBottom).toContain('bg-paper/95')
    expect(conversationStyles.jumpBottom).toContain('border-paper-edge')
  })

  test('installWindowFocusSync updates data-window-focused from BrowserWindow events, window blur/focus, and visibility', () => {
    const prevWindow = globalThis.window
    const prevDocument = globalThis.document
    const dataset: Record<string, string> = {}
    let hasFocus = true
    let visibilityState = 'visible'
    const winListeners = new Map<string, Set<() => void>>()
    const docListeners = new Map<string, Set<() => void>>()
    let ipcListener: ((event: Event) => void) | undefined

    const addTo = (
      map: Map<string, Set<() => void>>,
      ev: string,
      fn: () => void,
    ) => {
      const set = map.get(ev) ?? new Set()
      set.add(fn)
      map.set(ev, set)
    }
    const delFrom = (
      map: Map<string, Set<() => void>>,
      ev: string,
      fn: () => void,
    ) => {
      map.get(ev)?.delete(fn)
    }
    const emit = (map: Map<string, Set<() => void>>, ev: string) => {
      for (const fn of map.get(ev) ?? []) fn()
    }

    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        addEventListener: (ev: string, fn: () => void) =>
          addTo(winListeners, ev, fn),
        removeEventListener: (ev: string, fn: () => void) =>
          delFrom(winListeners, ev, fn),
      },
    })
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        documentElement: { dataset },
        get visibilityState() {
          return visibilityState
        },
        hasFocus: () => hasFocus,
        addEventListener: (ev: string, fn: () => void) =>
          addTo(docListeners, ev, fn),
        removeEventListener: (ev: string, fn: () => void) =>
          delFrom(docListeners, ev, fn),
      },
    })

    try {
      const cleanup = installWindowFocusSync((listener) => {
        ipcListener = listener
        return () => {
          ipcListener = undefined
        }
      })
      expect(dataset.windowFocused).toBe('true')

      // Renderer blur sets unfocused when document lost focus.
      hasFocus = false
      emit(winListeners, 'blur')
      expect(dataset.windowFocused).toBe('false')

      // BrowserWindow focus IPC restores focused state and guards against cross-origin iframe window blur.
      hasFocus = true
      ipcListener?.({ type: 'window_focus_changed', focused: true })
      expect(dataset.windowFocused).toBe('true')

      // Simulated iframe focus: window blurs while document.hasFocus() remains true -> stays focused.
      emit(winListeners, 'blur')
      expect(dataset.windowFocused).toBe('true')

      // OS BrowserWindow blur pauses ambient animations.
      ipcListener?.({ type: 'window_focus_changed', focused: false })
      expect(dataset.windowFocused).toBe('false')

      // Hidden document always pauses.
      ipcListener?.({ type: 'window_focus_changed', focused: true })
      visibilityState = 'hidden'
      emit(docListeners, 'visibilitychange')
      expect(dataset.windowFocused).toBe('false')

      cleanup()
      expect(ipcListener).toBeUndefined()
    } finally {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: prevWindow,
      })
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: prevDocument,
      })
    }
  })
})
