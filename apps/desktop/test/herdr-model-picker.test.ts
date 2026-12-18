import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Page } from 'playwright'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import tokensJson from '../design/tokens.json'
import { HerdrModelControl } from '../src/renderer/herdr/herdr-model-picker.tsx'
import type {
  HerdrControlCapability,
  HerdrModeChoice,
  HerdrModelApi,
  HerdrModelChangeErrorCode,
  HerdrModelChangeInput,
  HerdrModelChangeResult,
  HerdrModelChoice,
  HerdrModelState,
  HerdrModelVia,
} from '../src/renderer/herdr/herdr-model-types.ts'
import {
  detectHerdrModelVia,
  filterHerdrModels,
} from '../src/renderer/herdr/use-herdr-model.ts'
import type { DesktopBridge, SettingsState } from '../src/shared/bridge.ts'
import type {
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'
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
  ).toBeNull()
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
    ['t-vela', 'vela', 'vela · via herdr-core'],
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

  // Supported engine with missing API also falls back cleanly without buttons.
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
})

test('Herdr model picker source files use only design/tokens.json CSS variables and obey ceilings', () => {
  const desktopRoot = resolve(import.meta.dir, '..')
  const knownTokens = new Set(Object.keys(tokensJson.tokens))
  const files = [
    'src/renderer/herdr/herdr-model-types.ts',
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
      expect(lineCount).toBeLessThanOrEqual(795)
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
  resolveDeferredApply(result: HerdrModelChangeResult): void
  setStateFor(terminal: string, state: HerdrModelState | null): void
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
      const modelStates = new Map<string, HerdrModelState | null>(
        Object.entries(structuredClone(states)),
      )
      const getCalls: Array<{ terminal: string; refresh: boolean }> = []
      const applyCalls: HerdrModelChangeInput[] = []
      let nextApplyResult: HerdrModelChangeResult | null = null
      let deferNextApply = false
      let deferredResolve: ((res: HerdrModelChangeResult) => void) | null = null

      window.__herdrModelTest = {
        getCalls,
        applyCalls,
        setNextApplyResult(result) {
          nextApplyResult = result ? structuredClone(result) : null
        },
        setDeferNextApply(defer) {
          deferNextApply = defer
        },
        resolveDeferredApply(result) {
          const resolve = deferredResolve
          deferredResolve = null
          resolve?.(structuredClone(result))
        },
        setStateFor(terminal, state) {
          modelStates.set(terminal, state ? structuredClone(state) : null)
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
        return {
          terminal: addr,
          binding: {
            kind: 'file',
            engine: engine as HerdrModelVia,
            sessionId: `sess-${addr}`,
            source: 'pid',
          },
          messages: [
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
          totalLines: 1,
        }
      }

      const herdrBridge = {
        getSnapshot: async () => structuredClone(snapshot),
        onSnapshot: () => () => {},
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
        readScreen: async () => ({
          text: '',
          complete: true,
          how: 'screen',
          why: null,
        }),
        diff: async () => ({
          files: [],
          truncated: false,
          stats: { files: 0, additions: 0, deletions: 0 },
        }),
        openInHerdr: async () => {},
        machineConnect: async () => {
          throw new Error('no remote')
        },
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
        getApproval: async () => null,
        resolveApproval: async () => ({
          ok: true as const,
          via: 'keys' as const,
        }),
        setActiveTerminal: async () => {},
        onNavigateTerminal: () => () => {},
        getSettings: async () => ({ suppressWhenHerdrFrontmost: true }),
        saveSettings: async (patch: {
          suppressWhenHerdrFrontmost?: boolean
        }) => ({
          suppressWhenHerdrFrontmost: patch.suppressWhenHerdrFrontmost ?? true,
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
              deferredResolve = resolve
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
        projects: async () => [],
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
    await page.getByRole('complementary', { name: 'Terminal drawer' }).waitFor()
    await page
      .getByRole('button', { name: 'Close drawer', exact: true })
      .click()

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
      if (!(await modelDialog.isVisible())) {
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

    // Mode refusal (draft_present) surfaces inline error strip with Retry + Switch in Terminal + Dismiss.
    await page.evaluate(() => {
      window.__herdrModelTest?.setNextApplyResult({
        ok: false,
        code: 'draft_present',
        message: 'Clear existing terminal input before switching modes.',
      })
    })
    await modeBtn.click()
    await page.getByRole('option', { name: 'Default', exact: true }).click()
    const inlineAlert = page.locator('[data-herdr-model-error="draft_present"]')
    await inlineAlert.waitFor()
    expect(await page.locator('[data-herdr-model-error]').count()).toBe(1)
    await inlineAlert
      .getByRole('button', { name: 'Switch in Terminal', exact: true })
      .click()
    await page.getByRole('complementary', { name: 'Terminal drawer' }).waitFor()
    await page
      .getByRole('button', { name: 'Close drawer', exact: true })
      .click()
    await inlineAlert
      .getByRole('button', { name: 'Dismiss model error', exact: true })
      .click()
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

    // Narrow 800x600 layout sanity: toolbar stays within composer bounds in Light and Dark themes.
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
    }
    await page.evaluate(() => {
      delete document.documentElement.dataset.theme
    })
    await page.setViewportSize({ width: 1280, height: 800 })

    // 7. Unsupported engine (vela) & getModelControl -> null render read-only fallback without extra IPC.
    await agents.getByRole('button', { name: /Vela Agent/ }).click()
    await page.getByText('vela · via herdr-core', { exact: true }).waitFor()
    expect(
      await page.getByRole('button', { name: 'Model', exact: true }).count(),
    ).toBe(0)
    expect(await page.locator('[data-herdr-model-control]').count()).toBe(0)
    const velaGetCalls = await page.evaluate(
      () =>
        window.__herdrModelTest?.getCalls.filter((c) => c.terminal === 't-vela')
          .length ?? 0,
    )
    expect(velaGetCalls).toBe(0)

    await agents.getByRole('button', { name: /Unbound Claude/ }).click()
    await page.getByText('claude · via herdr-core', { exact: true }).waitFor()
    expect(
      await page.getByRole('button', { name: 'Model', exact: true }).count(),
    ).toBe(0)
    expect(await page.locator('[data-herdr-model-control]').count()).toBe(0)

    expect(pageErrors).toEqual([])
  } finally {
    page.off('pageerror', onPageError)
    await script.dispose()
  }
}, 45_000)
