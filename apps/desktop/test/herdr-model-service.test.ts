import { describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HerdrClient } from '../src/main/herdr/client.ts'
import {
  dispatchHerdrRequest,
  HerdrAttachRegistry,
} from '../src/main/herdr/ipc-dispatch.ts'
import { SeenTracker } from '../src/main/herdr/labels.ts'
import type { HerdrModelCatalogOptions } from '../src/main/herdr/model-catalog.ts'
import type { TranscriptModelMeta } from '../src/main/herdr/model-match.ts'
import {
  type HerdrModelClient,
  HerdrModelControlService,
} from '../src/main/herdr/model-service.ts'
import { parseClaudeTranscript } from '../src/main/herdr/parsers/claude.ts'
import { parseCodexTranscript } from '../src/main/herdr/parsers/codex.ts'
import { parsePiTranscript } from '../src/main/herdr/parsers/pi.ts'
import type { IndexedLine } from '../src/main/herdr/parsers/types.ts'
import type {
  HerdrExecOptions,
  HerdrExecResult,
  HerdrSendOptions,
  HerdrSnapshot,
  HerdrTerminal,
} from '../src/shared/herdr.ts'

function jsonl(entries: unknown[]): IndexedLine[] {
  return entries.map((entry, idx) => ({
    lineNumber: idx + 1,
    text: typeof entry === 'string' ? entry : JSON.stringify(entry),
  }))
}

function makeTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  const slash = address.indexOf('/')
  const machine = slash > 0 ? address.slice(0, slash) : null
  return {
    address,
    machine,
    engine: 'claude',
    name: null,
    title: 'session',
    labels: {},
    argv: ['claude'],
    cwd: '/repo',
    state: 'live',
    created_ms: 1_700_000_000_000,
    finished_ms: null,
    pid: 1000,
    parent: null,
    cols: 120,
    rows: 40,
    keep: false,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 1,
    reported: true,
    status: { state: 'idle', app: 'claude' },
    status_ms: 1_700_000_001_000,
    records: {},
    foreground: { pid: 2000, name: 'claude', argv: ['claude'], cwd: '/repo' },
    first_message: null,
    template: null,
    identity: `id:${address}`,
    ...overrides,
  }
}

function execOk(stdout: string): HerdrExecResult {
  return {
    stdout,
    stderr: '',
    stdoutBytes: Buffer.from(stdout, 'utf8'),
    stderrBytes: Buffer.alloc(0),
    stdoutBase64: Buffer.from(stdout, 'utf8').toString('base64'),
    stderrBase64: '',
    code: 0,
    signal: null,
    truncated: false,
    timed_out: false,
    ms: 10,
  }
}

const CLAUDE_CATALOG_STDOUT = JSON.stringify({
  type: 'control_response',
  response: {
    subtype: 'success',
    request_id: 'vela-models',
    response: {
      models: [
        {
          value: 'default',
          resolvedModel: 'flashway/claude-opus-5-5',
          displayName: 'Default (recommended)',
          supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        },
        {
          value: 'flashway/claude-opus-5-5[1m]',
          resolvedModel: 'flashway/claude-opus-5-5',
          displayName: 'Claude Opus 5.5 · Flashway',
          supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        },
        {
          value: 'flashway/claude-sonnet-5-5[1m]',
          resolvedModel: 'flashway/claude-sonnet-5-5',
          displayName: 'Claude Sonnet 5.5 · Flashway',
          supportedEffortLevels: ['low', 'medium', 'high'],
        },
      ],
    },
  },
})

const AGY_CATALOG_STDOUT = [
  'gemini-4-neon-low\tGemini 4 Neon (Low)',
  'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
  'gemini-4-neon-high\tGemini 4 Neon (High)',
  'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
  'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
  'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)',
  'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
  'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
].join('\n')

const PI_CATALOG_STDOUT = [
  'provider  model                     context  max-out  thinking  images',
  'magpie    codex/gpt-6.3-astra       272K     128K     yes       yes',
  'magpie    flashway/claude-opus-5-5  1M       128K     yes       yes',
  'openai    gpt-4o-mini               128K     16K      no        yes',
].join('\n')

const VELA_CATALOG_STDOUT = [
  'provider   model              context  thinking',
  'anthropic  claude-sonnet-4-5  200K     yes',
  'openai     gpt-5.4            272K     yes',
  'openai     gpt-4o-mini        128K     no',
].join('\n')

function createMockHarness(opts: {
  terminals: HerdrTerminal[]
  screens: () => string
  meta?: (fresh?: boolean) => TranscriptModelMeta | null
  catalogOptions?: Omit<HerdrModelCatalogOptions, 'client'>
  onSend?: (terminal: string, text: string, sendOpts?: HerdrSendOptions) => void
  onKeys?: (terminal: string, keys: string[]) => void
  onExec?: (
    execOpts: HerdrExecOptions,
  ) => HerdrExecResult | Promise<HerdrExecResult>
}) {
  const terminals = new Map(opts.terminals.map((t) => [t.address, t]))
  const sends: Array<{
    terminal: string
    text: string
    opts?: HerdrSendOptions
  }> = []
  const keyCalls: Array<{ terminal: string; keys: string[] }> = []
  const execCalls: HerdrExecOptions[] = []
  let nowMs = 10_000

  const client: HerdrModelClient = {
    getSnapshot: (): HerdrSnapshot => ({
      connection: 'connected',
      socketPath: '/tmp/herdr.sock',
      version: '0.1.23',
      coreName: 'local',
      features: [],
      terminals: [...terminals.values()],
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
    }),
    get: async (address) => {
      const found = terminals.get(address)
      if (!found) throw new Error(`Terminal not found: ${address}`)
      return found
    },
    readScreen: async () => ({
      text: opts.screens(),
      complete: true,
      how: 'screen',
      why: null,
    }),
    send: async (terminal, text, sendOpts) => {
      sends.push({ terminal, text, opts: sendOpts })
      opts.onSend?.(terminal, text, sendOpts)
      return { turn: 1, started: true, status: 'idle' }
    },
    keys: async (terminal, keys) => {
      keyCalls.push({ terminal, keys })
      opts.onKeys?.(terminal, keys)
      return { turn: 1, status: 'idle' }
    },
    machineExec: async (execOpts) => {
      execCalls.push(execOpts)
      if (opts.onExec) return opts.onExec(execOpts)
      const cmd = execOpts.argv?.[0] ?? ''
      if (cmd.endsWith('claude')) return execOk(CLAUDE_CATALOG_STDOUT)
      if (cmd.endsWith('agy')) return execOk(AGY_CATALOG_STDOUT)
      if (cmd.endsWith('pi')) return execOk(PI_CATALOG_STDOUT)
      if (cmd.endsWith('vela')) return execOk(VELA_CATALOG_STDOUT)
      return execOk('')
    },
  }

  const service = new HerdrModelControlService({
    client,
    readTranscriptMeta: async (_addr, metaOpts) =>
      opts.meta?.(metaOpts?.fresh) ?? null,
    catalogOptions: { resolveBinary: () => null, ...opts.catalogOptions },
    pollIntervalMs: 10,
    confirmTimeoutMs: 100,
    modeStepDelayMs: 0,
    modeStepPollMs: 40,
    sleep: async (ms) => {
      nowMs += ms
    },
    now: () => nowMs,
  })

  return { service, terminals, sends, keyCalls, execCalls }
}

describe('Transcript parser metadata (effort & permissionMode)', () => {
  test('Claude parser extracts effort, permissionMode, and <local-command-stdout> Set model/effort', () => {
    const lines = jsonl([
      {
        type: 'user',
        uuid: 'u1',
        parentUuid: null,
        permissionMode: 'acceptEdits',
        message: { role: 'user', content: 'hi' },
      },
      {
        type: 'assistant',
        uuid: 'a1',
        parentUuid: 'u1',
        effort: 'medium',
        message: {
          id: 'm1',
          model: 'flashway/claude-opus-5-5',
          content: [{ type: 'text', text: 'hello' }],
        },
      },
      {
        type: 'user',
        uuid: 'u2',
        parentUuid: 'a1',
        isMeta: true,
        message: {
          role: 'user',
          content:
            '<local-command-stdout>\x1b[1mSet model to `flashway/claude-sonnet-5-5`\x1b[0m</local-command-stdout>',
        },
      },
      {
        type: 'user',
        uuid: 'u3',
        parentUuid: 'u2',
        isMeta: true,
        message: {
          role: 'user',
          content:
            '<local-command-stdout>Set effort level to high</local-command-stdout>',
        },
      },
      {
        type: 'permission-mode',
        permissionMode: 'plan',
      },
    ])
    const res = parseClaudeTranscript(lines, 's1')
    expect(res.model).toBe('flashway/claude-sonnet-5-5')
    expect(res.effort).toBe('high')
    expect(res.permissionMode).toBe('plan')

    // Unquoted decimal model names are not truncated at decimal points
    const unquoted = parseClaudeTranscript(
      jsonl([
        {
          type: 'user',
          uuid: 'u1',
          parentUuid: null,
          isMeta: true,
          message: {
            role: 'user',
            content:
              '<local-command-stdout>Set model to Opus 4.6. Prompt cache cleared.</local-command-stdout>',
          },
        },
      ]),
      's2',
    )
    expect(unquoted.model).toBe('Opus 4.6')
  })

  test('Codex parser extracts effort and collaboration_mode from turn_context', () => {
    const lines = jsonl([
      {
        type: 'turn_context',
        payload: {
          model: 'gpt-5.4',
          reasoning_effort: 'xhigh',
          collaboration_mode: { mode: 'plan' },
        },
      },
    ])
    const res = parseCodexTranscript(lines, 'c1')
    expect(res.model).toBe('gpt-5.4')
    expect(res.effort).toBe('xhigh')
    expect(res.permissionMode).toBe('plan')
  })

  test('Pi parser extracts thinking_level_change and preserves slash-in-model IDs', () => {
    const lines = jsonl([
      {
        type: 'model_change',
        id: 'e1',
        parentId: null,
        provider: 'magpie',
        modelId: 'codex/gpt-6.3-astra',
      },
      {
        type: 'thinking_level_change',
        id: 'e2',
        parentId: 'e1',
        thinkingLevel: 'xhigh',
      },
    ])
    const res = parsePiTranscript(lines, 'p1')
    expect(res.model).toBe('magpie/codex/gpt-6.3-astra')
    expect(res.effort).toBe('xhigh')
  })
})

describe('HerdrModelControlService', () => {
  test('returns null for unsupported engines and finished terminals', async () => {
    const shell = makeTerminal('t-zsh', {
      engine: 'zsh',
      argv: ['zsh'],
      status: { state: 'idle', app: 'zsh' },
      foreground: { pid: 300, name: 'zsh', argv: ['zsh'], cwd: '/repo' },
    })
    const doneClaude = makeTerminal('t-dead', {
      state: 'finished',
      finished_ms: 1_700_000_010_000,
    })
    const { service } = createMockHarness({
      terminals: [shell, doneClaude],
      screens: () => '',
    })

    expect(await service.read('t-zsh')).toBeNull()
    expect(await service.read('t-dead')).toBeNull()
    expect(await service.read('t-missing')).toBeNull()
  })

  test('Claude: auto-confirms Switch model? dialog ONCE, confirms Set model, and updates model efforts', async () => {
    let screen = '────────────\n❯ \n────────────\n? for shortcuts'
    const meta: TranscriptModelMeta = {
      model: 'flashway/claude-opus-5-5',
      effort: 'high',
    }
    const { service, sends, keyCalls } = createMockHarness({
      terminals: [makeTerminal('t1')],
      screens: () => screen,
      meta: () => meta,
      onSend: (_t, text) => {
        if (text === '/model flashway/claude-sonnet-5-5') {
          screen = [
            'Switch model?',
            '❯ 1. Yes, switch to Claude Sonnet 5.5 · Flashway',
            '  2. No, go back',
          ].join('\n')
        }
      },
      onKeys: (_t, keys) => {
        if (keys[0] === 'enter') {
          screen = [
            'Set model to `flashway/claude-sonnet-5-5` (Claude Sonnet 5.5 · Flashway)',
            '────────────',
            '❯ ',
            '────────────',
            '? for shortcuts',
          ].join('\n')
        }
      },
    })

    const state = await service.read('t1')
    expect(state?.via).toBe('claude')
    expect(state?.persistsDefault).toBe(true)
    expect(state?.current).toEqual({
      model: 'flashway/claude-opus-5-5',
      effort: 'high',
      mode: 'default',
    })
    expect(state?.modes.map((m) => m.id)).toEqual([
      'default',
      'acceptEdits',
      'plan',
      'auto',
    ])

    const res = await service.apply({
      terminal: 't1',
      binding: state!.binding,
      change: { kind: 'model', model: 'flashway/claude-sonnet-5-5' },
    })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.applied).toBe(true)
      expect(res.state.current.model).toBe('flashway/claude-sonnet-5-5')
      // Efforts updated to Sonnet's supportedEffortLevels (3 levels, not Opus's 5)
      expect(res.state.efforts).toEqual(['low', 'medium', 'high'])
    }
    expect(sends).toEqual([
      {
        terminal: 't1',
        text: '/model flashway/claude-sonnet-5-5',
        opts: { if: 'idle' },
      },
    ])
    expect(keyCalls).toEqual([{ terminal: 't1', keys: ['enter'] }])
  })

  test('Claude: bails with Esc when Switch model? dialog targets a different model', async () => {
    let screen = '────────────\n❯ \n────────────\n? for shortcuts'
    const { service, keyCalls } = createMockHarness({
      terminals: [makeTerminal('t1')],
      screens: () => screen,
      meta: () => ({ model: 'flashway/claude-opus-5-5' }),
      onSend: () => {
        screen = [
          'Switch model?',
          '❯ 1. Yes, switch to Claude Haiku 4.5',
          '  2. No, go back',
        ].join('\n')
      },
    })

    const state = await service.read('t1')
    const res = await service.apply({
      terminal: 't1',
      binding: state!.binding,
      change: { kind: 'model', model: 'flashway/claude-sonnet-5-5' },
    })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.code).toBe('failed')
    expect(keyCalls).toEqual([{ terminal: 't1', keys: ['esc'] }])
  })

  test('Claude: mode cycling steps via shift+tab, detects wrap-around, and blocks switching into bypassPermissions', async () => {
    const cycle = ['default', 'acceptEdits', 'plan'] as const
    let idx = 0
    const footerFor = (mode: string) => {
      if (mode === 'acceptEdits')
        return '⏵⏵ accept edits on (shift+tab to cycle)'
      if (mode === 'plan') return '⏸ plan mode on (shift+tab to cycle)'
      return '? for shortcuts'
    }
    const { service, keyCalls } = createMockHarness({
      terminals: [makeTerminal('t1')],
      screens: () =>
        `────────────\n❯ \n────────────\n${footerFor(cycle[idx]!)}`,
      onKeys: (_t, keys) => {
        if (keys[0] === 'shift+tab') idx = (idx + 1) % cycle.length
      },
    })

    const state = await service.read('t1')
    // Refuse switching into bypassPermissions
    const bypassRes = await service.apply({
      terminal: 't1',
      binding: state!.binding,
      change: { kind: 'mode', mode: 'bypassPermissions' },
    })
    expect(bypassRes.ok).toBe(false)
    if (!bypassRes.ok) expect(bypassRes.code).toBe('unsupported')
    expect(keyCalls).toHaveLength(0)

    // Switch default -> plan (2 shift+tab presses)
    const planRes = await service.apply({
      terminal: 't1',
      binding: state!.binding,
      change: { kind: 'mode', mode: 'plan' },
    })
    expect(planRes.ok).toBe(true)
    if (planRes.ok) expect(planRes.state.current.mode).toBe('plan')
    expect(keyCalls).toHaveLength(2)

    // Trying to reach `auto` wraps around and aborts cleanly with unsupported
    const autoRes = await service.apply({
      terminal: 't1',
      binding: state!.binding,
      change: { kind: 'mode', mode: 'auto' },
    })
    expect(autoRes.ok).toBe(false)
    if (!autoRes.ok) expect(autoRes.code).toBe('unsupported')
  })

  test('Agy: switches model by slug, switches effort via /effort, and handles remote machine forwarding', async () => {
    let screen =
      '────────────\n> \n────────────\n~/repo     Gemini 4 Neon · medium · 1 task · /tasks'
    const remoteAgy = makeTerminal('buildbox/t9', {
      engine: 'agy',
      argv: ['agy'],
      status: { state: 'idle', app: 'agy' },
      foreground: { pid: 500, name: 'agy', argv: ['agy'], cwd: '/repo' },
    })
    const { service, sends, execCalls } = createMockHarness({
      terminals: [remoteAgy],
      screens: () => screen,
      onSend: (_t, text) => {
        if (text === '/model claude-opus-5-5') {
          screen =
            '────────────\n> \n────────────\n~/repo     Claude Opus 5.5 · medium'
        } else if (text === '/effort high') {
          screen =
            '────────────\n> \n────────────\n~/repo     Claude Opus 5.5 · high'
        }
      },
    })

    const state = await service.read('buildbox/t9')
    expect(state?.via).toBe('agy')
    expect(state?.persistsDefault).toBe(true)
    expect(state?.current).toEqual({
      model: 'gemini-4-neon',
      effort: 'medium',
      mode: 'default',
    })
    expect(execCalls[0]?.on).toBe('buildbox')

    const modelRes = await service.apply({
      terminal: 'buildbox/t9',
      binding: state!.binding,
      change: { kind: 'model', model: 'claude-opus-5-5' },
    })
    expect(modelRes.ok).toBe(true)
    if (modelRes.ok) {
      expect(modelRes.state.current.model).toBe('claude-opus-5-5')
      expect(modelRes.state.efforts).toEqual(['low', 'medium', 'high'])
    }

    const effortRes = await service.apply({
      terminal: 'buildbox/t9',
      binding: state!.binding,
      change: { kind: 'effort', effort: 'high' },
    })
    expect(effortRes.ok).toBe(true)
    if (effortRes.ok) expect(effortRes.state.current.effort).toBe('high')

    expect(sends.map((s) => s.text)).toEqual([
      '/model claude-opus-5-5',
      '/effort high',
    ])
  })

  test('Pi: switches model & thinking, and sends Esc immediately on unexpected selector', async () => {
    let screen =
      '────────────\n\n────────────\n0.0%/262k (magpie) flashway/claude-opus-5-5 • medium'
    let popSelector = false
    const piTerm = makeTerminal('t-pi', {
      engine: 'pi',
      argv: ['pi'],
      status: { state: 'idle', app: 'pi' },
      foreground: { pid: 700, name: 'pi', argv: ['pi'], cwd: '/repo' },
    })

    const { service, sends, keyCalls } = createMockHarness({
      terminals: [piTerm],
      screens: () => screen,
      onSend: (_t, text) => {
        if (text === '/model magpie/codex/gpt-6.3-astra') {
          if (popSelector) {
            screen =
              'Select model\n❯ magpie/codex/gpt-6.3-astra\n↑↓ navigate · esc cancel'
          } else {
            screen =
              '────────────\n\n────────────\n0.0%/262k (magpie) codex/gpt-6.3-astra • medium'
          }
        } else if (text === '/thinking xhigh') {
          screen =
            '────────────\n\n────────────\n0.0%/262k (magpie) codex/gpt-6.3-astra • xhigh'
        }
      },
    })

    const state = await service.read('t-pi')
    expect(state?.via).toBe('pi')
    expect(state?.persistsDefault).toBe(false)
    expect(state?.capabilities.mode).toBe('unsupported')
    expect(state?.modes).toEqual([])

    // Unexpected selector triggers immediate Esc bailout
    popSelector = true
    const bailRes = await service.apply({
      terminal: 't-pi',
      binding: state!.binding,
      change: { kind: 'model', model: 'magpie/codex/gpt-6.3-astra' },
    })
    expect(bailRes.ok).toBe(false)
    if (!bailRes.ok) expect(bailRes.code).toBe('failed')
    expect(keyCalls).toEqual([{ terminal: 't-pi', keys: ['esc'] }])

    // Reset screen and succeed cleanly
    popSelector = false
    screen =
      '────────────\n\n────────────\n0.0%/262k (magpie) flashway/claude-opus-5-5 • medium'
    const okModel = await service.apply({
      terminal: 't-pi',
      binding: state!.binding,
      change: { kind: 'model', model: 'magpie/codex/gpt-6.3-astra' },
    })
    expect(okModel.ok).toBe(true)

    const okEffort = await service.apply({
      terminal: 't-pi',
      binding: state!.binding,
      change: { kind: 'effort', effort: 'xhigh' },
    })
    expect(okEffort.ok).toBe(true)
    if (okEffort.ok) expect(okEffort.state.current.effort).toBe('xhigh')
    expect(sends.map((s) => s.text)).toContain('/thinking xhigh')
  })

  test('Pi: does not falsely confirm switch from stale cached transcript metadata', async () => {
    // Screen shows model B while stale transcript still reports model A; switching to A
    // must wait for screen/transcript change instead of falsely confirming on stale meta.
    const piTerm = makeTerminal('t-pi-stale', {
      engine: 'pi',
      argv: ['pi'],
      status: { state: 'idle', app: 'pi' },
      foreground: { pid: 701, name: 'pi', argv: ['pi'], cwd: '/repo' },
    })
    const screen =
      '────────────\n\n────────────\n0.0%/262k (magpie) codex/gpt-6.3-astra • medium'
    const { service } = createMockHarness({
      terminals: [piTerm],
      screens: () => screen,
      meta: () => ({
        model: 'magpie/flashway/claude-opus-5-5',
        effort: 'high',
      }),
    })

    const state = (await service.read('t-pi-stale'))!
    expect(state.current.model).toBe('magpie/codex/gpt-6.3-astra')

    const res = await service.apply({
      terminal: 't-pi-stale',
      binding: state.binding,
      change: { kind: 'model', model: 'magpie/flashway/claude-opus-5-5' },
    })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.code).toBe('timeout')
  })

  test('Codex: live model, reasoning effort, and mode switching via /model, /plan, and shift+tab', async () => {
    const codexHome = mkdtempSync(join(tmpdir(), 'vela-codex-svc-'))
    try {
      writeFileSync(
        join(codexHome, 'models_cache.json'),
        JSON.stringify({
          models: [
            {
              slug: 'gpt-6.3-astra',
              display_name: 'GPT-6.3-Astra',
              visibility: 'list',
              default_reasoning_level: 'low',
              supported_reasoning_levels: [
                { effort: 'low' },
                { effort: 'medium' },
                { effort: 'high' },
                { effort: 'xhigh' },
                { effort: 'ultra' },
              ],
            },
            {
              slug: 'gpt-6.2-astra',
              display_name: 'GPT-6.2-Astra',
              visibility: 'list',
              default_reasoning_level: 'low',
              supported_reasoning_levels: [
                { effort: 'low' },
                { effort: 'medium' },
                { effort: 'high' },
              ],
            },
            {
              slug: 'gpt-no-think',
              display_name: 'GPT No Think',
              visibility: 'list',
              supported_reasoning_levels: [],
            },
          ],
        }),
      )

      let screen =
        '› Ask Codex to do anything\n\n  GPT-6.3 Astra high · /repo\n  ← for agents · ? for shortcuts'
      const codexTerm = makeTerminal('t-codex', {
        engine: 'codex',
        argv: ['codex'],
        status: { state: 'idle', app: 'codex' },
        foreground: { pid: 800, name: 'codex', argv: ['codex'], cwd: '/repo' },
      })
      const { service, sends, keyCalls } = createMockHarness({
        terminals: [codexTerm],
        screens: () => screen,
        catalogOptions: { localEnv: { CODEX_HOME: codexHome } },
        onSend: (_t, text) => {
          if (text === '/model gpt-6.2-astra') {
            screen =
              '• Model changed to gpt-6.2-astra low for this session only\n› Ask Codex to do anything\n\n  GPT-6.2 Astra low · /repo\n  ← for agents · ? for shortcuts'
          } else if (text === '/model gpt-6.2-astra --reasoning=medium') {
            screen =
              '• Model changed to gpt-6.2-astra low for this session only\n• Model changed to gpt-6.2-astra medium for this session only\n› Ask Codex to do anything\n\n  GPT-6.2 Astra medium · /repo\n  ← for agents · ? for shortcuts'
          } else if (text === '/plan') {
            screen =
              '› \n  Plan mode · shift+tab to cycle\n  GPT-6.2 Astra medium · /repo\n  ? for shortcuts'
          }
        },
        onKeys: (_t, keys) => {
          if (keys[0] === 'shift+tab') {
            screen = '› \n  GPT-6.2 Astra medium · /repo\n  ? for shortcuts'
          }
        },
      })

      const state = await service.read('t-codex')
      expect(state?.capabilities).toEqual({
        model: 'live',
        effort: 'live',
        mode: 'live',
      })
      expect(state?.persistsDefault).toBe(false)
      expect(state?.terminalHint).toBeUndefined()
      expect(state?.current).toEqual({
        model: 'gpt-6.3-astra',
        effort: 'high',
        mode: 'default',
      })
      expect(state?.efforts).toEqual([
        'low',
        'medium',
        'high',
        'xhigh',
        'ultra',
      ])

      // Live model switch via `/model <slug>`
      const modelRes = await service.apply({
        terminal: 't-codex',
        binding: state!.binding,
        change: { kind: 'model', model: 'gpt-6.2-astra' },
      })
      expect(modelRes.ok).toBe(true)
      if (modelRes.ok) {
        expect(modelRes.applied).toBe(true)
        expect(modelRes.state.current).toEqual({
          model: 'gpt-6.2-astra',
          effort: 'low',
          mode: 'default',
        })
        expect(modelRes.state.efforts).toEqual(['low', 'medium', 'high'])
      }

      // Live effort switch via `/model <currentModel> --reasoning=<effort>`
      const effortRes = await service.apply({
        terminal: 't-codex',
        binding: state!.binding,
        change: { kind: 'effort', effort: 'medium' },
      })
      expect(effortRes.ok).toBe(true)
      if (effortRes.ok) {
        expect(effortRes.applied).toBe(true)
        expect(effortRes.state.current.effort).toBe('medium')
      }

      // Live mode switching (`/plan` and `shift+tab`)
      const planRes = await service.apply({
        terminal: 't-codex',
        binding: state!.binding,
        change: { kind: 'mode', mode: 'plan' },
      })
      expect(planRes.ok).toBe(true)
      if (planRes.ok) expect(planRes.state.current.mode).toBe('plan')

      const defaultRes = await service.apply({
        terminal: 't-codex',
        binding: state!.binding,
        change: { kind: 'mode', mode: 'default' },
      })
      expect(defaultRes.ok).toBe(true)
      if (defaultRes.ok) expect(defaultRes.state.current.mode).toBe('default')

      expect(sends.map((s) => s.text)).toEqual([
        '/model gpt-6.2-astra',
        '/model gpt-6.2-astra --reasoning=medium',
        '/plan',
      ])
      expect(keyCalls).toEqual([{ terminal: 't-codex', keys: ['shift+tab'] }])
    } finally {
      rmSync(codexHome, { recursive: true, force: true })
    }
  })

  test('Codex: dual transcript confirmation, Unexpected argument fast-fail, unknown current model refusal, and empty/unlisted efforts', async () => {
    const codexHome = mkdtempSync(join(tmpdir(), 'vela-codex-edge-'))
    try {
      mkdirSync(codexHome, { recursive: true })
      writeFileSync(
        join(codexHome, 'models_cache.json'),
        JSON.stringify({
          models: [
            {
              slug: 'gpt-6.3-astra',
              display_name: 'GPT-6.3-Astra',
              visibility: 'list',
              supported_reasoning_levels: [
                { effort: 'low' },
                { effort: 'high' },
              ],
            },
            {
              slug: 'gpt-6.2-astra',
              display_name: 'GPT-6.2-Astra',
              visibility: 'list',
              supported_reasoning_levels: [
                { effort: 'low' },
                { effort: 'high' },
              ],
            },
            {
              slug: 'gpt-no-think',
              display_name: 'GPT No Think',
              visibility: 'list',
              supported_reasoning_levels: [],
            },
          ],
        }),
      )

      // 1. Transcript-only confirmation (thread_settings_applied) when screen notice is absent
      let screen = '› \n  GPT-6.3 Astra low · /repo\n  ? for shortcuts'
      let meta: TranscriptModelMeta = { model: 'gpt-6.3-astra', effort: 'low' }
      const term = makeTerminal('t-codex-edge', {
        engine: 'codex',
        argv: ['codex'],
        status: { state: 'idle', app: 'codex' },
        foreground: { pid: 801, name: 'codex', argv: ['codex'], cwd: '/repo' },
      })
      const h1 = createMockHarness({
        terminals: [term],
        screens: () => screen,
        meta: () => meta,
        catalogOptions: { localEnv: { CODEX_HOME: codexHome } },
        onSend: (_t, text) => {
          if (text === '/model gpt-6.2-astra') {
            meta = { model: 'gpt-6.2-astra', effort: 'high' }
          } else if (text === '/model gpt-6.2-astra --reasoning=low') {
            meta = { model: 'gpt-6.2-astra', effort: 'low' }
          }
        },
      })
      const s1 = (await h1.service.read('t-codex-edge'))!
      const m1 = await h1.service.apply({
        terminal: 't-codex-edge',
        binding: s1.binding,
        change: { kind: 'model', model: 'gpt-6.2-astra' },
      })
      expect(m1.ok).toBe(true)
      if (m1.ok) {
        expect(m1.state.current.model).toBe('gpt-6.2-astra')
        expect(m1.state.current.effort).toBe('high')
      }
      screen = '› \n  GPT-6.2 Astra high · /repo\n  ? for shortcuts'
      const e1 = await h1.service.apply({
        terminal: 't-codex-edge',
        binding: s1.binding,
        change: { kind: 'effort', effort: 'low' },
      })
      expect(e1.ok).toBe(true)
      if (e1.ok) expect(e1.state.current.effort).toBe('low')

      // 2. Older Codex "Unexpected argument" fails fast with code 'unsupported'
      let oldScreen = '› \n  GPT-6.3 Astra high · /repo\n  ? for shortcuts'
      const h2 = createMockHarness({
        terminals: [term],
        screens: () => oldScreen,
        catalogOptions: { localEnv: { CODEX_HOME: codexHome } },
        onSend: () => {
          oldScreen =
            'Unexpected argument: /model takes no arguments\n› \n  GPT-6.3 Astra high · /repo\n  ? for shortcuts'
        },
      })
      const s2 = (await h2.service.read('t-codex-edge'))!
      const oldModelRes = await h2.service.apply({
        terminal: 't-codex-edge',
        binding: s2.binding,
        change: { kind: 'model', model: 'gpt-6.2-astra' },
      })
      expect(oldModelRes.ok).toBe(false)
      if (!oldModelRes.ok) {
        expect(oldModelRes.code).toBe('unsupported')
        expect(oldModelRes.message).toContain('Terminal')
      }

      // 3. Effort switch with unknown current model fails honestly without sending
      const unknownScreen = '› Ask Codex to do anything\n  ? for shortcuts'
      const h3 = createMockHarness({
        terminals: [term],
        screens: () => unknownScreen,
        catalogOptions: { localEnv: { CODEX_HOME: codexHome } },
      })
      const s3 = (await h3.service.read('t-codex-edge'))!
      expect(s3.current.model).toBeNull()
      expect(s3.efforts).toEqual(['low', 'medium', 'high', 'xhigh'])
      const unknownEffRes = await h3.service.apply({
        terminal: 't-codex-edge',
        binding: s3.binding,
        change: { kind: 'effort', effort: 'high' },
      })
      expect(unknownEffRes.ok).toBe(false)
      if (!unknownEffRes.ok) {
        expect(unknownEffRes.code).toBe('failed')
        expect(unknownEffRes.message).toContain('Terminal')
      }
      expect(h3.sends).toHaveLength(0)

      // 4. Model with explicit empty efforts exposes effort capability 'unsupported'
      const noThinkScreen =
        '› Ask Codex to do anything\n  gpt-no-think · /repo\n  ? for shortcuts'
      const h4 = createMockHarness({
        terminals: [term],
        screens: () => noThinkScreen,
        meta: () => ({ model: 'gpt-no-think' }),
        catalogOptions: { localEnv: { CODEX_HOME: codexHome } },
      })
      const s4 = (await h4.service.read('t-codex-edge'))!
      expect(s4.efforts).toEqual([])
      expect(s4.capabilities).toEqual({
        model: 'live',
        effort: 'unsupported',
        mode: 'live',
      })

      // 5. Short pane where prior "Model changed to" notice scrolls off (constant count 1 === 1) + meta: null
      let shortScreen = [
        '• Model changed to gpt-6.3-astra high for this session only',
        '› Ask Codex to do anything',
        '  GPT-6.3 Astra high · /repo',
        '  ? for shortcuts',
      ].join('\n')
      const h5 = createMockHarness({
        terminals: [term],
        screens: () => shortScreen,
        meta: () => null,
        catalogOptions: { localEnv: { CODEX_HOME: codexHome } },
        onSend: (_t, text) => {
          if (text === '/model gpt-6.2-astra') {
            shortScreen = [
              '• Model changed to gpt-6.2-astra low for this session only',
              '› Ask Codex to do anything',
              '  GPT-6.2 Astra low · /repo',
              '  ? for shortcuts',
            ].join('\n')
          }
        },
      })
      const s5 = (await h5.service.read('t-codex-edge'))!
      const m5 = await h5.service.apply({
        terminal: 't-codex-edge',
        binding: s5.binding,
        change: { kind: 'model', model: 'gpt-6.2-astra' },
      })
      expect(m5.ok).toBe(true)
      if (m5.ok) {
        expect(m5.applied).toBe(true)
        expect(m5.state.current.model).toBe('gpt-6.2-astra')
        expect(m5.state.current.effort).toBe('low')
      }
    } finally {
      rmSync(codexHome, { recursive: true, force: true })
    }
  })

  test('write gate refuses busy, blocked, draft_present, stale PID, and times out honestly', async () => {
    let screen = '────────────\n❯ \n────────────\n? for shortcuts'
    const term = makeTerminal('t-gate')
    const { service, terminals, sends } = createMockHarness({
      terminals: [term],
      screens: () => screen,
      meta: () => ({ model: 'flashway/claude-opus-5-5', effort: 'medium' }),
    })

    const state = (await service.read('t-gate'))!

    // Busy
    terminals.set(
      't-gate',
      makeTerminal('t-gate', { status: { state: 'working', app: 'claude' } }),
    )
    const busy = await service.apply({
      terminal: 't-gate',
      binding: state.binding,
      change: { kind: 'effort', effort: 'high' },
    })
    expect(busy.ok).toBe(false)
    if (!busy.ok) expect(busy.code).toBe('busy')

    // Blocked
    terminals.set(
      't-gate',
      makeTerminal('t-gate', { status: { state: 'blocked', app: 'claude' } }),
    )
    const blocked = await service.apply({
      terminal: 't-gate',
      binding: state.binding,
      change: { kind: 'effort', effort: 'high' },
    })
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) expect(blocked.code).toBe('blocked')

    // Draft present
    terminals.set('t-gate', term)
    screen = '────────────\n❯ unsent user prompt\n────────────\n? for shortcuts'
    const draft = await service.apply({
      terminal: 't-gate',
      binding: state.binding,
      change: { kind: 'effort', effort: 'high' },
    })
    expect(draft.ok).toBe(false)
    if (!draft.ok) expect(draft.code).toBe('draft_present')

    // Stale PID
    screen = '────────────\n❯ \n────────────\n? for shortcuts'
    terminals.set(
      't-gate',
      makeTerminal('t-gate', {
        foreground: {
          pid: 9999,
          name: 'claude',
          argv: ['claude'],
          cwd: '/repo',
        },
      }),
    )
    const stale = await service.apply({
      terminal: 't-gate',
      binding: state.binding,
      change: { kind: 'effort', effort: 'high' },
    })
    expect(stale.ok).toBe(false)
    if (!stale.ok) expect(stale.code).toBe('stale')

    // Zero writes occurred across all gate refusals
    expect(sends).toHaveLength(0)

    // Timeout when screen never confirms
    terminals.set('t-gate', term)
    const timedOut = await service.apply({
      terminal: 't-gate',
      binding: state.binding,
      change: { kind: 'effort', effort: 'high' },
    })
    expect(timedOut.ok).toBe(false)
    if (!timedOut.ok) expect(timedOut.code).toBe('timeout')
    expect(sends).toHaveLength(1)
  })

  test('supports no-op fast path, bypassPermissions visibility when active, mid-cycle modal abort, and per-terminal mutex', async () => {
    let screen =
      '────────────\n❯ \n────────────\nbypass permissions on (shift+tab to cycle)'
    const term = makeTerminal('t-adv')
    let getCount = 0
    const events: string[] = []
    const client: HerdrModelClient = {
      getSnapshot: (): HerdrSnapshot => ({
        connection: 'connected',
        socketPath: '/tmp/herdr.sock',
        version: '0.1.23',
        coreName: 'local',
        features: [],
        terminals: [term],
        machines: [],
        docs: {},
        templates: [],
        herdrAppAvailable: false,
      }),
      get: async () => {
        getCount++
        return term
      },
      readScreen: async () => ({
        text: screen,
        complete: true,
        how: 'screen',
        why: null,
      }),
      send: async (_t, text) => {
        events.push(`send:${text}`)
        if (text === '/effort high') {
          screen =
            'Set effort level to high\n────────────\n❯ \n────────────\n? for shortcuts'
        } else if (text === '/effort low') {
          screen =
            'Set effort level to low\n────────────\n❯ \n────────────\n? for shortcuts'
        }
        return { turn: 1, started: true, status: 'idle' }
      },
      keys: async (_t, keys) => {
        events.push(`keys:${keys.join('+')}`)
        // Simulate an approval modal interrupting mid-cycle
        screen = 'Allow running tool?\n❯ 1. Yes\n  2. No\nEnter to confirm'
        return { turn: 1, status: 'blocked' }
      },
      machineExec: async () => execOk(CLAUDE_CATALOG_STDOUT),
    }
    const service = new HerdrModelControlService({
      client,
      readTranscriptMeta: async () => ({
        model: 'flashway/claude-opus-5-5',
        effort: 'medium',
      }),
      catalogOptions: { resolveBinary: () => null },
      pollIntervalMs: 5,
      confirmTimeoutMs: 50,
      modeStepDelayMs: 0,
      modeStepPollMs: 20,
      sleep: async () => {
        await Promise.resolve()
      },
    })

    const state = (await service.read('t-adv'))!
    // bypassPermissions is visible only because it is currently active
    expect(state.current.mode).toBe('bypassPermissions')
    expect(state.modes.map((m) => m.id)).toContain('bypassPermissions')

    // No-op fast path sends nothing
    const noop = await service.apply({
      terminal: 't-adv',
      binding: state.binding,
      change: { kind: 'effort', effort: 'medium' },
    })
    expect(noop).toMatchObject({ ok: true, applied: false })
    expect(events).toHaveLength(0)

    // Mid-cycle modal aborts mode switch cleanly with blocked
    const midModal = await service.apply({
      terminal: 't-adv',
      binding: state.binding,
      change: { kind: 'mode', mode: 'default' },
    })
    expect(midModal.ok).toBe(false)
    if (!midModal.ok) expect(midModal.code).toBe('blocked')

    // Concurrent applies serialize via per-terminal mutex
    screen = '────────────\n❯ \n────────────\n? for shortcuts'
    const [r1, r2] = await Promise.all([
      service.apply({
        terminal: 't-adv',
        binding: state.binding,
        change: { kind: 'effort', effort: 'high' },
      }),
      service.apply({
        terminal: 't-adv',
        binding: state.binding,
        change: { kind: 'effort', effort: 'low' },
      }),
    ])
    expect(r1.ok).toBe(true)
    expect(r2.ok).toBe(true)
    expect(events.filter((e) => e.startsWith('send:'))).toEqual([
      'send:/effort high',
      'send:/effort low',
    ])
    expect(getCount).toBeGreaterThanOrEqual(4)
  })

  test('fails closed on readScreen errors/empty screen, closes catalog-await TOCTOU, and blocks post-dispose queued writes', async () => {
    let screen = '────────────\n❯ \n────────────\n? for shortcuts'
    let failReadScreen = false
    const sends: string[] = []
    const term = makeTerminal('t-hard')

    const client: HerdrModelClient = {
      getSnapshot: (): HerdrSnapshot => ({
        connection: 'connected',
        socketPath: '/tmp/herdr.sock',
        version: '0.1.23',
        coreName: 'local',
        features: [],
        terminals: [term],
        machines: [],
        docs: {},
        templates: [],
        herdrAppAvailable: false,
      }),
      get: async () => term,
      readScreen: async () => {
        if (failReadScreen) throw new Error('socket closed')
        return { text: screen, complete: true, how: 'screen', why: null }
      },
      send: async (_t, text) => {
        sends.push(text)
        return { turn: 1, started: true, status: 'idle' }
      },
      keys: async () => ({ turn: 1, status: 'idle' }),
      machineExec: async () => execOk(CLAUDE_CATALOG_STDOUT),
    }

    const service = new HerdrModelControlService({
      client,
      readTranscriptMeta: async () => ({
        model: 'flashway/claude-opus-5-5',
        effort: 'medium',
      }),
      catalogOptions: { resolveBinary: () => null },
      pollIntervalMs: 5,
      confirmTimeoutMs: 40,
      sleep: async () => {
        await Promise.resolve()
      },
    })

    const binding = (await service.read('t-hard'))!.binding

    // 1. Fail-closed on readScreen error
    failReadScreen = true
    const errRes = await service.apply({
      terminal: 't-hard',
      binding,
      change: { kind: 'effort', effort: 'high' },
    })
    expect(errRes.ok).toBe(false)
    if (!errRes.ok) expect(errRes.code).toBe('failed')

    // 2. Fail-closed on empty screen
    failReadScreen = false
    screen = '   \n  '
    const emptyRes = await service.apply({
      terminal: 't-hard',
      binding,
      change: { kind: 'effort', effort: 'high' },
    })
    expect(emptyRes.ok).toBe(false)
    if (!emptyRes.ok) expect(emptyRes.code).toBe('failed')
    expect(sends).toHaveLength(0)

    // 3. Stale-screen TOCTOU: user types draft WHILE catalog.get() is awaiting
    let toctouResolve!: () => void
    let notifyCatalogStarted!: () => void
    const catalogStarted = new Promise<void>((resolve) => {
      notifyCatalogStarted = resolve
    })
    const toctouService = new HerdrModelControlService({
      client: {
        ...client,
        machineExec: async () => {
          notifyCatalogStarted()
          await new Promise<void>((resolve) => {
            toctouResolve = resolve
          })
          return execOk(CLAUDE_CATALOG_STDOUT)
        },
      },
      readTranscriptMeta: async () => ({
        model: 'flashway/claude-opus-5-5',
        effort: 'medium',
      }),
      catalogOptions: { resolveBinary: () => null },
      pollIntervalMs: 5,
      confirmTimeoutMs: 40,
      sleep: async () => {
        await Promise.resolve()
      },
    })
    screen = '────────────\n❯ \n────────────\n? for shortcuts'
    const toctouPromise = toctouService.apply({
      terminal: 't-hard',
      binding,
      change: { kind: 'effort', effort: 'high' },
    })
    await catalogStarted
    screen =
      '────────────\n❯ do not overwrite me\n────────────\n? for shortcuts'
    toctouResolve()
    const toctouRes = await toctouPromise
    expect(toctouRes.ok).toBe(false)
    if (!toctouRes.ok) expect(toctouRes.code).toBe('draft_present')
    expect(sends).toHaveLength(0)

    // 3b. Pre-step shift+tab TOCTOU: user types draft between step 1 and step 2 of mode cycle
    let modeStep = 0
    const stepKeys: string[][] = []
    const stepService = new HerdrModelControlService({
      client: {
        ...client,
        readScreen: async () => ({
          text:
            modeStep === 0
              ? '────────────\n❯ \n────────────\n? for shortcuts'
              : '────────────\n❯ user started typing\n────────────\n⏵⏵ accept edits on (shift+tab to cycle)',
          complete: true,
          how: 'screen',
          why: null,
        }),
        keys: async (_t, keys) => {
          stepKeys.push(keys)
          modeStep++
          return { turn: 1, status: 'idle' }
        },
      },
      catalogOptions: { resolveBinary: () => null },
      pollIntervalMs: 5,
      modeStepDelayMs: 0,
      modeStepPollMs: 20,
      sleep: async () => {
        await Promise.resolve()
      },
    })
    const stepRes = await stepService.apply({
      terminal: 't-hard',
      binding,
      change: { kind: 'mode', mode: 'plan' },
    })
    expect(stepRes.ok).toBe(false)
    if (!stepRes.ok) expect(stepRes.code).toBe('draft_present')
    expect(stepKeys).toHaveLength(1)

    // 4. Empty catalog rejects model switches instead of bypassing allowlist
    const emptyCatService = new HerdrModelControlService({
      client: {
        ...client,
        machineExec: async () => execOk(''),
      },
      catalogOptions: { resolveBinary: () => null },
    })
    screen = '────────────\n❯ \n────────────\n? for shortcuts'
    const emptyCatRes = await emptyCatService.apply({
      terminal: 't-hard',
      binding,
      change: { kind: 'model', model: 'arbitrary-model' },
    })
    expect(emptyCatRes.ok).toBe(false)
    if (!emptyCatRes.ok) expect(emptyCatRes.code).toBe('unsupported')
    expect(sends).toHaveLength(0)

    // 5. Queued apply() behind an in-flight apply() must NOT write after dispose()
    let releaseFirstPoll!: () => void
    let firstPollArmed = false
    const disposeService = new HerdrModelControlService({
      client,
      readTranscriptMeta: async () => ({
        model: 'flashway/claude-opus-5-5',
        effort: 'medium',
      }),
      catalogOptions: { resolveBinary: () => null },
      pollIntervalMs: 5,
      confirmTimeoutMs: 50,
      sleep: async () => {
        if (!firstPollArmed) {
          firstPollArmed = true
          await new Promise<void>((resolve) => {
            releaseFirstPoll = resolve
          })
        }
      },
    })
    const pFirst = disposeService.apply({
      terminal: 't-hard',
      binding,
      change: { kind: 'effort', effort: 'high' },
    })
    const pQueued = disposeService.apply({
      terminal: 't-hard',
      binding,
      change: { kind: 'effort', effort: 'low' },
    })
    for (let i = 0; i < 10 && !firstPollArmed; i++) {
      await new Promise((r) => setTimeout(r, 1))
    }
    disposeService.dispose()
    releaseFirstPoll()
    const [resFirst, resQueued] = await Promise.all([pFirst, pQueued])
    expect(resFirst.ok).toBe(false)
    expect(resQueued.ok).toBe(false)
    expect(sends).toEqual(['/effort high'])
  })

  test('Claude: live Set model/effort overrides stale cached transcript and cross-gateway dialog mismatch is rejected', async () => {
    const dualGatewayCatalog = JSON.stringify({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: 'vela-models',
        response: {
          models: [
            {
              value: 'flashway/claude-sonnet-5-5[1m]',
              resolvedModel: 'flashway/claude-sonnet-5-5',
              displayName: 'Claude Sonnet 5.5 · Flashway',
              supportedEffortLevels: ['low', 'medium', 'high'],
            },
            {
              value: 'bedrock/claude-sonnet-5-5[1m]',
              resolvedModel: 'bedrock/claude-sonnet-5-5',
              displayName: 'Claude Sonnet 5.5 · Bedrock',
              supportedEffortLevels: ['low', 'medium', 'high'],
            },
            {
              value: 'flashway/claude-opus-5-5[1m]',
              resolvedModel: 'flashway/claude-opus-5-5',
              displayName: 'Claude Opus 5.5 · Flashway',
              supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
            },
          ],
        },
      },
    })

    let screen = '────────────\n❯ \n────────────\n? for shortcuts'
    const freshMetaCalls: boolean[] = []
    let crossGatewayDialog = false
    const { service, keyCalls } = createMockHarness({
      terminals: [makeTerminal('t-gw')],
      screens: () => screen,
      meta: (fresh) => {
        freshMetaCalls.push(Boolean(fresh))
        return { model: 'flashway/claude-sonnet-5-5', effort: 'medium' }
      },
      onExec: () => execOk(dualGatewayCatalog),
      onSend: (_t, text) => {
        if (text === '/model flashway/claude-opus-5-5') {
          screen =
            'Set model to Claude Opus 5.5 · Flashway\n────────────\n❯ \n────────────\n? for shortcuts'
        } else if (text === '/effort xhigh') {
          screen =
            'Set model to Claude Opus 5.5 · Flashway\nSet effort level to xhigh\n────────────\n❯ \n────────────\n? for shortcuts'
        } else if (
          text === '/model flashway/claude-sonnet-5-5' &&
          crossGatewayDialog
        ) {
          screen = [
            'Switch model?',
            '❯ 1. Yes, switch to Claude Sonnet 5.5 · Bedrock',
            '  2. No, go back',
          ].join('\n')
        }
      },
    })

    const s0 = (await service.read('t-gw'))!
    expect(s0.current.model).toBe('flashway/claude-sonnet-5-5')

    const toOpus = await service.apply({
      terminal: 't-gw',
      binding: s0.binding,
      change: { kind: 'model', model: 'flashway/claude-opus-5-5' },
    })
    expect(toOpus.ok).toBe(true)
    expect(freshMetaCalls).toContain(true)

    const afterSwitch = (await service.read('t-gw'))!
    expect(afterSwitch.current.model).toBe('flashway/claude-opus-5-5')
    expect(afterSwitch.efforts).toContain('xhigh')

    const toXhigh = await service.apply({
      terminal: 't-gw',
      binding: afterSwitch.binding,
      change: { kind: 'effort', effort: 'xhigh' },
    })
    expect(toXhigh.ok).toBe(true)

    crossGatewayDialog = true
    const mismatch = await service.apply({
      terminal: 't-gw',
      binding: afterSwitch.binding,
      change: { kind: 'model', model: 'flashway/claude-sonnet-5-5' },
    })
    expect(mismatch.ok).toBe(false)
    if (!mismatch.ok) expect(mismatch.code).toBe('failed')
    expect(keyCalls).toEqual([{ terminal: 't-gw', keys: ['esc'] }])
  })

  test('Claude: custom statusLine, non-Claude dual-gateway banner, and observe-attach ANSI ghost-suggestion verification', async () => {
    const deepseekCatalog = JSON.stringify({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: 'vela-models',
        response: {
          models: [
            {
              value: 'http-47-80-3-199-8382/deepseek-flash[1m]',
              resolvedModel: 'http-47-80-3-199-8382/deepseek-flash',
              displayName: 'DeepSeek V4.1 Flash · xinze-ant',
              supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
            },
            {
              value: 'xinze-oai/deepseek-flash[1m]',
              resolvedModel: 'xinze-oai/deepseek-flash',
              displayName: 'DeepSeek V4.1 Flash · xinze-oai',
              supportedEffortLevels: ['low', 'medium'],
            },
          ],
        },
      },
    })

    let plainScreen = [
      ' ▐▛███▛█   Claude Code v2.1.351',
      '▝▜██████▀  DeepSeek V4.1 Flash · xinze-ant · API Usage Billing',
      ' ▝▝   ▝▝   ~/codes/xinze/duplex-ai-extension',
      '────────────────────────────────────',
      '❯\u00a0直接对单声道跑停顿统一 1s。',
      '────────────────────────────────────',
      '  duplex-ai-extension on main DeepSeek V4.1 Flash · xinze-ant',
      '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
    ].join('\n')

    let styledPaint: string | null = [
      '\x18\x1b[!p\x1b[H\x1b[2J────────────────────────────────────\x1b[0m',
      '\x1b[0m\x1b[38;2;95;95;95m❯\u00a0\x1b[0m\x1b[2m直接对单声道跑停顿统一 1s。\x1b[0m',
      '\x1b[0m────────────────────────────────────\x1b[0m',
      '  duplex-ai-extension on main DeepSeek V4.1 Flash · xinze-ant',
      '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
    ].join('\r\n')
    let attachOpenCount = 0
    let attachCloseCount = 0
    let attachThrows = false
    const sends: string[] = []
    const term = makeTerminal('t-ds')

    const client: HerdrModelClient = {
      getSnapshot: (): HerdrSnapshot => ({
        connection: 'connected',
        socketPath: '/tmp/herdr.sock',
        version: '0.1.23',
        coreName: 'local',
        features: [],
        terminals: [term],
        machines: [],
        docs: {},
        templates: [],
        herdrAppAvailable: false,
      }),
      get: async () => term,
      readScreen: async () => ({
        text: plainScreen,
        complete: true,
        how: 'screen',
        why: null,
      }),
      send: async (_t, text) => {
        sends.push(text)
        if (text === '/effort xhigh') {
          plainScreen = [
            'Set effort level to xhigh',
            '────────────────────────────────────',
            '❯\u00a0',
            '────────────────────────────────────',
            '  duplex-ai-extension on main DeepSeek V4.1 Flash · xinze-ant',
            '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
          ].join('\n')
        }
        return { turn: 1, started: true, status: 'idle' }
      },
      keys: async () => ({ turn: 1, status: 'idle' }),
      machineExec: async () => execOk(deepseekCatalog),
      attach: async (opts, handlers) => {
        expect(opts.observe).toBe(true)
        expect(opts.history).toBe(0)
        attachOpenCount++
        if (attachThrows) throw new Error('attach unavailable')
        queueMicrotask(() => {
          if (styledPaint !== null) {
            handlers.onData(Buffer.from(styledPaint, 'utf8'))
          }
        })
        return {
          terminal: term,
          automaticInput: false,
          resizeNotifications: false,
          write: () => {},
          resize: () => {},
          focus: () => {},
          ack: () => {},
          close: async () => {
            attachCloseCount++
          },
        }
      },
    }

    const service = new HerdrModelControlService({
      client,
      catalogOptions: { resolveBinary: () => null },
      pollIntervalMs: 5,
      confirmTimeoutMs: 60,
      styledScreenIdleMs: 5,
      styledScreenTimeoutMs: 40,
      sleep: async () => {
        await Promise.resolve()
      },
    })

    // 1. Non-Claude dual-gateway banner resolves exact catalog ID + per-model efforts
    const state = (await service.read('t-ds'))!
    expect(state.current.model).toBe('http-47-80-3-199-8382/deepseek-flash')
    expect(state.current.mode).toBe('bypassPermissions')
    expect(state.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])

    // 2. Real plain-text ghost suggestion is verified dim via observe-only attach -> switch succeeds & closes stream
    const okRes = await service.apply({
      terminal: 't-ds',
      binding: state.binding,
      change: { kind: 'effort', effort: 'xhigh' },
    })
    expect(okRes.ok).toBe(true)
    expect(sends).toEqual(['/effort xhigh'])
    expect(attachOpenCount).toBe(1)
    expect(attachCloseCount).toBe(1)

    // 3. Real non-dim user draft in attach first paint MUST still fail closed with draft_present
    plainScreen = [
      '────────────────────────────────────',
      '❯\u00a0请帮我重构这个模块',
      '────────────────────────────────────',
      '  duplex-ai-extension on main DeepSeek V4.1 Flash · xinze-ant',
      '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
    ].join('\n')
    styledPaint = [
      '────────────────────────────────────',
      '❯\u00a0请帮我重构这个模块',
      '────────────────────────────────────',
      '  duplex-ai-extension on main DeepSeek V4.1 Flash · xinze-ant',
      '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
    ].join('\r\n')
    const realDraft = await service.apply({
      terminal: 't-ds',
      binding: state.binding,
      change: { kind: 'effort', effort: 'low' },
    })
    expect(realDraft.ok).toBe(false)
    if (!realDraft.ok) expect(realDraft.code).toBe('draft_present')
    expect(sends).toEqual(['/effort xhigh'])
    expect(attachOpenCount).toBe(2)
    expect(attachCloseCount).toBe(2)

    // 4. Attach failure fails closed with draft_present (zero writes)
    attachThrows = true
    const attachErr = await service.apply({
      terminal: 't-ds',
      binding: state.binding,
      change: { kind: 'effort', effort: 'low' },
    })
    expect(attachErr.ok).toBe(false)
    if (!attachErr.ok) expect(attachErr.code).toBe('draft_present')
    expect(sends).toEqual(['/effort xhigh'])
  })

  test('styled-screen probe fails closed on TOCTOU mutations, in-flight attach timeout/dispose, and 256 KiB truncation', async () => {
    const dimGhostPlain = (footerTick = '10:00:00') =>
      [
        '────────────────────────────────────',
        '❯\u00a0直接对单声道跑停顿统一 1s。',
        '────────────────────────────────────',
        `  duplex-ai-extension main ${footerTick}`,
        '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
      ].join('\n')
    const dimGhostStyled = [
      '\x18\x1b[!p\x1b[H\x1b[2J────────────────────────────────────\x1b[0m',
      '\x1b[0m\x1b[38;2;95;95;95m❯\u00a0\x1b[0m\x1b[2m直接对单声道跑停顿统一 1s。\x1b[0m',
      '\x1b[0m────────────────────────────────────\x1b[0m',
      '  duplex-ai-extension main 10:00:00',
      '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
    ].join('\r\n')

    let liveTerm = makeTerminal('t-race')
    let currentScreen = dimGhostPlain()
    let onAttachHook: (() => void) | null = null
    let attachOverride: HerdrModelClient['attach'] | null = null
    const writes: string[] = []
    const keyWrites: string[][] = []

    const makeClient = (): HerdrModelClient => ({
      getSnapshot: (): HerdrSnapshot => ({
        connection: 'connected',
        socketPath: '/tmp/herdr.sock',
        version: '0.1.23',
        coreName: 'local',
        features: [],
        terminals: [liveTerm],
        machines: [],
        docs: {},
        templates: [],
        herdrAppAvailable: false,
      }),
      get: async () => liveTerm,
      readScreen: async () => ({
        text: currentScreen,
        complete: true,
        how: 'screen',
        why: null,
      }),
      send: async (_t, text) => {
        writes.push(text)
        return { turn: 1, started: true, status: 'idle' }
      },
      keys: async (_t, keys) => {
        keyWrites.push([...keys])
        currentScreen = currentScreen.replace(
          '⏵⏵ bypass permissions on (shift+tab to cycle)',
          '⏸ plan mode on (shift+tab to cycle)',
        )
        return { turn: 1, status: 'idle' }
      },
      attach: async (opts, handlers) => {
        if (attachOverride) return attachOverride(opts, handlers)
        onAttachHook?.()
        queueMicrotask(() => {
          handlers.onData(Buffer.from(dimGhostStyled, 'utf8'))
        })
        return {
          terminal: liveTerm,
          automaticInput: false,
          resizeNotifications: false,
          write: () => {},
          resize: () => {},
          focus: () => {},
          ack: () => {},
          close: async () => {},
        }
      },
    })

    const service = new HerdrModelControlService({
      client: makeClient(),
      catalogOptions: { resolveBinary: () => null },
      pollIntervalMs: 5,
      confirmTimeoutMs: 60,
      modeStepDelayMs: 5,
      styledScreenIdleMs: 5,
      styledScreenTimeoutMs: 30,
      sleep: async () => {
        await Promise.resolve()
      },
    })
    const initialState = (await service.read('t-race'))!

    // 1. TOCTOU: terminal becomes working during readStyledScreen -> busy, zero writes
    onAttachHook = () => {
      liveTerm = makeTerminal('t-race', {
        status: { state: 'working', app: 'claude' },
      })
    }
    const busyRace = await service.apply({
      terminal: 't-race',
      binding: initialState.binding,
      change: { kind: 'mode', mode: 'plan' },
    })
    expect(busyRace.ok).toBe(false)
    if (!busyRace.ok) expect(busyRace.code).toBe('busy')
    expect(writes).toEqual([])
    expect(keyWrites).toEqual([])

    // 2. TOCTOU: foreground PID changes during readStyledScreen -> stale, zero writes
    liveTerm = makeTerminal('t-race')
    onAttachHook = () => {
      liveTerm = makeTerminal('t-race', {
        foreground: { pid: 99999, name: 'claude', argv: ['claude'] },
      })
    }
    const pidRace = await service.apply({
      terminal: 't-race',
      binding: initialState.binding,
      change: { kind: 'mode', mode: 'plan' },
    })
    expect(pidRace.ok).toBe(false)
    if (!pidRace.ok) expect(pidRace.code).toBe('stale')
    expect(keyWrites).toEqual([])

    // 3. TOCTOU: modal opens during readStyledScreen -> blocked, zero writes
    liveTerm = makeTerminal('t-race')
    currentScreen = dimGhostPlain()
    onAttachHook = () => {
      currentScreen =
        '────────────\n❯ \n────────────\nEnter to submit · Esc to exit'
    }
    const modalRace = await service.apply({
      terminal: 't-race',
      binding: initialState.binding,
      change: { kind: 'mode', mode: 'plan' },
    })
    expect(modalRace.ok).toBe(false)
    if (!modalRace.ok) expect(modalRace.code).toBe('blocked')
    expect(keyWrites).toEqual([])

    // 4. TOCTOU: user types a real draft during readStyledScreen -> draft_present, zero writes
    currentScreen = dimGhostPlain()
    onAttachHook = () => {
      currentScreen = [
        '────────────────────────────────────',
        '❯\u00a0real user draft typed mid-probe',
        '────────────────────────────────────',
        '  duplex-ai-extension main 10:00:01',
        '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
      ].join('\n')
    }
    const draftRace = await service.apply({
      terminal: 't-race',
      binding: initialState.binding,
      change: { kind: 'mode', mode: 'plan' },
    })
    expect(draftRace.ok).toBe(false)
    if (!draftRace.ok) expect(draftRace.code).toBe('draft_present')
    expect(keyWrites).toEqual([])

    // 5. Benign custom statusLine clock tick while composer body stays unchanged -> succeeds
    currentScreen = dimGhostPlain('10:00:00')
    onAttachHook = () => {
      currentScreen = dimGhostPlain('10:00:01')
    }
    const clockTickOk = await service.apply({
      terminal: 't-race',
      binding: initialState.binding,
      change: { kind: 'mode', mode: 'plan' },
    })
    expect(clockTickOk.ok).toBe(true)
    expect(keyWrites).toEqual([['shift+tab']])

    // 6. 256 KiB byte-cap truncation without a sync frame boundary fails closed (draft_present)
    keyWrites.length = 0
    onAttachHook = null
    currentScreen = dimGhostPlain()
    attachOverride = async (_opts, handlers) => {
      queueMicrotask(() => {
        const oversize = Buffer.alloc(260 * 1024, 'a')
        const head = Buffer.from(`${dimGhostStyled}\r\n`, 'utf8')
        head.copy(oversize, 0)
        handlers.onData(oversize)
      })
      return {
        terminal: liveTerm,
        automaticInput: false,
        resizeNotifications: false,
        write: () => {},
        resize: () => {},
        focus: () => {},
        ack: () => {},
        close: async () => {},
      }
    }
    const cappedRes = await service.apply({
      terminal: 't-race',
      binding: initialState.binding,
      change: { kind: 'mode', mode: 'plan' },
    })
    expect(cappedRes.ok).toBe(false)
    if (!cappedRes.ok) expect(cappedRes.code).toBe('draft_present')
    expect(keyWrites).toEqual([])

    // 7. Hanging client.attach() times out at styledScreenTimeoutMs AND closes late-resolving handle
    let lateCloseCount = 0
    let resolveLateAttach:
      | ((
          handle: Awaited<ReturnType<NonNullable<HerdrModelClient['attach']>>>,
        ) => void)
      | null = null
    const timerSpy = spyOn(globalThis, 'setTimeout')
    let keepProcessAlive: boolean | undefined
    attachOverride = () => {
      const hardTimerIndex = timerSpy.mock.calls.findLastIndex(
        ([, delay]) => delay === 30,
      )
      const timer = timerSpy.mock.results[hardTimerIndex]?.value
      keepProcessAlive = timer?.hasRef()
      return new Promise((resolve) => {
        resolveLateAttach = resolve
      })
    }
    const t0 = Date.now()
    const timeoutRes = await service
      .apply({
        terminal: 't-race',
        binding: initialState.binding,
        change: { kind: 'mode', mode: 'plan' },
      })
      .finally(() => timerSpy.mockRestore())
    expect(keepProcessAlive).toBe(false)
    expect(Date.now() - t0).toBeLessThan(250)
    expect(timeoutRes.ok).toBe(false)
    if (!timeoutRes.ok) expect(timeoutRes.code).toBe('draft_present')
    resolveLateAttach!({
      terminal: liveTerm,
      automaticInput: false,
      resizeNotifications: false,
      write: () => {},
      resize: () => {},
      focus: () => {},
      ack: () => {},
      close: async () => {
        lateCloseCount++
      },
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(lateCloseCount).toBe(1)

    // 8. dispose() while client.attach() is in-flight aborts immediately and closes late handle
    let disposeLateCloseCount = 0
    let resolveDisposeAttach:
      | ((
          handle: Awaited<ReturnType<NonNullable<HerdrModelClient['attach']>>>,
        ) => void)
      | null = null
    attachOverride = () =>
      new Promise((resolve) => {
        resolveDisposeAttach = resolve
      })
    const disposableService = new HerdrModelControlService({
      client: makeClient(),
      catalogOptions: { resolveBinary: () => null },
      styledScreenIdleMs: 5,
      styledScreenTimeoutMs: 5_000,
    })
    const dispState = (await disposableService.read('t-race'))!
    const t1 = Date.now()
    const inFlight = disposableService.apply({
      terminal: 't-race',
      binding: dispState.binding,
      change: { kind: 'mode', mode: 'plan' },
    })
    // Wait until attach is entered, then dispose
    await new Promise((r) => setTimeout(r, 10))
    disposableService.dispose()
    const disposedRes = await inFlight
    expect(Date.now() - t1).toBeLessThan(250)
    expect(disposedRes.ok).toBe(false)
    if (!disposedRes.ok) expect(disposedRes.code).toBe('failed')
    resolveDisposeAttach!({
      terminal: liveTerm,
      automaticInput: false,
      resizeNotifications: false,
      write: () => {},
      resize: () => {},
      focus: () => {},
      ack: () => {},
      close: async () => {
        disposeLateCloseCount++
      },
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(disposeLateCloseCount).toBe(1)
  })

  test('IPC dispatch validates getModelControl and applyModelChange', async () => {
    const calls: string[] = []
    const client = {
      getSnapshot: () => ({ terminals: [] }),
    } as unknown as HerdrClient
    const seen = new SeenTracker<HerdrTerminal>(async (addr) =>
      makeTerminal(addr),
    )
    const registry = new HerdrAttachRegistry()
    const sender = { id: 1, isDestroyed: () => false, sendEvent: () => {} }
    const extras = {
      modelControlService: {
        read: async (terminal: string, refresh?: boolean) => {
          calls.push(`read:${terminal}:${Boolean(refresh)}`)
          return null
        },
        apply: async (input: {
          terminal: string
          change: { kind: string }
        }) => {
          calls.push(`apply:${input.terminal}:${input.change.kind}`)
          return {
            ok: false as const,
            code: 'unsupported' as const,
            message: 'nope',
          }
        },
      },
    }

    await expect(
      dispatchHerdrRequest(
        client,
        seen,
        registry,
        sender,
        { method: 'getModelControl', terminal: 't1', refresh: 'yes' },
        undefined,
        extras,
      ),
    ).rejects.toThrow()

    await expect(
      dispatchHerdrRequest(
        client,
        seen,
        registry,
        sender,
        {
          method: 'applyModelChange',
          input: {
            terminal: 't1',
            binding: 'b1',
            change: { kind: 'model', model: 'bad model with spaces' },
          },
        },
        undefined,
        extras,
      ),
    ).rejects.toThrow()

    await expect(
      dispatchHerdrRequest(
        client,
        seen,
        registry,
        sender,
        {
          method: 'applyModelChange',
          input: {
            terminal: 't1',
            binding: 'b1',
            change: { kind: 'effort', effort: 'high\nrm -rf /' },
          },
        },
        undefined,
        extras,
      ),
    ).rejects.toThrow()

    // Rejects C1 8-bit CSI control character (\x9b)
    await expect(
      dispatchHerdrRequest(
        client,
        seen,
        registry,
        sender,
        {
          method: 'applyModelChange',
          input: {
            terminal: 't1',
            binding: 'b1',
            change: { kind: 'model', model: 'claude\u009b31m' },
          },
        },
        undefined,
        extras,
      ),
    ).rejects.toThrow()

    expect(
      await dispatchHerdrRequest(
        client,
        seen,
        registry,
        sender,
        { method: 'getModelControl', terminal: 't1', refresh: true },
        undefined,
        extras,
      ),
    ).toBeNull()

    expect(
      await dispatchHerdrRequest(
        client,
        seen,
        registry,
        sender,
        {
          method: 'applyModelChange',
          input: {
            terminal: 't1',
            binding: 'b1',
            change: { kind: 'mode', mode: 'plan' },
          },
        },
        undefined,
        extras,
      ),
    ).toEqual({ ok: false, code: 'unsupported', message: 'nope' })

    expect(calls).toEqual(['read:t1:true', 'apply:t1:mode'])
  })

  test('state=done terminals omit { if: "idle" } when sending slash commands and Agy cycles past Best-of-N with colon placeholders', async () => {
    const agyDone = makeTerminal('t-agy-done', {
      engine: 'agy',
      argv: ['agy'],
      foreground: { pid: 4100, name: 'agy', argv: ['agy'], cwd: '/repo' },
      status: { state: 'done', app: 'antigravity', msg: 'Finished turn' },
    })

    let modeIdx = 0
    let currentLabel = 'Gemini 4 Neon'
    let currentEffort = 'xhigh'
    const cycle: Array<{ placeholder: string; footerMode: string }> = [
      {
        placeholder:
          '> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)',
        footerMode: 'auto · ',
      },
      {
        placeholder: '> Plan mode: research & plan only (shift+tab to cycle)',
        footerMode: 'plan · ',
      },
      { placeholder: '>', footerMode: '' },
      {
        placeholder:
          '> Best-of-N mode: parallel arms, /model to pick models (shift+tab to cycle)',
        footerMode: 'best-of-n · ',
      },
      {
        placeholder:
          '> Accept-edits mode: file edits auto-approved (shift+tab to cycle)',
        footerMode: 'accept-edits · ',
      },
    ]

    const renderAgyScreen = () => {
      const m = cycle[modeIdx]!
      return [
        '────────────────────────────────────',
        m.placeholder,
        '────────────────────────────────────',
        `? for shortcuts        ${m.footerMode}${currentLabel} · ${currentEffort}`,
      ].join('\n')
    }

    const harness = createMockHarness({
      terminals: [agyDone],
      screens: renderAgyScreen,
      onSend: (_term, text, sendOpts) => {
        // Mirror real herdr-core v0.1.23 behavior: `{ if: 'idle' }` rejects `state=done`.
        if (sendOpts?.if === 'idle' && agyDone.status?.state === 'done') {
          throw new Error('t-agy-done is done, not idle')
        }
        if (text === '/effort medium') currentEffort = 'medium'
        if (text === '/model claude-opus-5-5') {
          currentLabel = 'Claude Opus 5.5'
          currentEffort = 'high'
        }
      },
      onKeys: (_term, keys) => {
        if (keys[0] === 'shift+tab') {
          modeIdx = (modeIdx + 1) % cycle.length
        }
      },
    })

    const initial = (await harness.service.read('t-agy-done'))!
    expect(initial.current).toEqual({
      model: 'gemini-4-neon',
      effort: 'xhigh',
      mode: 'auto',
    })

    // 1. Effort switch succeeds on state=done without sending `{ if: 'idle' }`
    const effortRes = await harness.service.apply({
      terminal: 't-agy-done',
      binding: initial.binding,
      change: { kind: 'effort', effort: 'medium' },
    })
    expect(effortRes.ok).toBe(true)
    if (effortRes.ok) expect(effortRes.state.current.effort).toBe('medium')
    expect(harness.sends[0]).toEqual({
      terminal: 't-agy-done',
      text: '/effort medium',
      opts: undefined,
    })

    // 2. Model switch succeeds on state=done
    const modelRes = await harness.service.apply({
      terminal: 't-agy-done',
      binding: initial.binding,
      change: { kind: 'model', model: 'claude-opus-5-5' },
    })
    expect(modelRes.ok).toBe(true)
    if (modelRes.ok) {
      expect(modelRes.state.current.model).toBe('claude-opus-5-5')
    }

    // 3. Mode cycle steps cleanly across default + best-of-n to reach accept-edits
    const modeRes = await harness.service.apply({
      terminal: 't-agy-done',
      binding: initial.binding,
      change: { kind: 'mode', mode: 'accept-edits' },
    })
    expect(modeRes.ok).toBe(true)
    if (modeRes.ok) expect(modeRes.state.current.mode).toBe('accept-edits')

    // 4. Fail-closed on state=done if terminal flips to working before send
    let getCount = 0
    const raceTerm = makeTerminal('t-claude-done-race', {
      status: { state: 'done', app: 'claude' },
    })
    const raceScreen = [
      '────────────────────────────────────',
      '❯ ',
      '────────────────────────────────────',
      '? for shortcuts',
    ].join('\n')
    const raceHarness = createMockHarness({
      terminals: [raceTerm],
      screens: () => raceScreen,
      meta: () => {
        // Terminal flips to working while reading baseline transcript meta before send
        getCount++
        if (getCount >= 2) {
          raceTerm.status = { state: 'working', app: 'claude' }
        }
        return { model: 'flashway/claude-opus-5-5', effort: 'high' }
      },
    })
    const raceInit = (await raceHarness.service.read('t-claude-done-race'))!
    const raceRes = await raceHarness.service.apply({
      terminal: 't-claude-done-race',
      binding: raceInit.binding,
      change: { kind: 'effort', effort: 'medium' },
    })
    expect(raceRes.ok).toBe(false)
    if (!raceRes.ok) expect(raceRes.code).toBe('busy')
    expect(raceHarness.sends).toHaveLength(0)
  })

  test('Vela: switches model (/model) and thinking (/thinking), disables effort for non-reasoning models, rejects mode, and bails on SearchSelect', async () => {
    let screen = [
      '────────────────────────────────────────────────',
      '',
      '────────────────────────────────────────────────',
      ' ~/codes/vela · 20261218-153000-a1b2',
      ' ↑1.2k ↓340 $0.08 12%     anthropic/claude-sonnet-4-5 · medium',
    ].join('\n')
    let triggerSelector = false
    let clampEffort = false

    const velaTerm = makeTerminal('t-vela', {
      engine: 'vela',
      argv: ['vela'],
      status: { state: 'idle', app: 'vela' },
      foreground: { pid: 2100, name: 'vela', argv: ['vela'], cwd: '/repo' },
    })

    const { service, sends, keyCalls } = createMockHarness({
      terminals: [velaTerm],
      screens: () => screen,
      onSend: (_t, text) => {
        if (text === '/model openai/gpt-5.4') {
          if (triggerSelector) {
            screen = [
              '───',
              ' Select Model',
              ' Search: ',
              ' → anthropic/claude-sonnet-4-5 ✓',
              ' Type to search · ↑↓ navigate · Enter switch session · Esc cancel',
              ' ~/codes/vela · 20261218-153000-a1b2',
              ' ↑1.2k ↓340 $0.08 12%     anthropic/claude-sonnet-4-5 · medium',
            ].join('\n')
          } else {
            screen = [
              '[model] Session now uses openai/gpt-5.4',
              '────────────────────────────────────────────────',
              '',
              '────────────────────────────────────────────────',
              ' ~/codes/vela · 20261218-153000-a1b2',
              ' ↑1.2k ↓340 $0.08 12%     openai/gpt-5.4 · medium · ChatGPT plan',
            ].join('\n')
          }
        } else if (text === '/model openai/gpt-4o-mini') {
          screen = [
            '[model] Session now uses openai/gpt-4o-mini',
            '────────────────────────────────────────────────',
            '',
            '────────────────────────────────────────────────',
            ' ~/codes/vela · 20261218-153000-a1b2',
            ' ↑1.2k ↓340 $0.08 12%     openai/gpt-4o-mini · off',
          ].join('\n')
        } else if (text === '/thinking high') {
          screen = [
            '[thinking] Session now uses: high',
            '────────────────────────────────────────────────',
            '',
            '────────────────────────────────────────────────',
            ' ~/codes/vela · 20261218-153000-a1b2',
            ' ↑1.2k ↓340 $0.08 12%     openai/gpt-5.4 · high · ChatGPT plan',
          ].join('\n')
        } else if (text === '/thinking max' && clampEffort) {
          screen = [
            '[thinking] openai/gpt-5.4 does not support max; using xhigh (switching to a model that supports max uses it)',
            '────────────────────────────────────────────────',
            '',
            '────────────────────────────────────────────────',
            ' ~/codes/vela · 20261218-153000-a1b2',
            ' ↑1.2k ↓340 $0.08 12%     openai/gpt-5.4 · xhigh · ChatGPT plan',
          ].join('\n')
        }
      },
    })

    const s0 = (await service.read('t-vela'))!
    expect(s0.via).toBe('vela')
    expect(s0.capabilities).toEqual({
      model: 'live',
      effort: 'live',
      mode: 'unsupported',
    })
    expect(s0.persistsDefault).toBe(false)
    expect(s0.current).toEqual({
      model: 'anthropic/claude-sonnet-4-5',
      effort: 'medium',
      mode: null,
    })

    // Mode switch is rejected as unsupported
    const modeRes = await service.apply({
      terminal: 't-vela',
      binding: s0.binding,
      change: { kind: 'mode', mode: 'plan' },
    })
    expect(modeRes).toMatchObject({ ok: false, code: 'unsupported' })

    // Unexpected SearchSelect bails out immediately with Esc
    triggerSelector = true
    const bailRes = await service.apply({
      terminal: 't-vela',
      binding: s0.binding,
      change: { kind: 'model', model: 'openai/gpt-5.4' },
    })
    expect(bailRes).toMatchObject({ ok: false, code: 'failed' })
    expect(keyCalls).toEqual([{ terminal: 't-vela', keys: ['esc'] }])

    // Reset screen to idle and perform clean model + thinking switches
    triggerSelector = false
    screen = [
      '────────────────────────────────────────────────',
      '',
      '────────────────────────────────────────────────',
      ' ~/codes/vela · 20261218-153000-a1b2',
      ' ↑1.2k ↓340 $0.08 12%     anthropic/claude-sonnet-4-5 · medium',
    ].join('\n')

    const mRes = await service.apply({
      terminal: 't-vela',
      binding: s0.binding,
      change: { kind: 'model', model: 'openai/gpt-5.4' },
    })
    expect(mRes.ok).toBe(true)
    if (mRes.ok) {
      expect(mRes.applied).toBe(true)
      expect(mRes.state.current.model).toBe('openai/gpt-5.4')
    }

    const eRes = await service.apply({
      terminal: 't-vela',
      binding: s0.binding,
      change: { kind: 'effort', effort: 'high' },
    })
    expect(eRes.ok).toBe(true)
    if (eRes.ok) {
      expect(eRes.applied).toBe(true)
      expect(eRes.state.current.effort).toBe('high')
    }

    // Unsupported effort notice fails fast instead of timing out
    clampEffort = true
    const clampRes = await service.apply({
      terminal: 't-vela',
      binding: s0.binding,
      change: { kind: 'effort', effort: 'max' },
    })
    expect(clampRes.ok).toBe(false)
    if (!clampRes.ok) {
      expect(clampRes.code).toBe('unsupported')
      expect(clampRes.message).toContain('does not support max; using xhigh')
    }

    // Switching to non-reasoning model disables effort capability
    const nonReasonRes = await service.apply({
      terminal: 't-vela',
      binding: s0.binding,
      change: { kind: 'model', model: 'openai/gpt-4o-mini' },
    })
    expect(nonReasonRes.ok).toBe(true)
    if (nonReasonRes.ok) {
      expect(nonReasonRes.state.capabilities.effort).toBe('unsupported')
    }

    expect(sends.map((s) => s.text)).toEqual([
      '/model openai/gpt-5.4',
      '/model openai/gpt-5.4',
      '/thinking high',
      '/thinking max',
      '/model openai/gpt-4o-mini',
    ])
  })

  test('Vela: omits { if: "idle" } when terminal reports OSC 7501 state=done after a finished turn', async () => {
    const velaDone = makeTerminal('t-vela-done', {
      engine: 'vela',
      argv: ['vela'],
      foreground: { pid: 5100, name: 'vela', argv: ['vela'], cwd: '/repo' },
      status: { state: 'done', app: 'vela' },
    })
    let screen = [
      '────────────────────────────────────────────────',
      '',
      '────────────────────────────────────────────────',
      ' ~/codes/vela · 20261218-153000-a1b2',
      ' ↑1.2k ↓340 $0.08 12%     anthropic/claude-sonnet-4-5 · medium',
    ].join('\n')
    const { service, sends } = createMockHarness({
      terminals: [velaDone],
      screens: () => screen,
      onSend: (_term, text, sendOpts) => {
        if (sendOpts?.if === 'idle' && velaDone.status?.state === 'done') {
          throw new Error('t-vela-done is done, not idle')
        }
        if (text === '/model openai/gpt-5.4') {
          screen = [
            '────────────────────────────────────────────────',
            '',
            '────────────────────────────────────────────────',
            ' ~/codes/vela · 20261218-153000-a1b2',
            ' ↑1.2k ↓340 $0.08 12%     openai/gpt-5.4 · medium',
          ].join('\n')
        }
      },
    })
    const initial = (await service.read('t-vela-done'))!
    const res = await service.apply({
      terminal: 't-vela-done',
      binding: initial.binding,
      change: { kind: 'model', model: 'openai/gpt-5.4' },
    })
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.state.current.model).toBe('openai/gpt-5.4')
    expect(sends).toEqual([
      {
        terminal: 't-vela-done',
        text: '/model openai/gpt-5.4',
        opts: undefined,
      },
    ])
  })

  test('Claude: auto-dismisses usage-limit menu with Esc before executing /model switch', async () => {
    const limitScreen = [
      'You hit your 5-hour usage limit.',
      'What do you want to do?',
      '❯ 1. Stop and wait for limit to reset',
      '  2. Switch to extra usage',
      'Enter to confirm · Esc to cancel',
    ].join('\n')
    const idleScreen = '────────────\n❯ \n────────────\n? for shortcuts'
    let screen = limitScreen
    let activeModel = 'flashway/claude-opus-5-5'
    const claudeTerm = makeTerminal('t-claude-limit', {
      status: { state: 'blocked', app: 'claude-code', kind: 'permission' },
    })

    const { service, keyCalls, sends } = createMockHarness({
      terminals: [claudeTerm],
      screens: () => screen,
      meta: () => ({ model: activeModel, effort: 'high' }),
      onKeys: (_t, keys) => {
        if (keys.includes('esc') && screen === limitScreen) {
          screen = idleScreen
          claudeTerm.status = { state: 'idle', app: 'claude-code' }
        }
      },
      onSend: (_t, text) => {
        if (text === '/model flashway/claude-sonnet-5-5') {
          activeModel = 'flashway/claude-sonnet-5-5'
          screen = [
            'Set model to `flashway/claude-sonnet-5-5` (Claude Sonnet 5.5 · Flashway)',
            '────────────',
            '❯ ',
            '────────────',
            '? for shortcuts',
          ].join('\n')
        }
      },
    })

    const state = (await service.read('t-claude-limit'))!
    const res = await service.apply({
      terminal: 't-claude-limit',
      binding: state.binding,
      change: { kind: 'model', model: 'flashway/claude-sonnet-5-5' },
    })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.state.current.model).toBe('flashway/claude-sonnet-5-5')
    }
    expect(keyCalls.some((k) => k.keys.includes('esc'))).toBe(true)
    expect(sends.map((s) => s.text)).toContain(
      '/model flashway/claude-sonnet-5-5',
    )
  })
})
