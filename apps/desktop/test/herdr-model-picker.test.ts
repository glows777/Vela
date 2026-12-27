import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Page } from 'playwright'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import tokensJson from '../design/tokens.json'
import { HerdrModelControl } from '../src/renderer/herdr/herdr-model-picker.tsx'
import {
  detectHerdrModelVia,
  filterHerdrModels,
  type HerdrModelApi,
} from '../src/renderer/herdr/use-herdr-model.ts'
import type { DesktopBridge, SettingsState } from '../src/shared/bridge.ts'
import type {
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'
import type {
  HerdrControlCapability,
  HerdrModeChoice,
  HerdrModelChangeErrorCode,
  HerdrModelChangeInput,
  HerdrModelChangeResult,
  HerdrModelChoice,
  HerdrModelState,
  HerdrModelVia,
} from '../src/shared/herdr-model.ts'
import {
  initialSettings,
  setupRendererHarness,
} from './renderer-test-harness.ts'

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
    labels: { 'herdr.space': 'sp-test', 'vela.gui': '1' },
    argv: ['claude'],
    cwd: '/fixture/vela',
    state: 'live',
    created_ms: 1_700_000_000_000,
    finished_ms: null,
    pid: 4200,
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
    status_ms: 1_700_000_000_000,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: `id-${address}`,
    ...overrides,
  }
}

test('detectHerdrModelVia and filterHerdrModels normalize engines and match tokens', () => {
  expect(
    detectHerdrModelVia(
      makeTerminal('t1', {
        engine: 'claude-code',
        status: { state: 'idle', app: 'claude-code' },
      }),
    ),
  ).toBe('claude')
  expect(
    detectHerdrModelVia(
      makeTerminal('t2', {
        engine: 'antigravity',
        status: { state: 'idle', app: 'antigravity' },
      }),
    ),
  ).toBe('agy')
  expect(
    detectHerdrModelVia(
      makeTerminal('t3', {
        engine: 'pi',
        status: { state: 'idle', app: 'pi' },
      }),
    ),
  ).toBe('pi')
  expect(
    detectHerdrModelVia(
      makeTerminal('t4', {
        engine: 'codex',
        status: { state: 'idle', app: 'codex' },
      }),
    ),
  ).toBe('codex')
  expect(
    detectHerdrModelVia(
      makeTerminal('t5', {
        engine: 'zsh',
        argv: ['/bin/zsh'],
        status: null,
      }),
    ),
  ).toBeNull()
  expect(
    detectHerdrModelVia(
      makeTerminal('t6', {
        engine: 'vela',
        argv: ['vela'],
        status: { state: 'idle', app: 'vela' },
      }),
    ),
  ).toBe('vela')
  expect(
    detectHerdrModelVia(
      makeTerminal('t7', {
        engine: 'custom-tool',
        argv: ['custom-tool'],
        status: null,
      }),
    ),
  ).toBeNull()

  const choices: HerdrModelChoice[] = [
    { id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'high'] },
    { id: 'gemini-4-pro', label: 'Gemini 4 Pro' },
    { id: 'claude-opus-4-6', label: 'Claude Opus 4.6' },
  ]
  expect(filterHerdrModels(choices, '')).toHaveLength(3)
  expect(filterHerdrModels(choices, 'neon gemini').map((m) => m.id)).toEqual([
    'gemini-4-neon',
  ])
  expect(filterHerdrModels(choices, '4-6').map((m) => m.id)).toEqual([
    'claude-opus-4-6',
  ])
  expect(filterHerdrModels(choices, 'nonexistent')).toEqual([])
})

test('HerdrModelControl renders read-only fallback markup for unsupported engines or missing API', () => {
  let getCalls = 0
  const spyApi: Partial<HerdrModelApi> = {
    getModelControl: async () => {
      getCalls++
      return null
    },
  }
  for (const [addr, engine, label] of [
    ['t-zsh', 'zsh', 'zsh · via herdr-core'],
    ['t-unk', 'mystery', 'mystery · via herdr-core'],
  ] as const) {
    const html = renderToStaticMarkup(
      createElement(HerdrModelControl, {
        terminal: makeTerminal(addr, {
          engine,
          argv: [engine],
          status: { state: 'idle', app: engine },
        }),
        fallbackLabel: label,
        fallbackClassName: 'engine-badge-test',
        api: spyApi,
      }),
    )
    expect(html).toContain('class="engine-badge-test"')
    expect(html).toContain(label)
    expect(html).not.toContain('<button')
    expect(html).not.toContain('<dialog')
  }
  expect(getCalls).toBe(0)

  // Vela is now a supported live model-control engine (renders control root, not fallback badge).
  const velaHtml = renderToStaticMarkup(
    createElement(HerdrModelControl, {
      terminal: makeTerminal('t-vela', {
        engine: 'vela',
        argv: ['vela'],
        status: { state: 'idle', app: 'vela' },
      }),
      fallbackLabel: 'vela · via herdr-core',
      fallbackClassName: 'engine-badge-test',
      api: spyApi,
    }),
  )
  expect(velaHtml).toContain('data-herdr-model-control="vela"')
  expect(velaHtml).toContain('aria-label="Model"')

  // Supported engine with missing API or finished state also falls back cleanly without buttons.
  const noApiHtml = renderToStaticMarkup(
    createElement(HerdrModelControl, {
      terminal: makeTerminal('t-claude'),
      fallbackLabel: 'claude · via herdr-core',
      fallbackClassName: 'engine-badge-test',
      api: {},
    }),
  )
  expect(noApiHtml).toContain('claude · via herdr-core')
  expect(noApiHtml).not.toContain('<button')

  const finishedHtml = renderToStaticMarkup(
    createElement(HerdrModelControl, {
      terminal: makeTerminal('t-finished', { state: 'finished' }),
      fallbackLabel: 'claude · via herdr-core',
      fallbackClassName: 'engine-badge-test',
      api: spyApi,
    }),
  )
  expect(finishedHtml).toContain('claude · via herdr-core')
  expect(finishedHtml).not.toContain('<button')
  expect(getCalls).toBe(0)
})

test('Herdr model picker source files use only design/tokens.json CSS variables and obey ceilings', () => {
  const desktopRoot = resolve(import.meta.dir, '..')
  const knownTokens = new Set(Object.keys(tokensJson.tokens))
  const files = [
    'src/shared/herdr-model.ts',
    'src/renderer/herdr/use-herdr-model.ts',
    'src/renderer/herdr/herdr-model-picker-styles.ts',
    'src/renderer/herdr/herdr-model-list.tsx',
    'src/renderer/herdr/herdr-model-picker.tsx',
    'src/renderer/herdr/herdr-chat-view.tsx',
  ]
  for (const rel of files) {
    const src = readFileSync(resolve(desktopRoot, rel), 'utf8')
    const lineCount = src.endsWith('\n')
      ? src.split('\n').length - 1
      : src.split('\n').length
    expect(lineCount).toBeLessThanOrEqual(800)
    if (rel.endsWith('herdr-chat-view.tsx')) {
      expect(lineCount).toBeLessThanOrEqual(760)
    }
    for (const match of src.matchAll(/var\(\s*(--[\w-]+)/g)) {
      const tokenKey = match[1]!.slice(2)
      expect(knownTokens.has(tokenKey)).toBe(true)
    }
    expect(src).not.toMatch(/from\s+['"](?:bun:|node:|electron['"/])/)
  }
})

type ModelUiHarness = {
  getCalls: Array<{ terminal: string; refresh: boolean }>
  applyCalls: HerdrModelChangeInput[]
  setNextApplyResult(result: HerdrModelChangeResult | null): void
  setDeferNextApply(defer: boolean): void
  resolveDeferredApply(result: HerdrModelChangeResult, terminal?: string): void
  setDeferNextGet(defer: boolean): void
  resolveDeferredGet(state: HerdrModelState | null): void
  setStateFor(terminal: string, state: HerdrModelState | null): void
  emitNavigate(address: string): void
  bumpTerminalTurn(address: string): void
  patchTerminal(address: string, patch: Partial<HerdrTerminal>): void
}

declare global {
  interface Window {
    __herdrModelTest?: ModelUiHarness
  }
}

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

test('HerdrModelControl supports claude, agy search+keyboard, pi, codex terminal_only+live Plan, in-flight lock+1s spinner, refusals+Retry+Switch in Terminal, and fallbacks', async () => {
  const now = Date.UTC(2026, 11, 18, 2, 0, 0)
  const cap = (
    model: HerdrControlCapability,
    effort: HerdrControlCapability,
    mode: HerdrControlCapability,
  ) => ({ model, effort, mode })

  const claudeModes: HerdrModeChoice[] = [
    { id: 'default', label: 'Default' },
    { id: 'acceptEdits', label: 'Accept edits' },
    { id: 'plan', label: 'Plan' },
    { id: 'auto', label: 'Auto' },
  ]
  const codexModes: HerdrModeChoice[] = [
    { id: 'default', label: 'Default' },
    { id: 'plan', label: 'Plan' },
  ]

  const agyModels: HerdrModelChoice[] = [
    {
      id: 'gemini-4-neon',
      label: 'Gemini 4 Neon',
      efforts: ['minimal', 'low', 'medium', 'high'],
      defaultEffort: 'medium',
    },
    { id: 'gemini-4-pro', label: 'Gemini 4 Pro', efforts: ['low', 'high'] },
    { id: 'gemini-4-pro-fast', label: 'Gemini 4 Pro Fast', efforts: ['low'] },
    { id: 'gemini-4-ultra', label: 'Gemini 4 Ultra', efforts: ['high'] },
    { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
    { id: 'claude-opus-4-6', label: 'Claude Opus 4.6' },
    { id: 'gpt-5-4', label: 'GPT-5.4' },
    { id: 'o4-mini', label: 'o4-mini' },
  ]

  const initialModelStates: Record<string, HerdrModelState | null> = {
    't-claude': {
      terminal: 't-claude',
      via: 'claude' as HerdrModelVia,
      binding: 'bind-claude-1',
      capabilities: cap('live', 'live', 'live'),
      models: [
        {
          id: 'claude-sonnet-4-6',
          label: 'Sonnet 4.6',
          efforts: ['low', 'medium', 'high', 'max'],
          defaultEffort: 'medium',
        },
        {
          id: 'claude-opus-4-6',
          label: 'Opus 4.6',
          efforts: ['low', 'medium', 'high', 'max'],
          defaultEffort: 'high',
        },
        {
          id: 'claude-haiku-4-5',
          label: 'Haiku 4.5',
          efforts: ['low', 'medium'],
          defaultEffort: 'low',
        },
      ],
      efforts: ['low', 'medium', 'high', 'max'],
      defaultEffort: 'medium',
      modes: claudeModes,
      current: {
        model: 'claude-sonnet-4-6',
        effort: 'medium',
        mode: 'default',
      },
      persistsDefault: true,
    },
    't-agy': {
      terminal: 't-agy',
      via: 'agy',
      binding: 'bind-agy-1',
      capabilities: cap('live', 'live', 'unsupported'),
      models: agyModels,
      efforts: ['minimal', 'low', 'medium', 'high'],
      defaultEffort: 'medium',
      modes: [],
      current: { model: 'gemini-4-neon', effort: 'medium', mode: null },
      persistsDefault: true,
    },
    't-pi': {
      terminal: 't-pi',
      via: 'pi',
      binding: 'bind-pi-1',
      capabilities: cap('live', 'live', 'unsupported'),
      models: [
        { id: 'anthropic/claude-sonnet-4-6', label: 'Sonnet 4.6' },
        { id: 'openai/gpt-5.4', label: 'GPT-5.4' },
        { id: 'google/gemini-3-pro', label: 'Gemini 3 Pro' },
      ],
      efforts: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'medium',
      modes: [],
      current: {
        model: 'anthropic/claude-sonnet-4-6',
        effort: 'off',
        mode: null,
      },
      persistsDefault: false,
    },
    't-codex': {
      terminal: 't-codex',
      via: 'codex',
      binding: 'bind-codex-1',
      capabilities: cap('terminal_only', 'terminal_only', 'live'),
      models: [],
      efforts: ['low', 'medium', 'high', 'xhigh'],
      modes: codexModes,
      current: { model: 'gpt-5.4', effort: 'high', mode: 'default' },
      terminalHint: 'Run /model inside the Codex terminal to switch models.',
    },
    't-vela': {
      terminal: 't-vela',
      via: 'vela',
      binding: 'bind-vela-1',
      capabilities: cap('live', 'live', 'unsupported'),
      models: [
        {
          id: 'anthropic/claude-sonnet-4-5',
          label: 'Claude Sonnet 4.5 · anthropic',
          efforts: ['off', 'minimal', 'low', 'medium', 'high'],
        },
        {
          id: 'openai/gpt-5.4',
          label: 'GPT-5.4 · openai',
          efforts: ['off', 'low', 'medium', 'high', 'xhigh'],
        },
      ],
      efforts: ['off', 'minimal', 'low', 'medium', 'high'],
      modes: [],
      current: {
        model: 'anthropic/claude-sonnet-4-5',
        effort: 'medium',
        mode: null,
      },
      persistsDefault: false,
    },
    't-empty': {
      terminal: 't-empty',
      via: 'agy',
      binding: 'bind-empty-1',
      capabilities: cap('live', 'live', 'unsupported'),
      models: agyModels.slice(0, 3),
      efforts: ['minimal', 'low', 'medium', 'high'],
      defaultEffort: 'medium',
      modes: [],
      current: { model: 'gemini-4-neon', effort: 'medium', mode: null },
      persistsDefault: true,
    },
    't-boot': {
      terminal: 't-boot',
      via: 'claude',
      binding: 'bind-boot-0',
      capabilities: cap('live', 'live', 'live'),
      models: [
        {
          id: 'claude-sonnet-4-6',
          label: 'Claude Sonnet 4.6',
          efforts: ['low', 'medium', 'high', 'max'],
        },
        {
          id: 'claude-opus-4-6',
          label: 'Claude Opus 4.6',
          efforts: ['low', 'medium', 'high', 'max'],
        },
      ],
      efforts: ['low', 'medium', 'high', 'max'],
      modes: claudeModes,
      current: { model: null, effort: null, mode: 'default' },
      persistsDefault: true,
    },
    't-null': null,
  }

  const terminals: HerdrTerminal[] = [
    makeTerminal('t-claude', {
      title: 'Claude Agent',
      engine: 'claude',
      argv: ['claude'],
      status: { state: 'idle', app: 'claude' },
      created_ms: now - 50_000,
    }),
    makeTerminal('t-agy', {
      title: 'Agy Agent',
      engine: 'agy',
      argv: ['agy'],
      status: { state: 'idle', app: 'agy' },
      created_ms: now - 40_000,
    }),
    makeTerminal('t-pi', {
      title: 'Pi Agent',
      engine: 'pi',
      argv: ['pi'],
      status: { state: 'idle', app: 'pi' },
      created_ms: now - 30_000,
    }),
    makeTerminal('t-codex', {
      title: 'Codex Agent',
      engine: 'codex',
      argv: ['codex'],
      status: { state: 'idle', app: 'codex' },
      created_ms: now - 20_000,
    }),
    makeTerminal('t-vela', {
      title: 'Vela Agent',
      engine: 'vela',
      argv: ['vela'],
      status: { state: 'idle', app: 'vela' },
      created_ms: now - 15_000,
    }),
    makeTerminal('t-kimi', {
      title: 'Kimi Agent',
      engine: 'kimi',
      argv: ['kimi'],
      status: { state: 'idle', app: 'kimi' },
      created_ms: now - 14_000,
    }),
    makeTerminal('t-empty', {
      title: 'Fresh Agy',
      engine: 'agy',
      argv: ['agy'],
      status: { state: 'idle', app: 'agy' },
      created_ms: now - 12_000,
    }),
    makeTerminal('t-boot', {
      title: 'Booting Claude',
      engine: 'claude',
      argv: ['claude'],
      turn: 0,
      status: null,
      foreground: null,
      created_ms: now - 11_000,
    }),
    makeTerminal('t-null', {
      title: 'Unbound Claude',
      engine: 'claude',
      argv: ['claude'],
      status: { state: 'idle', app: 'claude' },
      created_ms: now - 10_000,
    }),
  ]

  const herdrSnapshot: HerdrSnapshot = {
    connection: 'connected',
    socketPath: '/tmp/herdr-model-test.sock',
    version: '0.1.23',
    coreName: 'default',
    features: ['automatic_input'],
    herdrAppAvailable: false,
    machines: [],
    templates: [],
    docs: {
      '': {
        machine: null,
        version: 1,
        spaces: [
          {
            id: 'sp-test',
            name: 'model-suite',
            folder: '/fixture/vela',
            tabs: [
              {
                id: 'tab-1',
                name: 'main',
                terminals: terminals.map((t) => t.address),
              },
            ],
          },
        ],
      },
    },
    terminals,
  }

  const script = await page.addInitScript(
    ({
      settings,
      snapshot,
      states,
    }: {
      settings: SettingsState
      snapshot: HerdrSnapshot
      states: Record<string, HerdrModelState | null>
    }) => {
      const liveSnapshot = structuredClone(snapshot)
      const snapshotListeners = new Set<(snap: HerdrSnapshot) => void>()
      const navigateListeners = new Set<(address: string) => void>()
      const modelStates = new Map<string, HerdrModelState | null>(
        Object.entries(structuredClone(states)),
      )
      const getCalls: Array<{ terminal: string; refresh: boolean }> = []
      const applyCalls: HerdrModelChangeInput[] = []
      let nextApplyResult: HerdrModelChangeResult | null = null
      let deferNextApply = false
      const deferredApplies = new Map<
        string,
        (res: HerdrModelChangeResult) => void
      >()
      let deferNextGet = false
      let deferredGetResolve: ((state: HerdrModelState | null) => void) | null =
        null

      window.__herdrModelTest = {
        getCalls,
        applyCalls,
        setNextApplyResult(result) {
          nextApplyResult = result ? structuredClone(result) : null
        },
        setDeferNextApply(defer) {
          deferNextApply = defer
        },
        resolveDeferredApply(result, terminal) {
          const key =
            terminal ?? deferredApplies.keys().next().value ?? undefined
          if (!key) return
          const resolve = deferredApplies.get(key)
          deferredApplies.delete(key)
          resolve?.(structuredClone(result))
        },
        setDeferNextGet(defer) {
          deferNextGet = defer
        },
        resolveDeferredGet(state) {
          const resolve = deferredGetResolve
          deferredGetResolve = null
          resolve?.(state ? structuredClone(state) : null)
        },
        setStateFor(terminal, state) {
          modelStates.set(terminal, state ? structuredClone(state) : null)
        },
        emitNavigate(address) {
          for (const listener of navigateListeners) listener(address)
        },
        bumpTerminalTurn(address) {
          const found = liveSnapshot.terminals.find(
            (t) => t.address === address,
          )
          if (!found) return
          found.turn += 1
          const copy = structuredClone(liveSnapshot)
          for (const listener of snapshotListeners) listener(copy)
        },
        patchTerminal(address, patch) {
          const found = liveSnapshot.terminals.find(
            (t) => t.address === address,
          )
          if (!found) return
          Object.assign(found, structuredClone(patch))
          const copy = structuredClone(liveSnapshot)
          for (const listener of snapshotListeners) listener(copy)
        },
      }

      const makeTranscript = (addr: string): HerdrTranscriptState<unknown> => {
        const term = snapshot.terminals.find((t) => t.address === addr)
        const engine = term?.engine ?? 'claude'
        if (engine === 'vela') {
          return {
            terminal: addr,
            binding: {
              kind: 'vela-rpc',
              engine: 'vela',
              sessionId: `sess-${addr}`,
              source: 'label',
            },
            messages: [
              {
                id: `m-${addr}`,
                sessionId: `sess-${addr}`,
                role: 'assistant',
                text: 'Ready.',
                createdAt: '2026-12-18T02:00:00.000Z',
              },
            ],
            hasEarlier: false,
            totalLines: 1,
          }
        }
        if (engine === 'kimi') {
          return {
            terminal: addr,
            binding: {
              kind: 'pending',
              engine: 'kimi',
              reason: 'awaiting_transcript',
            },
            messages: [],
            hasEarlier: false,
            totalLines: 0,
          }
        }
        return {
          terminal: addr,
          binding: {
            kind: 'file',
            engine: engine as 'claude' | 'agy' | 'pi' | 'codex',
            sessionId: `sess-${addr}`,
            source: 'pid',
          },
          messages:
            addr === 't-empty' || addr === 't-boot'
              ? []
              : [
                  {
                    id: `m-${addr}`,
                    sessionId: `sess-${addr}`,
                    role: 'assistant',
                    text: `Hello from ${engine}.`,
                    createdAt: '2026-12-18T02:00:00.000Z',
                  },
                ],
          model: modelStates.get(addr)?.current.model ?? undefined,
          hasEarlier: false,
          totalLines: addr === 't-empty' || addr === 't-boot' ? 0 : 1,
        }
      }

      const herdrBridge = {
        getSnapshot: async () => structuredClone(liveSnapshot),
        onSnapshot: (listener: (snap: HerdrSnapshot) => void) => {
          snapshotListeners.add(listener)
          return () => snapshotListeners.delete(listener)
        },
        reconnect: async () => {},
        run: async () => snapshot.terminals[0]!,
        get: async (addr: string) =>
          snapshot.terminals.find((t) => t.address === addr)!,
        kill: async (addr: string) =>
          snapshot.terminals.find((t) => t.address === addr)!,
        rm: async () => {},
        label: async (addr: string) =>
          snapshot.terminals.find((t) => t.address === addr)!,
        markSeen: async () => {},
        markUnread: async () => {},
        setPinned: async (addr: string) =>
          snapshot.terminals.find((t) => t.address === addr)!,
        send: async () => ({ turn: 2, started: true, status: 'working' }),
        keys: async () => ({ turn: 2, status: 'idle' }),
        interrupt: async () => ({ outcome: 'sent', key: 'ctrl+c' }),
        put: async (_t: string, name: string) => ({
          path: `/tmp/${name}`,
          bytes: 8,
        }),
        readAttachmentImage: async () => undefined,
        readScreen: async () => ({
          text: '',
          complete: true,
          how: 'screen',
          why: null,
        }),
        openInHerdr: async () => {},
        renameSpace: async () => {},
        machineConnect: async () => {
          throw new Error('no remote')
        },
        machineAdd: async () => {
          throw new Error('no remote')
        },
        machineRename: async () => {
          throw new Error('no remote')
        },
        machineRm: async () => {},
        attach: async (opts: { terminal: string }) => ({
          terminal: snapshot.terminals.find(
            (t) => t.address === opts.terminal,
          )!,
          automaticInput: true,
          resizeNotifications: true,
          write: () => {},
          resize: () => {},
          focus: () => {},
          ack: () => {},
          close: async () => {},
        }),
        getTranscript: async (addr: string) => makeTranscript(addr),
        unwatchTranscript: async () => {},
        loadEarlierTranscript: async (addr: string) => makeTranscript(addr),
        listTranscriptCandidates: async () => [],
        bindTranscript: async (addr: string) => makeTranscript(addr),
        onTranscriptUpdate: () => () => {},
        onLivePreview: () => () => {},
        getApproval: async () => null,
        resolveApproval: async () => ({
          ok: true as const,
          via: 'keys' as const,
        }),
        setActiveTerminal: async () => {},
        onNavigateTerminal: (listener: (address: string) => void) => {
          navigateListeners.add(listener)
          return () => navigateListeners.delete(listener)
        },
        getSettings: async () => ({
          suppressWhenHerdrFrontmost: true,
          bypassPermissionsByDefault: true,
          notifyOnTurnComplete: true,
          mutedTerminals: [],
          mutedSpaces: [],
        }),
        saveSettings: async (patch: {
          suppressWhenHerdrFrontmost?: boolean
          bypassPermissionsByDefault?: boolean
          notifyOnTurnComplete?: boolean
          mutedTerminals?: string[]
          mutedSpaces?: string[]
        }) => ({
          suppressWhenHerdrFrontmost: patch.suppressWhenHerdrFrontmost ?? true,
          bypassPermissionsByDefault: patch.bypassPermissionsByDefault ?? true,
          notifyOnTurnComplete: patch.notifyOnTurnComplete ?? true,
          mutedTerminals: patch.mutedTerminals ?? [],
          mutedSpaces: patch.mutedSpaces ?? [],
        }),
        askSideChat: async () => ({
          ok: true as const,
          answer: 'ok',
          via: 'fork' as const,
          thread: null,
        }),
        cancelSideChat: async () => {},
        closeSideChat: async () => {},
        getModelControl: async (
          terminal: string,
          refresh = false,
        ): Promise<HerdrModelState | null> => {
          getCalls.push({ terminal, refresh })
          if (deferNextGet) {
            deferNextGet = false
            return new Promise<HerdrModelState | null>((resolve) => {
              deferredGetResolve = resolve
            })
          }
          const found = modelStates.get(terminal) ?? null
          return found ? structuredClone(found) : null
        },
        applyModelChange: async (
          input: HerdrModelChangeInput,
        ): Promise<HerdrModelChangeResult> => {
          applyCalls.push(structuredClone(input))
          if (deferNextApply) {
            deferNextApply = false
            return new Promise<HerdrModelChangeResult>((resolve) => {
              deferredApplies.set(input.terminal, resolve)
            })
          }
          if (nextApplyResult) {
            const scripted = nextApplyResult
            nextApplyResult = null
            if (scripted.ok) {
              modelStates.set(input.terminal, structuredClone(scripted.state))
            } else if (scripted.state) {
              modelStates.set(input.terminal, structuredClone(scripted.state))
            }
            return scripted
          }
          const current = modelStates.get(input.terminal)
          if (!current) {
            return {
              ok: false,
              code: 'failed',
              message: 'No model state available.',
            }
          }
          const next = structuredClone(current)
          if (input.change.kind === 'model') {
            next.current.model = input.change.model
          } else if (input.change.kind === 'effort') {
            next.current.effort = input.change.effort
          } else {
            next.current.mode = input.change.mode
          }
          modelStates.set(input.terminal, next)
          return { ok: true, applied: true, state: structuredClone(next) }
        },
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
        settings: async () => ({ ...settings, homeDir: '/fixture/home' }),
        savePreferences: async (patch) => ({ ...settings, ...patch }),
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
        onEvent: () => () => {},
        onNavigateSession: () => () => {},
        onOpenSettings: () => () => {},
        herdr: herdrBridge as unknown as DesktopBridge['herdr'],
      }

      window.vela = { ...window.vela, ...bridge } as DesktopBridge
      localStorage.removeItem('vela:herdr-sidebar-collapsed')
      localStorage.removeItem('vela:rail-width')
      localStorage.removeItem('vela:theme')
    },
    {
      settings: initialSettings,
      snapshot: herdrSnapshot,
      states: initialModelStates,
    },
  )

  const pageErrors: string[] = []
  const onPageError = (err: Error) => pageErrors.push(err.stack ?? err.message)
  page.on('pageerror', onPageError)

  try {
    await page.setViewportSize({ width: 1280, height: 800 })
    await openRenderer()

    const sidebar = page.getByLabel('Sidebar')
    const agents = sidebar.getByRole('region', { name: 'Agents' })
    await agents.waitFor({ timeout: 10_000 })

    // 1. Claude: live model + effort quick pill (5-bar meter) + 4 live modes + Persists as default.
    await agents.getByRole('button', { name: /Claude Agent/ }).click()
    const modelBtn = page.getByRole('button', { name: 'Model', exact: true })
    const effortBtn = page.getByRole('button', {
      name: 'Reasoning effort',
      exact: true,
    })
    const modeBtn = page.getByRole('combobox', { name: 'Mode', exact: true })
    await modelBtn.waitFor()
    await page.waitForFunction(
      () =>
        document
          .querySelector('button[aria-label="Model"]')
          ?.textContent?.trim() === 'Sonnet 4.6',
    )
    expect(await effortBtn.textContent()).toContain('Medium')
    expect(await effortBtn.locator('i').count()).toBe(5)
    expect(await modeBtn.textContent()).toContain('Default')

    // Open Model popover: <= 6 models -> no search box, shows effort tag, ThinkingSlider, MacSegmented, Persists as default.
    await modelBtn.click()
    const modelDialog = page.getByRole('dialog', { name: 'Model', exact: true })
    await modelDialog.waitFor()
    expect(await modelDialog.getByRole('searchbox').count()).toBe(0)
    await modelDialog
      .getByText('Persists as default', { exact: true })
      .waitFor()
    await modelDialog.getByText('4 efforts').first().waitFor()
    expect(await modelDialog.getByRole('radio').count()).toBe(4)

    // Switch model to Opus 4.6
    await modelDialog.getByRole('button', { name: /Opus 4\.6/ }).click()
    await modelDialog.waitFor({ state: 'hidden' })
    expect(await modelBtn.textContent()).toContain('Opus 4.6')

    // Switch effort via quick Effort popover
    await effortBtn.click()
    const effortDialog = page.getByRole('dialog', {
      name: 'Reasoning effort',
      exact: true,
    })
    await effortDialog.waitFor()
    await effortDialog.locator('[data-stop]', { hasText: 'High' }).click()
    await effortDialog.waitFor({ state: 'hidden' })
    expect(await effortBtn.textContent()).toContain('High')

    // Switch mode via compact Mode pill
    await modeBtn.click()
    await page.getByRole('option', { name: 'Auto', exact: true }).click()
    expect(await modeBtn.textContent()).toContain('Auto')

    // 2. Agy: >6 models -> Search box + Escape clears query first + ArrowDown + Enter selects model + Persists as default.
    await agents.getByRole('button', { name: /Agy Agent/ }).click()
    await page.waitForFunction(
      () =>
        document
          .querySelector('button[aria-label="Model"]')
          ?.textContent?.trim() === 'Gemini 4 Neon',
    )
    expect(await page.getByRole('combobox', { name: 'Mode' }).count()).toBe(0)
    await modelBtn.click()
    await modelDialog.waitFor()
    const search = modelDialog.getByRole('searchbox', {
      name: 'Filter models',
      exact: true,
    })
    await search.waitFor()
    await modelDialog
      .getByText('Persists as default', { exact: true })
      .waitFor()
    await search.fill('pro')
    await modelDialog.getByText('2 / 8', { exact: true }).waitFor()
    // First Escape clears filter and keeps popover open.
    await search.press('Escape')
    expect(await search.inputValue()).toBe('')
    expect(await modelDialog.isVisible()).toBe(true)
    // Filter to Ultra, ArrowDown + ArrowUp + ArrowDown + Enter applies model cleanly.
    await search.fill('pro')
    await search.press('ArrowDown')
    await search.press('ArrowDown')
    await search.press('ArrowUp')
    await search.press('Escape')
    expect(await search.inputValue()).toBe('')
    await search.fill('ultra')
    await search.press('ArrowDown')
    await search.press('Enter')
    await modelDialog.waitFor({ state: 'hidden' })
    expect(await modelBtn.textContent()).toContain('Gemini 4 Ultra')

    // 3. Pi: live model + effort (starting at Off) + NO Persists as default note.
    await agents.getByRole('button', { name: /Pi Agent/ }).click()
    await page.waitForFunction(
      () =>
        document
          .querySelector('button[aria-label="Model"]')
          ?.textContent?.trim() === 'Sonnet 4.6',
    )
    expect(await effortBtn.textContent()).toContain('Off')
    await modelBtn.click()
    await modelDialog.waitFor()
    expect(await modelDialog.getByText('Persists as default').count()).toBe(0)
    await modelDialog.getByRole('button', { name: /GPT-5\.4/ }).click()
    await modelDialog.waitFor({ state: 'hidden' })
    expect(await modelBtn.textContent()).toContain('GPT-5.4')

    // 4. Codex: terminal_only model & effort + live Default/Plan mode + Switch in Terminal opens drawer.
    await agents.getByRole('button', { name: /Codex Agent/ }).click()
    await page.waitForFunction(
      () =>
        document
          .querySelector('button[aria-label="Model"]')
          ?.textContent?.trim() === 'gpt-5.4',
    )
    expect(
      await page.getByRole('button', { name: 'Reasoning effort' }).count(),
    ).toBe(0)
    expect(await modeBtn.textContent()).toContain('Default')
    await modeBtn.click()
    await page.getByRole('option', { name: 'Plan', exact: true }).click()
    expect(await modeBtn.textContent()).toContain('Plan')

    await modelBtn.click()
    await modelDialog.waitFor()
    await modelDialog
      .getByText('Run /model inside the Codex terminal to switch models.', {
        exact: true,
      })
      .waitFor()
    expect(
      await modelDialog
        .getByRole('radio', { name: 'Plan', exact: true })
        .isChecked(),
    ).toBe(true)
    await modelDialog
      .getByRole('button', { name: 'Switch in Terminal', exact: true })
      .click()
    await modelDialog.waitFor({ state: 'hidden' })
    await page.locator('[data-herdr-terminal-stage="true"]').waitFor()
    await page
      .getByRole('radiogroup', { name: 'View mode' })
      .getByText('Chat', { exact: true })
      .click()
    await page.locator('[data-herdr-terminal-stage="true"]').waitFor({
      state: 'hidden',
    })

    // 5. In-flight lock + 1s delayed spinner + stale response discard on terminal switch.
    await agents.getByRole('button', { name: /Claude Agent/ }).click()
    await page.waitForFunction(
      () =>
        document
          .querySelector('button[aria-label="Model"]')
          ?.textContent?.trim() === 'Opus 4.6',
    )
    const applyCountBeforeLock = await page.evaluate(
      () => window.__herdrModelTest?.applyCalls.length ?? 0,
    )
    await page.evaluate(() => window.__herdrModelTest?.setDeferNextApply(true))
    await modelBtn.click()
    await modelDialog.waitFor()
    await modelDialog.getByRole('button', { name: /Haiku 4\.5/ }).click()
    // Locked immediately; optimistic label shown; NO spinner before 1000ms.
    expect(await modelBtn.isDisabled()).toBe(true)
    expect(await modelBtn.textContent()).toContain('Haiku 4.5')
    expect(await page.locator('[data-herdr-model-spinner]').count()).toBe(0)
    // Clicking another option while locked must not fire a 2nd applyModelChange call.
    await modelDialog
      .getByRole('button', { name: /Sonnet 4\.6/ })
      .click({ force: true })
    expect(
      await page.evaluate(
        () => window.__herdrModelTest?.applyCalls.length ?? 0,
      ),
    ).toBe(applyCountBeforeLock + 1)
    // After 1000ms, delayed spinner appears.
    await page.locator('[data-herdr-model-spinner]').waitFor({ timeout: 2_500 })

    // Switch to Pi while Claude change is in flight, then resolve Claude's stale change.
    await agents.getByRole('button', { name: /Pi Agent/ }).click()
    await modelDialog.waitFor({ state: 'hidden' })
    await page.waitForFunction(
      () =>
        document
          .querySelector('button[aria-label="Model"]')
          ?.textContent?.trim() === 'GPT-5.4',
    )
    await page.evaluate(() => {
      window.__herdrModelTest?.resolveDeferredApply({
        ok: false,
        code: 'failed',
        message: 'Stale terminal error should be discarded',
      })
    })
    await page.waitForTimeout(50)
    expect(await page.locator('[data-herdr-model-error]').count()).toBe(0)
    expect(await modelBtn.textContent()).toContain('GPT-5.4')
    expect(await modelBtn.isDisabled()).toBe(false)

    // 6. Refusal banners (busy, stale+Retry refresh, draft_present inline + Switch in Terminal).
    await agents.getByRole('button', { name: /Claude Agent/ }).click()
    await page.waitForFunction(
      () =>
        document
          .querySelector('button[aria-label="Model"]')
          ?.textContent?.trim() === 'Opus 4.6',
    )
    for (const [code, msg] of [
      ['busy', 'Agent is busy running a tool.'],
      ['blocked', 'Resolve the active permission prompt first.'],
      ['timeout', 'Timed out waiting for terminal confirmation.'],
      ['failed', 'Failed to send model command.'],
    ] as ReadonlyArray<[HerdrModelChangeErrorCode, string]>) {
      await page.evaluate(
        ({ c, m }) => {
          window.__herdrModelTest?.setNextApplyResult({
            ok: false,
            code: c,
            message: m,
          })
        },
        { c: code, m: msg },
      )
      const popoverOpen = await page.evaluate(() =>
        Boolean(
          document.querySelector('dialog[aria-label="Model"]:popover-open'),
        ),
      )
      if (!popoverOpen) {
        await modelDialog.waitFor({ state: 'hidden' })
        await modelBtn.click()
        await modelDialog.waitFor()
      }
      await modelDialog.getByRole('button', { name: /Haiku 4\.5/ }).click()
      const alert = modelDialog.locator(`[data-herdr-model-error="${code}"]`)
      await alert.waitFor()
      expect(await alert.textContent()).toContain(msg)
      // Optimistic label reverted back to real current model.
      expect(await modelBtn.textContent()).toContain('Opus 4.6')
    }
    // Clicking Retry now succeeds and closes popover.
    await modelDialog
      .getByRole('button', { name: 'Retry', exact: true })
      .click()
    await modelDialog.waitFor({ state: 'hidden' })
    expect(await modelBtn.textContent()).toContain('Haiku 4.5')

    // Stale binding refusal: Retry refreshes binding via getModelControl(addr, true) before re-applying.
    await page.evaluate(() => {
      window.__herdrModelTest?.setNextApplyResult({
        ok: false,
        code: 'stale',
        message: 'Session binding went stale.',
      })
    })
    await modelBtn.click()
    await modelDialog.waitFor()
    await modelDialog.getByRole('button', { name: /Sonnet 4\.6/ }).click()
    await modelDialog.locator('[data-herdr-model-error="stale"]').waitFor()
    // Update backend binding to bind-claude-2 so forced refresh picks it up.
    await page.evaluate(() => {
      window.__herdrModelTest?.setStateFor('t-claude', {
        terminal: 't-claude',
        via: 'claude',
        binding: 'bind-claude-2',
        capabilities: { model: 'live', effort: 'live', mode: 'live' },
        models: [
          {
            id: 'claude-sonnet-4-6',
            label: 'Sonnet 4.6',
            efforts: ['low', 'medium', 'high', 'max'],
          },
          { id: 'claude-haiku-4-5', label: 'Haiku 4.5' },
        ],
        efforts: ['low', 'medium', 'high', 'max'],
        modes: [
          { id: 'default', label: 'Default' },
          { id: 'auto', label: 'Auto' },
        ],
        current: {
          model: 'claude-haiku-4-5',
          effort: 'high',
          mode: 'auto',
        },
        persistsDefault: true,
      })
    })
    await modelDialog
      .getByRole('button', { name: 'Retry', exact: true })
      .click()
    await modelDialog.waitFor({ state: 'hidden' })
    expect(await modelBtn.textContent()).toContain('Sonnet 4.6')
    const lastApply = await page.evaluate(() =>
      window.__herdrModelTest?.applyCalls.at(-1),
    )
    expect(lastApply).toEqual({
      terminal: 't-claude',
      binding: 'bind-claude-2',
      change: { kind: 'model', model: 'claude-sonnet-4-6' },
    })

    // Mode refusal (draft_present) surfaces full-width error banner outside the Composer toolbar without wrapping Send or truncating text.
    await page.evaluate(() => {
      window.__herdrModelTest?.setNextApplyResult({
        ok: false,
        code: 'draft_present',
        message:
          'Could not verify an empty prompt box in Terminal; switch in Terminal instead.',
      })
    })
    await modeBtn.click()
    await page.getByRole('option', { name: 'Default', exact: true }).click()
    const inlineAlert = page.locator('[data-herdr-model-error="draft_present"]')
    await inlineAlert.waitFor()
    expect(await page.locator('[data-herdr-model-error]').count()).toBe(1)
    const bannerLayout = await page.evaluate(() => {
      const form = document.querySelector('form.vela-composer-anchor')
      const alert = document.querySelector('[data-herdr-model-error]')
      const msg = alert?.querySelector('span')
      const modelEl = document.querySelector('button[aria-label="Model"]')
      const sendEl = document.querySelector('button[aria-label="Send"]')
      if (!form || !alert || !msg || !modelEl || !sendEl) return null
      const f = form.getBoundingClientRect()
      const a = alert.getBoundingClientRect()
      const m = modelEl.getBoundingClientRect()
      const s = sendEl.getBoundingClientRect()
      return {
        insideForm: form.contains(alert),
        aboveForm: a.bottom <= f.top + 1,
        truncated: msg.scrollWidth > msg.clientWidth + 1,
        sendRowDelta: Math.abs(s.top - m.top),
      }
    })
    expect(bannerLayout).not.toBeNull()
    expect(bannerLayout!.insideForm).toBe(false)
    expect(bannerLayout!.aboveForm).toBe(true)
    expect(bannerLayout!.truncated).toBe(false)
    expect(bannerLayout!.sendRowDelta).toBeLessThan(12)
    await inlineAlert
      .getByRole('button', { name: 'Switch in Terminal', exact: true })
      .click()
    await page.locator('[data-herdr-terminal-stage="true"]').waitFor()
    await page
      .getByRole('radiogroup', { name: 'View mode' })
      .getByText('Chat', { exact: true })
      .click()
    await page
      .locator('[data-herdr-terminal-stage="true"]')
      .waitFor({ state: 'hidden' })
    expect(await page.locator('[data-herdr-model-error]').count()).toBe(0)

    // Confirmed label retention: if applyModelChange succeeds before backend current.model settles (null), label holds cleanly.
    await page.evaluate(() => {
      window.__herdrModelTest?.setNextApplyResult({
        ok: true,
        applied: true,
        state: {
          terminal: 't-claude',
          via: 'claude',
          binding: 'bind-claude-2',
          capabilities: { model: 'live', effort: 'live', mode: 'live' },
          models: [
            {
              id: 'claude-sonnet-4-6',
              label: 'Sonnet 4.6',
              efforts: ['low', 'medium', 'high', 'max'],
            },
            { id: 'claude-haiku-4-5', label: 'Haiku 4.5' },
          ],
          efforts: ['low', 'medium', 'high', 'max'],
          modes: [
            { id: 'default', label: 'Default' },
            { id: 'auto', label: 'Auto' },
          ],
          current: { model: null, effort: 'high', mode: 'auto' },
          persistsDefault: true,
        },
      })
    })
    await modelBtn.click()
    await modelDialog.waitFor()
    await modelDialog.getByRole('button', { name: /Haiku 4\.5/ }).click()
    await modelDialog.waitFor({ state: 'hidden' })
    expect(await modelBtn.textContent()).toContain('Haiku 4.5')

    // Narrow 800x600 layout sanity: toolbar and open Model / Effort popovers stay within viewport bounds in Light and Dark.
    await page.setViewportSize({ width: 800, height: 600 })
    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate((t) => {
        document.documentElement.dataset.theme = t
      }, theme)
      const overflow = await page.evaluate(() => {
        const form = document.querySelector('form.vela-composer-anchor')
        const ctrl = document.querySelector('[data-herdr-model-control]')
        if (!form || !ctrl) return 999
        return Math.max(
          0,
          Math.ceil(
            ctrl.getBoundingClientRect().right -
              form.getBoundingClientRect().right,
          ),
        )
      })
      expect(overflow).toBe(0)

      await modelBtn.click()
      await modelDialog.waitFor()
      const modelBounds = await modelDialog.evaluate((el) => {
        const r = el.getBoundingClientRect()
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }
      })
      expect(modelBounds.left).toBeGreaterThanOrEqual(0)
      expect(modelBounds.top).toBeGreaterThanOrEqual(0)
      expect(modelBounds.right).toBeLessThanOrEqual(800)
      expect(modelBounds.bottom).toBeLessThanOrEqual(600)
      await page.keyboard.press('Escape')
      await modelDialog.waitFor({ state: 'hidden' })

      await effortBtn.click()
      await effortDialog.waitFor()
      const effortBounds = await effortDialog.evaluate((el) => {
        const r = el.getBoundingClientRect()
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }
      })
      expect(effortBounds.left).toBeGreaterThanOrEqual(0)
      expect(effortBounds.top).toBeGreaterThanOrEqual(0)
      expect(effortBounds.right).toBeLessThanOrEqual(800)
      expect(effortBounds.bottom).toBeLessThanOrEqual(600)
      await page.keyboard.press('Escape')
      await effortDialog.waitFor({ state: 'hidden' })
    }
    await page.evaluate(() => {
      delete document.documentElement.dataset.theme
    })
    await page.setViewportSize({ width: 1280, height: 800 })

    // 6b. Regression #1: Stale terminal A's applyChange resolving must NOT clear terminal B's active 1s spinner timer.
    await agents.getByRole('button', { name: /Claude Agent/ }).click()
    await page.waitForFunction(
      () =>
        document
          .querySelector('button[aria-label="Model"]')
          ?.textContent?.trim() === 'Haiku 4.5',
    )
    await page.evaluate(() => window.__herdrModelTest?.setDeferNextApply(true))
    await modelBtn.click()
    await modelDialog.waitFor()
    await modelDialog.getByRole('button', { name: /Sonnet 4\.6/ }).click()
    // Navigate to Pi while Claude's change is pending, then start a deferred change on Pi.
    await page.evaluate(() => window.__herdrModelTest?.emitNavigate('t-pi'))
    await page.waitForFunction(
      () =>
        document
          .querySelector('button[aria-label="Model"]')
          ?.textContent?.trim() === 'GPT-5.4',
    )
    await page.evaluate(() => window.__herdrModelTest?.setDeferNextApply(true))
    await modelBtn.click()
    await modelDialog.waitFor()
    await modelDialog.getByRole('button', { name: /Gemini 3 Pro/ }).click()
    // Resolve Claude's stale deferred promise AFTER Pi's timers are armed.
    await page.evaluate(() => {
      window.__herdrModelTest?.resolveDeferredApply(
        { ok: false, code: 'failed', message: 'Late stale Claude error' },
        't-claude',
      )
    })
    // Pi's own 1s spinner timer must still fire cleanly!
    await page.locator('[data-herdr-model-spinner]').waitFor({ timeout: 2_500 })
    await page.evaluate(() => {
      window.__herdrModelTest?.resolveDeferredApply(
        {
          ok: true,
          applied: true,
          state: {
            terminal: 't-pi',
            via: 'pi',
            binding: 'bind-pi-1',
            capabilities: {
              model: 'live',
              effort: 'live',
              mode: 'unsupported',
            },
            models: [
              { id: 'anthropic/claude-sonnet-4-6', label: 'Sonnet 4.6' },
              { id: 'openai/gpt-5.4', label: 'GPT-5.4' },
              { id: 'google/gemini-3-pro', label: 'Gemini 3 Pro' },
            ],
            efforts: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'],
            modes: [],
            current: {
              model: 'google/gemini-3-pro',
              effort: 'off',
              mode: null,
            },
            persistsDefault: false,
          },
        },
        't-pi',
      )
    })
    await page.waitForFunction(
      () =>
        !document
          .querySelector('button[aria-label="Model"]')
          ?.hasAttribute('disabled'),
    )
    expect(await modelBtn.textContent()).toContain('Gemini 3 Pro')

    // 6c. Regression #2: Older mid-switch fetchControl resolving after applyChange must NOT overwrite newer state or binding.
    await page.evaluate(() => {
      window.__herdrModelTest?.setStateFor('t-claude', {
        terminal: 't-claude',
        via: 'claude',
        binding: 'bind-claude-2',
        capabilities: { model: 'live', effort: 'live', mode: 'live' },
        models: [
          {
            id: 'claude-sonnet-4-6',
            label: 'Sonnet 4.6',
            efforts: ['low', 'medium', 'high', 'max'],
          },
          { id: 'claude-haiku-4-5', label: 'Haiku 4.5', efforts: [] },
        ],
        efforts: ['low', 'medium', 'high', 'max'],
        modes: [
          { id: 'default', label: 'Default' },
          { id: 'auto', label: 'Auto' },
        ],
        current: {
          model: 'claude-haiku-4-5',
          effort: 'high',
          mode: 'auto',
        },
        persistsDefault: true,
      })
    })
    await agents.getByRole('button', { name: /Claude Agent/ }).click()
    await page.waitForFunction(
      () =>
        document
          .querySelector('button[aria-label="Model"]')
          ?.textContent?.trim() === 'Haiku 4.5',
    )
    await modelBtn.click()
    await modelDialog.waitFor()
    await page.evaluate(() => {
      window.__herdrModelTest?.setDeferNextGet(true)
      window.__herdrModelTest?.bumpTerminalTurn('t-claude')
    })
    await page.evaluate(() => {
      window.__herdrModelTest?.setNextApplyResult({
        ok: true,
        applied: true,
        state: {
          terminal: 't-claude',
          via: 'claude',
          binding: 'bind-claude-fresh',
          capabilities: { model: 'live', effort: 'live', mode: 'live' },
          models: [
            {
              id: 'claude-sonnet-4-6',
              label: 'Sonnet 4.6',
              efforts: ['low', 'medium', 'high', 'max'],
            },
            { id: 'claude-haiku-4-5', label: 'Haiku 4.5', efforts: [] },
          ],
          efforts: ['low', 'medium', 'high', 'max'],
          modes: [
            { id: 'default', label: 'Default' },
            { id: 'auto', label: 'Auto' },
          ],
          current: {
            model: 'claude-sonnet-4-6',
            effort: 'high',
            mode: 'auto',
          },
          persistsDefault: true,
        },
      })
    })
    await modelDialog.getByRole('button', { name: /Sonnet 4\.6/ }).click()
    await modelDialog.waitFor({ state: 'hidden' })
    expect(await modelBtn.textContent()).toContain('Sonnet 4.6')
    // Now resolve the older pre-switch fetchControl with stale Haiku + old binding.
    await page.evaluate(() => {
      window.__herdrModelTest?.resolveDeferredGet({
        terminal: 't-claude',
        via: 'claude',
        binding: 'bind-claude-stale',
        capabilities: { model: 'live', effort: 'live', mode: 'live' },
        models: [
          {
            id: 'claude-sonnet-4-6',
            label: 'Sonnet 4.6',
            efforts: ['low', 'medium', 'high', 'max'],
          },
          { id: 'claude-haiku-4-5', label: 'Haiku 4.5', efforts: [] },
        ],
        efforts: ['low', 'medium', 'high', 'max'],
        modes: [
          { id: 'default', label: 'Default' },
          { id: 'auto', label: 'Auto' },
        ],
        current: {
          model: 'claude-haiku-4-5',
          effort: 'high',
          mode: 'auto',
        },
        persistsDefault: true,
      })
    })
    await page.waitForTimeout(50)
    expect(await modelBtn.textContent()).toContain('Sonnet 4.6')

    // 6d. Regression #5: Explicit empty `choice.efforts: []` hides Effort pill immediately during optimistic switch.
    await page.evaluate(() => window.__herdrModelTest?.setDeferNextApply(true))
    await modelBtn.click()
    await modelDialog.waitFor()
    await modelDialog.getByRole('button', { name: /Haiku 4\.5/ }).click()
    expect(
      await page
        .getByRole('button', { name: 'Reasoning effort', exact: true })
        .count(),
    ).toBe(0)
    // Verify the apply used the fresh binding from #2, not the discarded stale fetch.
    expect(
      await page.evaluate(() => window.__herdrModelTest?.applyCalls.at(-1)),
    ).toEqual({
      terminal: 't-claude',
      binding: 'bind-claude-fresh',
      change: { kind: 'model', model: 'claude-haiku-4-5' },
    })
    await page.evaluate(() => {
      window.__herdrModelTest?.resolveDeferredApply(
        {
          ok: true,
          applied: true,
          state: {
            terminal: 't-claude',
            via: 'claude',
            binding: 'bind-claude-fresh',
            capabilities: { model: 'live', effort: 'live', mode: 'live' },
            models: [
              {
                id: 'claude-sonnet-4-6',
                label: 'Sonnet 4.6',
                efforts: ['low', 'medium', 'high', 'max'],
              },
              { id: 'claude-haiku-4-5', label: 'Haiku 4.5', efforts: [] },
            ],
            efforts: ['low', 'medium', 'high', 'max'],
            modes: [
              { id: 'default', label: 'Default' },
              { id: 'auto', label: 'Auto' },
            ],
            current: {
              model: 'claude-haiku-4-5',
              effort: null,
              mode: 'auto',
            },
            persistsDefault: true,
          },
        },
        't-claude',
      )
    })
    await page.waitForFunction(
      () =>
        !document
          .querySelector('button[aria-label="Model"]')
          ?.hasAttribute('disabled'),
    )
    expect(
      await page
        .getByRole('button', { name: 'Reasoning effort', exact: true })
        .count(),
    ).toBe(0)
    // Switching back to Sonnet 4.6 restores the Reasoning effort pill.
    await modelBtn.click()
    await modelDialog.waitFor()
    await modelDialog.getByRole('button', { name: /Sonnet 4\.6/ }).click()
    await modelDialog.waitFor({ state: 'hidden' })
    await effortBtn.waitFor()

    // 6e. Regression #4: Navigating away while Effort popover is open must reset effortOpen so Codex inline errors stay visible.
    await effortBtn.click()
    await effortDialog.waitFor()
    await page.evaluate(() => window.__herdrModelTest?.emitNavigate('t-codex'))
    await page.waitForFunction(
      () =>
        document
          .querySelector('button[aria-label="Model"]')
          ?.textContent?.trim() === 'gpt-5.4',
    )
    await page.evaluate(() => {
      window.__herdrModelTest?.setNextApplyResult({
        ok: false,
        code: 'draft_present',
        message: 'Codex draft blocks mode switch.',
      })
    })
    await modeBtn.click()
    await page.getByRole('option', { name: 'Default', exact: true }).click()
    await page.locator('[data-herdr-model-error="draft_present"]').waitFor()
    await page
      .getByRole('button', { name: 'Dismiss model error', exact: true })
      .click()

    // 6f. Regression #3: Enter on Tab-focused Clear filter clears search instead of switching model; Tab-focused option activates itself.
    await agents.getByRole('button', { name: /Agy Agent/ }).click()
    await page.waitForFunction(
      () =>
        document
          .querySelector('button[aria-label="Model"]')
          ?.textContent?.trim() === 'Gemini 4 Ultra',
    )
    const applyBeforeClear = await page.evaluate(
      () => window.__herdrModelTest?.applyCalls.length ?? 0,
    )
    await modelBtn.click()
    await modelDialog.waitFor()
    await search.fill('pro')
    await search.press('ArrowDown')
    const clearBtn = modelDialog.getByRole('button', {
      name: 'Clear filter',
      exact: true,
    })
    await clearBtn.focus()
    await page.keyboard.press('Enter')
    expect(await search.inputValue()).toBe('')
    expect(await modelDialog.isVisible()).toBe(true)
    expect(
      await page.evaluate(
        () => window.__herdrModelTest?.applyCalls.length ?? 0,
      ),
    ).toBe(applyBeforeClear)
    // Hover option 0, then focus option 1 (Gemini 4 Pro) and press Enter -> selects Gemini 4 Pro, NOT option 0.
    await modelDialog.locator('[data-model-index="0"]').hover()
    const optionOne = modelDialog.locator('[data-model-index="1"]')
    await optionOne.focus()
    expect(await optionOne.getAttribute('data-active')).toBe('true')
    await page.keyboard.press('Enter')
    await modelDialog.waitFor({ state: 'hidden' })
    expect(await modelBtn.textContent()).toContain('Gemini 4 Pro')

    // Empty-catalog copy: live model list with models: [] and empty query renders "No models available."
    await page.evaluate(() => {
      window.__herdrModelTest?.setStateFor('t-pi', {
        terminal: 't-pi',
        via: 'pi',
        binding: 'bind-pi-empty',
        capabilities: {
          model: 'live',
          effort: 'unsupported',
          mode: 'unsupported',
        },
        models: [],
        efforts: [],
        modes: [],
        current: { model: null, effort: null, mode: null },
      })
    })
    await agents.getByRole('button', { name: /Pi Agent/ }).click()
    await page.waitForFunction(
      () =>
        document
          .querySelector('button[aria-label="Model"]')
          ?.textContent?.trim() === 'pi',
    )
    await modelBtn.click()
    await modelDialog.waitFor()
    await modelDialog
      .getByText('No models available.', { exact: true })
      .waitFor()
    await page.keyboard.press('Escape')
    await modelDialog.waitFor({ state: 'hidden' })

    // 7. Empty-stage HerdrEmptyStage shares Composer toolbar with <AgentIcon> + live Model/Effort controls.
    await agents.getByRole('button', { name: /Fresh Agy/ }).click()
    await page.locator('[data-herdr-empty-stage="true"]').waitFor()
    await page.waitForFunction(
      () =>
        document
          .querySelector('button[aria-label="Model"]')
          ?.textContent?.trim() === 'Gemini 4 Neon',
    )
    expect(await modelBtn.locator('[data-agent-icon="agy"]').count()).toBe(1)
    await modelBtn.click()
    await modelDialog.waitFor()
    await modelDialog
      .getByRole('button', { name: /^Gemini 4 Pro(?! Fast)/ })
      .click()
    await modelDialog.waitFor({ state: 'hidden' })
    expect(await modelBtn.textContent()).toContain('Gemini 4 Pro')

    // 7b. Blank-launch boot-race regression (J1b): HerdrEmptyStage booting status null -> idle + foreground.pid syncs automatically,
    // and opening the popover refreshes manual terminal switches without flashing.
    await agents.getByRole('button', { name: /Booting Claude/ }).click()
    await page.locator('[data-herdr-empty-stage="true"]').waitFor()
    await page.waitForFunction(
      () =>
        document
          .querySelector('button[aria-label="Model"]')
          ?.textContent?.trim() === 'Claude',
    )
    expect(await effortBtn.textContent()).toContain('Effort')
    await page.evaluate(() => {
      window.__herdrModelTest?.setStateFor('t-boot', {
        terminal: 't-boot',
        via: 'claude',
        binding: 'bind-boot-ready',
        capabilities: { model: 'live', effort: 'live', mode: 'live' },
        models: [
          {
            id: 'claude-sonnet-4-6',
            label: 'Claude Sonnet 4.6',
            efforts: ['low', 'medium', 'high', 'max'],
          },
          {
            id: 'claude-opus-4-6',
            label: 'Claude Opus 4.6',
            efforts: ['low', 'medium', 'high', 'max'],
          },
        ],
        efforts: ['low', 'medium', 'high', 'max'],
        modes: [
          { id: 'default', label: 'Default' },
          { id: 'plan', label: 'Plan' },
        ],
        current: {
          model: 'claude-sonnet-4-6',
          effort: 'medium',
          mode: 'default',
        },
        persistsDefault: true,
      })
      window.__herdrModelTest?.patchTerminal('t-boot', {
        status: { state: 'idle', app: 'claude' },
        foreground: {
          pid: 20074,
          name: 'claude',
          argv: ['claude'],
          cwd: '/fixture/vela',
        },
      })
    })
    await page.waitForFunction(
      () =>
        document
          .querySelector('button[aria-label="Model"]')
          ?.textContent?.trim() === 'Claude Sonnet 4.6',
    )
    expect(await effortBtn.textContent()).toContain('Medium')

    // Manual terminal /model switch refreshes quietly when opening the Model popover.
    await page.evaluate(() => {
      window.__herdrModelTest?.setStateFor('t-boot', {
        terminal: 't-boot',
        via: 'claude',
        binding: 'bind-boot-manual',
        capabilities: { model: 'live', effort: 'live', mode: 'live' },
        models: [
          {
            id: 'claude-sonnet-4-6',
            label: 'Claude Sonnet 4.6',
            efforts: ['low', 'medium', 'high', 'max'],
          },
          {
            id: 'claude-opus-4-6',
            label: 'Claude Opus 4.6',
            efforts: ['low', 'medium', 'high', 'max'],
          },
        ],
        efforts: ['low', 'medium', 'high', 'max'],
        modes: [
          { id: 'default', label: 'Default' },
          { id: 'plan', label: 'Plan' },
        ],
        current: {
          model: 'claude-opus-4-6',
          effort: 'high',
          mode: 'plan',
        },
        persistsDefault: true,
      })
    })
    await modelBtn.click()
    await modelDialog.waitFor()
    await page.waitForFunction(
      () =>
        document
          .querySelector('button[aria-label="Model"]')
          ?.textContent?.trim() === 'Claude Opus 4.6',
    )
    expect(await effortBtn.textContent()).toContain('High')
    expect(await modeBtn.textContent()).toContain('Plan')
    await page.keyboard.press('Escape')
    await modelDialog.waitFor({ state: 'hidden' })

    // 8. Vela renders live Model + Effort pickers (no Mode, no persistsDefault) and switches cleanly;
    // unsupported engine (kimi) & getModelControl -> null render PR #1008 <AgentIcon> read-only fallback without extra IPC.
    await agents.getByRole('button', { name: /Vela Agent/ }).click()
    await page.locator('[data-herdr-model-control="vela"]').waitFor()
    expect(
      await page
        .locator('[data-herdr-model-control="vela"] [data-agent-icon="vela"]')
        .count(),
    ).toBe(1)
    const velaModelBtn = page.getByRole('button', {
      name: 'Model',
      exact: true,
    })
    const velaEffortBtn = page.getByRole('button', {
      name: 'Reasoning effort',
      exact: true,
    })
    await velaModelBtn.waitFor()
    await velaEffortBtn.waitFor()
    expect(await velaModelBtn.textContent()).toContain(
      'Claude Sonnet 4.5 · anthropic',
    )
    expect(await velaEffortBtn.textContent()).toContain('Medium')
    expect(
      await page.getByRole('button', { name: 'Mode', exact: true }).count(),
    ).toBe(0)
    expect(
      await page
        .getByRole('button', { name: 'Side question (/btw)', exact: true })
        .count(),
    ).toBe(1)

    await velaModelBtn.click()
    const velaModelDialog = page.locator('dialog[aria-label="Model"]')
    await velaModelDialog.waitFor({ state: 'visible' })
    expect(await velaModelDialog.textContent()).not.toContain(
      'Persists as default',
    )
    await velaModelDialog
      .getByRole('button', { name: /GPT-5\.4 · openai/ })
      .click()
    await velaModelDialog.waitFor({ state: 'hidden' })
    await page.waitForFunction(
      () =>
        document
          .querySelector('button[aria-label="Model"]')
          ?.textContent?.includes('GPT-5.4 · openai') === true,
    )

    await velaEffortBtn.click()
    const velaEffortDialog = page.locator(
      'dialog[aria-label="Reasoning effort"]',
    )
    await velaEffortDialog.waitFor({ state: 'visible' })
    await velaEffortDialog.locator('[data-stop]', { hasText: /^High$/ }).click()
    await velaEffortDialog.waitFor({ state: 'hidden' })
    await page.waitForFunction(
      () =>
        document
          .querySelector('button[aria-label="Reasoning effort"]')
          ?.textContent?.includes('High') === true,
    )

    await agents.getByRole('button', { name: /Kimi Agent/ }).click()
    await page
      .locator('form.vela-composer-anchor [title="kimi · via herdr-core"]')
      .waitFor()
    expect(
      await page
        .locator('form.vela-composer-anchor [data-agent-icon="shell"]')
        .count(),
    ).toBe(1)
    expect(
      await page.getByRole('button', { name: 'Model', exact: true }).count(),
    ).toBe(0)
    expect(await page.locator('[data-herdr-model-control]').count()).toBe(0)
    const kimiGetCalls = await page.evaluate(
      () =>
        window.__herdrModelTest?.getCalls.filter((c) => c.terminal === 't-kimi')
          .length ?? 0,
    )
    expect(kimiGetCalls).toBe(0)

    await agents.getByRole('button', { name: /Unbound Claude/ }).click()
    await page
      .locator('form.vela-composer-anchor [title="claude · via herdr-core"]')
      .waitFor()
    expect(
      await page
        .locator('form.vela-composer-anchor [data-agent-icon="claude"]')
        .count(),
    ).toBe(1)
    expect(
      await page.getByRole('button', { name: 'Model', exact: true }).count(),
    ).toBe(0)
    expect(await page.locator('[data-herdr-model-control]').count()).toBe(0)

    expect(pageErrors).toEqual([])
  } finally {
    page.off('pageerror', onPageError)
    await script.dispose()
  }
}, 90_000)
