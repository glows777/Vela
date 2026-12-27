import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Page } from 'playwright'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import tokensJson from '../design/tokens.json'
import { getBuiltinHerdrCommands } from '../src/main/herdr/slash-commands.ts'
import {
  formatContextTokens,
  formatContextTooltip,
  HerdrContextRing,
} from '../src/renderer/herdr/herdr-context-ring.tsx'
import {
  parseLeadingSlashCommandName,
  toHerdrSlashMenuItems,
} from '../src/renderer/herdr/use-herdr-commands.ts'
import {
  buildNewAgentPrefillForTerminal,
  matchHerdrShortcut,
} from '../src/renderer/herdr/use-herdr-shortcuts.ts'
import type { DesktopBridge, SettingsState } from '../src/shared/bridge.ts'
import type {
  HerdrContextUsage,
  HerdrSlashCommand,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'
import type {
  HerdrModelChangeInput,
  HerdrModelChangeResult,
  HerdrModelState,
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
    labels: { 'herdr.space': 'sp-alpha', 'vela.gui': '1' },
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

describe('HerdrContextRing, slash command helpers, and shortcut classifier', () => {
  test('formats context token readouts, tooltips, and tone shifts at >= 80%', () => {
    expect(formatContextTokens(850)).toBe('850')
    expect(formatContextTokens(4_200)).toBe('4.2k')
    expect(formatContextTokens(113_420)).toBe('113k')
    expect(formatContextTokens(999_499)).toBe('999k')
    expect(formatContextTokens(999_500)).toBe('1M')
    expect(formatContextTokens(1_250_000)).toBe('1.3M')
    expect(
      formatContextTooltip({
        usedTokens: 113_420,
        maxTokens: 200_000,
        percent: 56,
      }),
    ).toBe('Context: 113,420 / 200,000 (56%)')
    expect(
      formatContextTooltip({
        usedTokens: 42_000,
        maxTokens: null,
        percent: null,
      }),
    ).toBe('Context: 42,000 tokens')

    expect(renderToStaticMarkup(createElement(HerdrContextRing, {}))).toBe('')

    const normalHtml = renderToStaticMarkup(
      createElement(HerdrContextRing, {
        usage: { usedTokens: 113_420, maxTokens: 200_000, percent: 56 },
      }),
    )
    expect(normalHtml).toContain('data-herdr-context-ring="true"')
    expect(normalHtml).toContain('data-context-tone="normal"')
    expect(normalHtml).toContain('var(--vela-teal)')
    expect(normalHtml).toContain('113k')
    expect(normalHtml).toContain('56%')

    const highHtml = renderToStaticMarkup(
      createElement(HerdrContextRing, {
        usage: { usedTokens: 168_000, maxTokens: 200_000, percent: 84 },
      }),
    )
    expect(highHtml).toContain('data-context-tone="high"')
    expect(highHtml).toContain('var(--vela-accent)')

    const unknownMaxHtml = renderToStaticMarkup(
      createElement(HerdrContextRing, {
        usage: { usedTokens: 42_000, maxTokens: null, percent: null },
      }),
    )
    expect(unknownMaxHtml).toContain('42k')
    expect(unknownMaxHtml).not.toContain('%')
    expect(unknownMaxHtml).not.toContain('<button')

    const clickableHtml = renderToStaticMarkup(
      createElement(HerdrContextRing, {
        usage: { usedTokens: 113_420, maxTokens: 200_000, percent: 56 },
        onCompact: () => {},
      }),
    )
    expect(clickableHtml).toContain('<button')
    expect(clickableHtml).toContain('data-context-compact="true"')
    expect(clickableHtml).toContain('Click to compact context (/compact)')
  })

  test('maps HerdrSlashCommands alongside /btw & /side with crisp categories', () => {
    expect(parseLeadingSlashCommandName('/login')).toBe('login')
    expect(parseLeadingSlashCommandName('  /MCP  status')).toBe('mcp')
    expect(parseLeadingSlashCommandName('hello /login')).toBeNull()

    const items = toHerdrSlashMenuItems(
      [
        {
          name: 'compact',
          description: 'Compact context',
          source: 'builtin',
        },
        {
          name: 'login',
          description: 'Sign in',
          source: 'builtin',
          opensTerminal: true,
        },
        {
          name: 'ship-it',
          description: 'Ship PR',
          source: 'skill',
        },
        {
          name: 'standup',
          description: 'Daily summary',
          source: 'prompt',
        },
      ],
      true,
    )
    expect(items.map((i) => `${i.name}:${i.category}`)).toEqual([
      'btw:session',
      'side:session',
      'ui:prompt',
      'compact:builtin',
      'login:terminal',
      'ship-it:skill',
      'standup:prompt',
    ])
  })

  test('classifies Herdr shortcuts for macOS and Linux/Win with strict guards', () => {
    const baseEvent = {
      key: 'm',
      metaKey: false,
      ctrlKey: false,
      shiftKey: true,
      altKey: false,
      defaultPrevented: false,
      isComposing: false,
      repeat: false,
    }
    const macCtx = {
      isMac: true,
      hasOpenDialog: false,
      inEmptyComposer: false,
      slashMenuOpen: false,
    }
    const linuxCtx = { ...macCtx, isMac: false }

    expect(
      matchHerdrShortcut({ ...baseEvent, metaKey: true, key: 'M' }, macCtx),
    ).toBe('open-model')
    expect(
      matchHerdrShortcut({ ...baseEvent, metaKey: true, key: 'T' }, macCtx),
    ).toBe('open-effort')
    expect(
      matchHerdrShortcut({ ...baseEvent, metaKey: true, key: 'A' }, macCtx),
    ).toBe('open-mode')
    expect(
      matchHerdrShortcut({ ...baseEvent, metaKey: true, key: 'N' }, macCtx),
    ).toBe('new-agent')
    // Non-macOS uses Ctrl+Shift instead of Meta+Shift
    expect(
      matchHerdrShortcut({ ...baseEvent, ctrlKey: true, key: 'M' }, linuxCtx),
    ).toBe('open-model')
    expect(
      matchHerdrShortcut({ ...baseEvent, metaKey: true, key: 'M' }, linuxCtx),
    ).toBeNull()
    // Guarded during composition or open modal dialog
    expect(
      matchHerdrShortcut(
        { ...baseEvent, metaKey: true, isComposing: true },
        macCtx,
      ),
    ).toBeNull()
    expect(
      matchHerdrShortcut(
        { ...baseEvent, metaKey: true },
        { ...macCtx, hasOpenDialog: true },
      ),
    ).toBeNull()
    // Shift+Tab cycles mode only when composer is focused, empty, and slash menu closed
    const shiftTab = { ...baseEvent, key: 'Tab', shiftKey: true }
    expect(
      matchHerdrShortcut(shiftTab, { ...macCtx, inEmptyComposer: true }),
    ).toBe('cycle-mode')
    expect(
      matchHerdrShortcut(shiftTab, { ...macCtx, inEmptyComposer: false }),
    ).toBeNull()
    expect(
      matchHerdrShortcut(shiftTab, {
        ...macCtx,
        inEmptyComposer: true,
        slashMenuOpen: true,
      }),
    ).toBeNull()

    const prefill = buildNewAgentPrefillForTerminal(
      makeTerminal('buildbox/t9', {
        machine: 'buildbox',
        cwd: '/srv/app',
        labels: { 'herdr.space': 'sp-remote' },
      }),
    )
    expect(prefill).toEqual({
      machine: 'buildbox',
      cwd: '/srv/app',
      spaceId: 'sp-remote',
    })

    // With snapshot: remote terminal inside local docs[''] space MUST NOT leak local spaceId,
    // while spaceless local background agent matched by cwd preserves realSpaceId.
    const remoteInLocalDoc = makeTerminal('buildbox/t9', {
      machine: 'buildbox',
      cwd: '/srv/app',
      labels: { 'vela.gui': '1' },
    })
    const spacelessBg = makeTerminal('t-bg', {
      machine: null,
      cwd: '/fixture/vela/packages/core',
      labels: { 'vela.gui': '1' },
    })
    const remoteInRemoteDoc = makeTerminal('buildbox/t10', {
      machine: 'buildbox',
      cwd: '/srv/real',
      labels: { 'vela.gui': '1' },
    })
    const prefillSnapshot: HerdrSnapshot = {
      connection: 'connected',
      socketPath: '/tmp/test.sock',
      version: '0.1',
      coreName: 'herdr',
      features: [],
      terminals: [remoteInLocalDoc, spacelessBg, remoteInRemoteDoc],
      machines: [
        {
          name: 'buildbox',
          target: 'buildbox',
          id: 'm1',
          host: 'buildbox',
          version: '0.1',
          state: 'connected',
          session: null,
          temporary: false,
          via: false,
          since_ms: null,
          why: null,
        },
      ],
      docs: {
        '': {
          machine: null,
          version: 1,
          spaces: [
            {
              id: 'sp-local-only',
              name: 'Local Space',
              folder: '/fixture/vela',
              tabs: [
                {
                  id: 'tab-l',
                  name: 'Tab',
                  terminals: ['buildbox/t9'],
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
              id: 'sp-remote-real',
              name: 'Remote Space',
              folder: '/srv/real',
              tabs: [
                {
                  id: 'tab-r',
                  name: 'Tab',
                  terminals: ['buildbox/t10'],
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
    expect(
      buildNewAgentPrefillForTerminal(remoteInLocalDoc, prefillSnapshot),
    ).toEqual({
      machine: 'buildbox',
      cwd: '/srv/app',
    })
    expect(
      buildNewAgentPrefillForTerminal(spacelessBg, prefillSnapshot),
    ).toEqual({
      machine: null,
      cwd: '/fixture/vela/packages/core',
      spaceId: 'sp-local-only',
    })
    expect(
      buildNewAgentPrefillForTerminal(remoteInRemoteDoc, prefillSnapshot),
    ).toEqual({
      machine: 'buildbox',
      cwd: '/srv/real',
      spaceId: 'sp-remote-real',
    })
  })

  test('new and touched files obey token rules and line ceilings', () => {
    const desktopRoot = resolve(import.meta.dir, '..')
    const knownTokens = new Set(Object.keys(tokensJson.tokens))
    const files: Array<[string, number]> = [
      ['src/main/herdr/ipc-dispatch.ts', 790],
      ['src/main/herdr/slash-commands.ts', 800],
      ['src/renderer/herdr/herdr-context-ring.tsx', 800],
      ['src/renderer/herdr/use-herdr-commands.ts', 800],
      ['src/renderer/herdr/use-herdr-shortcuts.ts', 800],
      ['src/renderer/herdr/herdr-model-picker.tsx', 700],
      ['src/renderer/herdr/herdr-chat-view.tsx', 760],
      ['src/renderer/herdr/terminal-pane.tsx', 800],
      ['src/main/herdr/vela-remote.ts', 800],
      ['src/main/runtime-listing.ts', 800],
    ]
    for (const [rel, maxLines] of files) {
      const src = readFileSync(resolve(desktopRoot, rel), 'utf8')
      const lineCount = src.endsWith('\n')
        ? src.split('\n').length - 1
        : src.split('\n').length
      expect(lineCount).toBeLessThanOrEqual(maxLines)
      for (const match of src.matchAll(/var\(\s*(--[\w-]+)/g)) {
        expect(knownTokens.has(match[1]!.slice(2))).toBe(true)
      }
      if (rel.startsWith('src/renderer/')) {
        expect(src).not.toMatch(/from\s+['"](?:bun:|node:|electron['"/])/)
      }
    }
  })
})

type CmdContextTestHarness = {
  sendCalls: Array<{ terminal: string; text: string }>
  applyCalls: HerdrModelChangeInput[]
  listCommandsCalls: string[]
  pushUsage(address: string, usage?: HerdrContextUsage): void
  pushSystemNotice(address: string, seq: number, text: string): void
  setFailNextSend(message: string | null): void
  addLaunchedTerminalToSnapshot(address: string): void
}

declare global {
  interface Window {
    __herdrCmdCtxTest?: CmdContextTestHarness
  }
}

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

test('HerdrContextRing, / commands + Skills + TUI auto-drawer, and global Herdr shortcuts work end-to-end in Electron', async () => {
  const now = Date.UTC(2026, 11, 18, 6, 0, 0)
  const terminals: HerdrTerminal[] = [
    makeTerminal('t-claude', {
      title: 'Claude Workspace',
      cwd: '/fixture/vela-app',
      labels: { 'herdr.space': 'sp-vela', 'vela.gui': '1' },
    }),
    makeTerminal('t-pi', {
      engine: 'pi',
      argv: ['pi'],
      title: 'Pi Local',
      cwd: '/fixture/pi-app',
      status: { state: 'idle', app: 'pi' },
      labels: { 'herdr.space': 'sp-vela', 'vela.gui': '1' },
    }),
    makeTerminal('t-agy', {
      engine: 'agy',
      argv: ['agy'],
      title: 'Agy Clean',
      cwd: '/fixture/agy-app',
      status: { state: 'idle', app: 'agy' },
      labels: { 'herdr.space': 'sp-vela', 'vela.gui': '1' },
    }),
    makeTerminal('t-vela', {
      engine: 'vela',
      argv: ['vela'],
      title: 'Vela Fresh',
      cwd: '/fixture/vela-app',
      turn: 0,
      status: { state: 'idle', app: 'vela' },
      labels: {
        'herdr.space': 'sp-vela',
        'vela.gui': '1',
        'vela.session': 'vela:id:sess-vela',
      },
    }),
  ]

  const herdrSnapshot: HerdrSnapshot = {
    connection: 'connected',
    socketPath: '/tmp/herdr-cmd-ctx.sock',
    version: '0.1.0',
    coreName: 'herdr-test',
    features: ['automatic_input'],
    terminals,
    machines: [],
    docs: {
      '': {
        machine: null,
        version: 1,
        spaces: [
          {
            id: 'sp-vela',
            name: 'Vela Workspace',
            folder: '/fixture/vela-app',
            tabs: [
              {
                id: 'tab-1',
                name: 'Agents',
                terminals: ['t-claude', 't-pi', 't-agy', 't-vela'],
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

  const claudeModelState: HerdrModelState = {
    terminal: 't-claude',
    via: 'claude',
    binding: 'bind-c1',
    capabilities: { model: 'live', effort: 'live', mode: 'live' },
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
    ],
    efforts: ['low', 'medium', 'high', 'max'],
    defaultEffort: 'medium',
    modes: [
      { id: 'default', label: 'Default' },
      { id: 'acceptEdits', label: 'Accept edits' },
      { id: 'plan', label: 'Plan' },
    ],
    current: {
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      mode: 'default',
    },
    persistsDefault: true,
  }

  const claudeCommands: HerdrSlashCommand[] = [
    {
      name: 'compact',
      description: 'Compact conversation context',
      source: 'builtin',
    },
    {
      name: 'login',
      description: 'Sign in or switch Anthropic account',
      source: 'builtin',
      opensTerminal: true,
    },
    {
      name: 'mcp',
      description: 'Manage MCP server connections',
      source: 'builtin',
      opensTerminal: true,
    },
    {
      name: 'memory',
      description: 'View or edit CLAUDE.md memory files',
      source: 'builtin',
    },
    {
      name: 'ship-it',
      description: 'Verify checks and open PR',
      source: 'skill',
    },
    {
      name: 'daily-standup',
      description: 'Summarize today’s commits',
      source: 'prompt',
    },
  ]

  const velaCommands: HerdrSlashCommand[] = [
    ...getBuiltinHerdrCommands('vela'),
    {
      name: 'skill:ship-it',
      description: 'Verify checks and open PR',
      source: 'skill',
    },
  ]

  await page.addInitScript(
    ({
      settings,
      snapshot,
      modelState,
      commands,
      velaCmds,
      nowMs,
    }: {
      settings: SettingsState
      snapshot: HerdrSnapshot
      modelState: HerdrModelState
      commands: HerdrSlashCommand[]
      velaCmds: HerdrSlashCommand[]
      nowMs: number
    }) => {
      const sendCalls: Array<{ terminal: string; text: string }> = []
      const applyCalls: HerdrModelChangeInput[] = []
      const listCommandsCalls: string[] = []
      const snapshotListeners = new Set<(snap: HerdrSnapshot) => void>()
      const transcriptListeners = new Set<
        (state: HerdrTranscriptState) => void
      >()
      const liveSnapshot = structuredClone(snapshot)
      const pendingRunTerminals = new Map<string, HerdrTerminal>()
      let failNextSend: string | null = null
      const liveModel = structuredClone(modelState)
      const usageByAddress = new Map<string, HerdrContextUsage | undefined>([
        ['t-claude', { usedTokens: 113_420, maxTokens: 200_000, percent: 56 }],
        ['t-pi', { usedTokens: 42_000, maxTokens: null, percent: null }],
        ['t-agy', undefined],
        ['t-vela', { usedTokens: 84_000, maxTokens: 200_000, percent: 42 }],
      ])
      const extraMessagesByAddress = new Map<
        string,
        Array<{
          id: string
          sessionId: string
          role: 'user' | 'assistant' | 'system'
          text: string
          createdAt: string
        }>
      >()

      const buildTranscript = (address: string): HerdrTranscriptState => {
        const term =
          liveSnapshot.terminals.find((t) => t.address === address) ??
          pendingRunTerminals.get(address)
        const usage = usageByAddress.get(address)
        if (address === 't-vela') {
          const extras = extraMessagesByAddress.get(address) ?? []
          return {
            terminal: address,
            binding: {
              kind: 'vela-rpc',
              engine: 'vela',
              sessionId: 'sess-vela',
              source: 'label',
            },
            messages: [...extras],
            model: 'anthropic/claude-sonnet-4-5',
            ...(usage ? { contextUsage: usage } : {}),
            hasEarlier: false,
            totalLines: extras.length,
          }
        }
        const engine = (term?.engine ?? 'claude') as
          | 'claude'
          | 'pi'
          | 'agy'
          | 'codex'
        return {
          terminal: address,
          binding: {
            kind: 'file',
            engine,
            sessionId: `sess-${address}`,
            source: 'label',
          },
          messages: [
            {
              id: `${address}-m1`,
              sessionId: `sess-${address}`,
              role: 'user',
              text: 'Inspect repo state',
              createdAt: new Date(nowMs - 5_000).toISOString(),
            },
            {
              id: `${address}-m2`,
              sessionId: `sess-${address}`,
              role: 'assistant',
              text: 'Ready to help.',
              createdAt: new Date(nowMs - 2_000).toISOString(),
            },
          ],
          model: address === 't-claude' ? 'claude-sonnet-4-6' : undefined,
          ...(usage ? { contextUsage: usage } : {}),
          hasEarlier: false,
          totalLines: 2,
        }
      }

      window.__herdrCmdCtxTest = {
        sendCalls,
        applyCalls,
        listCommandsCalls,
        pushUsage(address, usage) {
          usageByAddress.set(address, usage)
          const next = buildTranscript(address)
          for (const listener of transcriptListeners) listener(next)
        },
        pushSystemNotice(address, seq, text) {
          const list = extraMessagesByAddress.get(address) ?? []
          list.push({
            id: `notify:${seq}`,
            sessionId: `sess-${address}`,
            role: 'system',
            text,
            createdAt: new Date(nowMs + seq * 1_000).toISOString(),
          })
          extraMessagesByAddress.set(address, list)
          const next = buildTranscript(address)
          for (const listener of transcriptListeners) listener(next)
        },
        setFailNextSend(message) {
          failNextSend = message
        },
        addLaunchedTerminalToSnapshot(address) {
          const pending = pendingRunTerminals.get(address)
          if (!pending) return
          if (!liveSnapshot.terminals.some((t) => t.address === address)) {
            liveSnapshot.terminals.push(pending)
          }
          const copy = structuredClone(liveSnapshot)
          for (const listener of snapshotListeners) listener(copy)
        },
      }

      const herdrBridge = {
        getSnapshot: async () => structuredClone(liveSnapshot),
        onSnapshot: (listener: (snap: HerdrSnapshot) => void) => {
          snapshotListeners.add(listener)
          return () => snapshotListeners.delete(listener)
        },
        reconnect: async () => {},
        run: async (input: { cwd?: string; name?: string }) => {
          const launched: HerdrTerminal = {
            ...structuredClone(liveSnapshot.terminals[0]!),
            address: 't-launched',
            name: input.name ?? 't-launched',
            title: input.name || 'Launched Claude',
            cwd: input.cwd || '/fixture/vela-app',
            identity: 'id-t-launched',
          }
          // Deliberately withhold from liveSnapshot.terminals until addLaunchedTerminalToSnapshot runs.
          pendingRunTerminals.set('t-launched', launched)
          return structuredClone(launched)
        },
        get: async (addr: string) =>
          (liveSnapshot.terminals.find((t) => t.address === addr) ??
            pendingRunTerminals.get(addr))!,
        kill: async (addr: string) =>
          liveSnapshot.terminals.find((t) => t.address === addr)!,
        rm: async () => {},
        label: async (addr: string) =>
          liveSnapshot.terminals.find((t) => t.address === addr)!,
        rename: async (addr: string) =>
          liveSnapshot.terminals.find((t) => t.address === addr)!,
        markSeen: async () => {},
        markUnread: async () => {},
        setPinned: async (addr: string) =>
          liveSnapshot.terminals.find((t) => t.address === addr)!,
        send: async (terminal: string, text: string) => {
          if (failNextSend) {
            const msg = failNextSend
            failNextSend = null
            throw new Error(msg)
          }
          sendCalls.push({ terminal, text })
          return { turn: 2, started: true, status: 'working' }
        },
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
          terminal: (liveSnapshot.terminals.find(
            (t) => t.address === opts.terminal,
          ) ?? pendingRunTerminals.get(opts.terminal))!,
          automaticInput: true,
          resizeNotifications: true,
          write: () => {},
          resize: () => {},
          focus: () => {},
          ack: () => {},
          close: async () => {},
        }),
        getTranscript: async (addr: string) => buildTranscript(addr),
        unwatchTranscript: async () => {},
        loadEarlierTranscript: async (addr: string) => buildTranscript(addr),
        listTranscriptCandidates: async () => [],
        bindTranscript: async (addr: string) => buildTranscript(addr),
        onTranscriptUpdate: (
          listener: (state: HerdrTranscriptState) => void,
        ) => {
          transcriptListeners.add(listener)
          return () => transcriptListeners.delete(listener)
        },
        onLivePreview: () => () => {},
        getApproval: async () => null,
        resolveApproval: async () => ({
          ok: true as const,
          via: 'keys' as const,
        }),
        setActiveTerminal: async () => {},
        onNavigateTerminal: () => () => {},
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
        getModelControl: async (addr: string) =>
          addr === 't-claude' ? structuredClone(liveModel) : null,
        applyModelChange: async (
          input: HerdrModelChangeInput,
        ): Promise<HerdrModelChangeResult> => {
          applyCalls.push(structuredClone(input))
          if (input.change.kind === 'mode') {
            liveModel.current.mode = input.change.mode
          }
          return { ok: true, applied: true, state: structuredClone(liveModel) }
        },
        listCommands: async (addr: string) => {
          listCommandsCalls.push(addr)
          if (!liveSnapshot.terminals.some((t) => t.address === addr)) {
            return []
          }
          if (addr === 't-vela') return structuredClone(velaCmds)
          return addr === 't-claude' || addr === 't-launched'
            ? structuredClone(commands)
            : []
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
      modelState: claudeModelState,
      commands: claudeCommands,
      velaCmds: velaCommands,
      nowMs: now,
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

    // 1. Open Claude GUI chat -> Context Usage Ring shows 113k · 56% with clickable compact tooltip and normal tone.
    await agents.getByRole('button', { name: /Claude Workspace/ }).click()
    const ring = page.locator('[data-herdr-context-ring="true"]')
    await ring.waitFor()
    expect(await ring.textContent()).toContain('113k')
    expect(await ring.textContent()).toContain('56%')
    expect(await ring.getAttribute('title')).toBe(
      'Context: 113,420 / 200,000 (56%)\nClick to compact context (/compact)',
    )
    expect(await ring.getAttribute('data-context-tone')).toBe('normal')

    // Live update >= 80% shifts to high accent tone.
    await page.evaluate(() => {
      window.__herdrCmdCtxTest?.pushUsage('t-claude', {
        usedTokens: 170_000,
        maxTokens: 200_000,
        percent: 85,
      })
    })
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-herdr-context-ring="true"]')
          ?.getAttribute('data-context-tone') === 'high',
    )
    expect(await ring.textContent()).toContain('170k')
    expect(await ring.textContent()).toContain('85%')

    // Narrow 800x600 viewport hides percent cleanly and causes zero horizontal overflow.
    await page.setViewportSize({ width: 800, height: 600 })
    await page.waitForTimeout(100)
    const narrowLayout = await page.evaluate(() => {
      const el = document.querySelector('[data-herdr-context-ring="true"]')
      const rect = el?.getBoundingClientRect()
      const pctEl = el?.querySelector('[data-context-percent-text]')
      return {
        overflow:
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
        rightEdge: rect ? Math.ceil(rect.right) : 0,
        percentVisible: Boolean(
          pctEl && getComputedStyle(pctEl).display !== 'none',
        ),
      }
    })
    expect(narrowLayout.overflow).toBe(0)
    expect(narrowLayout.rightEdge).toBeLessThanOrEqual(800)
    expect(narrowLayout.percentVisible).toBe(false)
    await page.setViewportSize({ width: 1280, height: 800 })

    // 2. `/` autocomplete shows Vela /btw & /side + engine built-ins + Skills + Prompts with source badges.
    const composer = page.locator('textarea[data-draft="herdr:t-claude"]')
    await composer.waitFor()
    await composer.fill('/')
    const menu = page.getByRole('listbox', { name: 'Slash commands' })
    await menu.waitFor()
    const menuText = await menu.textContent()
    expect(menuText).toContain('/btw')
    expect(menuText).toContain('/compact')
    expect(menuText).toContain('/login')
    expect(menuText).toContain('/ship-it')
    expect(menuText).toContain('/daily-standup')
    expect(menuText).toContain('skill')
    expect(menuText).toContain('prompt')
    expect(menuText).toContain('terminal')

    // Submitting /compact and /memory (non-TUI) send directly WITHOUT switching to Terminal mode.
    await composer.fill('/compact')
    await composer.press('Enter')
    await page.waitForFunction(
      () => (window.__herdrCmdCtxTest?.sendCalls.length ?? 0) === 1,
    )
    expect(
      await page.locator('[data-herdr-terminal-stage="true"]').count(),
    ).toBe(0)

    await composer.fill('/memory')
    await composer.press('Enter')
    await page.waitForFunction(
      () => (window.__herdrCmdCtxTest?.sendCalls.length ?? 0) === 2,
    )
    expect(
      await page.locator('[data-herdr-terminal-stage="true"]').count(),
    ).toBe(0)

    // Failed send('/login') MUST NOT switch to Terminal mode and surfaces the error notice.
    await page.evaluate(() =>
      window.__herdrCmdCtxTest?.setFailNextSend('Terminal disconnected'),
    )
    await composer.fill('/login')
    await composer.press('Enter')
    await page
      .getByRole('alert')
      .filter({ hasText: 'Terminal disconnected' })
      .waitFor()
    expect(
      await page.locator('[data-herdr-terminal-stage="true"]').count(),
    ).toBe(0)

    // Submitting /login (opensTerminal: true) sends AND auto-switches main stage to Terminal mode cleanly.
    await composer.fill('/login')
    await composer.press('Enter')
    await page.waitForFunction(
      () => (window.__herdrCmdCtxTest?.sendCalls.length ?? 0) === 3,
    )
    expect(
      await page.evaluate(() => window.__herdrCmdCtxTest?.sendCalls),
    ).toEqual([
      { terminal: 't-claude', text: '/compact' },
      { terminal: 't-claude', text: '/memory' },
      { terminal: 't-claude', text: '/login' },
    ])
    await page
      .locator('[data-herdr-terminal-stage="true"]')
      .waitFor({ timeout: 5_000 })
    // Switch back to Chat mode before testing composer shortcuts.
    await page
      .getByRole('radiogroup', { name: 'View mode' })
      .getByText('Chat', { exact: true })
      .click()
    await composer.waitFor({ timeout: 5_000 })

    // 3. Global Herdr shortcuts: ⇧⌘M, ⇧⌘T, ⇧⌘A, ⇧Tab (empty vs non-empty), ⇧⌘N (prefilled).
    await page.waitForFunction(
      () =>
        document
          .querySelector('button[aria-label="Model"]')
          ?.textContent?.trim() === 'Sonnet 4.6',
    )
    const isMac = await page.evaluate(() =>
      navigator.platform.startsWith('Mac'),
    )
    const modShift = isMac ? 'Meta+Shift' : 'Control+Shift'

    // ⇧⌘M opens Model popover
    await composer.focus()
    await page.keyboard.press(`${modShift}+M`)
    await page.waitForFunction(() =>
      Boolean(
        document.querySelector('dialog[aria-label="Model"]:popover-open'),
      ),
    )
    await page.keyboard.press('Escape')

    // ⇧⌘T opens Reasoning effort popover
    await composer.focus()
    await page.keyboard.press(`${modShift}+T`)
    await page.waitForFunction(() =>
      Boolean(
        document.querySelector(
          'dialog[aria-label="Reasoning effort"]:popover-open',
        ),
      ),
    )
    await page.keyboard.press('Escape')

    // ⇧⌘A focuses and opens Mode picker
    await composer.focus()
    await page.keyboard.press(`${modShift}+A`)
    await page.waitForFunction(() =>
      Boolean(
        document.querySelector(
          '[role="listbox"][aria-label="Mode"]:popover-open',
        ),
      ),
    )
    await page.keyboard.press('Escape')

    // ⇧Tab on empty focused Composer cycles Mode (default -> acceptEdits)
    await composer.fill('')
    await composer.focus()
    await page.keyboard.press('Shift+Tab')
    await page.waitForFunction(
      () => (window.__herdrCmdCtxTest?.applyCalls.length ?? 0) === 1,
    )
    expect(
      await page.evaluate(() => window.__herdrCmdCtxTest?.applyCalls[0]),
    ).toMatchObject({
      terminal: 't-claude',
      change: { kind: 'mode', mode: 'acceptEdits' },
    })

    // ⇧Tab with non-empty draft does NOT cycle Mode
    await composer.fill('Keep typing')
    await composer.focus()
    await page.keyboard.press('Shift+Tab')
    await page.waitForTimeout(80)
    expect(
      await page.evaluate(() => window.__herdrCmdCtxTest?.applyCalls.length),
    ).toBe(1)
    await composer.fill('')

    // ⇧⌘N opens NewAgentDialog prefilled with Vela Workspace (/fixture/vela-app)
    await page.keyboard.press(`${modShift}+N`)
    const dialog = page.getByRole('dialog', { name: 'New agent' })
    await dialog.waitFor()
    await dialog
      .getByText('Opens a new tab in this space · /fixture/vela-app', {
        exact: true,
      })
      .waitFor()
    const spaceCombo = dialog.locator('#new-agent-space')
    expect(await spaceCombo.textContent()).toContain('Vela Workspace')
    expect(await spaceCombo.textContent()).toContain('This computer')
    expect(await dialog.locator('#new-agent-folder').count()).toBe(0)

    // While modal is open, ⇧⌘M does NOT open the Model popover
    await page.keyboard.press(`${modShift}+M`)
    await page.waitForTimeout(80)
    expect(
      await page.evaluate(() =>
        Boolean(
          document.querySelector('dialog[aria-label="Model"]:popover-open'),
        ),
      ),
    ).toBe(false)

    // 3b. Launch-before-snapshot regression: launching creates t-launched before snapshot includes it;
    // listCommands must not cache [] and must refetch once snapshot adds t-launched.
    await dialog.getByRole('button', { name: 'Launch agent' }).click()
    const launchedComposer = page.locator(
      'textarea[data-draft="herdr:t-launched"]',
    )
    await launchedComposer.waitFor({ timeout: 5_000 })
    // Even before snapshot arrives, /login falls back to DEFAULT_TUI_OPENING_COMMANDS and auto-switches to Terminal mode.
    await launchedComposer.fill('/login')
    await launchedComposer.press('Enter')
    await page
      .locator('[data-herdr-terminal-stage="true"]')
      .waitFor({ timeout: 5_000 })
    await page
      .getByRole('radiogroup', { name: 'View mode' })
      .getByText('Chat', { exact: true })
      .click()
    await launchedComposer.waitFor({ timeout: 5_000 })

    // Snapshot now delivers t-launched -> useHerdrCommands fetches real engine commands + skills!
    await page.evaluate(() =>
      window.__herdrCmdCtxTest?.addLaunchedTerminalToSnapshot('t-launched'),
    )
    await page.waitForFunction(() =>
      Boolean(
        window.__herdrCmdCtxTest?.listCommandsCalls.includes('t-launched'),
      ),
    )
    await launchedComposer.fill('/')
    const launchedMenu = page.getByRole('listbox', { name: 'Slash commands' })
    await launchedMenu.waitFor()
    const launchedMenuText = await launchedMenu.textContent()
    expect(launchedMenuText).toContain('/compact')
    expect(launchedMenuText).toContain('/ship-it')
    await page.keyboard.press('Escape')

    // 4. Unknown maxTokens renders compact `42k` without `%`; missing usage hides ring cleanly.
    await agents.getByRole('button', { name: /Pi Local/ }).click()
    await ring.waitFor()
    expect(await ring.textContent()).toBe('42k')
    expect(await ring.getAttribute('title')).toBe(
      'Context: 42,000 tokens\nClick to compact context (/compact)',
    )

    await agents.getByRole('button', { name: /Agy Clean/ }).click()
    await page.locator('textarea[data-draft="herdr:t-agy"]').waitFor()
    expect(await ring.count()).toBe(0)

    // 4b. Vela Herdr polish: aligned slash commands, no stuck optimistic bubbles on inline commands,
    // durable multiline system notice exiting empty launch stage, bare /model -> Terminal, and context ring.
    await agents.getByRole('button', { name: /Vela Fresh/ }).click()
    const velaComposer = page.locator('textarea[data-draft="herdr:t-vela"]')
    await velaComposer.waitFor()
    await page.getByText('Start with Vela', { exact: true }).waitFor()
    await ring.waitFor()
    expect(await ring.textContent()).toContain('84k')
    expect(await ring.textContent()).toContain('42%')

    await velaComposer.fill('/')
    const velaMenu = page.getByRole('listbox', { name: 'Slash commands' })
    await velaMenu.waitFor()
    const velaMenuText = await velaMenu.textContent()
    expect(velaMenuText).toContain('/dream')
    expect(velaMenuText).toContain('/memory')
    expect(velaMenuText).toContain('/tasks')
    expect(velaMenuText).toContain('/status')
    expect(velaMenuText).not.toContain('/clear')
    expect(velaMenuText).not.toContain('/settings')
    expect(velaMenuText).not.toContain('/help')
    await page.keyboard.press('Escape')

    // Submitting /dream runs inline without opening Terminal mode and without leaving a stuck optimistic user bubble.
    const sendsBeforeVela = await page.evaluate(
      () => window.__herdrCmdCtxTest?.sendCalls.length ?? 0,
    )
    await velaComposer.fill('/dream')
    await velaComposer.press('Enter')
    await page.waitForFunction(
      (n) => (window.__herdrCmdCtxTest?.sendCalls.length ?? 0) === n,
      sendsBeforeVela + 1,
    )
    expect(
      await page.locator('[data-herdr-terminal-stage="true"]').count(),
    ).toBe(0)
    expect(await page.locator('[data-optimistic="true"]').count()).toBe(0)

    // Pushing a durable multiline notify event exits `Start with Vela` empty stage and preserves newlines.
    await page.evaluate(() => {
      window.__herdrCmdCtxTest?.pushSystemNotice(
        't-vela',
        7,
        '[dream] Memory consolidated\n  • 2 notes updated',
      )
    })
    const sysNotice = page.locator('[data-role="system"]')
    await sysNotice.waitFor()
    expect(
      await page.getByText('Start with Vela', { exact: true }).count(),
    ).toBe(0)
    expect(await sysNotice.textContent()).toBe(
      '[dream] Memory consolidated\n  • 2 notes updated',
    )
    expect(
      await sysNotice.evaluate((el) => getComputedStyle(el).whiteSpace),
    ).toBe('pre-wrap')

    // `/model provider/id` runs inline without optimistic bubble or Terminal switch;
    // bare `/model` switches to Terminal mode without an optimistic bubble.
    await velaComposer.fill('/model openai/gpt-5')
    await velaComposer.press('Enter')
    await page.waitForFunction(
      (n) => (window.__herdrCmdCtxTest?.sendCalls.length ?? 0) === n,
      sendsBeforeVela + 2,
    )
    expect(
      await page.locator('[data-herdr-terminal-stage="true"]').count(),
    ).toBe(0)
    expect(await page.locator('[data-optimistic="true"]').count()).toBe(0)

    await velaComposer.fill('/model')
    await velaComposer.press('Enter')
    await page.waitForFunction(
      (n) => (window.__herdrCmdCtxTest?.sendCalls.length ?? 0) === n,
      sendsBeforeVela + 3,
    )
    await page
      .locator('[data-herdr-terminal-stage="true"]')
      .waitFor({ timeout: 5_000 })
    await page
      .getByRole('radiogroup', { name: 'View mode' })
      .getByText('Chat', { exact: true })
      .click()
    await velaComposer.waitFor({ timeout: 5_000 })
    expect(await page.locator('[data-optimistic="true"]').count()).toBe(0)

    // `/skill:ship-it` still enqueues an optimistic user bubble as a real prompt.
    await velaComposer.fill('/skill:ship-it')
    await velaComposer.press('Enter')
    await page.waitForFunction(
      (n) => (window.__herdrCmdCtxTest?.sendCalls.length ?? 0) === n,
      sendsBeforeVela + 4,
    )
    expect(await page.locator('[data-optimistic="true"]').count()).toBe(1)

    // 5. Non-Herdr route (Home): Herdr shortcuts do not open NewAgentDialog or popovers.
    await sidebar.getByRole('button', { name: 'Home', exact: true }).click()
    await page
      .getByRole('button', { name: 'Engine and model', exact: true })
      .waitFor()
    await page.keyboard.press(`${modShift}+N`)
    await page.waitForTimeout(80)
    expect(await page.getByRole('dialog', { name: 'New agent' }).count()).toBe(
      0,
    )

    expect(pageErrors).toEqual([])
  } finally {
    page.off('pageerror', onPageError)
  }
}, 45_000)
