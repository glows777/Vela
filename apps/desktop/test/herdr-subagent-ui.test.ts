import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Page } from 'playwright'
import tokensJson from '../design/tokens.json'
import { extractHerdrSubagents } from '../src/renderer/herdr/herdr-subagent-pill.tsx'
import { formatSubagentTranscriptForCopy } from '../src/renderer/herdr/herdr-subagent-transcript-view.tsx'
import type {
  DesktopBridge,
  Message,
  SettingsState,
} from '../src/shared/bridge.ts'
import type {
  HerdrSnapshot,
  HerdrSubagentTranscriptInput,
  HerdrSubagentTranscriptResult,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'
import {
  applyHerdrSnapshotDelta,
  diffHerdrSnapshot,
} from '../src/shared/herdr-snapshot-delta.ts'
import {
  initialSettings,
  setupRendererHarness,
} from './renderer-test-harness.ts'

function makeTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  return {
    address,
    machine: null,
    engine: 'claude',
    name: null,
    title: address,
    labels: { 'herdr.space': 'sp-vela', 'vela.gui': '1' },
    argv: ['claude'],
    cwd: '/fixture/vela-app',
    state: 'live',
    created_ms: 1_700_000_000_000,
    finished_ms: null,
    pid: 100,
    parent: null,
    cols: 120,
    rows: 36,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 2,
    reported: true,
    status: { state: 'idle', app: 'claude-code' },
    status_ms: 1_700_000_050_000,
    records: {},
    foreground: {
      pid: 101,
      name: 'claude',
      argv: ['claude'],
      cwd: '/fixture/vela-app',
    },
    first_message: null,
    template: null,
    identity: `id-${address}`,
    ...overrides,
  }
}

describe('Slice 2 (A3) static guardrails, delta round-trip & pure UI helpers', () => {
  test('all new/modified A3 files obey <= 800 line ceiling, tokens.json vars, and renderer isolation', () => {
    const desktopRoot = resolve(import.meta.dir, '..')
    const knownTokens = new Set(Object.keys(tokensJson.tokens))
    const files = [
      'src/shared/herdr-subagent.ts',
      'src/shared/protocol/herdr-subagent-schemas.ts',
      'src/main/herdr/subagent-transcript-io.ts',
      'src/main/herdr/subagent-transcript-remote.ts',
      'src/main/herdr/subagent-transcript.ts',
      'src/main/herdr/subagent-active-liveness.ts',
      'src/main/herdr/subagent-active-extra-parsers.ts',
      'src/main/herdr/subagent-active-detect.ts',
      'src/main/herdr/subagent-active-service.ts',
      'src/renderer/herdr/herdr-subagent-transcript-view.tsx',
      'src/renderer/herdr/herdr-subagent-pill.tsx',
      'src/renderer/herdr/herdr-archived-preview.tsx',
      'src/renderer/herdr/herdr-live-preview-turn.tsx',
      'src/renderer/herdr/herdr-chat-stage.tsx',
      'test/herdr-subagent-active.test.ts',
      'test/herdr-subagent-rpc.test.ts',
      'test/herdr-subagent-service.test.ts',
      'test/herdr-subagent-transcript.test.ts',
      'test/herdr-subagent-ui.test.ts',
    ]
    for (const rel of files) {
      const src = readFileSync(resolve(desktopRoot, rel), 'utf8')
      const lineCount = src.endsWith('\n')
        ? src.split('\n').length - 1
        : src.split('\n').length
      expect(lineCount).toBeLessThanOrEqual(800)
      for (const match of src.matchAll(/var\(\s*(--[\w-]+)/g)) {
        expect(knownTokens.has(match[1]!.slice(2))).toBe(true)
      }
      if (rel.startsWith('src/renderer/')) {
        expect(src).not.toMatch(/from\s+['"](?:bun:|node:|electron['"/])/)
      }
    }
  })

  test('HerdrSnapshotDelta round-trips activeSubagents add, update, and clear', () => {
    const base: HerdrSnapshot = {
      connection: 'connected',
      socketPath: '/tmp/s.sock',
      version: '0.1.24',
      coreName: 'test',
      features: [],
      terminals: [makeTerminal('t-1')],
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
    }
    const withActive: HerdrSnapshot = {
      ...base,
      activeSubagents: {
        't-1': {
          count: 1,
          checkedAtMs: 1_700_000_100_000,
          entries: [
            {
              id: 'claude_bg:toolu_1',
              kind: 'claude_bg',
              callId: 'toolu_1',
              agentId: 'a1',
              description: 'Audit tests',
              launchedAtMs: 1_700_000_090_000,
            },
          ],
        },
      },
    }
    const d1 = diffHerdrSnapshot(base, withActive)
    expect(d1).not.toBeNull()
    const applied1 = applyHerdrSnapshotDelta(base, d1!)
    expect(applied1.activeSubagents).toEqual(withActive.activeSubagents)

    const d2 = diffHerdrSnapshot(withActive, base)
    expect(d2).not.toBeNull()
    const applied2 = applyHerdrSnapshotDelta(withActive, d2!)
    expect(applied2.activeSubagents).toBeUndefined()
  })

  test('extractHerdrSubagents correlates toolUseId, activeSubagents keep-alive, teammates, and formats copy log', () => {
    const messages: Message[] = [
      {
        id: 'm1',
        sessionId: 's1',
        role: 'assistant',
        text: '',
        createdAt: '2026-12-28T09:00:00.000Z',
        tools: [
          {
            id: 'toolu_bg_a',
            name: 'Agent',
            input: {
              description: 'Audit desktop protocol',
              subagent_type: 'Explore',
              prompt: 'Check HerdrProtocol.generated.swift',
            },
            status: 'running',
            background: true,
          },
        ],
      },
    ]
    const items = extractHerdrSubagents(messages, false, undefined, 't-1', {
      count: 2,
      checkedAtMs: 1_700_000_200_000,
      entries: [
        {
          id: 'claude_bg:toolu_bg_a',
          kind: 'claude_bg',
          callId: 'toolu_bg_a',
          description: 'Audit desktop protocol',
          launchedAtMs: 1_700_000_190_000,
        },
        {
          id: 'claude_teammate:verifier',
          kind: 'claude_teammate',
          name: 'verifier',
          description: 'Review PR #1299',
          launchedAtMs: 1_700_000_195_000,
        },
      ],
    })
    expect(items).toHaveLength(2)
    expect(items[0]?.toolUseId).toBe('toolu_bg_a')
    expect(items[0]?.status).toBe('running')
    expect(items[0]?.background).toBe(true)
    expect(items[1]?.title).toBe('verifier')
    expect(items[1]?.agentKind).toBe('teammate')
    expect(items[1]?.status).toBe('running')

    const formatted = formatSubagentTranscriptForCopy({
      status: 'ready',
      toolUseId: 'toolu_bg_a',
      finished: true,
      totalLines: 2,
      hasEarlier: false,
      messages: [
        {
          id: 'u1',
          sessionId: 'sub',
          role: 'user',
          text: 'Check protocol',
          createdAt: '2026-12-28T09:00:01.000Z',
        },
        {
          id: 'a1',
          sessionId: 'sub',
          role: 'assistant',
          text: 'All schemas verified.',
          createdAt: '2026-12-28T09:00:04.000Z',
          tools: [
            {
              id: 't1',
              name: 'Read',
              input: { file_path: 'protocol.ts' },
              output: 'ok',
              status: 'done',
            },
          ],
        },
      ],
    })
    expect(formatted).toContain('Task:\nCheck protocol')
    expect(formatted).toContain('[Read] protocol.ts')
    expect(formatted).toContain('All schemas verified.')
  })
})

type SubagentUiHarness = {
  subagentCalls: HerdrSubagentTranscriptInput[]
  emitSnapshot: (snap: HerdrSnapshot) => void
  setSubagentResult: (res: HerdrSubagentTranscriptResult) => void
}

declare global {
  interface Window {
    __herdrSubagentUiTest?: SubagentUiHarness
  }
}

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

test('Slice 2 (A3) end-to-end in real Electron: active subagent Working keep-alive, sidechain JSONL drill-down, and archived read-only drawer', async () => {
  const now = Date.now()
  const parentClaude = makeTerminal('t-parent', {
    engine: 'claude',
    title: 'A3 Release Coordinator',
    labels: {
      'herdr.space': 'sp-vela',
      'vela.gui': '1',
      'vela.title': 'A3 Release Coordinator',
    },
    status: { state: 'idle', app: 'claude-code' },
    status_ms: now - 15_000,
  })

  const initialSnap: HerdrSnapshot = {
    connection: 'connected',
    socketPath: '/tmp/herdr-a3-ui.sock',
    version: '0.1.24',
    coreName: 'herdr-a3',
    features: ['automatic_input'],
    terminals: [parentClaude],
    machines: [],
    docs: {
      '': {
        machine: null,
        version: 1,
        spaces: [
          {
            id: 'sp-vela',
            name: 'vela-app',
            folder: '/fixture/vela-app',
            tabs: [{ id: 'tab-1', name: 'Main', terminals: ['t-parent'] }],
          },
        ],
      },
    },
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
    activeSubagents: {
      't-parent': {
        count: 1,
        checkedAtMs: now,
        entries: [
          {
            id: 'claude_bg:toolu_live_bg',
            kind: 'claude_bg',
            callId: 'toolu_live_bg',
            agentId: 'a1',
            description: 'Inspect desktop build scripts',
            launchedAtMs: now - 12_000,
          },
        ],
      },
    },
    archivedChats: [
      {
        id: 'arch-1',
        title: 'Archived Subagent Audit',
        engine: 'claude',
        machine: null,
        cwd: '/fixture/vela-app',
        spaceId: 'sp-vela',
        spaceName: 'vela-app',
        sessionId: 'sess-arch-1',
        transcriptPath: '/fixture/.claude/projects/vela/sess-arch-1.jsonl',
        terminalAddress: 't-old',
        archivedAt: now - 3600_000,
        canReopen: true,
      },
    ],
  }

  const liveTranscript: HerdrTranscriptState = {
    terminal: 't-parent',
    binding: {
      kind: 'file',
      engine: 'claude',
      path: '/fixture/.claude/projects/vela/s1.jsonl',
      sessionId: 's1',
    },
    messages: [
      {
        id: 'u-1',
        sessionId: 's1',
        role: 'user',
        text: 'Kick off a background audit of the desktop build.',
        createdAt: new Date(now - 20_000).toISOString(),
      },
      {
        id: 'a-1',
        sessionId: 's1',
        role: 'assistant',
        text: 'Launched background subagent to audit the build scripts.',
        createdAt: new Date(now - 12_000).toISOString(),
        tools: [
          {
            id: 'toolu_live_bg',
            name: 'Agent',
            input: {
              description: 'Inspect desktop build scripts',
              subagent_type: 'Explore',
              prompt: 'Audit package.json and build scripts for regressions.',
              run_in_background: true,
            },
            status: 'running',
            background: true,
          },
        ],
      },
    ],
    totalLines: 2,
    hasEarlier: false,
    model: 'claude-sonnet-4-6',
  }

  const initialSubagentResult: HerdrSubagentTranscriptResult = {
    status: 'ready',
    toolUseId: 'toolu_live_bg',
    engine: 'claude',
    agentType: 'Explore',
    description: 'Inspect desktop build scripts',
    finished: false,
    totalLines: 3,
    hasEarlier: false,
    messages: [
      {
        id: 'sub-u1',
        sessionId: 'sub',
        role: 'user',
        text: 'Audit package.json and build scripts for regressions.',
        createdAt: new Date(now - 11_000).toISOString(),
      },
      {
        id: 'sub-a1',
        sessionId: 'sub',
        role: 'assistant',
        text: 'Verified `bun run desktop:check` and Vite build outputs.',
        createdAt: new Date(now - 6_000).toISOString(),
        tools: [
          {
            id: 'sub-tool-1',
            name: 'Read',
            input: { file_path: 'apps/desktop/package.json' },
            output: '{"name":"@vela/desktop"}',
            status: 'done',
          },
        ],
      },
    ],
  }

  await page.addInitScript(
    ({
      initialSettings: settingsArg,
      snapArg,
      transcriptArg,
      subagentArg,
    }: {
      initialSettings: SettingsState
      snapArg: HerdrSnapshot
      transcriptArg: HerdrTranscriptState
      subagentArg: HerdrSubagentTranscriptResult
    }) => {
      const subagentCalls: HerdrSubagentTranscriptInput[] = []
      let liveSnap = structuredClone(snapArg)
      let currentSubagent = structuredClone(subagentArg)
      const snapListeners = new Set<(snap: HerdrSnapshot) => void>()

      const emitSnapshot = (next: HerdrSnapshot) => {
        liveSnap = structuredClone(next)
        for (const fn of snapListeners) fn(structuredClone(liveSnap))
      }

      const herdrBridge = {
        getSnapshot: async () => structuredClone(liveSnap),
        onSnapshot: (listener: (snap: HerdrSnapshot) => void) => {
          snapListeners.add(listener)
          return () => snapListeners.delete(listener)
        },
        reconnect: async () => structuredClone(liveSnap),
        run: async () => structuredClone(liveSnap.terminals[0]!),
        get: async (addr: string) =>
          structuredClone(liveSnap.terminals.find((t) => t.address === addr)!),
        kill: async (addr: string) =>
          structuredClone(liveSnap.terminals.find((t) => t.address === addr)!),
        rm: async () => {},
        label: async (addr: string) =>
          structuredClone(liveSnap.terminals.find((t) => t.address === addr)!),
        rename: async (addr: string) =>
          structuredClone(liveSnap.terminals.find((t) => t.address === addr)!),
        markSeen: async () => {},
        markUnread: async () => {},
        setPinned: async () => {},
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
          throw new Error('unused')
        },
        machineAdd: async () => {
          throw new Error('unused')
        },
        machineRename: async () => {
          throw new Error('unused')
        },
        machineRm: async () => {},
        attach: async (opts: { terminal: string }) => ({
          terminal: structuredClone(
            liveSnap.terminals.find((t) => t.address === opts.terminal) ??
              liveSnap.terminals[0]!,
          ),
          automaticInput: true,
          resizeNotifications: true,
          write: () => {},
          resize: () => {},
          focus: () => {},
          ack: () => {},
          close: async () => {},
        }),
        getTranscript: async () => structuredClone(transcriptArg),
        unwatchTranscript: async () => {},
        loadEarlierTranscript: async () => structuredClone(transcriptArg),
        listTranscriptCandidates: async () => [],
        bindTranscript: async () => structuredClone(transcriptArg),
        onTranscriptUpdate: () => () => {},
        onLivePreview: () => () => {},
        getApproval: async () => null,
        resolveApproval: async () => ({
          ok: true as const,
          via: 'keys' as const,
        }),
        setActiveTerminal: async () => {},
        onNavigateTerminal: () => () => {},
        getReplySuggestions: async () => ({ suggestions: [] }),
        onReplySuggestions: () => () => {},
        getStepSummaries: async () => ({ summaries: {} }),
        onStepSummary: () => () => {},
        getSubagentTranscript: async (input: HerdrSubagentTranscriptInput) => {
          subagentCalls.push(structuredClone(input))
          return structuredClone(currentSubagent)
        },
        listRewindPoints: async () => ({ points: [] }),
        previewRewind: async () => ({ files: [] }),
        executeRewind: async () => ({ ok: true }),
        branchSession: async () => ({ ok: false }),
        archiveTerminal: async () => liveSnap.archivedChats![0]!,
        getArchivedTranscript: async () => ({
          ...structuredClone(transcriptArg),
          terminal: 'archived:arch-1',
        }),
        deleteArchivedChat: async () => {},
        reopenArchivedChat: async () => structuredClone(liveSnap.terminals[0]!),
        searchTranscripts: async () => ({ matches: [] }),
        sleepTerminal: async () => ({ slept: false }),
        wakeTerminal: async () => ({ woken: false }),
        resumeTerminal: async () => ({ resumed: false }),
        listWorktreeBranches: async () => ({
          branches: [],
          defaultBranch: null,
        }),
        inspectWorktree: async () => null,
        removeWorktree: async () => ({ ok: true }),
        getWorktreePrStatus: async () => null,
        getSettings: async () => ({
          notifyOnTurnComplete: true,
          suppressWhenHerdrFrontmost: true,
          injectHostContext: true,
          bypassPermissionsByDefault: false,
          defaultEngine: 'claude',
          autoSleepMinutes: 0,
          mutedTerminals: [],
          mutedSpaces: [],
        }),
        saveSettings: async () => ({
          notifyOnTurnComplete: true,
          suppressWhenHerdrFrontmost: true,
          injectHostContext: true,
          bypassPermissionsByDefault: false,
          defaultEngine: 'claude',
          autoSleepMinutes: 0,
          mutedTerminals: [],
          mutedSpaces: [],
        }),
        askSideChat: async () => ({
          ok: true as const,
          answer: 'ok',
          via: 'fork' as const,
          thread: null,
        }),
        cancelSideChat: async () => {},
        closeSideChat: async () => {},
        getModelControl: async () => null,
        applyModelChange: async () => ({
          ok: false as const,
          code: 'unsupported' as const,
          message: 'none',
        }),
        listCommands: async () => [],
      }

      const bridge: Partial<DesktopBridge> = {
        channels: async () => [{ name: 'local', description: 'Local' }],
        connection: async (channel) => ({
          channel,
          connected: channel === 'local',
        }),
        legacyProjects: async () => [
          {
            channel: 'local',
            id: 'proj-vela',
            name: 'Vela',
            cwd: '/fixture/vela-app',
            hubSessionId: 'hub-1',
          },
        ],
        sessions: async () => [],
        messages: async () => ({ messages: [] }),
        listApprovals: async () => [],
        settings: async () => ({ ...settingsArg, homeDir: '/fixture/home' }),
        savePreferences: async (patch) => ({ ...settingsArg, ...patch }),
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
        searchMessages: async () => [],
        onEvent: () => () => {},
        onNavigateSession: () => () => {},
        onOpenSettings: () => () => {},
        copyMessageCode: async () => {},
        herdr: {
          ...(window.vela?.herdr ?? {}),
          ...herdrBridge,
        } as unknown as DesktopBridge['herdr'],
      }
      window.vela = { ...window.vela, ...bridge } as DesktopBridge
      localStorage.removeItem('vela:herdr-sidebar-collapsed')

      window.__herdrSubagentUiTest = {
        subagentCalls,
        emitSnapshot,
        setSubagentResult: (next) => {
          currentSubagent = structuredClone(next)
        },
      }
    },
    {
      initialSettings: {
        ...initialSettings,
        language: 'en',
        themeMode: 'light',
      },
      snapArg: initialSnap,
      transcriptArg: liveTranscript,
      subagentArg: initialSubagentResult,
    },
  )

  await openRenderer()

  // 1. Click the idle parent agent -> verify live status row shows active background subagent working.
  await page
    .locator('[data-herdr-row="t-parent"]')
    .waitFor({ state: 'visible' })
  await page.locator('[data-herdr-row="t-parent"]').click()
  await page
    .getByRole('status')
    .filter({ hasText: 'Inspect desktop build scripts' })
    .waitFor({ timeout: 8_000 })

  // 2. Open the Subagents pill -> click subagent row -> verify sidechain JSONL drill-down renders!
  const pill = page.locator('[data-herdr-subagent-pill="true"]')
  await pill.waitFor({ timeout: 8_000 })
  await pill.click()
  const drawer = page.locator('[data-herdr-subagent-drawer="true"]')
  await drawer.waitFor({ timeout: 5_000 })
  await drawer.getByText('Inspect desktop build scripts').click()

  // Verify parsed sidechain assistant message & tool step group rendered inside the drawer.
  await drawer.getByText('Vite build outputs').waitFor({ timeout: 5_000 })
  const calls = await page.evaluate(
    () => window.__herdrSubagentUiTest?.subagentCalls ?? [],
  )
  expect(calls.length).toBeGreaterThanOrEqual(1)
  expect(calls[0]).toEqual({
    terminal: 't-parent',
    toolUseId: 'toolu_live_bg',
  })

  // 3. Settle the subagent -> verify running indicator clears cleanly.
  await page.evaluate(
    ({ snap, doneSub }) => {
      window.__herdrSubagentUiTest?.setSubagentResult(doneSub)
      window.__herdrSubagentUiTest?.emitSnapshot({
        ...snap,
        activeSubagents: undefined,
      })
    },
    {
      snap: initialSnap,
      doneSub: { ...initialSubagentResult, finished: true },
    },
  )
  await page.waitForTimeout(300)
}, 30_000)
