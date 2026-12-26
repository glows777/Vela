import { afterEach, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { HerdrClient } from '../src/main/herdr/client.ts'
import {
  dispatchHerdrRequest,
  HerdrAttachRegistry,
  type HerdrIpcSender,
} from '../src/main/herdr/ipc-dispatch.ts'
import { SeenTracker } from '../src/main/herdr/labels.ts'
import { encodePiCwd } from '../src/main/herdr/parsers/normalize.ts'
import type { TranscriptIO } from '../src/main/herdr/parsers/types.ts'
import {
  captureSlashEchoBeforeSend,
  diffTerminalScreenOutput,
  HerdrSlashEchoTracker,
  SLASH_ECHO_WAIT_MS,
} from '../src/main/herdr/slash-echo.ts'
import { HerdrTranscriptService } from '../src/main/herdr/transcript-service.ts'
import { HerdrSlashEchoCard } from '../src/renderer/herdr/herdr-slash-echo-card.tsx'
import { shouldSkipHerdrOptimisticBubble } from '../src/renderer/herdr/use-herdr-commands.ts'
import { applyLocalePreference } from '../src/renderer/i18n.tsx'
import type { Message } from '../src/shared/bridge.ts'
import type {
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'
import {
  buildSlashEchoMessage,
  isNonJsonlSlashCommand,
  parseNonJsonlSlashCommand,
  parseSlashEchoMessage,
} from '../src/shared/herdr-slash-echo.ts'

afterEach(() => {
  applyLocalePreference('en', undefined, false)
})

function makeTerminal(
  address = 'claude-1',
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  return {
    address,
    machine: null,
    engine: 'claude',
    name: address,
    title: 'Claude',
    labels: { 'vela.gui': '1' },
    argv: ['claude'],
    cwd: '/tmp/repo',
    state: 'live',
    created_ms: 1_700_000_000_000,
    finished_ms: null,
    pid: 4321,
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

describe('non-JSONL slash command parsing & optimistic bubble guard', () => {
  test('recognizes /cost, /status, /help, /usage, /context and rejects non-matching inputs', () => {
    expect(SLASH_ECHO_WAIT_MS).toBe(2500)
    for (const cmd of [
      '/cost',
      '/status',
      '/help',
      '/usage',
      '/context',
      '  /STATUS --verbose  ',
    ]) {
      expect(isNonJsonlSlashCommand(cmd)).toBe(true)
    }
    expect(parseNonJsonlSlashCommand('/cost')).toEqual({
      name: 'cost',
      command: '/cost',
    })
    for (const nonEcho of [
      '',
      'hello /status',
      '/compact',
      '/cost\nsecond line',
      '/unknown-cmd',
    ]) {
      expect(isNonJsonlSlashCommand(nonEcho)).toBe(false)
    }
  })

  test('skips optimistic user bubbles for non-JSONL slash commands across all engines', () => {
    for (const engine of ['claude', 'codex', 'pi', 'agy', 'vela']) {
      expect(shouldSkipHerdrOptimisticBubble('/cost', engine)).toBe(true)
      expect(shouldSkipHerdrOptimisticBubble('/status', engine)).toBe(true)
      expect(shouldSkipHerdrOptimisticBubble('/help', engine)).toBe(true)
      expect(shouldSkipHerdrOptimisticBubble('/usage', engine)).toBe(true)
      expect(shouldSkipHerdrOptimisticBubble('/context', engine)).toBe(true)
      expect(shouldSkipHerdrOptimisticBubble('explain main.ts', engine)).toBe(
        false,
      )
    }
  })

  test('round-trips synthetic slash-echo system messages cleanly', () => {
    const msg = buildSlashEchoMessage({
      id: '123:cost',
      sessionId: 'claude-1',
      command: '/cost',
      output: 'Total cost: $0.14\nInput: 12,400 tokens',
      createdAt: '2026-12-25T00:00:00.000Z',
    })
    expect(msg.role).toBe('system')
    expect(parseSlashEchoMessage(msg)).toEqual({
      id: msg.id,
      command: '/cost',
      output: 'Total cost: $0.14\nInput: 12,400 tokens',
      createdAt: '2026-12-25T00:00:00.000Z',
    })
    expect(
      parseSlashEchoMessage({
        id: 'regular-sys',
        role: 'system',
        text: 'hello',
        createdAt: '2026-12-25T00:00:00.000Z',
      }),
    ).toBeNull()
  })
})

describe('diffTerminalScreenOutput', () => {
  test('extracts newly printed ANSI-stripped /cost lines after scroll anchor and strips CLI chrome', () => {
    const before = [
      'Assistant: Done updating tests.',
      'All 14 tests passed.',
      '────────────────────────',
      '❯ ',
      '? for shortcuts',
    ].join('\n')
    const after = [
      'Assistant: Done updating tests.',
      'All 14 tests passed.',
      '\x1b[32m❯ /cost\x1b[0m',
      '\x1b[1mTotal cost:\x1b[0m $0.18',
      'Total duration (API): 14.2s',
      'Total tokens: 18,920',
      '────────────────────────',
      '❯ ',
      '? for shortcuts',
    ].join('\n')

    expect(diffTerminalScreenOutput(before, after, '/cost')).toBe(
      [
        'Total cost: $0.18',
        'Total duration (API): 14.2s',
        'Total tokens: 18,920',
      ].join('\n'),
    )
  })

  test('unwraps full-screen boxed /status modal overlays cleanly', () => {
    const before = ['Old output line 1', 'Old output line 2', '❯ '].join('\n')
    const after = [
      '╭──────────────────────────────╮',
      '│ Session status               │',
      '│ Model: claude-opus-4-6       │',
      '│ Account: team@vela.dev       │',
      '╰──────────────────────────────╯',
      'Esc to close',
    ].join('\n')

    expect(diffTerminalScreenOutput(before, after, '/status')).toBe(
      [
        'Session status',
        'Model: claude-opus-4-6',
        'Account: team@vela.dev',
      ].join('\n'),
    )
  })

  test('returns empty string when screen did not change', () => {
    const same = 'Line 1\n❯ \n'
    expect(diffTerminalScreenOutput(same, same, '/status')).toBe('')
  })
})

describe('HerdrSlashEchoTracker & HerdrTranscriptService 2.5s fallback', () => {
  test('emits synthetic command-echo card after wait window when no JSONL assistant turn arrives', async () => {
    let screen = 'Ready.\n❯ \n'
    const messages: Message[] = [
      {
        id: 'u1',
        sessionId: 'claude-1',
        role: 'user',
        text: 'Hello',
        createdAt: '2026-12-25T00:00:00.000Z',
      },
      {
        id: 'a1',
        sessionId: 'claude-1',
        role: 'assistant',
        text: 'Hi there.',
        createdAt: '2026-12-25T00:00:01.000Z',
      },
    ]

    let readyCount = 0
    const tracker = new HerdrSlashEchoTracker({
      readScreen: async () => screen,
      getSnapshot: () => ({ bindingKey: 'file:claude:s1', messages }),
      onEchoReady: () => {
        readyCount++
      },
      waitMs: 25,
      now: () => 1_700_000_005_000,
    })

    const pre = await captureSlashEchoBeforeSend(
      {
        readScreen: async () => ({
          text: screen,
          complete: true,
          how: 'screen',
          why: null,
        }),
      },
      'claude-1',
      '/cost',
    )
    expect(pre).not.toBeNull()
    tracker.schedule('claude-1', pre!)

    screen = [
      'Ready.',
      '❯ /cost',
      'Total cost: $0.07',
      'Context: 12%',
      '❯ ',
    ].join('\n')

    await new Promise((r) => setTimeout(r, 60))
    expect(readyCount).toBe(1)

    const merged = tracker.mergeMessages('claude-1', 'file:claude:s1', messages)
    expect(merged).toHaveLength(3)
    const parsed = parseSlashEchoMessage(merged[2]!)
    expect(parsed?.command).toBe('/cost')
    expect(parsed?.output).toBe('Total cost: $0.07\nContext: 12%')
    tracker.dispose()
  })

  test('suppresses synthetic echo when a real JSONL assistant turn arrives before timeout', async () => {
    let screen = 'Ready.\n❯ \n'
    const messages: Message[] = [
      {
        id: 'u1',
        sessionId: 'claude-1',
        role: 'user',
        text: 'Hello',
        createdAt: '2026-12-25T00:00:00.000Z',
      },
    ]
    let readyCount = 0
    const tracker = new HerdrSlashEchoTracker({
      readScreen: async () => screen,
      getSnapshot: () => ({ bindingKey: 'file:claude:s1', messages }),
      onEchoReady: () => {
        readyCount++
      },
      waitMs: 30,
    })
    tracker.schedule('claude-1', {
      command: '/help',
      commandName: 'help',
      beforeScreen: screen,
      sentAtMs: Date.now(),
    })

    // Simulate JSONL appending a real assistant turn before the timer fires.
    messages.push({
      id: 'a-real',
      sessionId: 'claude-1',
      role: 'assistant',
      text: 'Here is help.',
      createdAt: '2026-12-25T00:00:02.000Z',
    })
    screen = 'Ready.\n❯ /help\nHelp text\n❯ \n'

    await new Promise((r) => setTimeout(r, 65))
    expect(readyCount).toBe(0)
    expect(
      tracker.mergeMessages('claude-1', 'file:claude:s1', messages),
    ).toHaveLength(2)
    tracker.dispose()
  })

  test('wires ipc-dispatch send -> HerdrTranscriptService -> canonicalTurns end-to-end', async () => {
    let screen = 'Welcome\n❯ \n'
    const terminal = makeTerminal('claude-1')
    const snapshot: HerdrSnapshot = {
      connected: true,
      reconnecting: false,
      error: null,
      features: [],
      machines: [],
      terminals: [terminal],
      docs: [],
      seen: {},
      pinned: [],
      templates: [],
    }
    const client = {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      send: async () => {
        screen =
          'Welcome\n❯ /status\nModel: claude-opus-4-6\nStatus: Connected\n❯ \n'
        return { turn: 1, started: true, status: 'idle' }
      },
      keys: async () => ({ turn: 1, status: 'idle' }),
      readScreen: async () => ({
        text: screen,
        complete: true,
        how: 'screen',
        why: null,
      }),
      fileRead: async () => ({ text: '', first: 0, last: 0, lines: 0 }),
      machineExec: async () => ({
        stdout: '',
        stderr: '',
        stdoutBytes: new Uint8Array(0),
        stderrBytes: new Uint8Array(0),
        stdoutBase64: '',
        stderrBase64: '',
        code: 0,
        signal: null,
        truncated: false,
        timed_out: false,
        ms: 1,
      }),
    } as unknown as HerdrClient

    const io: TranscriptIO = {
      homeDir: '/tmp',
      isLocal: () => true,
      readScreen: async () => screen,
      readLines: async () => ({ text: '', first: 0, last: 0, lines: 0 }),
      readLocalFile: async () => null,
      exec: async () => ({
        code: 1,
        stdout: '',
        stderr: '',
        timedOut: false,
        truncated: false,
      }),
    }

    const service = new HerdrTranscriptService({
      client,
      io,
      slashEchoWaitMs: 30,
      pendingPollMs: 10_000,
      sendNudgeDelaysMs: [10_000, 10_000],
    })
    const updates: HerdrTranscriptState<Message>[] = []
    service.onUpdate((s) => updates.push(s))

    await service.getTranscript('claude-1', true)

    const sender: HerdrIpcSender = {
      id: 1,
      isDestroyed: () => false,
      sendEvent: () => {},
    }
    await dispatchHerdrRequest(
      client,
      new SeenTracker(),
      new HerdrAttachRegistry(),
      sender,
      { method: 'send', terminal: 'claude-1', text: '/status' },
      service,
    )

    await new Promise((r) => setTimeout(r, 80))
    const latest = updates.at(-1)
    expect(latest).toBeDefined()
    expect(latest!.messages).toHaveLength(1)
    expect(latest!.canonicalTurns).toHaveLength(1)
    const parsed = parseSlashEchoMessage(latest!.messages[0]!)
    expect(parsed?.command).toBe('/status')
    expect(parsed?.output).toContain('Model: claude-opus-4-6')
    expect(parsed?.output).toContain('Status: Connected')

    service.dispose()
  })

  test('preserves workspaceCwd and absolute-path workspace artifact cards when slash echo rebuilds canonical turns', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'vela-slash-cwd-'))
    const homeDir = join(tmpRoot, 'home')
    const workspaceDir = join(tmpRoot, 'repo')
    const piDir = join(
      homeDir,
      '.pi',
      'agent',
      'sessions',
      encodePiCwd(workspaceDir),
    )
    mkdirSync(piDir, { recursive: true })
    const transcriptPath = join(
      piDir,
      '2026-12-26T00-00-00-000Z_pi-slash-cwd.jsonl',
    )
    const absReport = join(workspaceDir, 'reports', 'cost-report.html')
    writeFileSync(
      transcriptPath,
      `${[
        JSON.stringify({
          type: 'session',
          id: 'pi-slash-cwd',
          cwd: workspaceDir,
        }),
        JSON.stringify({
          type: 'message',
          id: 'u1',
          parentId: null,
          timestamp: '2026-12-26T00:00:00.000Z',
          message: { role: 'user', content: 'Generate report' },
        }),
        JSON.stringify({
          type: 'message',
          id: 'a1',
          parentId: 'u1',
          timestamp: '2026-12-26T00:00:01.000Z',
          message: {
            role: 'assistant',
            content: [
              {
                type: 'toolCall',
                id: 'tc-1',
                name: 'write_file',
                arguments: { path: absReport, content: '<h1>Cost</h1>' },
              },
              { type: 'text', text: 'Wrote report.' },
            ],
          },
        }),
      ].join('\n')}\n`,
      'utf8',
    )

    let screen = 'Welcome\n❯ \n'
    const terminal = makeTerminal('pi-slash-1', {
      cwd: workspaceDir,
      labels: { 'pi.session_file': transcriptPath },
      foreground: { pid: 202, name: 'pi', argv: ['pi'], cwd: workspaceDir },
    })
    const snapshot: HerdrSnapshot = {
      connection: 'connected',
      socketPath: '/tmp/herdr.sock',
      version: '0.1.23',
      coreName: 'local',
      features: [],
      terminals: [terminal],
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
    }
    const client = {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      send: async () => {
        screen = 'Welcome\n❯ /cost\nSession cost: $0.04 (12k tokens)\n❯ \n'
        return { turn: 1, started: true, status: 'idle' }
      },
      readScreen: async () => ({
        text: screen,
        complete: true,
        how: 'screen',
        why: null,
      }),
      fileRead: async ({ path: p }: { path: string }) => {
        const text = readFileSync(p, 'utf8')
        const lines = text.split('\n').filter(Boolean).length
        return { text, first: 1, last: lines, lines }
      },
    } as unknown as HerdrClient
    const io: TranscriptIO = {
      homeDir,
      isLocal: () => true,
      readScreen: async () => screen,
      readLines: async () => ({ text: '', first: 0, last: 0, lines: 0 }),
      readLocalFile: async (p) => readFileSync(p, 'utf8'),
      exec: async () => ({
        code: 1,
        stdout: '',
        stderr: '',
        timedOut: false,
        truncated: false,
      }),
    }

    const service = new HerdrTranscriptService({
      client,
      io,
      slashEchoWaitMs: 25,
      pendingPollMs: 10_000,
      sendNudgeDelaysMs: [10_000, 10_000],
    })
    const updates: HerdrTranscriptState<Message>[] = []
    service.onUpdate((s) => updates.push(s))

    try {
      const initial = await service.getTranscript('pi-slash-1', true)
      const hasReportCard = (state: HerdrTranscriptState<Message>) =>
        Boolean(
          state.canonicalTurns?.[1]?.displaySegments?.some(
            (seg) =>
              seg.kind === 'artifact_card' &&
              seg.card.sourcePath === 'reports/cost-report.html' &&
              seg.card.previewRef === 'workspace:reports/cost-report.html',
          ),
        )
      expect(hasReportCard(initial)).toBe(true)

      const sender: HerdrIpcSender = {
        id: 1,
        isDestroyed: () => false,
        sendEvent: () => {},
      }
      await dispatchHerdrRequest(
        client,
        new SeenTracker(),
        new HerdrAttachRegistry(),
        sender,
        { method: 'send', terminal: 'pi-slash-1', text: '/cost' },
        service,
      )

      await new Promise((r) => setTimeout(r, 80))
      const afterEcho = updates.at(-1)
      expect(afterEcho).toBeDefined()
      expect(afterEcho!.canonicalTurns?.length).toBeGreaterThanOrEqual(3)
      expect(hasReportCard(afterEcho!)).toBe(true)

      const cachedAfterEcho = await service.getTranscript('pi-slash-1', true)
      expect(hasReportCard(cachedAfterEcho)).toBe(true)
    } finally {
      service.dispose()
      rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})

describe('HerdrSlashEchoCard', () => {
  test('renders command pill, monospace output, and localized chrome in en and zh-Hans', () => {
    const html = renderToStaticMarkup(
      createElement(HerdrSlashEchoCard, {
        echo: {
          id: 'herdr-slash-echo:1:cost',
          command: '/cost',
          output: 'Total cost: $0.12',
          createdAt: '2026-12-25T00:00:00.000Z',
        },
        onOpenTerminal: () => {},
        onDismiss: () => {},
      }),
    )
    expect(html).toContain('data-herdr-slash-echo="true"')
    expect(html).toContain('/cost')
    expect(html).toContain('Terminal output')
    expect(html).toContain('Total cost: $0.12')
    expect(html).toContain('Open Terminal')

    applyLocalePreference('zh-Hans', undefined, false)
    const zhEmpty = renderToStaticMarkup(
      createElement(HerdrSlashEchoCard, {
        echo: {
          id: 'herdr-slash-echo:2:status',
          command: '/status',
          output: '',
          createdAt: '2026-12-25T00:00:00.000Z',
        },
      }),
    )
    expect(zhEmpty).toContain('终端输出')
    expect(zhEmpty).toContain('命令已在终端执行，未产生可见输出。')
  })
})
