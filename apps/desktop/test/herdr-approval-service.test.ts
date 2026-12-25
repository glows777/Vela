import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  encodeApprovalKeysToBytes,
  getHerdrApproval,
  type HerdrApprovalClient,
  resolveHerdrApproval,
} from '../src/main/herdr/approval-service.ts'
import type { HerdrClient } from '../src/main/herdr/client.ts'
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
      bypassPermissionsByDefault: true,
      injectHostContext: false,
      notifyOnTurnComplete: true,
      autoSleepMinutes: 30,
      autoRetryTransport: true,
      mutedTerminals: [],
      mutedSpaces: [],
    })

    // Legacy file missing newer fields migrates cleanly to defaults.
    writeFileSync(
      join(dir, 'herdr-preferences.json'),
      JSON.stringify({ suppressWhenHerdrFrontmost: false }),
      'utf8',
    )
    expect(loadHerdrSettings(dir)).toEqual({
      suppressWhenHerdrFrontmost: false,
      bypassPermissionsByDefault: true,
      injectHostContext: false,
      notifyOnTurnComplete: true,
      autoSleepMinutes: 30,
      autoRetryTransport: true,
      mutedTerminals: [],
      mutedSpaces: [],
    })

    // Invalid non-boolean values fall back to default `true`.
    writeFileSync(
      join(dir, 'herdr-preferences.json'),
      JSON.stringify({
        suppressWhenHerdrFrontmost: 'no',
        bypassPermissionsByDefault: 0,
      }),
      'utf8',
    )
    expect(loadHerdrSettings(dir)).toEqual({
      suppressWhenHerdrFrontmost: true,
      bypassPermissionsByDefault: true,
      injectHostContext: false,
      notifyOnTurnComplete: true,
      autoSleepMinutes: 30,
      autoRetryTransport: true,
      mutedTerminals: [],
      mutedSpaces: [],
    })

    // Independent patches preserve other fields on disk.
    expect(
      saveHerdrSettings({ suppressWhenHerdrFrontmost: false }, dir),
    ).toEqual({
      suppressWhenHerdrFrontmost: false,
      bypassPermissionsByDefault: true,
      injectHostContext: false,
      notifyOnTurnComplete: true,
      autoSleepMinutes: 30,
      autoRetryTransport: true,
      mutedTerminals: [],
      mutedSpaces: [],
    })
    expect(
      saveHerdrSettings(
        {
          bypassPermissionsByDefault: false,
          notifyOnTurnComplete: false,
          mutedTerminals: ['t1', 't1', 'buildbox/t2'],
          mutedSpaces: ['local:sp-1'],
        },
        dir,
      ),
    ).toEqual({
      suppressWhenHerdrFrontmost: false,
      bypassPermissionsByDefault: false,
      injectHostContext: false,
      notifyOnTurnComplete: false,
      autoSleepMinutes: 30,
      autoRetryTransport: true,
      mutedTerminals: ['t1', 'buildbox/t2'],
      mutedSpaces: ['local:sp-1'],
    })
    expect(
      saveHerdrSettings({ suppressWhenHerdrFrontmost: true }, dir),
    ).toEqual({
      suppressWhenHerdrFrontmost: true,
      bypassPermissionsByDefault: false,
      injectHostContext: false,
      notifyOnTurnComplete: false,
      autoSleepMinutes: 30,
      autoRetryTransport: true,
      mutedTerminals: ['t1', 'buildbox/t2'],
      mutedSpaces: ['local:sp-1'],
    })
    expect(loadHerdrSettings(dir)).toEqual({
      suppressWhenHerdrFrontmost: true,
      bypassPermissionsByDefault: false,
      injectHostContext: false,
      notifyOnTurnComplete: false,
      autoSleepMinutes: 30,
      autoRetryTransport: true,
      mutedTerminals: ['t1', 'buildbox/t2'],
      mutedSpaces: ['local:sp-1'],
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
      bypassPermissionsByDefault: true,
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
      bypassPermissionsByDefault: true,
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
          patch: { bypassPermissionsByDefault: false },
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

    // Fallback getSettings/saveSettings without extras still returns all defaults.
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
      bypassPermissionsByDefault: true,
      injectHostContext: false,
      notifyOnTurnComplete: true,
      autoSleepMinutes: 30,
      autoRetryTransport: true,
      mutedTerminals: [],
      mutedSpaces: [],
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
})
