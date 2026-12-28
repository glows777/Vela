import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Page } from 'playwright'
import tokensJson from '../design/tokens.json'
import {
  herdrActiveAgents,
  herdrNeedsYou,
} from '../src/renderer/herdr/herdr-sidebar-model.ts'
import type { DesktopBridge, SettingsState } from '../src/shared/bridge.ts'
import type {
  HerdrDisconnectedInfo,
  HerdrReconnectDisconnectedResult,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'
import {
  initialSettings,
  setupRendererHarness,
} from './renderer-test-harness.ts'

const CODEX_UUID = '019d9444-1111-7222-8333-444455556666'

function makeTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  return {
    address,
    machine: null,
    engine: 'codex',
    name: null,
    title: address,
    labels: {
      'herdr.space': 'sp-vela',
      'vela.gui': '1',
      'vela.session': `codex:id:${CODEX_UUID}`,
    },
    argv: ['/bin/zsh', '-l'],
    cwd: '/fixture/vela-app',
    state: 'live',
    created_ms: 1_700_000_000_000,
    finished_ms: null,
    pid: 500,
    parent: null,
    cols: 120,
    rows: 36,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 4,
    reported: true,
    status: null,
    status_ms: 1_700_000_050_000,
    records: {},
    foreground: {
      pid: 500,
      name: 'zsh',
      argv: ['-zsh'],
      cwd: '/fixture/vela-app',
    },
    first_message: null,
    template: null,
    identity: `id-${address}`,
    ...overrides,
  }
}

describe('Slice 3 (A4) static guardrails & sidebar model', () => {
  test('all new/modified Slice 3 files obey <= 800 line ceiling, tokens.json vars, and renderer isolation', () => {
    const desktopRoot = resolve(import.meta.dir, '..')
    const knownTokens = new Set(Object.keys(tokensJson.tokens))
    const files = [
      'src/shared/herdr-disconnected.ts',
      'src/shared/protocol/herdr-disconnected-schemas.ts',
      'src/shared/herdr-projectors/terminal-classify.ts',
      'src/shared/herdr-projectors/sidebar-tree.ts',
      'src/main/herdr/pane-disconnected.ts',
      'src/main/herdr/disconnected-reconnect.ts',
      'src/main/herdr/disconnected-service.ts',
      'src/main/herdr/sleep-service.ts',
      'src/main/herdr/sleep-helpers.ts',
      'src/main/herdr/snooze-service.ts',
      'src/main/herdr/client.ts',
      'src/main/herdr/client-snapshot.ts',
      'src/renderer/herdr/herdr-disconnected-banner.tsx',
      'src/renderer/herdr/herdr-terminal-stage.tsx',
      'src/renderer/herdr/herdr-chat-stage.tsx',
      'src/renderer/herdr/herdr-chat-view.tsx',
      'src/renderer/herdr/sidebar-agent-row.tsx',
      'src/renderer/home/home-feed-rows.tsx',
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

  test('herdrNeedsYou includes disconnected terminals and herdrActiveAgents excludes them', () => {
    const discTerm = makeTerminal('t-disc')
    const activeTerm = makeTerminal('t-ok', {
      status: { state: 'working', app: 'codex' },
      foreground: { pid: 501, name: 'codex', argv: ['codex'], cwd: '/fixture' },
    })
    const snap: HerdrSnapshot = {
      connection: 'connected',
      socketPath: '/tmp/s.sock',
      version: '0.1.24',
      coreName: 'test',
      features: [],
      terminals: [discTerm, activeTerm],
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
      disconnected: {
        't-disc': {
          agent: 'codex',
          sessionId: CODEX_UUID,
          command: `codex resume ${CODEX_UUID}`,
          reason: 'Disconnected from task',
          detectedAtMs: 1_700_000_050_000,
        },
      },
    }
    expect(herdrNeedsYou(snap).map((t) => t.address)).toEqual(['t-disc'])
    expect(herdrActiveAgents(snap).map((t) => t.address)).toEqual(['t-ok'])
  })
})

type DisconnectedUiHarness = {
  reconnectCalls: string[]
  setNextResult: (res: HerdrReconnectDisconnectedResult) => void
  emitSnapshot: (snap: HerdrSnapshot) => void
}

declare global {
  interface Window {
    __herdrDisconnectedUiTest?: DisconnectedUiHarness
  }
}

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

test('Slice 3 (A4) end-to-end in real Electron: sidebar indicator, Home Needs you, in-chat & terminal banners, error & one-click Reconnect (en & zh-Hans)', async () => {
  const now = Date.now()
  const disconnectedCodex = makeTerminal('t-disc', {
    title: 'Migration Worker',
    labels: {
      'herdr.space': 'sp-vela',
      'vela.gui': '1',
      'vela.title': 'Migration Worker',
      'vela.session': `codex:id:${CODEX_UUID}`,
    },
    status_ms: now - 15_000,
  })
  const healthyClaude = makeTerminal('t-ok', {
    engine: 'claude',
    argv: ['claude'],
    title: 'Docs Reviewer',
    labels: {
      'herdr.space': 'sp-vela',
      'vela.gui': '1',
      'vela.title': 'Docs Reviewer',
    },
    status: { state: 'idle', app: 'claude-code' },
    foreground: {
      pid: 601,
      name: 'claude',
      argv: ['claude'],
      cwd: '/fixture/vela-app',
    },
    status_ms: now - 30_000,
  })

  const disconnectedInfo: HerdrDisconnectedInfo = {
    agent: 'codex',
    sessionId: CODEX_UUID,
    command: `codex resume ${CODEX_UUID}`,
    reason: 'Disconnected from this task due to upstream socket reset',
    detectedAtMs: now - 10_000,
  }

  const initialSnap: HerdrSnapshot = {
    connection: 'connected',
    socketPath: '/tmp/herdr-a4-ui.sock',
    version: '0.1.24',
    coreName: 'herdr-a4',
    features: ['automatic_input'],
    terminals: [disconnectedCodex, healthyClaude],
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
            tabs: [
              {
                id: 'tab-1',
                name: 'Main',
                terminals: ['t-disc', 't-ok'],
              },
            ],
          },
        ],
      },
    },
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
    disconnected: {
      't-disc': disconnectedInfo,
    },
  }

  const transcripts: Record<string, HerdrTranscriptState> = {
    't-disc': {
      terminal: 't-disc',
      binding: {
        kind: 'file',
        engine: 'codex',
        path: `/fixture/.codex/sessions/2026/12/28/rollout-${CODEX_UUID}.jsonl`,
        sessionId: CODEX_UUID,
      },
      messages: [
        {
          id: 'd-1',
          role: 'user',
          text: 'Finish updating the bare-shell disconnect tests.',
          at: new Date(now - 60_000).toISOString(),
        },
        {
          id: 'd-2',
          role: 'assistant',
          text: 'Running the snapshot delta verification suite before final cleanup.',
          at: new Date(now - 25_000).toISOString(),
        },
      ],
      totalLines: 2,
      hasEarlier: false,
      model: 'gpt-5.4',
    },
    't-ok': {
      terminal: 't-ok',
      binding: {
        kind: 'file',
        engine: 'claude',
        path: '/fixture/.claude/projects/vela/s1.jsonl',
        sessionId: '11111111-2222-4333-8444-555555555501',
      },
      messages: [
        {
          id: 'ok-1',
          role: 'assistant',
          text: 'All documentation sections look consistent.',
          at: new Date(now - 30_000).toISOString(),
        },
      ],
      totalLines: 1,
      hasEarlier: false,
      model: 'claude-sonnet-4-5',
    },
  }

  await page.addInitScript(
    ({
      initialSettings: settingsArg,
      initialSnap: snapArg,
      transcriptsArg,
    }: {
      initialSettings: SettingsState
      initialSnap: HerdrSnapshot
      transcriptsArg: Record<string, HerdrTranscriptState>
    }) => {
      const reconnectCalls: string[] = []
      let liveSnap = structuredClone(snapArg)
      let currentSettings = structuredClone(settingsArg)
      let nextResult: HerdrReconnectDisconnectedResult | null = null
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
        send: async () => ({ turn: 5, started: true, status: 'working' }),
        keys: async () => ({ turn: 5, status: 'idle' }),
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
        getTranscript: async (addr: string) =>
          structuredClone(transcriptsArg[addr]!),
        unwatchTranscript: async () => {},
        loadEarlierTranscript: async (addr: string) =>
          structuredClone(transcriptsArg[addr]!),
        listTranscriptCandidates: async () => [],
        bindTranscript: async (addr: string) =>
          structuredClone(transcriptsArg[addr]!),
        onTranscriptUpdate: () => () => {},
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
          bypassPermissionsByDefault: false,
          injectHostContext: false,
          notifyOnTurnComplete: true,
          mutedTerminals: [],
          mutedSpaces: [],
        }),
        saveSettings: async () => ({
          suppressWhenHerdrFrontmost: true,
          bypassPermissionsByDefault: false,
          injectHostContext: false,
          notifyOnTurnComplete: true,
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
        reconnectDisconnected: async (
          addr: string,
        ): Promise<HerdrReconnectDisconnectedResult> => {
          reconnectCalls.push(addr)
          if (nextResult) {
            const out = structuredClone(nextResult)
            nextResult = null
            return out
          }
          const updatedTerminals = liveSnap.terminals.map((term) =>
            term.address === addr
              ? {
                  ...term,
                  engine: 'codex',
                  status: { state: 'idle', app: 'codex' },
                  foreground: {
                    pid: 888,
                    name: 'codex',
                    argv: ['codex', 'resume'],
                    cwd: term.cwd,
                  },
                }
              : term,
          )
          const nextDisc = { ...(liveSnap.disconnected ?? {}) }
          delete nextDisc[addr]
          emitSnapshot({
            ...liveSnap,
            terminals: updatedTerminals,
            disconnected:
              Object.keys(nextDisc).length > 0 ? nextDisc : undefined,
          })
          return {
            reconnected: true,
            mode: 'in-place',
            terminal: updatedTerminals.find((t) => t.address === addr)!,
          }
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
        settings: async () => ({
          ...currentSettings,
          homeDir: '/fixture/home',
        }),
        savePreferences: async (patch) => {
          currentSettings = { ...currentSettings, ...patch }
          return structuredClone(currentSettings)
        },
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
        herdr: herdrBridge as unknown as DesktopBridge['herdr'],
      }
      window.vela = { ...window.vela, ...bridge } as DesktopBridge
      window.__herdrDisconnectedUiTest = {
        reconnectCalls,
        setNextResult: (res) => {
          nextResult = res
        },
        emitSnapshot,
      }
      localStorage.removeItem('vela:herdr-sidebar-collapsed')
    },
    {
      initialSettings: {
        ...initialSettings,
        language: 'en',
      },
      initialSnap,
      transcriptsArg: transcripts,
    },
  )

  await openRenderer()

  // 1. Sidebar agent row shows calm disconnected indicator (kept as an agent, NOT demoted to shell)
  const sidebarRow = page.locator('[data-herdr-row="t-disc"]')
  await sidebarRow.waitFor({ state: 'visible', timeout: 10_000 })
  expect(await sidebarRow.getAttribute('data-disconnected')).toBe('true')
  expect(
    await sidebarRow
      .locator('button')
      .first()
      .getAttribute('data-agent-status'),
  ).toBe('disconnected')
  await sidebarRow
    .locator('[data-disconnected-indicator="true"]')
    .waitFor({ state: 'visible' })

  // 2. Home `Needs you` row shows Exited to shell + Reconnect
  await page
    .getByText('Disconnected from this task due to upstream socket reset')
    .waitFor({
      state: 'visible',
    })

  // 3. Clicking the sidebar row opens Chat view with full transcript AND Disconnected banner replacing Composer
  await sidebarRow.locator('button').first().click()
  const chatBanner = page.locator('[data-herdr-disconnected-banner="t-disc"]')
  await chatBanner.waitFor({ state: 'visible', timeout: 10_000 })
  expect(await chatBanner.innerText()).toContain('Codex exited to shell')
  expect(await chatBanner.innerText()).toContain(
    'Disconnected from this task due to upstream socket reset',
  )
  expect(await chatBanner.innerText()).toContain(`codex resume ${CODEX_UUID}`)
  // Transcript history remains readable above the banner
  await page
    .getByText(
      'Running the snapshot delta verification suite before final cleanup.',
    )
    .waitFor({ state: 'visible' })
  // Composer textarea is intentionally replaced so user prose cannot be sent to bare zsh
  expect(await page.locator('textarea').count()).toBe(0)

  // 4. Clicking Open Terminal switches to Terminal mode with compact recovery banner
  await page.locator('[data-herdr-disconnected-terminal-btn="t-disc"]').click()
  const terminalStageBanner = page.locator(
    '[data-herdr-disconnected-banner="t-disc"]',
  )
  await terminalStageBanner.waitFor({ state: 'visible' })
  expect(await terminalStageBanner.innerText()).toContain(
    'Codex exited to shell',
  )

  // Switch back to Chat view
  await page.locator('[role="radiogroup"] label', { hasText: 'Chat' }).click()
  await chatBanner.waitFor({ state: 'visible' })

  // 5. Failed reconnect surfaces inline alert loudly
  await page.evaluate(() => {
    window.__herdrDisconnectedUiTest?.setNextResult({
      reconnected: false,
      reason: 'reconnect_timeout',
    })
  })
  await page.locator('[data-herdr-reconnect-btn="t-disc"]').click()
  const errEl = chatBanner.locator('[data-disconnected-error="true"]')
  await errEl.waitFor({ state: 'visible' })
  expect(await errEl.innerText()).toContain('Reconnect timed out')

  // 6. Successful one-click Reconnect clears disconnected banner and restores Composer
  await page.locator('[data-herdr-reconnect-btn="t-disc"]').click()
  await chatBanner.waitFor({ state: 'hidden', timeout: 5_000 })
  await page
    .locator('textarea:not(.xterm-helper-textarea)')
    .first()
    .waitFor({ state: 'visible' })
  const calls = await page.evaluate(
    () => window.__herdrDisconnectedUiTest?.reconnectCalls ?? [],
  )
  expect(calls).toEqual(['t-disc', 't-disc'])
  expect(await sidebarRow.getAttribute('data-disconnected')).toBeNull()
}, 30_000)
