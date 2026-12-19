import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  loadLastView,
  saveLastView,
} from '../src/renderer/frame/ui-persistence.ts'
import {
  deriveHerdrStartupState,
  formatStartupElapsed,
  HERDR_STARTUP_STALL_MS,
  HerdrLaunchingView,
  HerdrStartupBody,
  HerdrStartupCard,
} from '../src/renderer/herdr/herdr-startup-card.tsx'
import { HerdrTopbar } from '../src/renderer/herdr/herdr-topbar.tsx'
import {
  isPendingLaunchAddress,
  PENDING_LAUNCH_PREFIX,
} from '../src/renderer/herdr/use-herdr-launch.ts'
import type { Message } from '../src/shared/bridge.ts'
import type { HerdrTerminal } from '../src/shared/herdr.ts'

function makeTerminal(overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address: 't42',
    machine: null,
    engine: 'claude',
    name: null,
    title: 'Claude',
    labels: { 'vela.gui': '1' },
    argv: ['claude'],
    cwd: '/work/vela',
    state: 'live',
    created_ms: 1_700_000_000_000,
    finished_ms: null,
    pid: 1234,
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
    identity: 'id-t42',
    ...overrides,
  }
}

function makeMsg(role: 'user' | 'assistant', text: string): Message {
  return {
    id: `${role}-1`,
    sessionId: 'sess-1',
    role,
    text,
    createdAt: '2026-12-18T00:00:00Z',
  }
}

describe('HerdrStartupCard lifecycle state machine and rendering', () => {
  test('formatStartupElapsed formats seconds and minutes cleanly', () => {
    expect(formatStartupElapsed(-100)).toBe('0s')
    expect(formatStartupElapsed(0)).toBe('0s')
    expect(formatStartupElapsed(999)).toBe('0s')
    expect(formatStartupElapsed(1000)).toBe('1s')
    expect(formatStartupElapsed(8500)).toBe('8s')
    expect(formatStartupElapsed(60_000)).toBe('1m')
    expect(formatStartupElapsed(65_000)).toBe('1m 5s')
  })

  test('deriveHerdrStartupState transitions cleanly through opening -> starting -> sending -> waiting -> dismissed', () => {
    // 1. Opening with initial message (3 steps) vs blank (2 steps).
    const openingWithMsg = deriveHerdrStartupState({
      phase: 'opening',
      engineLabel: 'Claude',
      hasFirstMessage: true,
      terminal: null,
      bindingKind: null,
      transcriptMessages: [],
    })
    expect(openingWithMsg).toEqual({
      stage: 'opening',
      headline: 'Opening the tab…',
      progressPct: 25,
      steps: [
        { id: 'opening', label: 'Opening the tab', state: 'active' },
        { id: 'starting', label: 'Starting Claude', state: 'pending' },
        { id: 'sending', label: 'Sending message', state: 'pending' },
      ],
      canEscapeToTerminal: false,
    })

    const openingBlank = deriveHerdrStartupState({
      phase: 'opening',
      engineLabel: 'pi',
      hasFirstMessage: false,
      terminal: null,
      bindingKind: null,
      transcriptMessages: [],
    })
    expect(openingBlank?.steps).toHaveLength(2)

    // 2. Address returned, terminal still booting (status: null, binding: pending) -> starting.
    const booting = makeTerminal({ status: null })
    const startingWithMsg = deriveHerdrStartupState({
      phase: 'running',
      engineLabel: 'Claude',
      hasFirstMessage: true,
      terminal: booting,
      bindingKind: 'pending',
      transcriptMessages: [],
    })
    expect(startingWithMsg).toEqual({
      stage: 'starting',
      headline: 'Starting Claude…',
      progressPct: 56,
      steps: [
        { id: 'opening', label: 'Opening the tab', state: 'done' },
        { id: 'starting', label: 'Starting Claude', state: 'active' },
        { id: 'sending', label: 'Sending message', state: 'pending' },
      ],
      canEscapeToTerminal: true,
    })

    // 3. Blank launch disappears cleanly as soon as terminal reports ready/idle or binds.
    expect(
      deriveHerdrStartupState({
        phase: 'running',
        engineLabel: 'Claude',
        hasFirstMessage: false,
        terminal: booting,
        bindingKind: 'pending',
        transcriptMessages: [],
      })?.stage,
    ).toBe('starting')
    expect(
      deriveHerdrStartupState({
        phase: 'running',
        engineLabel: 'Claude',
        hasFirstMessage: false,
        terminal: makeTerminal({ status: { state: 'idle', app: 'claude' } }),
        bindingKind: 'pending',
        transcriptMessages: [],
      }),
    ).toBeNull()
    expect(
      deriveHerdrStartupState({
        phase: 'running',
        engineLabel: 'Claude',
        hasFirstMessage: false,
        terminal: booting,
        bindingKind: 'file',
        transcriptMessages: [],
      }),
    ).toBeNull()

    // 4. Initial message launch: terminal ready/bound before message delivery -> sending.
    const sending = deriveHerdrStartupState({
      phase: 'running',
      engineLabel: 'Claude',
      hasFirstMessage: true,
      terminal: makeTerminal({ status: { state: 'idle', app: 'claude' } }),
      bindingKind: 'file',
      transcriptMessages: [],
    })
    expect(sending).toEqual({
      stage: 'sending',
      headline: 'Sending message…',
      progressPct: 82,
      steps: [
        { id: 'opening', label: 'Opening the tab', state: 'done' },
        { id: 'starting', label: 'Starting Claude', state: 'done' },
        { id: 'sending', label: 'Sending message', state: 'active' },
      ],
      canEscapeToTerminal: true,
    })

    // 5. Initial message delivered (first_message.sent or user message or working) -> waiting until assistant replies.
    const waiting = deriveHerdrStartupState({
      phase: 'running',
      engineLabel: 'Claude',
      hasFirstMessage: true,
      terminal: makeTerminal({
        status: { state: 'working', app: 'claude' },
        first_message: { sent: true },
      }),
      bindingKind: 'file',
      transcriptMessages: [makeMsg('user', 'Explain diff')],
    })
    expect(waiting?.stage).toBe('waiting')
    expect(waiting?.steps.map((s) => s.state)).toEqual(['done', 'done', 'done'])

    // 6. First assistant message arrives -> disappears cleanly!
    expect(
      deriveHerdrStartupState({
        phase: 'running',
        engineLabel: 'Claude',
        hasFirstMessage: true,
        terminal: makeTerminal({ status: { state: 'idle', app: 'claude' } }),
        bindingKind: 'file',
        transcriptMessages: [
          makeMsg('user', 'Explain diff'),
          makeMsg('assistant', 'Here is the explanation.'),
        ],
      }),
    ).toBeNull()

    // 7. Blocked approval, trust_prompt failure, error, unbound Tier-2, or finished dismisses card so dedicated UI takes over.
    expect(
      deriveHerdrStartupState({
        phase: 'running',
        engineLabel: 'Claude',
        hasFirstMessage: true,
        terminal: makeTerminal({
          status: { state: 'blocked', kind: 'permission' },
        }),
        bindingKind: 'pending',
        transcriptMessages: [],
      }),
    ).toBeNull()
    expect(
      deriveHerdrStartupState({
        phase: 'running',
        engineLabel: 'Vela',
        hasFirstMessage: true,
        terminal: makeTerminal({
          machine: 'buildbox',
          engine: 'vela',
          status: { state: 'idle', app: 'vela' },
        }),
        bindingKind: 'unbound',
        transcriptMessages: [],
      }),
    ).toBeNull()
    expect(
      deriveHerdrStartupState({
        phase: 'running',
        engineLabel: 'Claude',
        hasFirstMessage: true,
        terminal: makeTerminal({
          first_message: { sent: false, reason: 'trust_prompt' },
        }),
        bindingKind: 'pending',
        transcriptMessages: [],
      }),
    ).toBeNull()

    // 8. Launch failure during opening exposes failed stage without terminal escape hatch.
    const failed = deriveHerdrStartupState({
      phase: 'failed',
      engineLabel: 'Codex',
      hasFirstMessage: true,
      terminal: null,
      bindingKind: null,
      transcriptMessages: [],
    })
    expect(failed).toEqual({
      stage: 'failed',
      headline: 'Could not start Codex',
      progressPct: 25,
      steps: [
        { id: 'opening', label: 'Opening the tab', state: 'failed' },
        { id: 'starting', label: 'Starting Codex', state: 'pending' },
        { id: 'sending', label: 'Sending message', state: 'pending' },
      ],
      canEscapeToTerminal: false,
    })
  })

  test('renders startup card, user prompt bubble, failure Retry/Dismiss, >8s Open Terminal escape hatch, and Topbar segmented pane switcher', () => {
    const startingState = deriveHerdrStartupState({
      phase: 'running',
      engineLabel: 'Claude',
      hasFirstMessage: true,
      terminal: makeTerminal({ status: null }),
      bindingKind: 'pending',
      transcriptMessages: [],
    })!

    // Fresh (< 8s): no Open Terminal button yet.
    const freshHtml = renderToStaticMarkup(
      createElement(HerdrStartupBody, {
        firstMessage: 'Refactor parser',
        state: startingState,
        startedAtMs: Date.now() - 2_000,
        onOpenTerminal: () => {},
      }),
    )
    expect(freshHtml).toContain('Refactor parser')
    expect(freshHtml).toContain('data-startup-prompt="true"')
    expect(freshHtml).toContain('Starting Claude…')
    expect(freshHtml).toContain('role="progressbar"')
    expect(freshHtml).not.toContain('Open Terminal')

    // Stalled (> 8s): reveals quiet Open Terminal escape hatch button.
    const stalledHtml = renderToStaticMarkup(
      createElement(HerdrStartupCard, {
        state: startingState,
        startedAtMs: Date.now() - (HERDR_STARTUP_STALL_MS + 1_000),
        onOpenTerminal: () => {},
      }),
    )
    expect(stalledHtml).toContain('Open Terminal')
    expect(stalledHtml).toContain('9s')

    // Failed state renders inline alert + Retry + Dismiss.
    const failedState = deriveHerdrStartupState({
      phase: 'failed',
      engineLabel: 'Claude',
      hasFirstMessage: false,
      terminal: null,
      bindingKind: null,
      transcriptMessages: [],
    })!
    const failedHtml = renderToStaticMarkup(
      createElement(HerdrLaunchingView, {
        title: 'review-pr',
        cwd: '/work/vela',
        machine: 'buildbox',
        state: failedState,
        startedAtMs: Date.now(),
        error: 'herdr-core is not connected',
        onRetry: () => {},
        onDismiss: () => {},
      }),
    )
    expect(failedHtml).toContain('Could not start Claude')
    expect(failedHtml).toContain('herdr-core is not connected')
    expect(failedHtml).toContain('Retry')
    expect(failedHtml).toContain('Dismiss')
    expect(failedHtml).toContain('buildbox')

    // Topbar renders [ 1 | 2 ] pane switcher, [ Chat | Terminal ] mode switch, direct inspector triggers, and overflow menu.
    const topbarHtml = renderToStaticMarkup(
      createElement(HerdrTopbar, {
        terminal: makeTerminal({ address: 't1' }),
        title: 'Lead Agent',
        subtitle: '…/work/vela',
        cwd: '/work/vela',
        isGuiChat: true,
        viewMode: 'chat',
        effectiveDrawer: null,
        changedCount: 3,
        herdrAppAvailable: true,
        sidebarCollapsed: false,
        isMac: true,
        tabPanes: [
          { address: 't1', index: 1, title: 'Lead Agent', kind: 'agent' },
          { address: 't2', index: 2, title: 'zsh', kind: 'shell' },
        ],
        onSelectTerminal: () => {},
        onChangeViewMode: () => {},
        onToggleViewMode: () => {},
        onToggleDrawer: () => {},
        onOpenInHerdr: () => {},
        onCopyAddress: () => {},
        onRename: () => {},
      }),
    )
    expect(topbarHtml).toContain('aria-label="Tab panes"')
    expect(topbarHtml).toContain('title="Pane 1: Lead Agent"')
    expect(topbarHtml).toContain('title="Pane 2: zsh"')
    expect(topbarHtml).toContain('aria-pressed="true"')
    expect(topbarHtml).toContain('aria-pressed="false"')
    expect(topbarHtml).toContain('aria-label="View mode"')
    expect(topbarHtml).toContain('data-inspector-trigger="files"')
    expect(topbarHtml).toContain('data-inspector-trigger="change"')
    expect(topbarHtml).toContain('data-changed-count="3"')
    expect(topbarHtml).toContain('data-inspector-trigger="commit"')
    expect(topbarHtml).toContain('aria-label="More actions"')

    // Pure shell / finished terminal hides [ Chat | Terminal ] mode switch.
    const shellTopbarHtml = renderToStaticMarkup(
      createElement(HerdrTopbar, {
        terminal: makeTerminal({ address: 't-shell' }),
        title: 'zsh',
        subtitle: '…/work/vela',
        cwd: '/work/vela',
        isGuiChat: false,
        viewMode: 'chat',
        effectiveDrawer: null,
        herdrAppAvailable: true,
        sidebarCollapsed: false,
        isMac: true,
        onChangeViewMode: () => {},
        onToggleViewMode: () => {},
        onToggleDrawer: () => {},
        onOpenInHerdr: () => {},
        onCopyAddress: () => {},
        onRename: () => {},
      }),
    )
    expect(shellTopbarHtml).not.toContain('aria-label="View mode"')
    expect(shellTopbarHtml).toContain('data-inspector-trigger="files"')

    const finishedTopbarHtml = renderToStaticMarkup(
      createElement(HerdrTopbar, {
        terminal: makeTerminal({ address: 't-fin', state: 'dead' }),
        title: 'Finished Agent',
        subtitle: '…/work/vela',
        cwd: '/work/vela',
        isGuiChat: true,
        viewMode: 'chat',
        effectiveDrawer: null,
        herdrAppAvailable: true,
        sidebarCollapsed: false,
        isMac: true,
        onChangeViewMode: () => {},
        onToggleViewMode: () => {},
        onToggleDrawer: () => {},
        onOpenInHerdr: () => {},
        onCopyAddress: () => {},
        onRename: () => {},
      }),
    )
    expect(finishedTopbarHtml).not.toContain('aria-label="View mode"')
    expect(finishedTopbarHtml).toContain('data-herdr-finished-badge="true"')
  })
})

const originalLocalStorage = Object.getOwnPropertyDescriptor(
  globalThis,
  'localStorage',
)

describe('pending launch view persistence guard', () => {
  let backing: Map<string, string>

  beforeEach(() => {
    backing = new Map()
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

  test('does not persist or restore transient __launching__: agent views', () => {
    const pendingAddr = `${PENDING_LAUNCH_PREFIX}1`
    expect(isPendingLaunchAddress(pendingAddr)).toBe(true)
    expect(isPendingLaunchAddress('t1')).toBe(false)

    saveLastView({ name: 'agent', address: 't1' }, undefined, '/data')
    saveLastView({ name: 'agent', address: pendingAddr }, undefined, '/data')
    expect(loadLastView()?.view).toEqual({ name: 'agent', address: 't1' })

    backing.set(
      'vela:last-view',
      JSON.stringify({ view: { name: 'agent', address: pendingAddr } }),
    )
    expect(loadLastView()).toBeUndefined()
  })
})
