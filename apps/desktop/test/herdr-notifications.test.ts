import { describe, expect, test } from 'bun:test'
import {
  HerdrNotificationController,
  type HerdrNotificationPayload,
  isHerdrAppFrontmost,
  isHerdrTerminalMuted,
  parseLsAppInfoName,
  resolveHerdrTerminalSpaceKeys,
} from '../src/main/herdr/notifications.ts'
import type {
  HerdrSettings,
  HerdrSnapshot,
  HerdrTerminal,
} from '../src/shared/herdr.ts'

async function waitUntil(
  check: () => boolean,
  label: string,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await Bun.sleep(5)
  }
  if (check()) return
  throw new Error(`Timed out waiting for: ${label}`)
}

function makeTerminal(overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address: 't1',
    machine: null,
    engine: 'claude',
    name: null,
    title: 'Fix auth bug',
    labels: {},
    argv: ['claude'],
    cwd: '/workspace/app',
    state: 'live',
    created_ms: 1,
    finished_ms: null,
    pid: 100,
    parent: null,
    cols: 80,
    rows: 24,
    keep: false,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 1,
    reported: true,
    status: { state: 'working', app: 'claude-code' },
    status_ms: 100,
    records: {},
    foreground: {
      pid: 200,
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

function makeSnapshot(
  terminals: HerdrTerminal[],
  connection: HerdrSnapshot['connection'] = 'connected',
): HerdrSnapshot {
  return {
    connection,
    socketPath: '/tmp/fake.sock',
    version: '0.1.23',
    coreName: 'local',
    features: [],
    terminals,
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: true,
    sessionTitles: {},
  }
}

describe('Herdr lsappinfo frontmost detection', () => {
  test('parses LSDisplayName output and probes via pure argv on darwin only', async () => {
    expect(parseLsAppInfoName('"LSDisplayName"="Herdr"\n')).toBe('Herdr')
    expect(parseLsAppInfoName('"LSDisplayName"="Google Chrome"\n')).toBe(
      'Google Chrome',
    )
    expect(parseLsAppInfoName('invalid')).toBeNull()

    const calls: { file: string; args: readonly string[] }[] = []
    const runMock = (async (file: string, args: readonly string[]) => {
      calls.push({ file, args })
      if (args[0] === 'front')
        return { stdout: 'ASN:0x0-0x1ac4dc33:\n', stderr: '' }
      return { stdout: '"LSDisplayName"="Herdr"\n', stderr: '' }
    }) as unknown as Parameters<typeof isHerdrAppFrontmost>[1]

    expect(await isHerdrAppFrontmost('darwin', runMock)).toBe(true)
    expect(calls).toEqual([
      { file: '/usr/bin/lsappinfo', args: ['front'] },
      {
        file: '/usr/bin/lsappinfo',
        args: ['info', '-only', 'name', 'ASN:0x0-0x1ac4dc33:'],
      },
    ])

    // Non-macOS skips lsappinfo completely.
    const callsBeforeLinux = calls.length
    expect(await isHerdrAppFrontmost('linux', runMock)).toBe(false)
    expect(calls.length).toBe(callsBeforeLinux)

    // Non-Herdr app returns false.
    const chromeMock = (async (_file: string, args: readonly string[]) =>
      args[0] === 'front'
        ? { stdout: 'ASN:0x0-0x1234:\n', stderr: '' }
        : {
            stdout: '"LSDisplayName"="Google Chrome"\n',
            stderr: '',
          }) as unknown as Parameters<typeof isHerdrAppFrontmost>[1]
    expect(await isHerdrAppFrontmost('darwin', chromeMock)).toBe(false)

    // Failing execFile degrades cleanly to false.
    const failingMock = (async () => {
      throw new Error('timeout')
    }) as unknown as Parameters<typeof isHerdrAppFrontmost>[1]
    expect(await isHerdrAppFrontmost('darwin', failingMock)).toBe(false)
  })
})

describe('HerdrNotificationController', () => {
  test('never spams on initial connect or reconnect, fires once on live blocked/error transitions', async () => {
    const shown: {
      payload: HerdrNotificationPayload
      onClick: () => void
      closed: boolean
    }[] = []
    const navigated: string[] = []

    const controller = new HerdrNotificationController({
      present: (payload, { onClick }) => {
        const record = { payload, onClick, closed: false }
        shown.push(record)
        return () => {
          record.closed = true
        }
      },
      onNavigateTerminal: (address) => navigated.push(address),
      isWindowFocused: () => false,
      isHerdrFrontmost: async () => false,
      env: {},
    })

    const alreadyBlocked = makeTerminal({
      address: 't0',
      status: { state: 'blocked', kind: 'permission', msg: 'Old prompt' },
      status_ms: 50,
    })
    const working = makeTerminal({ address: 't1' })

    // Initial baseline connect: must NOT notify for already-blocked terminal.
    controller.observeSnapshot(makeSnapshot([alreadyBlocked, working]))
    await Bun.sleep(10)
    expect(shown).toEqual([])

    // Live transition working -> blocked fires once.
    const nowBlocked = makeTerminal({
      address: 't1',
      status: { state: 'blocked', kind: 'permission', msg: 'Run bun test?' },
      status_ms: 200,
    })
    controller.observeSnapshot(makeSnapshot([alreadyBlocked, nowBlocked]))
    await waitUntil(() => shown.length >= 1, 'blocked notification')
    expect(shown).toHaveLength(1)
    expect(shown[0]!.payload).toEqual({
      address: 't1',
      state: 'blocked',
      title: 'Needs your input · Fix auth bug',
      cardTitle: 'Fix auth bug',
      body: 'Run bun test?',
      subtitle: 'app · Claude Code',
      engine: 'claude',
      stateLabel: 'Needs input',
      silent: false,
    })

    // Repeated foreground update with same status_ms/turn does NOT duplicate.
    controller.observeSnapshot(makeSnapshot([alreadyBlocked, nowBlocked]))
    await Bun.sleep(10)
    expect(shown).toHaveLength(1)

    // Subsequent prompt with newer status_ms fires once.
    const nextPrompt = makeTerminal({
      address: 't1',
      status: { state: 'blocked', kind: 'question', msg: 'Pick target?' },
      status_ms: 300,
    })
    controller.observeSnapshot(makeSnapshot([alreadyBlocked, nextPrompt]))
    await waitUntil(() => shown.length >= 2, 'question notification')
    expect(shown).toHaveLength(2)
    expect(shown[1]!.payload.title).toBe('Question · Fix auth bug')

    // Disconnect and reconnect with the same blocked terminal does NOT re-notify.
    controller.observeSnapshot(makeSnapshot([], 'disconnected'))
    controller.observeSnapshot(makeSnapshot([alreadyBlocked, nextPrompt]))
    await Bun.sleep(10)
    expect(shown).toHaveLength(2)

    // Live transition into error fires.
    controller.observeSnapshot(
      makeSnapshot([
        alreadyBlocked,
        makeTerminal({
          address: 't1',
          status: { state: 'error', msg: 'API 503' },
          status_ms: 400,
        }),
      ]),
    )
    await waitUntil(() => shown.length >= 3, 'error notification')
    expect(shown).toHaveLength(3)
    expect(shown[2]!.payload).toEqual({
      address: 't1',
      state: 'error',
      title: 'Agent error · Fix auth bug',
      cardTitle: 'Fix auth bug',
      body: 'API 503',
      subtitle: 'app · Claude Code',
      engine: 'claude',
      stateLabel: 'Error',
      silent: false,
    })

    // Clicking notification navigates to the terminal address.
    shown[2]!.onClick()
    expect(navigated).toEqual(['t1'])

    controller.dispose()
    expect(shown[0]!.closed).toBe(true)
    expect(shown[1]!.closed).toBe(true)
  })

  test('suppresses when Vela focuses that terminal, when Herdr.app is frontmost, or when env disables notifications', async () => {
    const shown: HerdrNotificationPayload[] = []
    let windowFocused = true
    let herdrFront = false
    let dedupEnabled = true
    let muted = false

    const controller = new HerdrNotificationController({
      present: (payload) => {
        shown.push(payload)
        return undefined
      },
      onNavigateTerminal: () => {},
      isWindowFocused: () => windowFocused,
      isDedupEnabled: () => dedupEnabled,
      isHerdrFrontmost: async () => herdrFront,
      isMuted: () => muted,
      env: {},
    })

    const t1 = makeTerminal({ address: 't1' })
    const t2 = makeTerminal({ address: 't2', title: 'Other task' })
    controller.observeSnapshot(makeSnapshot([t1, t2]))

    // Focused on t1 -> t1 suppressed, t2 still notifies.
    controller.setActiveTerminal('t1')
    controller.observeSnapshot(
      makeSnapshot([
        makeTerminal({
          address: 't1',
          status: { state: 'blocked', msg: 'Suppressed on active' },
          status_ms: 200,
        }),
        makeTerminal({
          address: 't2',
          title: 'Other task',
          status: { state: 'blocked', msg: 'Allowed on inactive' },
          status_ms: 200,
        }),
      ]),
    )
    await waitUntil(() => shown.length >= 1, 'inactive terminal notification')
    expect(shown.map((p) => p.address)).toEqual(['t2'])

    // Unfocused, but Herdr.app is frontmost with dedup enabled -> suppressed.
    windowFocused = false
    herdrFront = true
    dedupEnabled = true
    controller.observeSnapshot(
      makeSnapshot([
        makeTerminal({
          address: 't1',
          status: { state: 'blocked', msg: 'Suppressed by Herdr.app' },
          status_ms: 300,
        }),
        t2,
      ]),
    )
    await Bun.sleep(10)
    expect(shown).toHaveLength(1)

    // With dedup turned OFF, Herdr.app frontmost does NOT suppress, and muted sets silent=true.
    dedupEnabled = false
    muted = true
    controller.observeSnapshot(
      makeSnapshot([
        makeTerminal({
          address: 't1',
          status: { state: 'blocked', msg: 'Allowed with dedup off' },
          status_ms: 400,
        }),
        t2,
      ]),
    )
    await waitUntil(() => shown.length >= 2, 'dedup-off notification')
    expect(shown).toHaveLength(2)
    expect(shown[1]!.silent).toBe(true)
    controller.dispose()

    // Global test env suppression disables all notifications.
    const envShown: HerdrNotificationPayload[] = []
    const suppressed = new HerdrNotificationController({
      present: (payload) => {
        envShown.push(payload)
        return undefined
      },
      onNavigateTerminal: () => {},
      isWindowFocused: () => false,
      isHerdrFrontmost: async () => false,
      env: { VELA_DESKTOP_DISABLE_NOTIFICATIONS: '1' },
    })
    suppressed.observeSnapshot(makeSnapshot([t1]))
    suppressed.observeSnapshot(
      makeSnapshot([
        makeTerminal({
          address: 't1',
          status: { state: 'blocked', msg: 'Ignored in test env' },
          status_ms: 500,
        }),
      ]),
    )
    await Bun.sleep(10)
    expect(envShown).toEqual([])
    suppressed.dispose()
  })

  test('notifies on live working -> done/idle transitions and honors notifyOnTurnComplete + per-terminal/per-space mutes', async () => {
    const shown: HerdrNotificationPayload[] = []
    let settings: HerdrSettings = {
      suppressWhenHerdrFrontmost: true,
      bypassPermissionsByDefault: true,
      notifyOnTurnComplete: true,
      mutedTerminals: [],
      mutedSpaces: [],
    }
    const docSnapshot = (terminals: HerdrTerminal[]): HerdrSnapshot => ({
      ...makeSnapshot(terminals),
      docs: {
        '': {
          machine: null,
          version: 1,
          spaces: [
            {
              id: 'sp-app',
              name: 'app',
              folder: '/workspace/app',
              tabs: [{ id: 'tab-1', name: '1', terminals: ['t1'] }],
            },
          ],
        },
      },
    })

    const controller = new HerdrNotificationController({
      present: (payload) => {
        shown.push(payload)
        return undefined
      },
      onNavigateTerminal: () => {},
      isWindowFocused: () => false,
      isHerdrFrontmost: async () => false,
      getSettings: () => settings,
      env: {},
    })

    const t1Working = makeTerminal({
      address: 't1',
      status: { state: 'working', app: 'claude-code' },
      status_ms: 100,
    })
    const tChild = makeTerminal({
      address: 't-child',
      parent: 't1',
      title: 'Subagent',
      status: { state: 'working', app: 'claude-code' },
      status_ms: 100,
    })
    const t2Idle = makeTerminal({
      address: 't2',
      title: 'Already idle',
      status: { state: 'idle', app: 'claude-code' },
      status_ms: 100,
    })
    // Baseline connect does NOT notify for already-idle t2.
    controller.observeSnapshot(docSnapshot([t1Working, tChild, t2Idle]))
    await Bun.sleep(10)
    expect(shown).toEqual([])

    // Verify space key resolution including child inheriting parent's space.
    const snap = docSnapshot([t1Working, tChild, t2Idle])
    expect([...resolveHerdrTerminalSpaceKeys(t1Working, snap)]).toContain(
      '::sp-app',
    )
    expect([...resolveHerdrTerminalSpaceKeys(tChild, snap)]).toContain(
      '::sp-app',
    )
    expect(
      isHerdrTerminalMuted(tChild, snap, {
        ...settings,
        mutedSpaces: ['::sp-app'],
      }),
    ).toBe(true)

    // Live transition working -> idle fires 'done' notification once.
    controller.observeSnapshot(
      docSnapshot([
        makeTerminal({
          address: 't1',
          status: { state: 'idle', app: 'claude-code', msg: 'Tests passed' },
          status_ms: 200,
          turn: 2,
        }),
        tChild,
        t2Idle,
      ]),
    )
    await waitUntil(() => shown.length >= 1, 'turn-complete notification')
    expect(shown).toHaveLength(1)
    expect(shown[0]).toEqual({
      address: 't1',
      state: 'done',
      title: 'Agent finished · Fix auth bug',
      cardTitle: 'Fix auth bug',
      body: 'Tests passed',
      subtitle: 'app · Claude Code',
      engine: 'claude',
      stateLabel: 'Finished',
      silent: false,
    })

    // Muting t1 suppresses both done and blocked notifications for t1.
    settings = { ...settings, mutedTerminals: ['t1'] }
    controller.observeSnapshot(
      docSnapshot([
        makeTerminal({
          address: 't1',
          status: { state: 'blocked', kind: 'permission', msg: 'Run rm?' },
          status_ms: 300,
        }),
        tChild,
        t2Idle,
      ]),
    )
    await Bun.sleep(10)
    expect(shown).toHaveLength(1)

    // Muting space `::sp-app` suppresses child terminal notifications too.
    settings = {
      ...settings,
      mutedTerminals: [],
      mutedSpaces: ['::sp-app'],
    }
    controller.observeSnapshot(
      docSnapshot([
        t1Working,
        makeTerminal({
          address: 't-child',
          parent: 't1',
          title: 'Subagent',
          status: { state: 'done', app: 'claude-code' },
          status_ms: 350,
          turn: 2,
        }),
        t2Idle,
      ]),
    )
    await Bun.sleep(10)
    expect(shown).toHaveLength(1)

    // Turning off notifyOnTurnComplete suppresses working -> done while still allowing blocked.
    settings = {
      ...settings,
      notifyOnTurnComplete: false,
      mutedSpaces: [],
    }
    controller.observeSnapshot(
      docSnapshot([
        makeTerminal({
          address: 't1',
          status: { state: 'working', app: 'claude-code' },
          status_ms: 400,
        }),
      ]),
    )
    controller.observeSnapshot(
      docSnapshot([
        makeTerminal({
          address: 't1',
          status: { state: 'done', app: 'claude-code' },
          status_ms: 450,
          turn: 3,
        }),
      ]),
    )
    await Bun.sleep(10)
    expect(shown).toHaveLength(1)

    controller.observeSnapshot(
      docSnapshot([
        makeTerminal({
          address: 't1',
          status: { state: 'blocked', msg: 'Approve tool?' },
          status_ms: 500,
          turn: 3,
        }),
      ]),
    )
    await waitUntil(
      () => shown.length >= 2,
      'blocked notification with turn-complete disabled',
    )
    expect(shown).toHaveLength(2)
    expect(shown[1]!.state).toBe('blocked')

    controller.dispose()
  })

  test('space mute matches only the terminal resolved space without bleeding across shared or overlapping folders', () => {
    const tAlpha = makeTerminal({
      address: 't-alpha',
      cwd: '/workspace/shared',
      foreground: null,
      labels: { 'herdr.space': 'sp-alpha' },
    })
    const tBeta = makeTerminal({
      address: 't-beta',
      cwd: '/workspace/shared',
      foreground: null,
      labels: { 'herdr.space': 'sp-beta' },
    })
    const tDeep = makeTerminal({
      address: 't-deep',
      cwd: '/workspace/mono/packages/app',
      foreground: null,
      labels: {},
    })
    const tSynthetic = makeTerminal({
      address: 't-synth',
      cwd: '/workspace/untracked/sub',
      foreground: null,
      labels: {},
    })
    const snap: HerdrSnapshot = {
      ...makeSnapshot([tAlpha, tBeta, tDeep, tSynthetic]),
      docs: {
        '': {
          machine: null,
          version: 1,
          spaces: [
            {
              id: 'sp-alpha',
              name: 'Alpha',
              folder: '/workspace/shared',
              tabs: [{ id: 'tab-a', name: '1', terminals: ['t-alpha'] }],
            },
            {
              id: 'sp-beta',
              name: 'Beta',
              folder: '/workspace/shared',
              tabs: [{ id: 'tab-b', name: '1', terminals: ['t-beta'] }],
            },
            {
              id: 'sp-root',
              name: 'Mono',
              folder: '/workspace/mono',
              tabs: [],
            },
            {
              id: 'sp-sub',
              name: 'App',
              folder: '/workspace/mono/packages/app',
              tabs: [],
            },
          ],
        },
      },
    }

    // Two explicit spaces sharing `/workspace/shared` never bleed mutes across each other or synthetic folder mutes.
    expect(resolveHerdrTerminalSpaceKeys(tAlpha, snap)).toEqual(['::sp-alpha'])
    expect(resolveHerdrTerminalSpaceKeys(tBeta, snap)).toEqual(['::sp-beta'])
    expect(
      isHerdrTerminalMuted(tBeta, snap, {
        mutedTerminals: [],
        mutedSpaces: ['::sp-alpha'],
      }),
    ).toBe(false)
    expect(
      isHerdrTerminalMuted(tBeta, snap, {
        mutedTerminals: [],
        mutedSpaces: ['::folder:/workspace/shared'],
      }),
    ).toBe(false)
    expect(
      isHerdrTerminalMuted(tAlpha, snap, {
        mutedTerminals: [],
        mutedSpaces: ['::sp-alpha'],
      }),
    ).toBe(true)

    // Spaceless terminal resolves to deepest matching doc space only (`sp-sub`, not parent `sp-root`).
    expect(resolveHerdrTerminalSpaceKeys(tDeep, snap)).toEqual(['::sp-sub'])
    expect(
      isHerdrTerminalMuted(tDeep, snap, {
        mutedTerminals: [],
        mutedSpaces: ['::sp-root'],
      }),
    ).toBe(false)
    expect(
      isHerdrTerminalMuted(tDeep, snap, {
        mutedTerminals: [],
        mutedSpaces: ['::sp-sub'],
      }),
    ).toBe(true)

    // Synthetic folder space still matches ancestor synthetic folder mutes.
    expect(resolveHerdrTerminalSpaceKeys(tSynthetic, snap)).toEqual([
      '::folder:/workspace/untracked/sub',
    ])
    expect(
      isHerdrTerminalMuted(tSynthetic, snap, {
        mutedTerminals: [],
        mutedSpaces: ['::folder:/workspace/untracked'],
      }),
    ).toBe(true)
  })

  test('extracts real assistant/approval preview with timeout fallback and formats remote machine subtitle', async () => {
    const shown: HerdrNotificationPayload[] = []
    let previewMode: 'fast' | 'slow' = 'fast'

    const controller = new HerdrNotificationController({
      present: (payload) => {
        shown.push(payload)
        return undefined
      },
      onNavigateTerminal: () => {},
      isWindowFocused: () => false,
      isHerdrFrontmost: async () => false,
      previewTimeoutMs: 35,
      resolvePreview: async (_terminal, alertState) => {
        if (previewMode === 'slow') {
          await Bun.sleep(200)
          return 'Too late'
        }
        if (alertState === 'done') {
          return '## Done\nAll **18** checks passed in `notification-hud-model.test.ts`.'
        }
        return 'Allow running `gh pr merge 1039 --squash`?'
      },
      env: {},
    })

    const remoteWorking = makeTerminal({
      address: 'dev-box/t9',
      machine: 'dev-box',
      engine: 'codex',
      title: 'Codex · Fix memory lock',
      cwd: '/srv/vela',
      foreground: {
        pid: 300,
        name: 'codex',
        argv: ['codex'],
        cwd: '/srv/vela',
      },
      status: { state: 'working', app: 'codex' },
      status_ms: 100,
      turn: 1,
    })
    controller.observeSnapshot(makeSnapshot([remoteWorking]))

    // Fast preview on working -> done strips markdown and formats remote subtitle.
    controller.observeSnapshot(
      makeSnapshot([
        {
          ...remoteWorking,
          status: { state: 'done', app: 'codex', msg: 'Fallback status' },
          status_ms: 200,
          turn: 2,
        },
      ]),
    )
    await waitUntil(() => shown.length >= 1, 'fast done preview notification')
    expect(shown).toHaveLength(1)
    expect(shown[0]).toEqual({
      address: 'dev-box/t9',
      state: 'done',
      title: 'Agent finished · Codex · Fix memory lock',
      cardTitle: 'Fix memory lock',
      body: 'Done All 18 checks passed in notification-hud-model.test.ts.',
      subtitle: 'dev-box / vela · Codex',
      engine: 'codex',
      stateLabel: 'Finished',
      silent: false,
    })

    // Fast approval preview on blocked replaces generic body.
    controller.observeSnapshot(
      makeSnapshot([
        {
          ...remoteWorking,
          status: { state: 'blocked', kind: 'permission', app: 'codex' },
          status_ms: 300,
          turn: 2,
        },
      ]),
    )
    await waitUntil(() => shown.length >= 2, 'fast blocked approval preview')
    expect(shown).toHaveLength(2)
    expect(shown[1]!.body).toBe('Allow running gh pr merge 1039 --squash?')
    expect(shown[1]!.stateLabel).toBe('Needs input')

    // Slow preview exceeding timeout falls back cleanly to status.msg without stalling delivery.
    previewMode = 'slow'
    controller.observeSnapshot(
      makeSnapshot([
        {
          ...remoteWorking,
          status: { state: 'working', app: 'codex' },
          status_ms: 350,
          turn: 3,
        },
      ]),
    )
    const started = performance.now()
    controller.observeSnapshot(
      makeSnapshot([
        {
          ...remoteWorking,
          status: {
            state: 'done',
            app: 'codex',
            msg: 'Fallback after timeout',
          },
          status_ms: 400,
          turn: 3,
        },
      ]),
    )
    await waitUntil(() => shown.length >= 3, 'timeout fallback notification')
    expect(performance.now() - started).toBeLessThan(250)
    expect(shown).toHaveLength(3)
    expect(shown[2]!.body).toBe('Fallback after timeout')

    controller.dispose()
  })

  test('short-circuits before lsappinfo, resolvePreview, and present when notifications are disabled (style=off)', async () => {
    let frontmostCalls = 0
    let previewCalls = 0
    let presentCalls = 0
    const controller = new HerdrNotificationController({
      present: () => {
        presentCalls += 1
        return undefined
      },
      onNavigateTerminal: () => {},
      isWindowFocused: () => false,
      isDisabled: () => true,
      isHerdrFrontmost: async () => {
        frontmostCalls += 1
        return false
      },
      resolvePreview: async () => {
        previewCalls += 1
        return 'Should never run'
      },
      env: {},
    })

    const working = makeTerminal({
      address: 't-off',
      status: { state: 'working', app: 'claude-code' },
      status_ms: 100,
    })
    controller.observeSnapshot(makeSnapshot([working]))
    controller.observeSnapshot(
      makeSnapshot([
        {
          ...working,
          status: { state: 'done', app: 'claude-code', msg: 'Finished' },
          status_ms: 200,
          turn: 2,
        },
      ]),
    )
    controller.observeSnapshot(
      makeSnapshot([
        {
          ...working,
          status: { state: 'blocked', kind: 'permission', app: 'claude-code' },
          status_ms: 300,
          turn: 2,
        },
      ]),
    )
    await Bun.sleep(25)
    expect(frontmostCalls).toBe(0)
    expect(previewCalls).toBe(0)
    expect(presentCalls).toBe(0)
    controller.dispose()
  })

  test('G1: suppresses false Agy Needs input notifications and converts working -> false-blocked into a single Finished alert', async () => {
    const shown: HerdrNotificationPayload[] = []
    let blockedClassification:
      | 'blocked'
      | 'false-blocked-busy'
      | 'false-blocked-done' = 'false-blocked-done'

    const controller = new HerdrNotificationController({
      present: (payload) => {
        shown.push(payload)
        return undefined
      },
      onNavigateTerminal: () => {},
      isWindowFocused: () => false,
      isHerdrFrontmost: async () => false,
      classifyBlockedAlert: async () => blockedClassification,
      resolvePreview: async (_terminal, alertState) =>
        alertState === 'done'
          ? 'Completed CI diagnosis with 4 recommendations.'
          : 'Run command?',
      env: {},
    })

    const agyWorking = makeTerminal({
      address: 't1md',
      engine: 'agy',
      title: 'cicd',
      status: { state: 'working', app: 'agy' },
      status_ms: 100,
      turn: 114,
    })
    controller.observeSnapshot(makeSnapshot([agyWorking]))

    // 1. working -> false-blocked-done emits 'done' ('Finished') ONCE and suppresses 'blocked' ('Needs input')
    const agyFalseBlocked = {
      ...agyWorking,
      status: { state: 'blocked', app: 'agy', kind: 'permission' },
      status_ms: 200,
    }
    controller.observeSnapshot(makeSnapshot([agyFalseBlocked]))
    await waitUntil(() => shown.length >= 1, 'converted done notification')
    expect(shown).toHaveLength(1)
    expect(shown[0]).toMatchObject({
      address: 't1md',
      state: 'done',
      stateLabel: 'Finished',
      body: 'Completed CI diagnosis with 4 recommendations.',
    })

    // Host overlay later projecting 'done' on the same turn/status_ms MUST NOT emit a duplicate 'done' alert
    controller.observeSnapshot(
      makeSnapshot([
        {
          ...agyFalseBlocked,
          status: { state: 'done', app: 'agy' },
        },
      ]),
    )
    await Bun.sleep(20)
    expect(shown).toHaveLength(1)

    // 2. idle -> false-blocked-done suppresses 'blocked' WITHOUT emitting a spurious 'done'
    controller.observeSnapshot(
      makeSnapshot([
        {
          ...agyWorking,
          status: { state: 'idle', app: 'agy' },
          status_ms: 300,
          turn: 115,
        },
      ]),
    )
    controller.observeSnapshot(
      makeSnapshot([
        {
          ...agyWorking,
          status: { state: 'blocked', app: 'agy', kind: 'permission' },
          status_ms: 350,
          turn: 115,
        },
      ]),
    )
    await Bun.sleep(25)
    expect(shown).toHaveLength(1)

    // 3. working -> false-blocked-busy suppresses 'blocked' and preserves 'working' so real 'done' still notifies!
    blockedClassification = 'false-blocked-busy'
    controller.observeSnapshot(
      makeSnapshot([
        {
          ...agyWorking,
          status: { state: 'working', app: 'agy' },
          status_ms: 400,
          turn: 116,
        },
      ]),
    )
    controller.observeSnapshot(
      makeSnapshot([
        {
          ...agyWorking,
          status: { state: 'blocked', app: 'agy', kind: 'permission' },
          status_ms: 450,
          turn: 116,
        },
      ]),
    )
    await Bun.sleep(25)
    expect(shown).toHaveLength(1)

    controller.observeSnapshot(
      makeSnapshot([
        {
          ...agyWorking,
          status: { state: 'done', app: 'agy' },
          status_ms: 500,
          turn: 116,
        },
      ]),
    )
    await waitUntil(
      () => shown.length >= 2,
      'real done after false-blocked-busy',
    )
    expect(shown).toHaveLength(2)
    expect(shown[1]?.state).toBe('done')

    controller.dispose()
  })

  test('deduplicates unchanged error across status_ms churn, working flickers, and remote machine reconnects, and replaces lingering same-terminal cards', async () => {
    const shown: Array<{
      payload: HerdrNotificationPayload
      closed: boolean
    }> = []

    const controller = new HerdrNotificationController({
      present: (payload) => {
        const rec = { payload, closed: false }
        shown.push(rec)
        return () => {
          rec.closed = true
        }
      },
      onNavigateTerminal: () => {},
      isWindowFocused: () => false,
      isHerdrFrontmost: async () => false,
      env: {},
    })

    const quotaMsg =
      'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h54m5s.'
    const remoteTerm = (
      state: 'working' | 'error' | 'done',
      statusMs: number,
      msg?: string,
      turn = 43,
    ) =>
      makeTerminal({
        address: '100.92.149.22/t1mm',
        machine: '100.92.149.22',
        engine: 'agy',
        title: 'Review Alma AI provider adaptations',
        created_ms: 1_798_508_497_393,
        turn,
        status:
          msg !== undefined
            ? { state, app: 'antigravity', msg }
            : { state, app: 'antigravity' },
        status_ms: statusMs,
      })

    const snapWithMachine = (
      terminals: HerdrTerminal[],
      machineState: 'connected' | 'disconnected' = 'connected',
    ): HerdrSnapshot => ({
      ...makeSnapshot(terminals),
      machines: [
        {
          name: '100.92.149.22',
          target: '100.92.149.22',
          id: 'm1',
          host: '100.92.149.22',
          version: '0.1.23',
          state: machineState,
          session: null,
          temporary: false,
          via: false,
          since_ms: 1,
          why: null,
        },
      ],
    })

    // Baseline connect while working.
    controller.observeSnapshot(snapWithMachine([remoteTerm('working', 1_000)]))

    // 1. Live transition working -> error notifies ONCE.
    controller.observeSnapshot(
      snapWithMachine([remoteTerm('error', 2_000, quotaMsg)]),
    )
    await waitUntil(() => shown.length >= 1, 'initial remote error alert')
    expect(shown).toHaveLength(1)
    expect(shown[0]!.payload.body).toBe(quotaMsg)

    // 2. Repeated status_ms bump with identical error text MUST NOT re-notify.
    controller.observeSnapshot(
      snapWithMachine([remoteTerm('error', 3_000, quotaMsg)]),
    )
    await Bun.sleep(20)
    expect(shown).toHaveLength(1)

    // 3. Brief swarm monitor working -> error flicker (including ticked-down countdown) MUST NOT re-notify.
    controller.observeSnapshot(snapWithMachine([remoteTerm('working', 4_000)]))
    controller.observeSnapshot(
      snapWithMachine([
        remoteTerm(
          'error',
          5_000,
          'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h53m58s.',
        ),
      ]),
    )
    await Bun.sleep(20)
    expect(shown).toHaveLength(1)

    // 3b. Concurrent in-flight awaitSnoozeCheck during error -> working -> error flicker still presents only once.
    const raceShown: HerdrNotificationPayload[] = []
    let releaseRace!: () => void
    const raceGate = new Promise<void>((r) => {
      releaseRace = r
    })
    const raceCtrl = new HerdrNotificationController({
      present: (p) => {
        raceShown.push(p)
        return undefined
      },
      onNavigateTerminal: () => {},
      isWindowFocused: () => false,
      isHerdrFrontmost: async () => false,
      awaitSnoozeCheck: async () => {
        await raceGate
        return false
      },
      env: {},
    })
    raceCtrl.observeSnapshot(snapWithMachine([remoteTerm('working', 1_000)]))
    raceCtrl.observeSnapshot(
      snapWithMachine([remoteTerm('error', 2_000, quotaMsg)]),
    )
    raceCtrl.observeSnapshot(snapWithMachine([remoteTerm('working', 2_500)]))
    raceCtrl.observeSnapshot(
      snapWithMachine([remoteTerm('error', 3_000, quotaMsg)]),
    )
    releaseRace()
    await waitUntil(() => raceShown.length >= 1, 'race single error alert')
    await Bun.sleep(20)
    expect(raceShown).toHaveLength(1)
    raceCtrl.dispose()

    // 4. Remote machine drops & reconnects (local herdr-core stays connected) with the same error -> MUST NOT re-notify.
    controller.observeSnapshot(snapWithMachine([], 'disconnected'))
    controller.observeSnapshot(
      snapWithMachine([remoteTerm('error', 5_000, quotaMsg)], 'connected'),
    )
    await Bun.sleep(20)
    expect(shown).toHaveLength(1)

    // 5. Distinct new error message DOES notify (even when herdr-core keeps the same status_ms & turn while staying in `error`) and immediately dismisses the lingering prior card.
    const nextErr = 'Connection reset by peer (502)'
    controller.observeSnapshot(
      snapWithMachine([remoteTerm('error', 5_000, nextErr)]),
    )
    await waitUntil(() => shown.length >= 2, 'distinct second error alert')
    expect(shown).toHaveLength(2)
    expect(shown[0]!.closed).toBe(true)
    expect(shown[1]!.payload.body).toBe(nextErr)

    // 6. After genuine recovery (`done`), a later occurrence of the earlier error message notifies again (even on the same turn with no intervening `working`).
    controller.observeSnapshot(
      snapWithMachine([remoteTerm('done', 7_000, undefined, 43)]),
    )
    controller.observeSnapshot(
      snapWithMachine([remoteTerm('error', 8_000, nextErr, 43)]),
    )
    await waitUntil(() => shown.length >= 3, 'post-recovery error alert')
    expect(shown).toHaveLength(3)
    expect(shown[1]!.closed).toBe(true)

    controller.dispose()
  })
})
