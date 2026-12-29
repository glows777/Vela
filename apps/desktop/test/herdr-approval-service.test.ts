import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  isWriteInOpenOnScreen,
  parseLiveScreenPrompt,
} from '../src/main/herdr/approval-live-screen.ts'
import { parseApprovalScreen } from '../src/main/herdr/approval-parser.ts'
import {
  alignApprovalPrompt,
  buildPromptFromCall,
  encodePromptKey,
  extractPendingToolCalls,
  hasUnansweredAskUserQuestion,
  resolvePromptOptionIndex,
} from '../src/main/herdr/approval-prompt-align.ts'
import {
  encodeApprovalKeysToBytes,
  getHerdrApproval,
  type HerdrApprovalClient,
  resolveHerdrApproval,
} from '../src/main/herdr/approval-service.ts'
import { readLocalClaudeSubagentPendingCalls } from '../src/main/herdr/approval-subagent-calls.ts'
import {
  CHAT_BUSY_STALE_MS,
  chatBusy,
  chatBusyForMs,
  HerdrAgyStatusArbitrator,
  isTranscriptChatBusy,
} from '../src/main/herdr/chat-busy.ts'
import type { HerdrClient } from '../src/main/herdr/client.ts'
import {
  buildReconciledHerdrSnapshot,
  createEmptyHerdrOverlays,
  type HerdrArbitratedStatusOverride,
} from '../src/main/herdr/client-snapshot.ts'
import {
  dispatchHerdrRequest,
  HerdrAttachRegistry,
  type HerdrIpcSender,
} from '../src/main/herdr/ipc-dispatch.ts'
import { SeenTracker } from '../src/main/herdr/labels.ts'
import {
  loadHerdrSettings,
  saveHerdrSettings,
} from '../src/main/herdr/preferences.ts'
import type {
  HerdrAttachHandle,
  HerdrAttachOptions,
  HerdrSendOptions,
  HerdrSettings,
  HerdrSnapshot,
  HerdrTerminal,
} from '../src/shared/herdr.ts'
import {
  encodeApprovalPromptKey,
  mergeScrolledApproval,
} from '../src/shared/herdr-approval-scroll.ts'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vela-herdr-s5-'))
  tempDirs.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

function makeTerminal(overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address: 't1',
    machine: null,
    engine: 'claude',
    name: null,
    title: 'Claude',
    labels: {},
    argv: ['claude'],
    cwd: '/workspace/app',
    state: 'live',
    created_ms: 1,
    finished_ms: null,
    pid: 100,
    parent: null,
    cols: 120,
    rows: 36,
    keep: false,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 4,
    reported: true,
    status: {
      state: 'blocked',
      app: 'claude-code',
      kind: 'permission',
      msg: 'Allow Bash?',
    },
    status_ms: 1000,
    records: {},
    foreground: {
      pid: 500,
      name: 'claude',
      argv: ['claude'],
      cwd: '/workspace/app',
    },
    first_message: null,
    template: null,
    identity: '',
    ...overrides,
  }
}

function makeFakeClient(options: {
  terminal?: HerdrTerminal
  liveTerminal?: HerdrTerminal | Error
  attachTerminal?: HerdrTerminal
  features?: string[]
  attachAutomaticInput?: boolean
  screen?: string
}) {
  const snapshotTerminal = options.terminal ?? makeTerminal()
  const snapshot: HerdrSnapshot = {
    connection: 'connected',
    socketPath: '/tmp/fake.sock',
    version: '0.1.23',
    coreName: 'local',
    features: options.features ?? ['automatic_input'],
    terminals: [snapshotTerminal],
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
  }

  const readCalls: string[] = []
  const sendCalls: {
    terminal: string
    text: string
    opts?: HerdrSendOptions
  }[] = []
  const keyCalls: { terminal: string; keys: string[] }[] = []
  const attachCalls: HerdrAttachOptions[] = []
  const attachWrites: { data: Uint8Array | string; automatic?: boolean }[] = []
  let attachClosed = 0

  const client: HerdrApprovalClient = {
    getSnapshot: () => snapshot,
    async get() {
      if (options.liveTerminal instanceof Error) throw options.liveTerminal
      return options.liveTerminal ?? snapshotTerminal
    },
    async readScreen(terminal) {
      readCalls.push(terminal)
      return {
        text: options.screen ?? '',
        complete: true,
        how: 'screen',
        why: 'blocked',
      }
    },
    async send(terminal, text, opts) {
      sendCalls.push({ terminal, text, opts })
      return { turn: snapshotTerminal.turn, started: true, status: 'working' }
    },
    async keys(terminal, keys) {
      keyCalls.push({ terminal, keys })
      return { turn: snapshotTerminal.turn, status: 'working' }
    },
    async attach(opts) {
      attachCalls.push(opts)
      const handle: HerdrAttachHandle = {
        terminal:
          options.attachTerminal ??
          (options.liveTerminal instanceof Error
            ? snapshotTerminal
            : (options.liveTerminal ?? snapshotTerminal)),
        automaticInput: options.attachAutomaticInput ?? true,
        resizeNotifications: false,
        write(data, automatic) {
          attachWrites.push({ data, automatic })
        },
        resize() {},
        focus() {},
        ack() {},
        async close() {
          attachClosed++
        },
      }
      return handle
    },
  }

  return {
    client,
    snapshot,
    readCalls,
    sendCalls,
    keyCalls,
    attachCalls,
    attachWrites,
    get attachClosed() {
      return attachClosed
    },
  }
}

describe('Herdr approval service', () => {
  test('encodes raw printable keys and named keys, returning null for complex keys', () => {
    expect(Array.from(encodeApprovalKeysToBytes(['1', 'enter'])!)).toEqual([
      0x31, 0x0d,
    ])
    expect(Array.from(encodeApprovalKeysToBytes(['y', 'enter'])!)).toEqual([
      0x79, 0x0d,
    ])
    expect(
      Array.from(encodeApprovalKeysToBytes(['esc', 'tab', 'space'])!),
    ).toEqual([0x1b, 0x09, 0x20])
    expect(encodeApprovalKeysToBytes([])).toBeNull()
    expect(encodeApprovalKeysToBytes(['Up', 'enter'])).toBeNull()
    expect(encodeApprovalKeysToBytes(['C-c'])).toBeNull()
  })

  test('getHerdrApproval reads screen (lines: 0) only while live & blocked and parses verbatim options', async () => {
    const screen = [
      'Bash command',
      '  bun run test',
      '',
      'Do you want to proceed?',
      '❯ 1. Yes',
      '  2. No',
      'Esc to cancel',
    ].join('\n')
    const fake = makeFakeClient({ screen })

    const approval = await getHerdrApproval(fake.client, 't1')
    expect(fake.readCalls).toEqual(['t1'])
    expect(approval).toMatchObject({
      address: 't1',
      foregroundPid: 500,
      turn: 4,
      statusKind: 'permission',
      parsed: {
        kind: 'permission',
        mode: 'numbered',
        title: 'Do you want to proceed?',
        options: [
          { label: 'Yes', keys: ['1', 'enter'], primary: true },
          { label: 'No', keys: ['2', 'enter'] },
        ],
      },
    })

    // Non-blocked terminal skips readScreen completely.
    const idle = makeFakeClient({
      terminal: makeTerminal({ status: { state: 'idle', app: 'claude-code' } }),
    })
    expect(await getHerdrApproval(idle.client, 't1')).toBeNull()
    expect(idle.readCalls).toEqual([])
  })

  test('refuses to write when foreground.pid, turn, or blocked state became stale', async () => {
    const cases: {
      name: string
      liveTerminal: HerdrTerminal | Error
      reason: string
    }[] = [
      {
        name: 'foreground pid changed',
        liveTerminal: makeTerminal({
          foreground: {
            pid: 999,
            name: 'zsh',
            argv: ['-zsh'],
            cwd: '/workspace/app',
          },
        }),
        reason: 'foreground_changed',
      },
      {
        name: 'turn incremented',
        liveTerminal: makeTerminal({ turn: 5 }),
        reason: 'turn_changed',
      },
      {
        name: 'no longer blocked',
        liveTerminal: makeTerminal({
          status: { state: 'working', app: 'claude-code' },
        }),
        reason: 'not_blocked',
      },
      {
        name: 'terminal finished',
        liveTerminal: makeTerminal({ state: 'finished' }),
        reason: 'terminal_not_live',
      },
      {
        name: 'terminal vanished',
        liveTerminal: new Error('not found'),
        reason: 'terminal_not_found',
      },
    ]

    for (const item of cases) {
      const fake = makeFakeClient({ liveTerminal: item.liveTerminal })
      const res = await resolveHerdrApproval(fake.client, {
        terminal: 't1',
        expectedForegroundPid: 500,
        expectedTurn: 4,
        action: { kind: 'keys', keys: ['1', 'enter'] },
      })
      expect(res, item.name).toEqual({
        ok: false,
        stale: true,
        reason: item.reason,
      })
      expect(fake.attachCalls, item.name).toEqual([])
      expect(fake.keyCalls, item.name).toEqual([])
      expect(fake.sendCalls, item.name).toEqual([])
    }
  })

  test('uses AUTOMATIC_INPUT (kind 6) when negotiated on both hello and attach, and closes cleanly', async () => {
    const fake = makeFakeClient({
      features: ['automatic_input'],
      attachAutomaticInput: true,
    })

    const res = await resolveHerdrApproval(fake.client, {
      terminal: 't1',
      expectedForegroundPid: 500,
      expectedTurn: 4,
      action: { kind: 'keys', keys: ['1', 'enter'] },
    })
    expect(res).toEqual({ ok: true, via: 'automatic_input' })
    expect(fake.attachCalls).toEqual([
      {
        terminal: 't1',
        cols: 120,
        rows: 36,
        observe: false,
        resizeNotifications: false,
        history: 0,
      },
    ])
    expect(fake.attachWrites).toHaveLength(1)
    expect(fake.attachWrites[0]!.automatic).toBe(true)
    expect(Array.from(fake.attachWrites[0]!.data as Uint8Array)).toEqual([
      0x31, 0x0d,
    ])
    expect(fake.attachClosed).toBe(1)
    expect(fake.keyCalls).toEqual([])
  })

  test('aborts without writing if attach reply reveals terminal became stale mid-flight', async () => {
    const fake = makeFakeClient({
      features: ['automatic_input'],
      attachAutomaticInput: true,
      attachTerminal: makeTerminal({ turn: 5 }),
    })

    const res = await resolveHerdrApproval(fake.client, {
      terminal: 't1',
      expectedForegroundPid: 500,
      expectedTurn: 4,
      action: { kind: 'keys', keys: ['1', 'enter'] },
    })
    expect(res).toEqual({ ok: false, stale: true, reason: 'turn_changed' })
    expect(fake.attachWrites).toEqual([])
    expect(fake.attachClosed).toBe(1)
    expect(fake.keyCalls).toEqual([])
  })

  test('falls back to client.keys when automatic_input is unsupported or key is non-raw', async () => {
    // 1) hello lacks feature
    const noHello = makeFakeClient({ features: [] })
    expect(
      await resolveHerdrApproval(noHello.client, {
        terminal: 't1',
        expectedForegroundPid: 500,
        expectedTurn: 4,
        action: { kind: 'keys', keys: ['y', 'enter'] },
      }),
    ).toEqual({ ok: true, via: 'keys' })
    expect(noHello.attachCalls).toEqual([])
    expect(noHello.keyCalls).toEqual([{ terminal: 't1', keys: ['y', 'enter'] }])

    // 2) attach reply declines automatic_input
    const noAttach = makeFakeClient({
      features: ['automatic_input'],
      attachAutomaticInput: false,
    })
    expect(
      await resolveHerdrApproval(noAttach.client, {
        terminal: 't1',
        expectedForegroundPid: 500,
        expectedTurn: 4,
        action: { kind: 'keys', keys: ['2', 'enter'] },
      }),
    ).toEqual({ ok: true, via: 'keys' })
    expect(noAttach.attachWrites).toEqual([])
    expect(noAttach.attachClosed).toBe(1)
    expect(noAttach.keyCalls).toEqual([
      { terminal: 't1', keys: ['2', 'enter'] },
    ])

    // 3) arrow key cannot be raw-mapped
    const complexKey = makeFakeClient({
      features: ['automatic_input'],
      attachAutomaticInput: true,
    })
    expect(
      await resolveHerdrApproval(complexKey.client, {
        terminal: 't1',
        expectedForegroundPid: 500,
        expectedTurn: 4,
        action: { kind: 'keys', keys: ['Down', 'enter'] },
      }),
    ).toEqual({ ok: true, via: 'keys' })
    expect(complexKey.attachCalls).toEqual([])
    expect(complexKey.keyCalls).toEqual([
      { terminal: 't1', keys: ['Down', 'enter'] },
    ])
  })

  test('delivers agy plan-review text-input via terminal.send with force: true', async () => {
    const fake = makeFakeClient({
      terminal: makeTerminal({
        engine: 'agy',
        status: { state: 'blocked', app: 'antigravity', kind: 'question' },
      }),
    })

    const empty = await resolveHerdrApproval(fake.client, {
      terminal: 't1',
      expectedForegroundPid: 500,
      expectedTurn: 4,
      action: { kind: 'text', text: '   ' },
    })
    expect(empty).toEqual({ ok: false, stale: false, reason: 'empty_text' })
    expect(fake.sendCalls).toEqual([])

    const sent = await resolveHerdrApproval(fake.client, {
      terminal: 't1',
      expectedForegroundPid: 500,
      expectedTurn: 4,
      action: { kind: 'text', text: 'Looks good, proceed.' },
    })
    expect(sent).toEqual({ ok: true, via: 'send' })
    expect(fake.sendCalls).toEqual([
      {
        terminal: 't1',
        text: 'Looks good, proceed.',
        opts: { force: true },
      },
    ])
  })

  test('dispatches agy subagent approve (ctrl+k) and stepped deny (alt+j -> settle -> 2 -> esc) with staleness guards', async () => {
    const agyTerminal = makeTerminal({
      engine: 'agy',
      status: { state: 'blocked', app: 'antigravity', kind: 'permission' },
    })

    // 1. Approve uses single-step ctrl+k via client.keys.
    const approveFake = makeFakeClient({
      terminal: agyTerminal,
      features: ['automatic_input'],
    })
    expect(
      await resolveHerdrApproval(approveFake.client, {
        terminal: 't1',
        expectedForegroundPid: 500,
        expectedTurn: 4,
        action: { kind: 'keys', keys: ['ctrl+k'] },
      }),
    ).toEqual({ ok: true, via: 'keys' })
    expect(approveFake.keyCalls).toEqual([{ terminal: 't1', keys: ['ctrl+k'] }])

    // 2. Deny dispatches alt+j -> settle -> 2 -> settle -> esc even when status leaves `blocked` after `2`.
    const events: string[] = []
    let getCount = 0
    const denyClient: HerdrApprovalClient = {
      ...approveFake.client,
      async get() {
        getCount++
        // After `2` is pressed (3rd get), agy resolves the block back to working while management view is still open.
        return getCount >= 3
          ? makeTerminal({
              engine: 'agy',
              status: { state: 'working', app: 'antigravity' },
            })
          : agyTerminal
      },
      async keys(_terminal, keys) {
        events.push(`keys:${keys.join(',')}`)
        return { turn: 4, status: 'working' }
      },
    }
    const denied = await resolveHerdrApproval(
      denyClient,
      {
        terminal: 't1',
        expectedForegroundPid: 500,
        expectedTurn: 4,
        action: { kind: 'keys', keys: ['alt+j', '2', 'esc'] },
      },
      {
        stepSettleMs: 50,
        sleep: async (ms) => {
          events.push(`sleep:${ms}`)
        },
      },
    )
    expect(denied).toEqual({ ok: true, via: 'keys' })
    expect(events).toEqual([
      'keys:alt+j',
      'sleep:50',
      'keys:2',
      'sleep:50',
      'keys:esc',
    ])

    // 3. Aborts before `2` when terminal becomes stale during the alt+j settle window.
    const staleEvents: string[] = []
    let staleGetCount = 0
    const staleDenyClient: HerdrApprovalClient = {
      ...approveFake.client,
      async get() {
        staleGetCount++
        return staleGetCount === 1
          ? agyTerminal
          : makeTerminal({
              engine: 'agy',
              status: { state: 'working', app: 'antigravity' },
            })
      },
      async keys(_terminal, keys) {
        staleEvents.push(keys.join(','))
        return { turn: 4, status: 'working' }
      },
    }
    expect(
      await resolveHerdrApproval(
        staleDenyClient,
        {
          terminal: 't1',
          expectedForegroundPid: 500,
          expectedTurn: 4,
          action: { kind: 'keys', keys: ['alt+j', '2', 'esc'] },
        },
        { stepSettleMs: 0, sleep: async () => {} },
      ),
    ).toEqual({ ok: false, stale: true, reason: 'not_blocked' })
    expect(staleEvents).toEqual(['alt+j'])

    // 4. Skips trailing `esc` if foreground process exited/changed after `2` was already delivered.
    const fgChangedEvents: string[] = []
    let fgGetCount = 0
    const fgChangedClient: HerdrApprovalClient = {
      ...approveFake.client,
      async get() {
        fgGetCount++
        return fgGetCount >= 3
          ? makeTerminal({
              engine: 'zsh',
              status: null,
              foreground: {
                pid: 100,
                name: 'zsh',
                argv: ['-zsh'],
                cwd: '/workspace/app',
              },
            })
          : agyTerminal
      },
      async keys(_terminal, keys) {
        fgChangedEvents.push(keys.join(','))
        return { turn: 4, status: 'working' }
      },
    }
    expect(
      await resolveHerdrApproval(
        fgChangedClient,
        {
          terminal: 't1',
          expectedForegroundPid: 500,
          expectedTurn: 4,
          action: { kind: 'keys', keys: ['alt+j', '2', 'esc'] },
        },
        { stepSettleMs: 0, sleep: async () => {} },
      ),
    ).toEqual({ ok: true, via: 'keys' })
    expect(fgChangedEvents).toEqual(['alt+j', '2'])

    // 5. Non-Agy terminals never trigger the stepped Agy deny flow even if passed the same key array.
    const claudeEvents: string[] = []
    const claudeFake = makeFakeClient({
      terminal: makeTerminal({
        engine: 'claude',
        status: { state: 'blocked', app: 'claude-code', kind: 'permission' },
      }),
      features: ['automatic_input'],
    })
    const nonAgyRes = await resolveHerdrApproval(
      claudeFake.client,
      {
        terminal: 't1',
        expectedForegroundPid: 500,
        expectedTurn: 4,
        action: { kind: 'keys', keys: ['alt+j', '2', 'esc'] },
      },
      {
        stepSettleMs: 50,
        sleep: async (ms) => {
          claudeEvents.push(`sleep:${ms}`)
        },
      },
    )
    expect(nonAgyRes).toEqual({ ok: true, via: 'keys' })
    expect(claudeEvents).toEqual([])
    expect(claudeFake.keyCalls).toEqual([
      { terminal: 't1', keys: ['alt+j', '2', 'esc'] },
    ])
  })

  test('IPC dispatch validates approval & settings requests and persists Herdr settings', async () => {
    const dir = makeTempDir()
    expect(loadHerdrSettings(dir)).toEqual({
      suppressWhenHerdrFrontmost: true,
      bypassPermissionsByDefault: false,
      injectHostContext: false,
      notifyOnTurnComplete: true,
      autoSleepMinutes: 0,
      autoRetryTransport: true,
      mutedTerminals: [],
      mutedSpaces: [],
      defaultAgent: null,
    })

    // Legacy file missing newer fields migrates cleanly to defaults.
    writeFileSync(
      join(dir, 'herdr-preferences.json'),
      JSON.stringify({ suppressWhenHerdrFrontmost: false }),
      'utf8',
    )
    expect(loadHerdrSettings(dir)).toEqual({
      suppressWhenHerdrFrontmost: false,
      bypassPermissionsByDefault: false,
      injectHostContext: false,
      notifyOnTurnComplete: true,
      autoSleepMinutes: 0,
      autoRetryTransport: true,
      mutedTerminals: [],
      mutedSpaces: [],
      defaultAgent: null,
    })

    // Invalid non-boolean values fall back to safe defaults (Ask by default).
    writeFileSync(
      join(dir, 'herdr-preferences.json'),
      JSON.stringify({
        suppressWhenHerdrFrontmost: 'no',
        bypassPermissionsByDefault: 1,
      }),
      'utf8',
    )
    expect(loadHerdrSettings(dir)).toEqual({
      suppressWhenHerdrFrontmost: true,
      bypassPermissionsByDefault: false,
      injectHostContext: false,
      notifyOnTurnComplete: true,
      autoSleepMinutes: 0,
      autoRetryTransport: true,
      mutedTerminals: [],
      mutedSpaces: [],
      defaultAgent: null,
    })

    // Independent patches preserve other fields on disk.
    expect(
      saveHerdrSettings({ suppressWhenHerdrFrontmost: false }, dir),
    ).toEqual({
      suppressWhenHerdrFrontmost: false,
      bypassPermissionsByDefault: false,
      injectHostContext: false,
      notifyOnTurnComplete: true,
      autoSleepMinutes: 0,
      autoRetryTransport: true,
      mutedTerminals: [],
      mutedSpaces: [],
      defaultAgent: null,
    })
    expect(
      saveHerdrSettings(
        {
          bypassPermissionsByDefault: true,
          notifyOnTurnComplete: false,
          mutedTerminals: ['t1', 't1', 'buildbox/t2'],
          mutedSpaces: ['local:sp-1'],
        },
        dir,
      ),
    ).toEqual({
      suppressWhenHerdrFrontmost: false,
      bypassPermissionsByDefault: true,
      injectHostContext: false,
      notifyOnTurnComplete: false,
      autoSleepMinutes: 0,
      autoRetryTransport: true,
      mutedTerminals: ['t1', 'buildbox/t2'],
      mutedSpaces: ['local:sp-1'],
      defaultAgent: null,
    })
    expect(
      saveHerdrSettings({ suppressWhenHerdrFrontmost: true }, dir),
    ).toEqual({
      suppressWhenHerdrFrontmost: true,
      bypassPermissionsByDefault: true,
      injectHostContext: false,
      notifyOnTurnComplete: false,
      autoSleepMinutes: 0,
      autoRetryTransport: true,
      mutedTerminals: ['t1', 'buildbox/t2'],
      mutedSpaces: ['local:sp-1'],
      defaultAgent: null,
    })
    expect(loadHerdrSettings(dir)).toEqual({
      suppressWhenHerdrFrontmost: true,
      bypassPermissionsByDefault: true,
      injectHostContext: false,
      notifyOnTurnComplete: false,
      autoSleepMinutes: 0,
      autoRetryTransport: true,
      mutedTerminals: ['t1', 'buildbox/t2'],
      mutedSpaces: ['local:sp-1'],
      defaultAgent: null,
    })

    const fake = makeFakeClient({ features: [] })
    const terminal = makeTerminal()
    const seen = new SeenTracker<HerdrTerminal>(async () => terminal)
    const registry = new HerdrAttachRegistry()
    const sender: HerdrIpcSender = {
      id: 1,
      isDestroyed: () => false,
      sendEvent: () => {},
    }
    let activeTerminal: string | null = null
    let settings: HerdrSettings = {
      suppressWhenHerdrFrontmost: true,
      bypassPermissionsByDefault: false,
      injectHostContext: false,
      notifyOnTurnComplete: true,
      mutedTerminals: [],
      mutedSpaces: [],
    }
    const extras = {
      setActiveTerminal: (addr: string | null) => {
        activeTerminal = addr
      },
      getSettings: () => settings,
      saveSettings: (patch: Partial<HerdrSettings>) => {
        settings = {
          suppressWhenHerdrFrontmost:
            patch.suppressWhenHerdrFrontmost ??
            settings.suppressWhenHerdrFrontmost,
          bypassPermissionsByDefault:
            patch.bypassPermissionsByDefault ??
            settings.bypassPermissionsByDefault,
          injectHostContext:
            patch.injectHostContext ?? settings.injectHostContext,
          notifyOnTurnComplete:
            patch.notifyOnTurnComplete ?? settings.notifyOnTurnComplete,
          mutedTerminals: patch.mutedTerminals ?? settings.mutedTerminals,
          mutedSpaces: patch.mutedSpaces ?? settings.mutedSpaces,
        }
        return settings
      },
    }

    await dispatchHerdrRequest(
      fake.client as unknown as HerdrClient,
      seen,
      registry,
      sender,
      { method: 'setActiveTerminal', terminal: 't1' },
      undefined,
      extras,
    )
    expect(activeTerminal === 't1').toBe(true)

    await dispatchHerdrRequest(
      fake.client as unknown as HerdrClient,
      seen,
      registry,
      sender,
      { method: 'setActiveTerminal', terminal: null },
      undefined,
      extras,
    )
    expect(activeTerminal).toBeNull()

    expect(
      await dispatchHerdrRequest(
        fake.client as unknown as HerdrClient,
        seen,
        registry,
        sender,
        {
          method: 'saveSettings',
          patch: {
            suppressWhenHerdrFrontmost: false,
            notifyOnTurnComplete: false,
            mutedTerminals: ['t1'],
          },
        },
        undefined,
        extras,
      ),
    ).toEqual({
      suppressWhenHerdrFrontmost: false,
      bypassPermissionsByDefault: false,
      injectHostContext: false,
      notifyOnTurnComplete: false,
      mutedTerminals: ['t1'],
      mutedSpaces: [],
    })

    expect(
      await dispatchHerdrRequest(
        fake.client as unknown as HerdrClient,
        seen,
        registry,
        sender,
        {
          method: 'saveSettings',
          patch: { bypassPermissionsByDefault: true },
        },
        undefined,
        extras,
      ),
    ).toEqual({
      suppressWhenHerdrFrontmost: false,
      bypassPermissionsByDefault: true,
      injectHostContext: false,
      notifyOnTurnComplete: false,
      mutedTerminals: ['t1'],
      mutedSpaces: [],
    })

    // Fallback getSettings/saveSettings without extras still returns all defaults (Ask by default).
    expect(
      await dispatchHerdrRequest(
        fake.client as unknown as HerdrClient,
        seen,
        registry,
        sender,
        { method: 'getSettings' },
      ),
    ).toEqual({
      suppressWhenHerdrFrontmost: true,
      bypassPermissionsByDefault: false,
      injectHostContext: false,
      notifyOnTurnComplete: true,
      autoSleepMinutes: 0,
      autoRetryTransport: true,
      mutedTerminals: [],
      mutedSpaces: [],
      defaultAgent: null,
    })

    await expect(
      dispatchHerdrRequest(
        fake.client as unknown as HerdrClient,
        seen,
        registry,
        sender,
        {
          method: 'saveSettings',
          patch: { bypassPermissionsByDefault: 'false' },
        },
        undefined,
        extras,
      ),
    ).rejects.toThrow(TypeError)

    await expect(
      dispatchHerdrRequest(
        fake.client as unknown as HerdrClient,
        seen,
        registry,
        sender,
        {
          method: 'resolveApproval',
          input: {
            terminal: 't1',
            expectedForegroundPid: -5,
            expectedTurn: 4,
            action: { kind: 'keys', keys: ['1'] },
          },
        },
        undefined,
        extras,
      ),
    ).rejects.toThrow(TypeError)
  })

  test('AlignPrompt restores clipped >12-line Bash commands, AskUserQuestion/ask_question headers/descriptions, and local Claude subagent calls', async () => {
    const longCmd = Array.from(
      { length: 16 },
      (_, i) => `echo "step-${i + 1}"`,
    ).join('\n')
    const clippedScreen = [
      'Bash command',
      '  echo "step-1"',
      '  echo "step-2"',
      '  …',
      'Do you want to proceed?',
      '❯ 1. Yes',
      '  2. No',
      'Esc to cancel',
    ].join('\n')
    const base = parseApprovalScreen({
      screen: clippedScreen,
      kind: 'permission',
      engine: 'claude',
    })
    const alignedBash = alignApprovalPrompt(base, [
      {
        id: 'tu-bash-1',
        name: 'Bash',
        input: { command: longCmd, description: 'Run 16 build steps' },
      },
    ])!
    expect(alignedBash.context?.command).toBe(longCmd)
    expect(alignedBash.context?.fromCall).toBe(true)
    expect(alignedBash.context?.detail).toContain('Run 16 build steps')

    // AskUserQuestion restores option detail + header cleanly
    const askScreen = [
      'Which deployment target should we use?',
      '❯ 1. Staging',
      '  2. Production',
      '  3. Type something.',
      'Enter to select · ↑/↓ to navigate · Esc to cancel',
    ].join('\n')
    const askBase = parseApprovalScreen({
      screen: askScreen,
      kind: 'question',
      engine: 'claude',
    })
    const alignedAsk = alignApprovalPrompt(askBase, [
      {
        id: 'tu-ask-1',
        name: 'AskUserQuestion',
        input: {
          questions: [
            {
              header: 'Deploy',
              question: 'Which deployment target should we use?',
              options: [
                { label: 'Staging', description: 'Safe canary cluster' },
                { label: 'Production', description: 'Live traffic' },
              ],
            },
          ],
        },
      },
    ])!
    expect(alignedAsk.header).toBe('Deploy')
    expect(alignedAsk.options?.[0]?.detail).toBe('Safe canary cluster')
    expect(alignedAsk.options?.[1]?.detail).toBe('Live traffic')
    expect(alignedAsk.options?.[2]?.freeText).toBe(true)

    // Antigravity `ask_question` aligns full question/options, supports is_multi_select, and recovers fake-done
    const agyCalls = [
      {
        id: 'agy:s1:t0',
        name: 'ask_question',
        input: {
          questions: [
            {
              header: 'Rollout',
              question: 'Which environments should receive the hotfix build?',
              is_multi_select: true,
              options: [
                'Staging',
                { label: 'Production', description: 'Live traffic' },
              ],
            },
          ],
        },
      },
    ]
    expect(hasUnansweredAskUserQuestion(agyCalls)).toBe(true)

    const agyScreen = [
      'Which environments should receive…',
      '❯ 1. [ ] Staging',
      '  2. [ ] Production',
      'Enter to confirm · Space to toggle · Esc to cancel',
    ].join('\n')
    const agyParsed = parseApprovalScreen({
      screen: agyScreen,
      kind: 'question',
      engine: 'agy',
    })
    const agyAligned = alignApprovalPrompt(agyParsed, agyCalls)!
    expect(agyAligned.title).toBe(
      'Which environments should receive the hotfix build?',
    )
    expect(agyAligned.header).toBe('Rollout')
    expect(agyAligned.options?.[0]?.label).toBe('Staging')
    expect(agyAligned.options?.[1]?.detail).toBe('Live traffic')

    const agyFromCall = buildPromptFromCall(agyCalls, agyScreen, 'question')!
    expect(agyFromCall.title).toBe(
      'Which environments should receive the hotfix build?',
    )
    expect(agyFromCall.header).toBe('Rollout')
    expect(agyFromCall.options).toEqual([
      {
        number: '1',
        label: 'Staging',
        keys: ['1', 'enter'],
        checked: false,
      },
      {
        number: '2',
        label: 'Production',
        keys: ['2', 'enter'],
        detail: 'Live traffic',
        checked: false,
      },
    ])

    const fakeDoneAgy = await parseLiveScreenPrompt({
      screen: agyScreen,
      terminal: makeTerminal({
        address: 'agy-q',
        engine: 'agy',
        argv: ['agy'],
        foreground: {
          pid: 500,
          name: 'agy',
          argv: ['agy'],
          cwd: '/workspace/app',
        },
        status: { state: 'done', app: 'agy' },
      }),
      allowUnreported: true,
      readPendingCalls: async () => agyCalls,
    })
    expect(fakeDoneAgy.unreported).toBe(true)
    expect(fakeDoneAgy.statusKind).toBe('question')
    expect(fakeDoneAgy.parsed?.title).toBe(
      'Which environments should receive the hotfix build?',
    )
    expect(fakeDoneAgy.parsed?.options?.[1]?.detail).toBe('Live traffic')

    // Local Claude subagent transcript tail reader handles `isSidechain: true`
    const dir = makeTempDir()
    const sessionPath = join(dir, 'sess-123.jsonl')
    writeFileSync(sessionPath, '', 'utf8')
    const subDir = join(dir, 'sess-123', 'subagents')
    mkdirSync(subDir, { recursive: true })
    writeFileSync(
      join(subDir, 'agent-a1.meta.json'),
      JSON.stringify({
        toolUseId: 'agent-a1',
        agentType: 'Explore',
        description: 'Inspect scripts',
      }),
      'utf8',
    )
    writeFileSync(
      join(subDir, 'agent-a1.jsonl'),
      `${JSON.stringify({
        type: 'assistant',
        isSidechain: true,
        timestamp: '2026-12-25T10:00:00.000Z',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'sub-tu-1',
              name: 'Bash',
              input: { command: 'git status --short && ls -la' },
            },
          ],
        },
      })}\n`,
      'utf8',
    )
    const subCalls = readLocalClaudeSubagentPendingCalls(sessionPath, [
      'agent-a1',
    ])
    expect(subCalls).toEqual([
      {
        id: 'sub-tu-1',
        name: 'Bash',
        input: { command: 'git status --short && ls -la' },
      },
    ])
    expect(
      extractPendingToolCalls([
        {
          id: 't1',
          role: 'assistant',
          text: '',
          tools: [
            {
              id: 'c1',
              name: 'Bash',
              input: { command: 'echo ok' },
              status: 'pending',
            },
          ],
        },
      ]),
    ).toEqual([{ id: 'c1', name: 'Bash', input: { command: 'echo ok' } }])
  })

  test('re-verifies live screen prompt identity before dispatching and aborts with prompt_changed when screen changed', async () => {
    const initialScreen = [
      'Bash command',
      '  rm -rf build/',
      'Do you want to proceed?',
      '❯ 1. Yes',
      '  2. No',
      'Esc to cancel',
    ].join('\n')
    const changedScreen = [
      'Bash command',
      '  rm -rf /',
      'Delete entire filesystem?',
      '❯ 1. Confirm wipe',
      '  2. Cancel',
      'Esc to cancel',
    ].join('\n')

    const parsedInitial = parseApprovalScreen({
      screen: initialScreen,
      kind: 'permission',
      engine: 'claude',
    })
    const expectedPromptKey = encodePromptKey(parsedInitial)

    const fake = makeFakeClient({ screen: changedScreen })
    const res = await resolveHerdrApproval(fake.client, {
      terminal: 't1',
      expectedForegroundPid: 500,
      expectedTurn: 4,
      expectedPromptKey,
      action: { kind: 'select', optionIndex: 0 },
    })
    expect(res).toEqual({
      ok: false,
      stale: true,
      reason: 'prompt_changed',
    })
    expect(fake.attachCalls).toEqual([])
    expect(fake.keyCalls).toEqual([])
    expect(fake.sendCalls).toEqual([])
  })

  test('dispatches structured select, toggle, inline-text, cycle, scroll, submit, and cancel actions accurately', async () => {
    // 1. Multi-select toggle (spaceToggles) + Submit
    const multiScreen = [
      'Select packages?',
      '❯ 1. [x] core',
      '  2. [ ] cli',
      '  3. [ ] Type something.',
      '  4. Submit',
      '↑/↓ Navigate · space Toggle · Enter to submit · Esc to cancel',
    ].join('\n')
    const multiFake = makeFakeClient({ screen: multiScreen, features: [] })
    const multiSnap = (await getHerdrApproval(multiFake.client, 't1'))!
    expect(multiSnap.promptKey).toBeTruthy()

    const toggleRes = await resolveHerdrApproval(multiFake.client, {
      terminal: 't1',
      expectedForegroundPid: 500,
      expectedTurn: 4,
      expectedPromptKey: multiSnap.promptKey,
      action: { kind: 'toggle', optionIndex: 1 },
    })
    expect(toggleRes).toEqual({ ok: true, via: 'keys' })
    expect(multiFake.keyCalls[0]).toEqual({
      terminal: 't1',
      keys: ['down', 'space'],
    })

    const inlineRes = await resolveHerdrApproval(multiFake.client, {
      terminal: 't1',
      expectedForegroundPid: 500,
      expectedTurn: 4,
      expectedPromptKey: multiSnap.promptKey,
      action: { kind: 'inline-text', optionIndex: 2, text: 'desktop-sdk' },
    })
    expect(inlineRes).toEqual({ ok: true, via: 'automatic_input' })
    expect(multiFake.keyCalls[1]).toEqual({
      terminal: 't1',
      keys: ['down', 'down'],
    })
    // Has `submit` row so inline-text writes without pressing Enter immediately
    expect(multiFake.attachWrites[0]?.data).toBe('desktop-sdk')

    const submitRes = await resolveHerdrApproval(multiFake.client, {
      terminal: 't1',
      expectedForegroundPid: 500,
      expectedTurn: 4,
      expectedPromptKey: multiSnap.promptKey,
      action: { kind: 'submit' },
    })
    expect(submitRes).toEqual({ ok: true, via: 'keys' })
    expect(multiFake.keyCalls[2]).toEqual({
      terminal: 't1',
      keys: ['down', 'down', 'down', 'enter'],
    })

    const cancelRes = await resolveHerdrApproval(multiFake.client, {
      terminal: 't1',
      expectedForegroundPid: 500,
      expectedTurn: 4,
      expectedPromptKey: multiSnap.promptKey,
      action: { kind: 'cancel' },
    })
    expect(cancelRes).toEqual({ ok: true, via: 'keys' })
    expect(multiFake.keyCalls[3]).toEqual({ terminal: 't1', keys: ['esc'] })

    // 2. Cycleable rows (free Effort row sends bare left; standard cycleable row navigates first)
    const cycleScreen = [
      'Select model',
      '> Gemini 4 Neon',
      '  Effort  ◂ ●─◉──○ ▸  high',
      '  Mode    ‹ Balanced ›',
      'Enter to confirm · ←/→ to adjust · Esc to cancel',
    ].join('\n')
    const cycleFake = makeFakeClient({
      terminal: makeTerminal({ engine: 'agy' }),
      screen: cycleScreen,
      features: [],
    })
    const cycleSnap = (await getHerdrApproval(cycleFake.client, 't1'))!
    const effortIdx = cycleSnap.parsed.options!.findIndex(
      (o) => o.label === 'Effort',
    )
    const modeIdx = cycleSnap.parsed.options!.findIndex(
      (o) => o.label === 'Mode',
    )
    expect(effortIdx).toBeGreaterThanOrEqual(0)
    expect(modeIdx).toBeGreaterThanOrEqual(0)

    expect(
      await resolveHerdrApproval(cycleFake.client, {
        terminal: 't1',
        expectedForegroundPid: 500,
        expectedTurn: 4,
        expectedPromptKey: cycleSnap.promptKey,
        action: { kind: 'cycle', optionIndex: effortIdx, direction: 'left' },
      }),
    ).toEqual({ ok: true, via: 'keys' })
    expect(cycleFake.keyCalls[0]).toEqual({ terminal: 't1', keys: ['left'] })

    expect(
      await resolveHerdrApproval(cycleFake.client, {
        terminal: 't1',
        expectedForegroundPid: 500,
        expectedTurn: 4,
        expectedPromptKey: cycleSnap.promptKey,
        action: { kind: 'cycle', optionIndex: modeIdx, direction: 'right' },
      }),
    ).toEqual({ ok: true, via: 'keys' })
    expect(cycleFake.keyCalls[1]).toEqual({
      terminal: 't1',
      keys: ['down', 'down', 'right'],
    })

    // 3. Scrollable pagination dispatches arrow steps into hidden options
    const scrollScreen = [
      'Select model',
      '❯ 1. claude-sonnet-4-6',
      '  2. claude-opus-4-6',
      '  … +4 more',
      'Enter to select · ↑/↓ to navigate · Esc to cancel',
    ].join('\n')
    const scrollFake = makeFakeClient({ screen: scrollScreen, features: [] })
    const scrollSnap = (await getHerdrApproval(scrollFake.client, 't1'))!
    expect(
      await resolveHerdrApproval(scrollFake.client, {
        terminal: 't1',
        expectedForegroundPid: 500,
        expectedTurn: 4,
        expectedPromptKey: scrollSnap.promptKey,
        action: { kind: 'scroll', delta: 2 },
      }),
    ).toEqual({ ok: true, via: 'keys' })
    expect(scrollFake.keyCalls[0]).toEqual({
      terminal: 't1',
      keys: ['down', 'down', 'down'],
    })
  })

  test('probeUnreported catches pre-turn-1 trust dialogs, pi menus, and Claude fake-done AskUserQuestion while suppressing Agy false-blocked', async () => {
    // 1. Pre-turn-1 trust dialog while idle
    const trustFake = makeFakeClient({
      terminal: makeTerminal({
        turn: 0,
        status: { state: 'idle', app: 'claude-code' },
      }),
      screen: [
        '/workspace/app',
        'Do you trust the files in this folder?',
        '❯ 1. Yes, proceed',
        '  2. No, exit',
        'Enter to confirm · Esc to exit',
      ].join('\n'),
    })
    const trustSnap = await getHerdrApproval(trustFake.client, 't1', {
      probeUnreported: true,
    })
    expect(trustSnap).toMatchObject({
      unreported: true,
      parsed: {
        mode: 'numbered',
        title: 'Do you trust the files in this folder?',
      },
    })

    // 2. Claude unanswered AskUserQuestion where herdr-core prematurely reported `done`
    // (a) screen shows question + numbered choices without OSC blocked -> parsed & aligned
    const fakeDoneScreen = [
      'Which database adapter should we use?',
      '  1. SQLite',
      '  2. Postgres',
      '  3. Other',
    ].join('\n')
    const claudeDoneFake = makeFakeClient({
      terminal: makeTerminal({
        engine: 'claude',
        status: { state: 'done', app: 'claude-code' },
      }),
      screen: fakeDoneScreen,
    })
    const pendingAskCall = {
      id: 'tu-ask-done',
      name: 'AskUserQuestion',
      input: {
        questions: [
          {
            header: 'Storage',
            question: 'Which database adapter should we use?',
            options: [
              { label: 'SQLite', description: 'Zero-config local DB' },
              { label: 'Postgres', description: 'Production cluster' },
            ],
          },
        ],
      },
    }
    const askSnap = await getHerdrApproval(claudeDoneFake.client, 't1', {
      probeUnreported: true,
      readPendingCalls: () => [pendingAskCall],
    })
    expect(askSnap).toMatchObject({
      unreported: true,
      statusKind: 'question',
      parsed: {
        mode: 'numbered',
        header: 'Storage',
        title: 'Which database adapter should we use?',
        options: [
          { label: 'SQLite', detail: 'Zero-config local DB', number: '1' },
          { label: 'Postgres', detail: 'Production cluster', number: '2' },
          { label: 'Other', number: '3' },
        ],
      },
    })

    // (b) screen partially scrolled / no hint row -> builds prompt from pending AskUserQuestion call (`fromCall: true`)
    const scrolledDoneFake = makeFakeClient({
      terminal: makeTerminal({
        engine: 'claude',
        status: { state: 'done', app: 'claude-code' },
      }),
      screen: 'Which database adapter should we use?\n1. SQLite',
    })
    const fromCallSnap = await getHerdrApproval(scrolledDoneFake.client, 't1', {
      probeUnreported: true,
      readPendingCalls: () => [pendingAskCall],
    })
    expect(fromCallSnap).toMatchObject({
      unreported: true,
      statusKind: 'question',
      parsed: {
        mode: 'numbered',
        fromCall: true,
        header: 'Storage',
        title: 'Which database adapter should we use?',
        options: [
          { label: 'SQLite', detail: 'Zero-config local DB', number: '1' },
          { label: 'Postgres', detail: 'Production cluster', number: '2' },
          { label: 'Type something.', freeText: true, number: '3' },
          { label: 'Chat about this', number: '4' },
        ],
      },
    })

    // Resolving an unreported fake-done AskUserQuestion works cleanly with allowUnreported: true
    const resolvedDone = await resolveHerdrApproval(
      scrolledDoneFake.client,
      {
        terminal: 't1',
        expectedForegroundPid: 500,
        expectedTurn: 4,
        expectedPromptKey: fromCallSnap!.promptKey,
        allowUnreported: true,
        action: { kind: 'select', optionIndex: 1 },
      },
      {
        readPendingCalls: () => [pendingAskCall],
      },
    )
    expect(resolvedDone).toEqual({ ok: true, via: 'automatic_input' })

    // 3. Agy false-blocked when live input box is clearly active -> returns null cleanly
    const agyFalseBlocked = makeFakeClient({
      terminal: makeTerminal({
        engine: 'agy',
        status: { state: 'blocked', app: 'agy', kind: 'permission' },
      }),
      screen: [
        'Finished task.',
        '────────────────────────────────────────',
        '> ',
        '────────────────────────────────────────',
        '? for shortcuts        Gemini 4 Neon · high',
      ].join('\n'),
    })
    expect(await getHerdrApproval(agyFalseBlocked.client, 't1')).toBeNull()
  })

  test('scrolled merged [1..5]+[6..10] syncs promptKey, executes option 7, scrolls to off-window option 2 without hitting 7, fails closed without cursor, and scrolls +2 more accurately', async () => {
    const page1Screen = [
      'Select model',
      '❯ 1. model-1',
      '  2. model-2',
      '  3. model-3',
      '  4. model-4',
      '  5. model-5',
      '  … +7 more',
      'Enter to select · ↑/↓ to navigate · Esc to cancel',
    ].join('\n')
    const page2Screen = [
      'Select model',
      '  ↑ 6. model-6',
      '❯ 7. model-7',
      '  8. model-8',
      '  9. model-9',
      '  10. model-10',
      '  … +2 more',
      'Enter to select · ↑/↓ to navigate · Esc to cancel',
    ].join('\n')

    const parsed1 = parseApprovalScreen({
      screen: page1Screen,
      kind: 'question',
      engine: 'claude',
    })
    const parsed2 = parseApprovalScreen({
      screen: page2Screen,
      kind: 'question',
      engine: 'claude',
    })
    const merged = mergeScrolledApproval(parsed1, parsed2)!
    expect(merged.options?.map((o) => o.number)).toEqual([
      '1',
      '2',
      '3',
      '4',
      '5',
      '6',
      '7',
      '8',
      '9',
      '10',
    ])
    expect(merged.moreAbove).toBeUndefined()
    expect(merged.moreBelow).toBe(2)

    // resolvePromptOptionIndex MUST fail closed (-1) when target.number is off-window
    expect(resolvePromptOptionIndex(1, merged, parsed2)).toBe(-1)
    expect(resolvePromptOptionIndex(6, merged, parsed2)).toBe(1)

    const mergedKey = encodeApprovalPromptKey(merged)

    // 1. Clicking newly revealed option 7 (index 6 in merged) selects option 7 (cursor already on 7 -> enter)
    const fake7 = makeFakeClient({ screen: page2Screen, features: [] })
    const res7 = await resolveHerdrApproval(fake7.client, {
      terminal: 't1',
      expectedForegroundPid: 500,
      expectedTurn: 4,
      expectedPromptKey: mergedKey,
      action: { kind: 'select', optionIndex: 6 },
    })
    expect(res7).toEqual({ ok: true, via: 'keys' })
    expect(fake7.keyCalls).toEqual([{ terminal: 't1', keys: ['enter'] }])

    // 2. Clicking off-window option 2 (index 1 in merged) scrolls UP 5 rows (7->6->5->4->3->2) + enter (NEVER executes option 7!)
    const fake2 = makeFakeClient({ screen: page2Screen, features: [] })
    const res2 = await resolveHerdrApproval(fake2.client, {
      terminal: 't1',
      expectedForegroundPid: 500,
      expectedTurn: 4,
      expectedPromptKey: mergedKey,
      action: { kind: 'select', optionIndex: 1 },
    })
    expect(res2).toEqual({ ok: true, via: 'keys' })
    expect(fake2.keyCalls).toEqual([
      {
        terminal: 't1',
        keys: ['up', 'up', 'up', 'up', 'up', 'enter'],
      },
    ])

    // 3. Clicking off-window option 2 when live cursor is unknown FAILS CLOSED (0 keys sent, NEVER executes option 7!)
    const noCursorPage2 = page2Screen.replace('❯ 7. model-7', '  7. model-7')
    const fakeNoCursor = makeFakeClient({ screen: noCursorPage2, features: [] })
    const resNoCursor = await resolveHerdrApproval(fakeNoCursor.client, {
      terminal: 't1',
      expectedForegroundPid: 500,
      expectedTurn: 4,
      expectedPromptKey: mergedKey,
      action: { kind: 'select', optionIndex: 1 },
    })
    expect(resNoCursor).toEqual({
      ok: false,
      stale: true,
      reason: 'prompt_changed',
    })
    expect(fakeNoCursor.keyCalls).toEqual([])
    expect(fakeNoCursor.attachWrites).toEqual([])

    // 4. Clicking +2 more after merge dispatches exactly 5 downs (from option 7 -> option 12)
    const fakeScroll = makeFakeClient({ screen: page2Screen, features: [] })
    const resScroll = await resolveHerdrApproval(fakeScroll.client, {
      terminal: 't1',
      expectedForegroundPid: 500,
      expectedTurn: 4,
      expectedPromptKey: mergedKey,
      action: { kind: 'scroll', delta: 2, expectedMoreAbove: 0 },
    })
    expect(resScroll).toEqual({ ok: true, via: 'keys' })
    expect(fakeScroll.keyCalls).toEqual([
      { terminal: 't1', keys: ['down', 'down', 'down', 'down', 'down'] },
    ])
  })

  test('sanitizes inline-text payloads before raw PTY write and rejects control-only payloads', async () => {
    const screen = [
      'Pick a target?',
      '❯ 1. Core',
      '  2. Type something.',
      'Enter to select · Esc to cancel',
    ].join('\n')
    const fake = makeFakeClient({ screen, features: [] })
    const snap = (await getHerdrApproval(fake.client, 't1'))!

    // Multi-line + control bytes (CRLF, LF, TAB, ESC, Ctrl+C) are normalized/stripped safely
    const res = await resolveHerdrApproval(fake.client, {
      terminal: 't1',
      expectedForegroundPid: 500,
      expectedTurn: 4,
      expectedPromptKey: snap.promptKey,
      action: {
        kind: 'inline-text',
        optionIndex: 1,
        text: 'safe\r\nline2\t\x1b[31m\x03end',
      },
    })
    expect(res).toEqual({ ok: true, via: 'automatic_input' })
    expect(fake.attachWrites).toHaveLength(1)
    expect(fake.attachWrites[0]!.data).toBe('safe line2 [31mend\r')

    // Control-only payload rejects with empty_text and performs ZERO writes or keystrokes
    const fakeEmpty = makeFakeClient({ screen, features: [] })
    const emptyRes = await resolveHerdrApproval(fakeEmpty.client, {
      terminal: 't1',
      expectedForegroundPid: 500,
      expectedTurn: 4,
      expectedPromptKey: snap.promptKey,
      action: {
        kind: 'inline-text',
        optionIndex: 1,
        text: '\x03\x1b\r\n\t\x7f',
      },
    })
    expect(emptyRes).toEqual({ ok: false, stale: false, reason: 'empty_text' })
    expect(fakeEmpty.keyCalls).toEqual([])
    expect(fakeEmpty.attachWrites).toEqual([])
  })

  test('G2: resolves Agy Write-in... in two phases (open Write-in reply -> verify screen -> type + Enter) and fails loudly without typing if field stays shut', async () => {
    const shutScreen = [
      'Question 1/1: Which colour?',
      '',
      '> 1. Red',
      '  2. Blue',
      '  3. Write-in...',
      '',
      '  ↑/↓ Navigate · enter Select · esc Skip',
    ].join('\n')
    const openScreen = [
      'Question 1/1: Which colour?',
      '',
      '  1. Red',
      '  2. Blue',
      '> 3. Write-in reply...',
      '',
      '  enter Submit · esc Cancel',
    ].join('\n')
    expect(isWriteInOpenOnScreen(shutScreen)).toBe(false)
    expect(isWriteInOpenOnScreen(openScreen)).toBe(true)
    // Real `agy 1.6.4` keeps the `Write-in...` label and opens a `Your answer:` row beneath it.
    const agy164ShutScreen = [
      'Question 1/2: Pick an accent color',
      '  1. Red',
      '  2. Blue',
      '> 3. Write-in...',
      '  ↑/↓ Navigate · → Next · enter Write-in · esc Skip',
    ].join('\n')
    const agy164OpenScreen = [
      'Question 1/2: Pick an accent color',
      '  1. Red',
      '  2. Blue',
      '> 3. Write-in...',
      '  Your answer:',
      '  enter Submit · esc Back',
    ].join('\n')
    expect(isWriteInOpenOnScreen(agy164ShutScreen)).toBe(false)
    expect(isWriteInOpenOnScreen(agy164OpenScreen)).toBe(true)
    expect(
      isWriteInOpenOnScreen(
        agy164OpenScreen.replace('Your answer:', 'Your answer: teal'),
      ),
    ).toBe(true)
    expect(
      isWriteInOpenOnScreen('  1. Red\n  Your answer: prose above a menu'),
    ).toBe(false)

    // 1. Opens after 2 screen polls -> moves down,down,enter, waits for the open field, then writes "teal 2" + enter
    const runTwoPhaseCase = async (
      opensAfterPolls: number,
      openText: string = openScreen,
    ) => {
      const agyTerm = makeTerminal({
        engine: 'agy',
        status: { state: 'blocked', app: 'agy', kind: 'question' },
      })
      let fieldState: 'shut' | 'entered' | 'open' = 'shut'
      let pollsAfterEnter = 0
      const events: string[] = []
      const base = makeFakeClient({
        terminal: agyTerm,
        screen: shutScreen,
        features: [],
      })
      const client: HerdrApprovalClient = {
        ...base.client,
        async readScreen() {
          if (fieldState === 'entered') {
            pollsAfterEnter += 1
            if (opensAfterPolls >= 0 && pollsAfterEnter >= opensAfterPolls) {
              fieldState = 'open'
            }
          }
          return {
            text: fieldState === 'open' ? openText : shutScreen,
            complete: true,
            how: 'screen',
            why: 'blocked',
          }
        },
        async keys(_terminal, keys) {
          events.push(`keys:${keys.join(',')}`)
          if (fieldState === 'shut') fieldState = 'entered'
          return { turn: 4, status: 'blocked' }
        },
        async attach(opts) {
          const handle = await base.client.attach(opts)
          return {
            ...handle,
            write(data) {
              if (fieldState !== 'open') {
                throw new Error(
                  `Typed ${String(data)} while write-in field was ${fieldState}`,
                )
              }
              events.push(`write:${String(data)}`)
            },
          }
        },
      }

      const snap = (await getHerdrApproval(client, 't1'))!
      expect(snap.parsed.options?.[2]).toMatchObject({
        number: '3',
        label: 'Write-in...',
        freeText: true,
      })

      const res = await resolveHerdrApproval(
        client,
        {
          terminal: 't1',
          expectedForegroundPid: 500,
          expectedTurn: 4,
          expectedPromptKey: snap.promptKey,
          action: { kind: 'inline-text', optionIndex: 2, text: 'teal 2' },
        },
        {
          writeInPollMs: 1,
          writeInMaxPolls: 12,
          sleep: async () => {},
        },
      )
      return { res, events, pollsAfterEnter }
    }

    const openedCase = await runTwoPhaseCase(2)
    expect(openedCase.res).toEqual({ ok: true, via: 'keys' })
    expect(openedCase.events).toEqual([
      'keys:down,down,enter',
      'write:teal 2',
      'keys:enter',
    ])

    // 1b. Real `agy 1.6.4` open layout (`Write-in...` + `Your answer:` row) is detected as open
    const agy164Case = await runTwoPhaseCase(1, agy164OpenScreen)
    expect(agy164Case.res).toEqual({ ok: true, via: 'keys' })
    expect(agy164Case.events).toEqual([
      'keys:down,down,enter',
      'write:teal 2',
      'keys:enter',
    ])

    // 2. Stays shut for all 12 polls -> fails loudly (`ok: false, stale: false`) and NEVER types "teal 2"
    const shutCase = await runTwoPhaseCase(-1)
    expect(shutCase.pollsAfterEnter).toBe(12)
    expect(shutCase.res).toEqual({
      ok: false,
      stale: false,
      reason: 'The write-in field did not open. Your response was not sent.',
    })
    expect(shutCase.events).toEqual(['keys:down,down,enter'])

    // 3. Already open (`Write-in reply...`) on live screen even when UI snapshot had `Write-in...` -> skips Phase 1 press
    const agyTerm = makeTerminal({
      engine: 'agy',
      status: { state: 'blocked', app: 'agy', kind: 'question' },
    })
    const initialFake = makeFakeClient({
      terminal: agyTerm,
      screen: shutScreen,
      features: [],
    })
    const initialSnap = (await getHerdrApproval(initialFake.client, 't1'))!
    const alreadyOpenFake = makeFakeClient({
      terminal: agyTerm,
      screen: openScreen,
      features: [],
    })
    const alreadyOpenRes = await resolveHerdrApproval(
      alreadyOpenFake.client,
      {
        terminal: 't1',
        expectedForegroundPid: 500,
        expectedTurn: 4,
        expectedPromptKey: initialSnap.promptKey,
        action: { kind: 'inline-text', optionIndex: 2, text: 'teal 2' },
      },
      { writeInPollMs: 0, sleep: async () => {} },
    )
    expect(alreadyOpenRes).toEqual({ ok: true, via: 'keys' })
    expect(alreadyOpenFake.attachWrites.map((w) => w.data)).toEqual(['teal 2'])
    expect(alreadyOpenFake.keyCalls).toEqual([
      { terminal: 't1', keys: ['enter'] },
    ])
  })

  test('G1: ChatBusy transcript arbitration and HerdrAgyStatusArbitrator normalize Agy false-blocked in host snapshots', async () => {
    const now = Date.UTC(2026, 11, 29, 10, 0, 0)
    const isoAgo = (ms: number) => new Date(now - ms).toISOString()

    // 1. All 10 Alma ChatBusy & ChatBusyFor invariants
    const userMsg = {
      id: 'u1',
      sessionId: 's1',
      role: 'user' as const,
      text: 'Check build',
      createdAt: isoAgo(5_000),
    }
    expect(chatBusy([userMsg], now)).toBe(true)
    expect(isTranscriptChatBusy([userMsg], now)).toBe(true)
    expect(
      chatBusy(
        [
          userMsg,
          {
            id: 'a-think',
            sessionId: 's1',
            role: 'assistant',
            text: '',
            thinking: 'Analyzing...',
            blocks: [{ type: 'thinking', text: 'Analyzing...' }],
            createdAt: isoAgo(1_000),
          },
        ],
        now,
      ),
    ).toBe(true)
    expect(
      chatBusy(
        [
          userMsg,
          {
            id: 'a-settled-tool',
            sessionId: 's1',
            role: 'assistant',
            text: 'Running check',
            tools: [{ id: 'c1', name: 'Bash', status: 'done' }],
            blocks: [
              { type: 'text', text: 'Running check', commentary: true },
              { type: 'tool', id: 'c1' },
            ],
            createdAt: isoAgo(2_000),
          },
        ],
        now,
      ),
    ).toBe(true)

    // Pending tool call -> NOT busy (waiting on permission or question!)
    const pendingToolMsg = {
      id: 'a-pending-tool',
      sessionId: 's1',
      role: 'assistant' as const,
      text: '',
      tools: [{ id: 'c2', name: 'Bash', status: 'pending' as const }],
      blocks: [{ type: 'tool' as const, id: 'c2' }],
      createdAt: isoAgo(2_000),
    }
    expect(chatBusy([userMsg, pendingToolMsg], now)).toBe(false)

    // Final assistant answer -> NOT busy
    const finalAnswerMsg = {
      id: 'a-final',
      sessionId: 's1',
      role: 'assistant' as const,
      text: '1. Option A\n2. Option B',
      blocks: [{ type: 'text' as const, text: '1. Option A\n2. Option B' }],
      createdAt: isoAgo(1_000),
    }
    expect(chatBusy([userMsg, finalAnswerMsg], now)).toBe(false)

    // System interruption notice -> NOT busy
    expect(
      chatBusy(
        [
          userMsg,
          {
            id: 'sys-1',
            sessionId: 's1',
            role: 'system',
            text: '[Request interrupted by user]',
            createdAt: isoAgo(1_000),
          },
        ],
        now,
      ),
    ).toBe(false)

    // Synthetic slash echo (`herdr-slash-echo:*`) is skipped (`OnTerminal` parity)
    expect(
      chatBusy(
        [
          userMsg,
          pendingToolMsg,
          {
            id: 'herdr-slash-echo:cost-1',
            sessionId: 's1',
            role: 'system',
            text: '/cost\n\n$0.02',
            createdAt: isoAgo(500),
          },
        ],
        now,
      ),
    ).toBe(false)

    // >10m old, missing timestamp, and empty -> NOT busy
    expect(
      chatBusy(
        [{ ...userMsg, createdAt: isoAgo(CHAT_BUSY_STALE_MS + 1_000) }],
        now,
      ),
    ).toBe(false)
    expect(chatBusy([{ ...userMsg, createdAt: '' }], now)).toBe(false)
    expect(chatBusy([], now)).toBe(false)

    // chatBusyForMs computes exact clock expiry (+5ms)
    const fourMinOld = [{ ...userMsg, createdAt: isoAgo(4 * 60_000) }]
    const waitMs = chatBusyForMs(fourMinOld, now)
    expect(waitMs).toBe(6 * 60_000 + 5)
    expect(chatBusy(fourMinOld, now + waitMs - 10)).toBe(true)
    expect(chatBusy(fourMinOld, now + waitMs)).toBe(false)

    // 2. HerdrAgyStatusArbitrator + buildReconciledHerdrSnapshot host normalization
    let rawAgy = makeTerminal({
      address: 't1md',
      engine: 'agy',
      turn: 114,
      status_ms: 9_000,
      status: { state: 'blocked', app: 'agy', kind: 'permission' },
    })
    let currentScreen = [
      '1. Confirm CI timeout',
      '2. Merge workflow fix',
      '────────────────────────────────────────',
      '> ',
      '────────────────────────────────────────',
      '? for shortcuts        Gemini 4 Neon · high',
    ].join('\n')
    let transcriptMessages = [userMsg, finalAnswerMsg]
    let statusOverrides: Record<string, HerdrArbitratedStatusOverride> = {}

    const arbitrator = new HerdrAgyStatusArbitrator({
      client: {
        getRawTerminals: () => [rawAgy],
        readScreen: async () => ({
          text: currentScreen,
          complete: true,
          how: 'screen',
          why: null,
        }),
        setStatusOverrides: (next) => {
          statusOverrides = { ...next }
        },
      },
      transcriptService: {
        getTranscript: async () => ({
          terminal: 't1md',
          binding: {
            kind: 'file',
            engine: 'agy',
            sessionId: 'sess-agy',
            source: 'lock',
          },
          messages: transcriptMessages,
          hasEarlier: false,
          totalLines: transcriptMessages.length,
        }),
      },
      now: () => now,
    })

    const classifiedDone = await arbitrator.classifyBlockedTerminal(rawAgy)
    expect(classifiedDone).toBe('false-blocked-done')
    expect(statusOverrides.t1md).toEqual({
      state: 'done',
      turn: 114,
      statusMs: 9_000,
    })

    const projectedDone = buildReconciledHerdrSnapshot(null, {
      connection: 'connected',
      socketPath: '/tmp/fake.sock',
      version: '0.1.23',
      coreName: 'local',
      features: [],
      terminals: [rawAgy],
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      ...createEmptyHerdrOverlays(),
      statusOverrides,
    })
    expect(projectedDone.terminals[0]?.status?.state).toBe('done')
    expect(projectedDone.sidebarTree?.attentionAddresses).toEqual([])

    // Watermark invalidation: a new blocked status_ms on turn 115 is NOT masked by turn 114's override!
    const nextTurnBlocked = {
      ...rawAgy,
      turn: 115,
      status_ms: 12_000,
    }
    const projectedNextTurn = buildReconciledHerdrSnapshot(projectedDone, {
      connection: 'connected',
      socketPath: '/tmp/fake.sock',
      version: '0.1.23',
      coreName: 'local',
      features: [],
      terminals: [nextTurnBlocked],
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      ...createEmptyHerdrOverlays(),
      statusOverrides,
    })
    expect(projectedNextTurn.terminals[0]?.status?.state).toBe('blocked')

    // Mid-turn ChatBusy false-blocked normalizes to 'working'
    rawAgy = nextTurnBlocked
    transcriptMessages = [userMsg]
    expect(await arbitrator.classifyBlockedTerminal(rawAgy)).toBe(
      'false-blocked-busy',
    )
    expect(statusOverrides.t1md?.state).toBe('working')

    // Real command approval screen (`inputBoxShows === false` + pending tool call) stays 'blocked'
    rawAgy = { ...rawAgy, status_ms: 15_000 }
    transcriptMessages = [userMsg, pendingToolMsg]
    currentScreen = 'Run this command?\n> 1. Yes\n  2. No\nesc to cancel'
    expect(await arbitrator.classifyBlockedTerminal(rawAgy)).toBe('blocked')
    expect(statusOverrides.t1md).toBeUndefined()

    arbitrator.dispose()

    // Unreadable screen while transcript is ChatBusy keeps 'blocked' (no unverified 'working')
    const failingRaw = { ...rawAgy, status_ms: 18_000 }
    let failingOverrides: Record<string, HerdrArbitratedStatusOverride> = {}
    const failingArbitrator = new HerdrAgyStatusArbitrator({
      client: {
        getRawTerminals: () => [failingRaw],
        readScreen: async () => {
          throw new Error('screen unreachable')
        },
        setStatusOverrides: (next) => {
          failingOverrides = { ...next }
        },
      },
      transcriptService: {
        getTranscript: async () => ({
          terminal: 't1md',
          binding: {
            kind: 'file',
            engine: 'agy',
            sessionId: 'sess-agy',
            source: 'lock',
          },
          messages: [userMsg],
          hasEarlier: false,
          totalLines: 1,
        }),
      },
      now: () => now,
    })
    expect(await failingArbitrator.classifyBlockedTerminal(failingRaw)).toBe(
      'blocked',
    )
    expect(failingOverrides.t1md).toBeUndefined()
    failingArbitrator.dispose()

    // A stale (older watermark) evaluation finishing late never deletes the newer override
    const boxScreen = [
      '1. Done',
      '────────────────────────────────────────',
      '> ',
      '────────────────────────────────────────',
      '? for shortcuts        Gemini 4 Neon · high',
    ].join('\n')
    const turn1 = { ...rawAgy, turn: 200, status_ms: 20_000 }
    const turn2 = { ...rawAgy, turn: 201, status_ms: 21_000 }
    let latestRaw = turn1
    let releaseTurn1: (() => void) | undefined
    let raceOverrides: Record<string, HerdrArbitratedStatusOverride> = {}
    const raceArbitrator = new HerdrAgyStatusArbitrator({
      client: {
        getRawTerminals: () => [latestRaw],
        readScreen: async () => {
          if (latestRaw === turn1) {
            await new Promise<void>((resolve) => {
              releaseTurn1 = resolve
            })
          }
          return { text: boxScreen, complete: true, how: 'screen', why: null }
        },
        setStatusOverrides: (next) => {
          raceOverrides = { ...next }
        },
      },
      transcriptService: {
        getTranscript: async () => ({
          terminal: 't1md',
          binding: {
            kind: 'file',
            engine: 'agy',
            sessionId: 'sess-agy',
            source: 'lock',
          },
          messages: [userMsg, finalAnswerMsg],
          hasEarlier: false,
          totalLines: 2,
        }),
      },
      now: () => now,
    })
    const staleEval = raceArbitrator.classifyBlockedTerminal(turn1)
    while (!releaseTurn1) await Promise.resolve()
    latestRaw = turn2
    expect(await raceArbitrator.classifyBlockedTerminal(turn2)).toBe(
      'false-blocked-done',
    )
    expect(raceOverrides.t1md).toEqual({
      state: 'done',
      turn: 201,
      statusMs: 21_000,
    })
    releaseTurn1()
    await staleEval
    expect(raceOverrides.t1md).toEqual({
      state: 'done',
      turn: 201,
      statusMs: 21_000,
    })
    raceArbitrator.dispose()
  })
})
