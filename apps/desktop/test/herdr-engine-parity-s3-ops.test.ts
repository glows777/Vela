import { describe, expect, test } from 'bun:test'
import { extractAgyPanel } from '../src/main/herdr/agy-panel.ts'
import { prepareRunParams } from '../src/main/herdr/model.ts'
import { extractLiveTerminalFlags } from '../src/main/herdr/permission-inspect.ts'
import { HerdrPermissionService } from '../src/main/herdr/permission-service.ts'
import { HerdrSlashEchoTracker } from '../src/main/herdr/slash-echo.ts'
import { buildHerdrAgentContextMenuItems } from '../src/renderer/herdr/herdr-agent-context-menu.ts'
import { shouldSkipHerdrOptimisticBubble } from '../src/renderer/herdr/use-herdr-commands.ts'
import type { Message } from '../src/shared/bridge.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../src/shared/herdr.ts'
import {
  extractAllowedLaunchFlags,
  hasEngineProgramInArgv,
  stripPermissionLaunchFlags,
} from '../src/shared/herdr-ops.ts'
import {
  isNonJsonlSlashCommand,
  parseNonJsonlSlashCommand,
  parseSlashEchoMessage,
} from '../src/shared/herdr-slash-echo.ts'

const UUID_OLD = '01967511-1111-7111-8111-111111111111'
const UUID_NEW = '01967522-2222-7222-8222-222222222222'

async function waitUntil(
  predicate: () => boolean,
  label: string,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${label}`)
    }
    await Bun.sleep(10)
  }
}

function makeTerminal(overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address: 't1',
    state: 'live',
    machine: null,
    cwd: '/repo',
    argv: ['claude'],
    cols: 120,
    rows: 40,
    created_ms: 1_700_000_000_000,
    pid: 1001,
    foreground: {
      pid: 1002,
      name: 'claude',
      argv: ['claude'],
      cwd: '/repo',
    },
    labels: { 'vela.gui_launch': '1' },
    status: { state: 'idle', app: 'claude-code' },
    records: {},
    turn: 2,
    first_message: null,
    finished_ms: null,
    ...overrides,
  }
}

describe('Slice 3 G9: Flag-preserving Ask <-> Bypass & Restart agent', () => {
  test('preserves safe launch flags across all 5 engines while stripping permission flags and unsafe codex overrides', () => {
    expect(
      hasEngineProgramInArgv('agy', [
        '/opt/homebrew/bin/node',
        '/opt/homebrew/lib/node_modules/@google/antigravity-cli/dist/index.js',
        '--model',
        'gemini-3-pro',
      ]),
    ).toBe(true)

    const claudeFlags = extractAllowedLaunchFlags('claude', [
      'claude',
      '--resume',
      UUID_OLD,
      '--model',
      'claude-opus-4-6',
      '--effort',
      'high',
      '--settings',
      '/Users/test/.claude/custom.json',
      '--add-dir',
      '/repo/a',
      '/repo/b',
      '--dangerously-skip-permissions',
      '--permission-mode',
      'bypassPermissions',
    ])
    expect(stripPermissionLaunchFlags('claude', claudeFlags)).toEqual([
      '--model',
      'claude-opus-4-6',
      '--effort',
      'high',
      '--settings',
      '/Users/test/.claude/custom.json',
      '--add-dir',
      '/repo/a',
      '/repo/b',
    ])

    const codexFlags = extractAllowedLaunchFlags('codex', [
      'codex',
      'resume',
      UUID_OLD,
      '--model',
      'gpt-5.4',
      '-c',
      'model_reasoning_effort="xhigh"',
      '-c',
      'api_key=sk-secret',
      '--config',
      'evil.toml',
      '--add-dir',
      '/repo/extra',
      '--dangerously-bypass-approvals-and-sandbox',
      '-a',
      'never',
    ])
    expect(stripPermissionLaunchFlags('codex', codexFlags)).toEqual([
      '--model',
      'gpt-5.4',
      '-c',
      'model_reasoning_effort="xhigh"',
    ])

    const agyFlags = extractAllowedLaunchFlags('agy', [
      'agy',
      '--resume',
      UUID_OLD,
      '--model',
      'gemini-3-pro',
      '--effort',
      'high',
      '--settings',
      '/tmp/settings.json',
      '--add-dir',
      '/repo/shared',
      '--mode',
      'auto_edit',
      '--yolo',
    ])
    expect(stripPermissionLaunchFlags('agy', agyFlags)).toEqual([
      '--model',
      'gemini-3-pro',
      '--effort',
      'high',
      '--settings',
      '/tmp/settings.json',
      '--add-dir',
      '/repo/shared',
    ])

    // Regression: Node CLIs (`pi`, `claude`) set `process.title`, clobbering OS `foreground.argv` to `["pi"]`.
    expect(
      extractLiveTerminalFlags(
        'pi',
        makeTerminal({
          argv: [
            'pi',
            '-e',
            '/tmp/vela-pi-telemetry.mjs',
            '--model',
            'gpt-5.4',
          ],
          foreground: { pid: 1002, name: 'pi', argv: ['pi'], cwd: '/repo' },
        }),
      ),
    ).toEqual(['--model', 'gpt-5.4'])
  })

  test('setPermissionMode & restartTerminal preserve launch flags, space/title, and never double resume', async () => {
    const terminals = new Map<string, HerdrTerminal>()
    let nextId = 10
    const launchedRuns: Array<{
      argv: string[]
      labels?: Record<string, string>
    }> = []

    const bindings = new Map<
      string,
      { engine: string; sessionId: string; path?: string }
    >()
    const permModes = new Map<string, string>()

    const svc = new HerdrPermissionService({
      client: {
        getSnapshot: () =>
          ({
            connection: 'connected',
            socketPath: '/tmp/non-default.sock',
            docs: {},
            templates: [],
            herdrAppAvailable: false,
            sessionTitles: { 't-codex': 'Codex Sprint' },
            terminals: [...terminals.values()],
          }) as unknown as HerdrSnapshot,
        get: async (addr) => {
          const found = terminals.get(addr)
          if (!found) throw new Error(`missing ${addr}`)
          return found
        },
        run: async (input) => {
          const prepared = prepareRunParams(input) as {
            argv: string[]
            labels?: Record<string, string>
            cwd?: string
          }
          launchedRuns.push({
            argv: [...prepared.argv],
            labels: prepared.labels,
          })
          const created = makeTerminal({
            address: `t${++nextId}`,
            argv: [...prepared.argv],
            foreground: {
              pid: 2000 + nextId,
              name: prepared.argv[0]!,
              argv: [...prepared.argv],
              cwd: prepared.cwd ?? '/repo',
            },
            labels: { ...(prepared.labels ?? {}) },
          })
          terminals.set(created.address, created)
          return created
        },
        kill: async (addr) => {
          const cur = terminals.get(addr)
          if (!cur) throw new Error(`missing ${addr}`)
          const updated = { ...cur, state: 'exited' as const }
          terminals.set(addr, updated)
          return updated
        },
        rm: async (addr) => {
          terminals.delete(addr)
        },
        label: async (addr, patch) => {
          const cur = terminals.get(addr)
          if (!cur) throw new Error(`missing ${addr}`)
          const updated = { ...cur, labels: { ...cur.labels, ...patch } }
          terminals.set(addr, updated)
          return updated
        },
      },
      resolveActiveBinding: async (addr) => {
        const b = bindings.get(addr)
        if (!b) {
          return {
            binding: {
              kind: 'unbound',
              engine: terminals.get(addr)?.engine ?? 'unknown',
              reason: 'none',
            },
          }
        }
        return {
          binding:
            b.engine === 'vela'
              ? {
                  kind: 'vela-rpc',
                  engine: 'vela',
                  sessionId: b.sessionId,
                  source: 'label',
                }
              : {
                  kind: 'file',
                  engine: b.engine as 'claude' | 'codex' | 'agy' | 'pi',
                  sessionId: b.sessionId,
                  path: b.path ?? `/tmp/${b.sessionId}.jsonl`,
                  source: 'pid',
                },
        }
      },
      getCachedTranscriptMeta: (addr) => ({
        messageCount: terminals.get(addr)?.turn ?? 0,
        permissionMode: permModes.get(addr),
      }),
      launchOptions: {
        home: '/tmp/vela-s3-perm-home',
        env: { VELA_HERDR_SOCKET: '/tmp/non-default.sock' },
      },
    })

    terminals.set(
      't-codex',
      makeTerminal({
        address: 't-codex',
        engine: 'codex',
        argv: [
          'codex',
          'resume',
          UUID_OLD,
          '--model',
          'gpt-5.4',
          '-c',
          'model_reasoning_effort="high"',
          '--add-dir',
          '/extra',
          '--dangerously-bypass-approvals-and-sandbox',
        ],
        foreground: {
          pid: 501,
          name: 'codex',
          argv: [
            'codex',
            'resume',
            UUID_OLD,
            '--model',
            'gpt-5.4',
            '-c',
            'model_reasoning_effort="high"',
            '--add-dir',
            '/extra',
            '--dangerously-bypass-approvals-and-sandbox',
          ],
          cwd: '/repo',
        },
        labels: {
          'vela.gui_launch': '1',
          'herdr.space': 'space-main',
          'vela.session': `codex:id:${UUID_OLD}`,
        },
      }),
    )
    bindings.set('t-codex', { engine: 'codex', sessionId: UUID_OLD })

    const codexToAsk = await svc.setPermissionMode({
      terminal: 't-codex',
      tier: 'ask',
    })
    expect(codexToAsk.ok).toBe(true)
    if (codexToAsk.ok) {
      expect(codexToAsk.terminal.argv).toEqual([
        'codex',
        '--no-daemon',
        '--model',
        'gpt-5.4',
        '-c',
        'model_reasoning_effort="high"',
        'resume',
        UUID_OLD,
      ])
      expect(launchedRuns.at(-1)?.labels).toMatchObject({
        'herdr.space': 'space-main',
        'vela.title': 'Codex Sprint',
      })
    }

    terminals.set(
      't-claude',
      makeTerminal({
        address: 't-claude',
        engine: 'claude',
        argv: ['claude', '--model', 'claude-opus-4-6', '--effort', 'high'],
        foreground: {
          pid: 502,
          name: 'claude',
          argv: ['claude', '--model', 'claude-opus-4-6', '--effort', 'high'],
          cwd: '/repo',
        },
      }),
    )
    bindings.set('t-claude', { engine: 'claude', sessionId: UUID_OLD })
    permModes.set('t-claude', 'bypassPermissions')

    const claudeToAsk = await svc.setPermissionMode({
      terminal: 't-claude',
      tier: 'ask',
    })
    expect(claudeToAsk.ok).toBe(true)
    if (claudeToAsk.ok) {
      expect(claudeToAsk.terminal.argv[0]).toBe('claude')
      expect(claudeToAsk.terminal.argv).toContain('--settings')
      expect(claudeToAsk.terminal.argv.slice(-8)).toEqual([
        '--permission-mode',
        'default',
        '--model',
        'claude-opus-4-6',
        '--effort',
        'high',
        '--resume',
        UUID_OLD,
      ])
    }

    terminals.set(
      't-agy',
      makeTerminal({
        address: 't-agy',
        engine: 'agy',
        status: { state: 'working', app: 'agy' },
        argv: [
          'agy',
          '--model',
          'gemini-3-pro',
          '--effort',
          'high',
          '--dangerously-skip-permissions',
        ],
        foreground: {
          pid: 503,
          name: 'agy',
          argv: [
            'agy',
            '--model',
            'gemini-3-pro',
            '--effort',
            'high',
            '--dangerously-skip-permissions',
          ],
          cwd: '/repo',
        },
      }),
    )
    bindings.set('t-agy', { engine: 'agy', sessionId: UUID_NEW })

    const agyRestart = await svc.restartTerminal('t-agy')
    expect(agyRestart.ok).toBe(true)
    if (agyRestart.ok) {
      expect(agyRestart.sessionId).toBe(UUID_NEW)
      expect(agyRestart.terminal.argv).toContain('--resume')
      expect(agyRestart.terminal.argv).toContain(UUID_NEW)
      expect(agyRestart.terminal.argv).toContain('--model')
      expect(agyRestart.terminal.argv).toContain('gemini-3-pro')
      expect(agyRestart.terminal.argv).toContain('--effort')
      expect(agyRestart.terminal.argv).toContain('high')
      expect(agyRestart.terminal.argv).toContain(
        '--dangerously-skip-permissions',
      )
    }

    const menuIds = buildHerdrAgentContextMenuItems({
      herdrAppAvailable: false,
      pinned: false,
      isMuted: false,
      canMarkUnread: true,
      canRestart: true,
    })
      .filter((i): i is { id: string; label: string } => 'id' in i)
      .map((i) => i.id)
    expect(menuIds).toContain('restart-agent')

    svc.dispose()
  })
})

describe('Slice 3 G14: AgyPanel extractor & dynamic non-JSONL local slash command tracking', () => {
  test('extractAgyPanel skips active subagent rows, strips status/footer rows, and ignores interactive dialogs', () => {
    const rule = '─'.repeat(60)
    const screen = [
      '● Assistant reply above',
      rule,
      '❯ ',
      rule,
      '  ⠋ subagent @verifier-b running checks…',
      rule,
      '  Available Skills (3)',
      '  • live-verify — Drive the real product before claiming completion',
      '  • ui-taste-craft — Paper & Ink desktop and mobile polish',
      '  • technical-spike — Read-only codebase investigation',
      '  ↑/↓ to navigate · Enter to select · Esc to close',
      '  gemini-3-pro · 14% context · ~/codes/Vela',
    ].join('\n')

    expect(extractAgyPanel(screen)).toBe(
      [
        'Available Skills (3)',
        '• live-verify — Drive the real product before claiming completion',
        '• ui-taste-craft — Paper & Ink desktop and mobile polish',
        '• technical-spike — Read-only codebase investigation',
      ].join('\n'),
    )

    const dialogScreen = [
      rule,
      '❯ ',
      rule,
      '  Allow run_command in workspace?',
      '  ❯ 1. Yes, allow once',
      '    2. Always allow',
      '    3. No, deny',
      '  Enter to confirm · Esc to cancel',
    ].join('\n')
    expect(extractAgyPanel(dialogScreen)).toBe('')

    // Real `agy 1.6.5` `/model` & bare cursor quota dialogs must return `""` instead of leaking into chat.
    const modelDialogScreen = [
      rule,
      '> ',
      rule,
      '  Switch Model',
      '',
      '  Search: ',
      '  > Gemini Neon (current)',
      '    Gemini Carbon',
      '  Keyboard: ↑/↓ Navigate  ←/→ Effort  enter Select  esc Go Back',
    ].join('\n')
    expect(extractAgyPanel(modelDialogScreen)).toBe('')

    const quotaDialogScreen = [
      rule,
      '> ',
      rule,
      '  Model quota exhausted',
      '  > Switch to Gemini Carbon',
      '    Wait for quota reset',
      '  enter Select · esc Cancel',
    ].join('\n')
    expect(extractAgyPanel(quotaDialogScreen)).toBe('')

    // Real `/skills` uses `enter View` and `/usage` uses `esc Close`, so both still extract cleanly.
    const skillsPanelScreen = [
      rule,
      '> ',
      rule,
      '  Skills (2)',
      '  > live-verify  Live verification harness',
      '    spec-design  First-principles architecture',
      '  Keyboard: ↑/↓ Navigate  enter View  esc Close',
    ].join('\n')
    expect(extractAgyPanel(skillsPanelScreen)).toContain('live-verify')
  })

  test('strips -s/--sandbox on Ask <-> Bypass, preserves pi -e/--extension on Restart, and isolates multi-terminal AgyPanel polling', async () => {
    const codexSandboxFlags = extractAllowedLaunchFlags('codex', [
      'codex',
      '-s',
      'workspace-write',
      '--sandbox=read-only',
      '--model',
      'gpt-5.4',
    ])
    expect(codexSandboxFlags).toEqual([
      '-s',
      'workspace-write',
      '--sandbox=read-only',
      '--model',
      'gpt-5.4',
    ])
    expect(stripPermissionLaunchFlags('codex', codexSandboxFlags)).toEqual([
      '--model',
      'gpt-5.4',
    ])
    const codexBypassLaunch = prepareRunParams(
      {
        argv: [
          'codex',
          ...stripPermissionLaunchFlags('codex', codexSandboxFlags),
        ],
        bypassPermissions: true,
      },
      { home: '/Users/test' },
    )
    expect(codexBypassLaunch.argv).toContain(
      '--dangerously-bypass-approvals-and-sandbox',
    )

    const agySandboxFlags = extractAllowedLaunchFlags('agy', [
      'agy',
      '--sandbox',
      '--model',
      'gemini-2.5-pro',
    ])
    expect(agySandboxFlags).toEqual(['--sandbox', '--model', 'gemini-2.5-pro'])
    expect(stripPermissionLaunchFlags('agy', agySandboxFlags)).toEqual([
      '--model',
      'gemini-2.5-pro',
    ])
    const agyBypassLaunch = prepareRunParams(
      {
        argv: ['agy', ...stripPermissionLaunchFlags('agy', agySandboxFlags)],
        bypassPermissions: true,
      },
      { home: '/Users/test' },
    )
    expect(agyBypassLaunch.argv).toContain('--dangerously-skip-permissions')

    // Arbitrary `-e`/`--extension` scripts remain strictly excluded by Slice C3's code-execution boundary.
    const piExtFlags = extractAllowedLaunchFlags('pi', [
      'pi',
      '-e',
      '/Users/test/.pi/custom-ext.mjs',
      '--extension',
      '/Users/test/.pi/second-ext.mjs',
      '--model',
      'gpt-5.4',
    ])
    expect(piExtFlags).toEqual(['--model', 'gpt-5.4'])

    const rule = '─'.repeat(40)
    const screens: Record<string, string> = {
      't-a': `${rule}\n> \n${rule}\n  Quota A: loading…`,
      't-b': `${rule}\n> \n${rule}\n  Skills B: live-verify`,
    }
    const baseMsg: Message = {
      id: 'u0',
      sessionId: 's',
      role: 'user',
      text: 'hi',
      createdAt: '2026-12-29T00:00:00Z',
    }
    let nowMs = 5_000
    const readStarted: Record<string, number> = { 't-a': 0, 't-b': 0 }
    const readFinished: Record<string, number> = { 't-a': 0, 't-b': 0 }
    const tracker = new HerdrSlashEchoTracker({
      readScreen: async (addr) => {
        readStarted[addr] = (readStarted[addr] ?? 0) + 1
        await Bun.sleep(15)
        readFinished[addr] = (readFinished[addr] ?? 0) + 1
        return screens[addr] ?? ''
      },
      getSnapshot: (addr) => ({
        bindingKey: `file:agy:${addr}`,
        engine: 'agy',
        messages: [baseMsg],
      }),
      onEchoReady: () => {},
      agyInitialWaitMs: 10,
      agyPollIntervalMs: 35,
      agyMaxTrackMs: 400,
      now: () => nowMs,
    })

    try {
      tracker.schedule('t-a', {
        command: '/usage',
        commandName: 'usage',
        beforeScreen: `${rule}\n> \n${rule}`,
        sentAtMs: nowMs,
        engine: 'agy',
      })
      await waitUntil(
        () => (readStarted['t-a'] ?? 0) >= 1,
        't-a initial readScreen start',
      )
      tracker.schedule('t-b', {
        command: '/skills',
        commandName: 'skills',
        beforeScreen: `${rule}\n> \n${rule}`,
        sentAtMs: nowMs,
        engine: 'agy',
      })
      await waitUntil(() => {
        const a = tracker.mergeMessages('t-a', 'file:agy:t-a', [baseMsg])
        const b = tracker.mergeMessages('t-b', 'file:agy:t-b', [baseMsg])
        return (
          a.length === 2 &&
          b.length === 2 &&
          parseSlashEchoMessage(a[1]!)?.output === 'Quota A: loading…' &&
          parseSlashEchoMessage(b[1]!)?.output === 'Skills B: live-verify'
        )
      }, 'both t-a and t-b initial AgyPanel echoes')
      screens['t-a'] = `${rule}\n> \n${rule}\n  Quota A: 88% remaining`
      nowMs += 60
      await waitUntil(() => {
        const a = tracker.mergeMessages('t-a', 'file:agy:t-a', [baseMsg])
        return (
          a.length === 2 &&
          parseSlashEchoMessage(a[1]!)?.output === 'Quota A: 88% remaining'
        )
      }, 't-a updated Quota A echo')

      const mergedA = tracker.mergeMessages('t-a', 'file:agy:t-a', [baseMsg])
      const mergedB = tracker.mergeMessages('t-b', 'file:agy:t-b', [baseMsg])
      expect(parseSlashEchoMessage(mergedA[1]!)).toMatchObject({
        command: '/usage',
        output: 'Quota A: 88% remaining',
      })
      expect(parseSlashEchoMessage(mergedB[1]!)).toMatchObject({
        command: '/skills',
        output: 'Skills B: live-verify',
      })

      tracker.clearTerminal('t-b')
      const aReadsAfterClear = readFinished['t-a'] ?? 0
      await waitUntil(
        () => (readFinished['t-a'] ?? 0) >= aReadsAfterClear + 1,
        'subsequent poll cycle after clearing t-b',
      )
      expect(
        tracker.mergeMessages('t-b', 'file:agy:t-b', [baseMsg]),
      ).toHaveLength(1)
    } finally {
      tracker.dispose()
    }
  })

  test('covers all non-prompted agy local commands while excluding prompted ones and dynamically updates AgyPanel echo', async () => {
    for (const cmd of [
      '/skills',
      '/usage',
      '/context',
      '/mcp',
      '/memory',
      '/hooks',
      '/agents',
      '/tools',
      '/theme',
    ]) {
      expect(isNonJsonlSlashCommand(cmd, 'agy')).toBe(true)
      expect(shouldSkipHerdrOptimisticBubble(cmd, 'agy')).toBe(true)
    }
    for (const prompted of [
      '/goal ship v1',
      '/compact',
      '/schedule',
      '/browser',
      '/plan',
      '/grill-me',
      '/teamwork',
      '/learn',
      '/boost',
      '/clear',
      '/exit',
      '/logout',
    ]) {
      expect(parseNonJsonlSlashCommand(prompted, 'agy')).toBeNull()
    }
    expect(isNonJsonlSlashCommand('/skills', 'claude')).toBe(false)
    // Claude single-line `!cmd` shell escapes emit `:local-cmd` system cards and must skip optimistic user bubbles,
    // while `plainPrompt`-guarded non-commands (`!766`, `!重要`, multiline `!a\nb`) keep optimistic user bubbles.
    expect(
      shouldSkipHerdrOptimisticBubble('!echo SLICE3_BASH_OUTPUT_OK', 'claude'),
    ).toBe(true)
    expect(shouldSkipHerdrOptimisticBubble('!git status', 'claude')).toBe(true)
    expect(shouldSkipHerdrOptimisticBubble('!766', 'claude')).toBe(false)
    expect(shouldSkipHerdrOptimisticBubble('!重要', 'claude')).toBe(false)
    expect(shouldSkipHerdrOptimisticBubble('!echo a\necho b', 'claude')).toBe(
      false,
    )
    expect(shouldSkipHerdrOptimisticBubble('!git status', 'codex')).toBe(false)

    const rule = '─'.repeat(50)
    let currentScreen = [rule, '❯ ', rule, '  Loading usage quota…'].join('\n')
    const baseMessages: Message[] = [
      {
        id: 'u1',
        sessionId: 's1',
        role: 'user',
        text: 'hello',
        createdAt: '2026-12-29T00:00:00Z',
      },
    ]
    let readyCalls = 0
    let readCalls = 0
    let nowMs = 1_000

    const tracker = new HerdrSlashEchoTracker({
      readScreen: async () => {
        readCalls++
        return currentScreen
      },
      getSnapshot: () => ({
        bindingKey: 'file:agy:s1',
        engine: 'agy',
        messages: baseMessages,
      }),
      onEchoReady: () => {
        readyCalls++
      },
      agyInitialWaitMs: 15,
      agyPollIntervalMs: 35,
      agyMaxTrackMs: 400,
      now: () => nowMs,
    })

    try {
      tracker.schedule('t-agy', {
        command: '/usage',
        commandName: 'usage',
        beforeScreen: `${rule}\n❯ \n${rule}`,
        sentAtMs: nowMs,
        engine: 'agy',
      })

      await waitUntil(
        () =>
          tracker.mergeMessages('t-agy', 'file:agy:s1', baseMessages).length ===
          2,
        'initial agy loading echo',
      )
      nowMs += 40
      let merged = tracker.mergeMessages('t-agy', 'file:agy:s1', baseMessages)
      expect(merged).toHaveLength(2)
      expect(parseSlashEchoMessage(merged[1]!)).toMatchObject({
        command: '/usage',
        output: 'Loading usage quota…',
      })

      currentScreen = [
        rule,
        '❯ ',
        rule,
        '  Gemini 3 Pro: 92% remaining (resets in 4h)',
      ].join('\n')
      nowMs += 70
      await waitUntil(() => {
        const cur = tracker.mergeMessages('t-agy', 'file:agy:s1', baseMessages)
        return (
          cur.length === 2 &&
          parseSlashEchoMessage(cur[1]!)?.output ===
            'Gemini 3 Pro: 92% remaining (resets in 4h)'
        )
      }, 'updated agy quota echo')
      merged = tracker.mergeMessages('t-agy', 'file:agy:s1', baseMessages)
      expect(merged).toHaveLength(2)
      expect(parseSlashEchoMessage(merged[1]!)).toMatchObject({
        command: '/usage',
        output: 'Gemini 3 Pro: 92% remaining (resets in 4h)',
      })
      expect(readyCalls).toBeGreaterThanOrEqual(2)

      currentScreen = `${rule}\n❯ \n${rule}`
      const readsAtClose = readCalls
      await waitUntil(
        () => readCalls >= readsAtClose + 1,
        'poll after agy panel closed',
      )
      merged = tracker.mergeMessages('t-agy', 'file:agy:s1', baseMessages)
      expect(parseSlashEchoMessage(merged[1]!)?.output).toBe(
        'Gemini 3 Pro: 92% remaining (resets in 4h)',
      )
    } finally {
      tracker.dispose()
    }
  })
})
