import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Page } from 'playwright'
import tokensJson from '../design/tokens.json'
import type { DesktopBridge, SettingsState } from '../src/shared/bridge.ts'
import type {
  HerdrPermissionState,
  HerdrRunInput,
  HerdrSetPermissionModeInput,
  HerdrSetPermissionModeResult,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptSearchInput,
  HerdrTranscriptSearchResult,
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
    engine: 'pi',
    name: null,
    title: address,
    labels: { 'herdr.space': 'sp-vela', 'vela.gui': '1' },
    argv: ['pi', '-e', '/tmp/vela-pi-telemetry.mjs'],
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
    status: { state: 'idle', app: 'pi' },
    status_ms: 1_700_000_050_000,
    records: {},
    foreground: {
      pid: 101,
      name: 'pi',
      argv: ['pi', '-e', '/tmp/vela-pi-telemetry.mjs'],
      cwd: '/fixture/vela-app',
    },
    first_message: null,
    template: null,
    identity: `id-${address}`,
    ...overrides,
  }
}

describe('Slice C4 static token & line ceiling guardrails', () => {
  test('all new C4 source files obey <= 800 line ceiling, tokens.json vars, and renderer isolation', () => {
    const desktopRoot = resolve(import.meta.dir, '..')
    const knownTokens = new Set(Object.keys(tokensJson.tokens))
    const files = [
      'src/shared/herdr-search-perm.ts',
      'src/shared/protocol/herdr-search-perm-schemas.ts',
      'src/main/herdr/transcript-linescan.ts',
      'src/main/herdr/transcript-search.ts',
      'src/main/herdr/transcript-search-remote.ts',
      'src/main/herdr/permission-service.ts',
      'src/renderer/frame/palette-agent-search.tsx',
      'src/renderer/herdr/herdr-permission-chip.tsx',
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
})

type C4UiHarness = {
  searchCalls: HerdrTranscriptSearchInput[]
  permCalls: HerdrSetPermissionModeInput[]
  runCalls: HerdrRunInput[]
}

declare global {
  interface Window {
    __herdrC4UiTest?: C4UiHarness
  }
}

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

test('Slice C4 end-to-end in real Electron: Cmd+K In Agent Chats -> pre-filled Cmd+F + Live & Lazy Permission Tier chips', async () => {
  const now = Date.UTC(2026, 11, 25, 6, 0, 0)
  const localClaude = makeTerminal('t-local', {
    engine: 'claude',
    argv: ['claude'],
    title: 'Gateway Auth Refactor',
    cwd: '/fixture/vela-app',
    labels: {
      'herdr.space': 'sp-vela',
      'vela.gui': '1',
      'vela.title': 'Gateway Auth Refactor',
      'vela.permission_mode': 'ask',
    },
    status: { state: 'idle', app: 'claude-code' },
    foreground: {
      pid: 201,
      name: 'claude',
      argv: ['claude'],
      cwd: '/fixture/vela-app',
    },
    status_ms: now - 30_000,
  })
  const remotePi = makeTerminal('gpu-box/t-pi', {
    machine: 'gpu-box',
    engine: 'pi',
    argv: ['pi', '-e', '/tmp/vela-pi-telemetry.mjs'],
    title: 'GPU Inference Worker',
    cwd: '/srv/ml-gateway',
    labels: {
      'herdr.space': 'sp-gpu',
      'vela.gui': '1',
      'vela.title': 'GPU Inference Worker',
      'vela.permission_mode': 'ask',
    },
    status: { state: 'idle', app: 'pi' },
    foreground: {
      pid: 301,
      name: 'pi',
      argv: ['pi', '-e', '/tmp/vela-pi-telemetry.mjs'],
      cwd: '/srv/ml-gateway',
    },
    status_ms: now - 5_000,
  })
  const localVela = makeTerminal('t-vela', {
    engine: 'vela',
    argv: ['vela'],
    title: 'Vela Release Helper',
    cwd: '/fixture/vela-app',
    labels: {
      'herdr.space': 'sp-vela',
      'vela.gui': '1',
      'vela.title': 'Vela Release Helper',
      'vela.session': 'vela:id:sess-v1',
    },
    status: { state: 'idle', app: 'vela' },
    foreground: {
      pid: 401,
      name: 'vela',
      argv: ['vela'],
      cwd: '/fixture/vela-app',
    },
    status_ms: now - 60_000,
  })

  const herdrSnapshot: HerdrSnapshot = {
    connection: 'connected',
    socketPath: '/tmp/herdr-c4-ui.sock',
    version: '0.1.23',
    coreName: 'herdr-c4',
    features: ['automatic_input'],
    terminals: [localClaude, remotePi, localVela],
    machines: [
      {
        name: 'gpu-box',
        host: 'gpu-box.internal',
        state: 'connected',
        version: '0.1.23',
      },
    ],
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
                id: 'tab-local',
                name: 'Local',
                terminals: ['t-local', 't-vela'],
              },
            ],
          },
        ],
      },
      'gpu-box': {
        machine: 'gpu-box',
        version: 1,
        spaces: [
          {
            id: 'sp-gpu',
            name: 'ml-gateway',
            folder: '/srv/ml-gateway',
            tabs: [
              {
                id: 'tab-gpu',
                name: 'GPU',
                terminals: ['gpu-box/t-pi'],
              },
            ],
          },
        ],
      },
    },
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
  }

  const transcripts: Record<string, HerdrTranscriptState> = {
    't-local': {
      terminal: 't-local',
      binding: {
        kind: 'file',
        engine: 'claude',
        path: '/fixture/.claude/projects/vela/local.jsonl',
        sessionId: '11111111-2222-4333-8444-555555555555',
      },
      messages: [
        {
          id: 'l-1',
          role: 'user',
          text: 'Check local OAuth refresh handling.',
          at: new Date(now - 40_000).toISOString(),
        },
        {
          id: 'l-2',
          role: 'assistant',
          text: 'Local gateway OAuth refresh lock is verified and race-free.',
          at: new Date(now - 30_000).toISOString(),
        },
      ],
      totalLines: 2,
      hasEarlier: false,
      model: 'claude-sonnet-4-5',
    },
    'gpu-box/t-pi': {
      terminal: 'gpu-box/t-pi',
      binding: {
        kind: 'file',
        engine: 'pi',
        path: '/home/gpu/.pi/agent/sessions/ml/pi.jsonl',
        sessionId: '22222222-2222-4333-8444-555555555555',
      },
      messages: [
        {
          id: 'r-1',
          role: 'user',
          text: 'Trace the intermittent token timeout on gpu-box.',
          at: new Date(now - 20_000).toISOString(),
        },
        {
          id: 'r-2',
          role: 'assistant',
          text: 'Found it: the remote worker skipped OAuth refresh backoff on HTTP 429 and retried synchronously.',
          at: new Date(now - 10_000).toISOString(),
        },
        {
          id: 'r-3',
          role: 'assistant',
          text: 'Patched OAuth refresh retry jitter and re-ran inference smoke tests cleanly.',
          at: new Date(now - 5_000).toISOString(),
        },
      ],
      totalLines: 3,
      hasEarlier: false,
      model: 'claude-opus-4-6',
    },
    't-vela': {
      terminal: 't-vela',
      binding: {
        kind: 'vela-rpc',
        engine: 'vela',
        sessionId: 'sess-v1',
      },
      messages: [
        {
          id: 'v-1',
          role: 'assistant',
          text: 'Ready to inspect release checklist.',
          at: new Date(now - 60_000).toISOString(),
        },
      ],
      totalLines: 1,
      hasEarlier: false,
    },
  }

  await page.addInitScript(
    ({
      initialSettings: settingsArg,
      snapshotArg,
      transcriptsArg,
    }: {
      initialSettings: SettingsState
      snapshotArg: HerdrSnapshot
      transcriptsArg: Record<string, HerdrTranscriptState>
    }) => {
      const searchCalls: HerdrTranscriptSearchInput[] = []
      const permCalls: HerdrSetPermissionModeInput[] = []
      const runCalls: HerdrRunInput[] = []
      let liveSnap = structuredClone(snapshotArg)
      const snapListeners = new Set<(snap: HerdrSnapshot) => void>()

      const emitSnap = () => {
        const clone = structuredClone(liveSnap)
        for (const fn of snapListeners) fn(clone)
      }

      const permStateFor = (addr: string): HerdrPermissionState | null => {
        const t = liveSnap.terminals.find((item) => item.address === addr)
        if (!t) return null
        if (t.engine === 'vela') {
          return {
            terminal: t.address,
            engine: 'vela',
            supported: false,
            tier: 'ask',
            source: 'default',
            switchMechanism: 'unsupported',
            canSwitch: false,
            reason:
              'Vela CLI permissions are managed by project and environment settings.',
          }
        }
        const label = t.labels['vela.permission_mode']
        const tier = label === 'bypass' ? 'bypass' : 'ask'
        return {
          terminal: t.address,
          engine: t.engine ?? 'pi',
          supported: true,
          tier,
          source: label ? 'label' : 'default',
          switchMechanism: t.engine === 'pi' ? 'live_label' : 'restart_resume',
          canSwitch: true,
        }
      }

      const herdrBridge = {
        getSnapshot: async () => structuredClone(liveSnap),
        onSnapshot: (listener: (snap: HerdrSnapshot) => void) => {
          snapListeners.add(listener)
          return () => snapListeners.delete(listener)
        },
        reconnect: async () => structuredClone(liveSnap),
        run: async (input: HerdrRunInput) => {
          runCalls.push(structuredClone(input))
          const created = structuredClone(liveSnap.terminals[0]!)
          created.address = 't-launched'
          created.title = 'Launched Agent'
          created.turn = 0
          created.labels = {
            'herdr.space': 'sp-vela',
            'vela.gui': '1',
            'vela.permission_mode': input.bypassPermissions ? 'bypass' : 'ask',
          }
          liveSnap = {
            ...liveSnap,
            terminals: [...liveSnap.terminals, created],
          }
          emitSnap()
          return structuredClone(created)
        },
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
        getTranscript: async (addr: string) => {
          // Simulate brief async fetch so we verify SessionFindBar scrolls & highlights AFTER transcript renders!
          await new Promise((r) => setTimeout(r, 40))
          return structuredClone(
            transcriptsArg[addr] ?? {
              terminal: addr,
              binding: { kind: 'pending', engine: 'claude' },
              messages: [],
              totalLines: 0,
              hasEarlier: false,
            },
          )
        },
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
        searchTranscripts: async (
          input: HerdrTranscriptSearchInput,
        ): Promise<HerdrTranscriptSearchResult> => {
          searchCalls.push(structuredClone(input))
          const q = input.query.trim().toLowerCase()
          const hits = []
          for (const t of liveSnap.terminals) {
            const tx = transcriptsArg[t.address]
            if (!tx) continue
            const match = [...tx.messages]
              .reverse()
              .find((m) => m.text.toLowerCase().includes(q))
            if (!match) continue
            hits.push({
              terminal: t.address,
              engine: t.engine ?? 'pi',
              machine: t.machine,
              title: t.title || t.address,
              workspace: t.cwd.split('/').pop(),
              snippet: match.text,
              role:
                match.role === 'user'
                  ? ('user' as const)
                  : ('assistant' as const),
              live: t.state === 'live',
              updatedAt: t.status_ms ?? t.created_ms,
            })
          }
          return { query: input.query.trim(), hits, truncated: false }
        },
        getPermissionState: async (addr: string) => permStateFor(addr),
        setPermissionMode: async (
          input: HerdrSetPermissionModeInput,
        ): Promise<HerdrSetPermissionModeResult<HerdrTerminal>> => {
          permCalls.push(structuredClone(input))
          const idx = liveSnap.terminals.findIndex(
            (t) => t.address === input.terminal,
          )
          if (idx < 0) {
            return { ok: false, code: 'not_found', message: 'Not found' }
          }
          const cur = liveSnap.terminals[idx]!
          if (cur.engine === 'vela') {
            return {
              ok: false,
              code: 'unsupported',
              message: 'Vela CLI permissions are managed by project settings.',
            }
          }
          const isRestart = cur.engine !== 'pi'
          const nextAddress = isRestart
            ? `${cur.address}-${input.tier}`
            : cur.address
          const updated: HerdrTerminal = {
            ...cur,
            address: nextAddress,
            argv:
              cur.engine === 'claude' && input.tier === 'bypass'
                ? ['claude', '--dangerously-skip-permissions']
                : cur.argv,
            labels: {
              ...cur.labels,
              'vela.permission_mode': input.tier,
            },
          }
          if (isRestart && transcriptsArg[cur.address]) {
            transcriptsArg[nextAddress] = {
              ...structuredClone(transcriptsArg[cur.address]!),
              terminal: nextAddress,
            }
          }
          liveSnap = {
            ...liveSnap,
            terminals: liveSnap.terminals.map((t, i) =>
              i === idx ? updated : t,
            ),
          }
          emitSnap()
          return {
            ok: true,
            tier: input.tier,
            appliedVia: isRestart ? 'restart_resume' : 'live_label',
            terminal: structuredClone(updated),
            restarted: isRestart,
          }
        },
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
        herdr: herdrBridge as unknown as DesktopBridge['herdr'],
      }

      window.vela = { ...window.vela, ...bridge } as DesktopBridge
      window.__herdrC4UiTest = { searchCalls, permCalls, runCalls }
      localStorage.removeItem('vela:herdr-sidebar-collapsed')
      localStorage.removeItem('vela:rail-width')
      localStorage.removeItem('vela:theme')
    },
    {
      initialSettings,
      snapshotArg: herdrSnapshot,
      transcriptsArg: transcripts,
    },
  )
  await openRenderer()

  // 1. Home Pre-First-Message Lazy Permission Chip (defaults to Ask, never silently Bypass!)
  const targetCombo = page.getByRole('combobox', { name: 'Project' })
  await targetCombo.waitFor()
  await targetCombo.click()
  await page.getByRole('option', { name: /Claude Code · Herdr/ }).click()

  const lazyChip = page.locator(
    '[data-herdr-permission-chip="ask"][data-herdr-permission-lazy="true"]',
  )
  await lazyChip.waitFor()
  await lazyChip.click()
  const bypassOpt = page.locator('[data-herdr-permission-option="bypass"]')
  await bypassOpt.waitFor()
  await bypassOpt.click()
  await page
    .locator(
      '[data-herdr-permission-chip="bypass"][data-herdr-permission-lazy="true"]',
    )
    .waitFor()
  // Switch back to Ask so we verify explicit Ask launch!
  await page.locator('[data-herdr-permission-chip="bypass"]').click()
  await page.locator('[data-herdr-permission-option="ask"]').click()
  await lazyChip.waitFor()

  // 2. Command Palette (Cmd+K) Cross-Host "In Agent Chats" full-text search
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
  await page.keyboard.press(`${mod}+k`)
  const paletteInput = page.getByRole('combobox', { name: 'Command palette' })
  await paletteInput.waitFor()
  await paletteInput.fill('oauth refresh')

  // Both remote (gpu-box) and local agent chat hits appear under "In Agent Chats" with highlighted <mark>!
  await page.getByText('In Agent Chats', { exact: true }).waitFor()
  const remoteHitOption = page.getByRole('option', {
    name: /GPU Inference Worker/,
  })
  await remoteHitOption.waitFor()
  await page.getByRole('option', { name: /Gateway Auth Refactor/ }).waitFor()
  expect(await remoteHitOption.textContent()).toContain('ml-gateway · gpu-box')
  expect(await remoteHitOption.locator('mark').count()).toBeGreaterThan(0)

  // 3. Click the remote hit -> opens gpu-box/t-pi AND auto-opens pre-filled Cmd+F highlighted!
  await remoteHitOption.click()
  await page
    .getByRole('heading', { name: 'GPU Inference Worker', exact: true })
    .waitFor()

  const findBar = page.locator('[data-session-find="true"]')
  await findBar.waitFor()
  const findInput = findBar.getByRole('textbox')
  expect(await findInput.inputValue()).toBe('oauth refresh')
  // Wait for async transcript load + match highlighting (preferLatest jumps to 2 of 2)!
  await page.locator('[data-find-current="true"]').waitFor()
  expect(await findBar.textContent()).toContain('2 of 2')

  // 4. Live Composer Permission Tier Chip on gpu-box/t-pi: starts Ask -> switch to Bypass -> switch back to Ask!
  const liveAskChip = page.locator('[data-herdr-permission-chip="ask"]')
  await liveAskChip.waitFor()
  await liveAskChip.click()
  await page.getByText(/Takes effect immediately without restarting/i).waitFor()
  await page.locator('[data-herdr-permission-option="bypass"]').click()

  const liveBypassChip = page.locator('[data-herdr-permission-chip="bypass"]')
  await liveBypassChip.waitFor()

  // Toggle back to Ask and confirm IPC call history.
  await liveBypassChip.click()
  await page.locator('[data-herdr-permission-option="ask"]').click()
  await liveAskChip.waitFor()

  const permCalls = await page.evaluate(
    () => window.__herdrC4UiTest?.permCalls ?? [],
  )
  expect(permCalls).toEqual([
    { terminal: 'gpu-box/t-pi', tier: 'bypass' },
    { terminal: 'gpu-box/t-pi', tier: 'ask' },
  ])

  // 5. Switch Ask -> Bypass on Claude (restart_resume replacing t-local -> t-local-bypass) preserves unsent Composer draft!
  await page.getByRole('button', { name: /Gateway Auth Refactor/ }).click()
  await page
    .getByRole('heading', { name: 'Gateway Auth Refactor', exact: true })
    .waitFor()
  const claudeComposer = page.getByRole('textbox', {
    name: 'Message Gateway Auth Refactor',
    exact: true,
  })
  await claudeComposer.waitFor()
  await claudeComposer.fill('Keep my unsent prompt across permission restart')
  await page.locator('[data-herdr-permission-chip="ask"]').click()
  await page.locator('[data-herdr-permission-option="bypass"]').click()
  await page.locator('[data-herdr-terminal="t-local-bypass"]').waitFor()
  await page.locator('[data-herdr-permission-chip="bypass"]').waitFor()
  expect(await claudeComposer.inputValue()).toBe(
    'Keep my unsent prompt across permission restart',
  )

  // 6. Navigate to Vela CLI terminal -> honest read-only Ask chip (Bypass option disabled).
  await page.getByRole('button', { name: /Vela Release Helper/ }).click()
  await page
    .getByRole('heading', { name: 'Vela Release Helper', exact: true })
    .waitFor()
  const velaChip = page.locator('[data-herdr-permission-chip="ask"]')
  await velaChip.waitFor()
  await velaChip.click()
  await page.getByText(/Vela CLI permissions are managed by project/i).waitFor()
  expect(
    await page.locator('[data-herdr-permission-option="bypass"]').isDisabled(),
  ).toBe(true)
}, 30_000)
