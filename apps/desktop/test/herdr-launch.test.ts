import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { CLAUDE_SESSION_TELEMETRY_SETTINGS_JSON } from '../src/main/herdr/adapters/claude/telemetry-hook.ts'
import {
  ensurePiTelemetryExtensionFile,
  ensureRemotePiTelemetryExtensionFile,
  PI_TELEMETRY_EXTENSION_SOURCE,
} from '../src/main/herdr/adapters/pi/telemetry-extension.ts'
import { HerdrClient } from '../src/main/herdr/client.ts'
import {
  dispatchHerdrRequest,
  HerdrAttachRegistry,
  type HerdrIpcSender,
} from '../src/main/herdr/ipc-dispatch.ts'
import { SeenTracker } from '../src/main/herdr/labels.ts'
import {
  buildHerdrAppLaunchCommand,
  type HerdrLaunchClient,
  isConnectedToDefaultHerdrSocket,
  launchHerdrTerminal,
  parseHerdrAppLaunchOutput,
  resolveTargetHerdrSpace,
} from '../src/main/herdr/launch.ts'
import { normalizeTerminal } from '../src/main/herdr/model.ts'
import { detectTerminalEngine } from '../src/main/herdr/parsers/normalize.ts'
import { resolveHerdrSocket } from '../src/main/herdr/socket.ts'
import {
  classifyHerdrTerminal,
  isPureShellTerminal,
} from '../src/renderer/herdr/view-helpers.ts'
import {
  HERDR_GUI_LAUNCH_LABEL,
  HERDR_SPACE_LABEL,
  HERDR_TITLE_LABEL,
  type HerdrAppDoc,
  type HerdrRunInput,
  type HerdrSnapshot,
  type HerdrTemplate,
  type HerdrTerminal,
  unwrapHerdrShellArgv,
} from '../src/shared/herdr.ts'
import {
  FakeHerdrCore,
  makeTerminalRecord,
  waitFor,
} from './herdr-fake-core.ts'

const activeCores: FakeHerdrCore[] = []
const activeClients: HerdrClient[] = []
const activeDirs: string[] = []

afterEach(async () => {
  for (const client of activeClients.splice(0)) client.stop()
  for (const core of activeCores.splice(0)) await core.close()
  for (const dir of activeDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const TEST_HOME = '/tmp/vela-launch-test-home'
const TEST_ENV: Record<string, string | undefined> = {
  XDG_RUNTIME_DIR: '/tmp/vela-launch-test-run',
}
const DEFAULT_TEST_SOCKET = (() => {
  const res = resolveHerdrSocket({ home: TEST_HOME, env: TEST_ENV })
  if (res.kind !== 'socket') throw new Error('expected default socket')
  return res.path
})()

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
    title: '',
    labels: {},
    argv: ['claude'],
    cwd: '/work/vela',
    state: 'live',
    created_ms: 1_700_000_000_000,
    finished_ms: null,
    pid: 1000,
    parent: null,
    cols: 120,
    rows: 40,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 0,
    reported: false,
    status: { state: 'idle', app: 'claude' },
    status_ms: null,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: `id-${address}`,
    ...overrides,
  }
}

function makeFakeLaunchClient(
  snapshotOverrides: Partial<
    Pick<
      HerdrSnapshot,
      | 'connection'
      | 'socketPath'
      | 'docs'
      | 'terminals'
      | 'templates'
      | 'herdrAppAvailable'
    >
  > = {},
) {
  const labelCalls: Array<{
    terminal: string
    labels: Record<string, string>
  }> = []
  const getCalls: string[] = []
  const runCalls: HerdrRunInput[] = []
  const snapshot = {
    connection: 'connected' as const,
    socketPath: DEFAULT_TEST_SOCKET,
    docs: {} as Record<string, HerdrAppDoc>,
    terminals: [] as HerdrTerminal[],
    templates: [] as HerdrTemplate[],
    herdrAppAvailable: true,
    ...snapshotOverrides,
  }
  const client: HerdrLaunchClient = {
    getSnapshot: () => snapshot,
    label: async (terminal, labels) => {
      labelCalls.push({ terminal, labels })
      return makeTerminal(terminal, { labels })
    },
    get: async (terminal) => {
      getCalls.push(terminal)
      return makeTerminal(terminal)
    },
    run: async (input) => {
      runCalls.push(input)
      const addr = input.on ? `${input.on}/t-core` : 't-core'
      return makeTerminal(addr, {
        argv: input.argv ?? [],
        cwd: input.cwd ?? '',
        labels: input.labels ?? {},
        name: input.name ?? null,
      })
    },
  }
  return { client, labelCalls, getCalls, runCalls }
}

describe('Herdr.app tab/space launch with safety guards and herdr-core fallback', () => {
  test('isConnectedToDefaultHerdrSocket allows default socket only and blocks custom/isolated sockets and non-default HC_SESSION', () => {
    expect(
      isConnectedToDefaultHerdrSocket(DEFAULT_TEST_SOCKET, {
        home: TEST_HOME,
        env: TEST_ENV,
      }),
    ).toBe(true)

    // Custom VELA_HERDR_SOCKET / HC_SOCKET / isolated test socket MUST fail closed.
    expect(
      isConnectedToDefaultHerdrSocket('/tmp/isolated.sock', {
        home: TEST_HOME,
        env: { ...TEST_ENV, VELA_HERDR_SOCKET: '/tmp/isolated.sock' },
      }),
    ).toBe(false)
    expect(
      isConnectedToDefaultHerdrSocket('/tmp/hc-custom.sock', {
        home: TEST_HOME,
        env: { ...TEST_ENV, HC_SOCKET: '/tmp/hc-custom.sock' },
      }),
    ).toBe(false)
    expect(
      isConnectedToDefaultHerdrSocket(DEFAULT_TEST_SOCKET, {
        home: TEST_HOME,
        env: { ...TEST_ENV, HC_SESSION: 'staging' },
      }),
    ).toBe(false)
    expect(
      isConnectedToDefaultHerdrSocket(null, {
        home: TEST_HOME,
        env: TEST_ENV,
      }),
    ).toBe(false)
  })

  test('bypasses herdr-app completely when connected to a custom/isolated socket and falls back to client.run with herdr.space', async () => {
    const docs: Record<string, HerdrAppDoc> = {
      '': {
        machine: null,
        version: 1,
        spaces: [{ id: 'sp-iso', name: 'iso', folder: '/work/iso', tabs: [] }],
      },
    }
    const { client, runCalls } = makeFakeLaunchClient({
      socketPath: '/tmp/isolated-test.sock',
      docs,
    })
    let herdrAppCalled = false
    const created = await launchHerdrTerminal(
      client,
      { argv: ['claude'], cwd: '/work/iso' },
      {
        home: TEST_HOME,
        env: { ...TEST_ENV, VELA_HERDR_SOCKET: '/tmp/isolated-test.sock' },
        binaryPath: '/opt/herdr-app',
        runHerdrAppCommand: async () => {
          herdrAppCalled = true
          return { stdout: JSON.stringify({ terminal: 't999' }), stderr: '' }
        },
      },
    )
    expect(herdrAppCalled).toBe(false)
    expect(created.address).toBe('t-core')
    expect(runCalls).toHaveLength(1)
    expect(runCalls[0]!.labels?.[HERDR_SPACE_LABEL]).toBe('sp-iso')
  })

  test('resolveTargetHerdrSpace resolves local spaces from docs[""] and remote spaces from docs[machine] (mirror.rs)', () => {
    const docs: Record<string, HerdrAppDoc> = {
      '': {
        machine: null,
        version: 1,
        spaces: [
          { id: 'sp-stale', name: 'old', folder: '/work/vela', tabs: [] },
          {
            id: 'sp-vela',
            name: 'vela',
            folder: '/work/vela',
            tabs: [{ id: 'tab-1', name: '1', terminals: ['t1'] }],
          },
        ],
      },
      buildbox: {
        machine: 'buildbox',
        version: 1,
        spaces: [
          {
            id: 'sp-api',
            name: 'api',
            folder: '/srv/api',
            tabs: [{ id: 'tab-r1', name: '1', terminals: ['buildbox/t9'] }],
          },
          {
            id: 'sp-worker',
            name: 'worker',
            folder: '/srv/worker',
            tabs: [],
          },
        ],
      },
    }
    const snapshot = {
      docs,
      terminals: [
        makeTerminal('t1', { labels: { 'herdr.space': 'sp-vela' } }),
        makeTerminal('buildbox/t9', {
          cwd: '/srv/api',
          labels: { 'herdr.space': 'sp-api' },
        }),
      ],
    }

    // Local exact folder match prefers live space (`sp-vela`) over empty duplicate (`sp-stale`).
    expect(resolveTargetHerdrSpace(snapshot, null, '/work/vela/')).toEqual({
      inHerdrDoc: true,
      qualifiedSpaceId: 'sp-vela',
      localSpaceId: 'sp-vela',
    })

    // Subdirectory `/work/vela/sub` does NOT hijack `/work/vela`; triggers `space.new`.
    expect(resolveTargetHerdrSpace(snapshot, null, '/work/vela/sub')).toEqual({
      inHerdrDoc: false,
    })

    // Remote explicit unqualified spaceId matches `docs['buildbox']` and qualifies to `buildbox/sp-api`.
    expect(
      resolveTargetHerdrSpace(snapshot, 'buildbox', '/srv/api', 'sp-api'),
    ).toEqual({
      inHerdrDoc: true,
      qualifiedSpaceId: 'buildbox/sp-api',
      localSpaceId: 'sp-api',
    })

    // Remote auto-match by `(machine, cwd)` also finds `docs['buildbox']` -> `tab.new` (NOT duplicate `space.new`).
    expect(
      resolveTargetHerdrSpace(snapshot, 'buildbox', '/srv/worker'),
    ).toEqual({
      inHerdrDoc: true,
      qualifiedSpaceId: 'buildbox/sp-worker',
      localSpaceId: 'sp-worker',
    })

    // Synthetic `folder:` spaceId is ignored cleanly.
    expect(
      resolveTargetHerdrSpace(snapshot, null, '/work/new', 'folder:/work/new'),
    ).toEqual({
      inHerdrDoc: false,
    })
  })

  test('launches into existing local (docs[""]) and remote (docs[machine]) spaces via `herdr-app do tab.new` (focus: false) and applies Vela labels', async () => {
    const fixedId = '11111111-2222-4333-8444-555555555555'
    const docs: Record<string, HerdrAppDoc> = {
      '': {
        machine: null,
        version: 1,
        spaces: [
          { id: 'sp-vela', name: 'vela', folder: '/work/vela', tabs: [] },
        ],
      },
      buildbox: {
        machine: 'buildbox',
        version: 1,
        spaces: [{ id: 'sp-api', name: 'api', folder: '/srv/api', tabs: [] }],
      },
    }
    const { client, labelCalls, runCalls } = makeFakeLaunchClient({ docs })
    const cmdCalls: Array<{
      binary: string
      args: readonly string[]
      timeoutMs: number
    }> = []

    const localCreated = await launchHerdrTerminal(
      client,
      {
        argv: ['claude', '--', 'Check diff'],
        cwd: '/work/vela',
        name: 'pr-review',
        keep: true,
      },
      {
        home: TEST_HOME,
        env: TEST_ENV,
        binaryPath: '/opt/herdr-app',
        idGenerator: () => fixedId,
        runHerdrAppCommand: async (binary, args, timeoutMs) => {
          cmdCalls.push({ binary, args, timeoutMs })
          return {
            stdout: JSON.stringify({
              space: 'sp-vela',
              tab: 'tab-9',
              terminal: 't42',
            }),
            stderr: '',
          }
        },
      },
    )

    expect(localCreated.address).toBe('t42')
    expect(runCalls).toEqual([])
    expect(cmdCalls).toEqual([
      {
        binary: '/opt/herdr-app',
        args: [
          'do',
          'tab.new',
          JSON.stringify({
            space: 'sp-vela',
            folder: '/work/vela',
            argv: [
              'claude',
              '--session-id',
              fixedId,
              '--settings',
              CLAUDE_SESSION_TELEMETRY_SETTINGS_JSON,
              '--',
              'Check diff',
            ],
            focus: false,
          }),
        ],
        timeoutMs: 5_000,
      },
    ])
    expect(labelCalls).toEqual([
      {
        terminal: 't42',
        labels: {
          'vela.session': `claude:id:${fixedId}`,
          [HERDR_GUI_LAUNCH_LABEL]: '1',
          [HERDR_TITLE_LABEL]: 'pr-review',
        },
      },
    ])

    // Remote existing space in `docs['buildbox']` uses qualified `"space":"buildbox/sp-api"` in `tab.new` with 15s remote timeout!
    cmdCalls.length = 0
    labelCalls.length = 0
    const remoteCreated = await launchHerdrTerminal(
      client,
      {
        argv: ['codex', '--', 'Audit API'],
        on: 'buildbox',
        cwd: '/srv/api',
        spaceId: 'sp-api',
      },
      {
        home: TEST_HOME,
        env: TEST_ENV,
        binaryPath: '/opt/herdr-app',
        runHerdrAppCommand: async (binary, args, timeoutMs) => {
          cmdCalls.push({ binary, args, timeoutMs })
          return {
            stdout: JSON.stringify({
              space: 'buildbox/sp-api',
              tab: 'tab-r2',
              terminal: 't99',
            }),
            stderr: '',
          }
        },
      },
    )
    expect(remoteCreated.address).toBe('buildbox/t99')
    expect(cmdCalls).toEqual([
      {
        binary: '/opt/herdr-app',
        args: [
          'do',
          'tab.new',
          JSON.stringify({
            space: 'buildbox/sp-api',
            folder: '/srv/api',
            argv: ['codex', '--no-daemon', '--', 'Audit API'],
            focus: false,
          }),
        ],
        timeoutMs: 15_000,
      },
    ])
    expect(labelCalls).toEqual([
      {
        terminal: 'buildbox/t99',
        labels: { [HERDR_GUI_LAUNCH_LABEL]: '1' },
      },
    ])
  })

  test('omits argv for bare default shells on Herdr.app launch and routes unmatched folders via `space.new`', async () => {
    const { client, labelCalls, getCalls, runCalls } = makeFakeLaunchClient()
    const cmdCalls: readonly string[][] = []

    const createdShell = await launchHerdrTerminal(
      client,
      { argv: ['zsh'], cwd: '/work/brand-new' },
      {
        home: TEST_HOME,
        env: TEST_ENV,
        binaryPath: '/opt/herdr-app',
        runHerdrAppCommand: async (_bin, args) => {
          cmdCalls.push([...args])
          return {
            stdout: JSON.stringify({
              space: 'sp-new',
              tab: 'tab-1',
              terminal: 't70',
            }),
            stderr: '',
          }
        },
      },
    )
    expect(createdShell.address).toBe('t70')
    expect(cmdCalls[0]).toEqual([
      'do',
      'space.new',
      JSON.stringify({
        machine: '',
        folder: '/work/brand-new',
        focus: false,
      }),
    ])
    expect(labelCalls).toEqual([])
    expect(getCalls).toEqual(['t70'])
    expect(runCalls).toEqual([])

    const remoteNew = await launchHerdrTerminal(
      client,
      { argv: ['agy'], on: 'rohan', cwd: '/srv/new' },
      {
        home: TEST_HOME,
        env: TEST_ENV,
        binaryPath: '/opt/herdr-app',
        runHerdrAppCommand: async (_bin, args) => {
          cmdCalls.push([...args])
          return {
            stdout: JSON.stringify({
              space: 'rohan/sp-new',
              tab: 'tab-1',
              terminal: 'rohan/t71',
            }),
            stderr: '',
          }
        },
      },
    )
    expect(remoteNew.address).toBe('rohan/t71')
    expect(cmdCalls[1]).toEqual([
      'do',
      'space.new',
      JSON.stringify({
        machine: 'rohan',
        folder: '/srv/new',
        argv: ['agy'],
        focus: false,
      }),
    ])
    expect(labelCalls).toEqual([
      {
        terminal: 'rohan/t71',
        labels: { [HERDR_GUI_LAUNCH_LABEL]: '1' },
      },
    ])
  })

  test('bypasses herdr-app for templates and custom env, falls back on fast error/invalid JSON, rejects on timeout without duplicate spawn, and preserves terminal on label failure', async () => {
    const docs: Record<string, HerdrAppDoc> = {
      buildbox: {
        machine: 'buildbox',
        version: 1,
        spaces: [{ id: 'sp-api', name: 'api', folder: '/srv/api', tabs: [] }],
      },
    }
    const templates: HerdrTemplate[] = [
      {
        name: 'reviewer',
        description: 'Read-only PR reviewer',
        command: 'claude',
        error: null,
      },
    ]

    // 1. Template launch bypasses Herdr.app so herdr-core expands argv[0] natively!
    const cTpl = makeFakeLaunchClient({ docs, templates })
    let tplHerdrAppCalled = false
    await launchHerdrTerminal(
      cTpl.client,
      { argv: ['reviewer', 'Check PR #1007'], on: 'buildbox', cwd: '/srv/api' },
      {
        home: TEST_HOME,
        env: TEST_ENV,
        binaryPath: '/opt/herdr-app',
        runHerdrAppCommand: async () => {
          tplHerdrAppCalled = true
          return { stdout: '{}', stderr: '' }
        },
      },
    )
    expect(tplHerdrAppCalled).toBe(false)
    expect(cTpl.runCalls).toHaveLength(1)
    expect(cTpl.runCalls[0]!.argv).toEqual(['reviewer', 'Check PR #1007'])
    expect(cTpl.runCalls[0]!.labels?.[HERDR_SPACE_LABEL]).toBe('sp-api')

    // 2. Fast Herdr.app error (not running) -> fallback includes unqualified `herdr.space: 'sp-api'`.
    const c1 = makeFakeLaunchClient({ docs })
    const res1 = await launchHerdrTerminal(
      c1.client,
      { argv: ['agy'], on: 'buildbox', cwd: '/srv/api' },
      {
        home: TEST_HOME,
        env: TEST_ENV,
        binaryPath: '/opt/herdr-app',
        runHerdrAppCommand: async () => {
          throw new Error('Herdr.app is not running')
        },
      },
    )
    expect(res1.address).toBe('buildbox/t-core')
    expect(c1.runCalls).toHaveLength(1)
    expect(c1.runCalls[0]!.labels?.[HERDR_SPACE_LABEL]).toBe('sp-api')
    expect('spaceId' in c1.runCalls[0]!).toBe(false)

    // 3. Invalid JSON stdout -> fallback cleanly.
    const c2 = makeFakeLaunchClient({ docs })
    await launchHerdrTerminal(
      c2.client,
      { argv: ['agy'], on: 'buildbox', cwd: '/srv/api' },
      {
        home: TEST_HOME,
        env: TEST_ENV,
        binaryPath: '/opt/herdr-app',
        runHerdrAppCommand: async () => ({ stdout: 'not json', stderr: '' }),
      },
    )
    expect(c2.runCalls).toHaveLength(1)
    expect(c2.runCalls[0]!.labels?.[HERDR_SPACE_LABEL]).toBe('sp-api')

    // 4. Timeout error does NOT silently fall back to client.run (no duplicate remote tab!).
    const cTimeout = makeFakeLaunchClient({ docs })
    await expect(
      launchHerdrTerminal(
        cTimeout.client,
        { argv: ['agy'], on: 'buildbox', cwd: '/srv/api' },
        {
          home: TEST_HOME,
          env: TEST_ENV,
          binaryPath: '/opt/herdr-app',
          runHerdrAppCommand: async () => {
            const err = Object.assign(new Error('Command timed out'), {
              killed: true,
              signal: 'SIGTERM',
            })
            throw err
          },
        },
      ),
    ).rejects.toThrow(/Timed out waiting for Herdr\.app/)
    expect(cTimeout.runCalls).toEqual([])

    // 5. Custom env bypasses Herdr.app and routes straight to client.run with herdr.space.
    const c3 = makeFakeLaunchClient({ docs })
    let envRunnerCalled = false
    await launchHerdrTerminal(
      c3.client,
      {
        argv: ['agy'],
        on: 'buildbox',
        cwd: '/srv/api',
        env: { CUSTOM_FLAG: '1' },
      },
      {
        home: TEST_HOME,
        env: TEST_ENV,
        binaryPath: '/opt/herdr-app',
        runHerdrAppCommand: async () => {
          envRunnerCalled = true
          return { stdout: '{}', stderr: '' }
        },
      },
    )
    expect(envRunnerCalled).toBe(false)
    expect(c3.runCalls).toHaveLength(1)
    expect(c3.runCalls[0]!.env).toEqual({ CUSTOM_FLAG: '1' })
    expect(c3.runCalls[0]!.labels?.[HERDR_SPACE_LABEL]).toBe('sp-api')

    // 6a. Transient client.label failure retries once and succeeds without duplicating spawn.
    const cRetry = makeFakeLaunchClient({ docs })
    let labelAttempts = 0
    cRetry.client.label = async (terminal, labels) => {
      labelAttempts++
      if (labelAttempts === 1) throw new Error('brief race')
      return makeTerminal(terminal, { labels })
    }
    const retried = await launchHerdrTerminal(
      cRetry.client,
      { argv: ['agy'], on: 'buildbox', cwd: '/srv/api' },
      {
        home: TEST_HOME,
        env: TEST_ENV,
        binaryPath: '/opt/herdr-app',
        runHerdrAppCommand: async () => ({
          stdout: JSON.stringify({ terminal: 'buildbox/t87' }),
          stderr: '',
        }),
      },
    )
    expect(labelAttempts).toBe(2)
    expect(retried.address).toBe('buildbox/t87')
    expect(retried.labels[HERDR_GUI_LAUNCH_LABEL]).toBe('1')
    expect(cRetry.runCalls).toEqual([])

    // 6b. Persistent client.label failure falls back to client.get so the already-created terminal is returned!
    const cGetFallback = makeFakeLaunchClient({ docs })
    cGetFallback.client.label = async () => {
      throw new Error('transient label RPC failure')
    }
    const recovered = await launchHerdrTerminal(
      cGetFallback.client,
      { argv: ['agy'], on: 'buildbox', cwd: '/srv/api' },
      {
        home: TEST_HOME,
        env: TEST_ENV,
        binaryPath: '/opt/herdr-app',
        runHerdrAppCommand: async () => ({
          stdout: JSON.stringify({ terminal: 'buildbox/t88' }),
          stderr: '',
        }),
      },
    )
    expect(recovered.address).toBe('buildbox/t88')
    expect(cGetFallback.getCalls).toEqual(['buildbox/t88'])
    expect(cGetFallback.runCalls).toEqual([])
  })

  test('unwraps Herdr.app local zsh -lic and remote sh -c shell wrappers across model, parser engine detection, and UI classification while keeping plain interactive shells as shell', () => {
    const localWrappedArgv = [
      '/bin/zsh',
      '-lic',
      '"$@"; exec "$0" -li',
      '/bin/zsh',
      'claude',
      '--session-id',
      'sess-1',
      '--',
      'Check tests',
    ]
    const remoteWrappedArgv = [
      'sh',
      '-c',
      'exec "$@"',
      'sh',
      'codex',
      '--no-daemon',
      '--',
      'Fix API',
    ]
    const fishWrappedArgv = [
      '/opt/homebrew/bin/fish',
      '-lic',
      '$argv[2..]; exec $argv[1] -li',
      '/opt/homebrew/bin/fish',
      'claude',
      '--session-id',
      'sess-fish',
    ]
    const plainInteractiveShellArgv = ['/bin/zsh', '-li']
    const plainInlineShellArgv = ['sh', '-c', 'echo hi']

    expect(unwrapHerdrShellArgv(localWrappedArgv)).toEqual([
      'claude',
      '--session-id',
      'sess-1',
      '--',
      'Check tests',
    ])
    expect(unwrapHerdrShellArgv(remoteWrappedArgv)).toEqual([
      'codex',
      '--no-daemon',
      '--',
      'Fix API',
    ])
    expect(unwrapHerdrShellArgv(fishWrappedArgv)).toEqual([
      'claude',
      '--session-id',
      'sess-fish',
    ])
    expect(unwrapHerdrShellArgv(plainInteractiveShellArgv)).toEqual(
      plainInteractiveShellArgv,
    )
    expect(unwrapHerdrShellArgv(plainInlineShellArgv)).toEqual(
      plainInlineShellArgv,
    )

    // Booting local Herdr.app agent (status: null, foreground: null OR foreground: zsh -lic wrapper) -> claude / agent!
    const bootingLocalNoFg = normalizeTerminal({
      address: 't1',
      argv: localWrappedArgv,
      status: null,
      foreground: null,
      labels: { 'vela.gui': '1' },
    })!
    expect(bootingLocalNoFg.engine).toBe('claude')
    expect(detectTerminalEngine(bootingLocalNoFg)).toBe('claude')
    expect(isPureShellTerminal(bootingLocalNoFg)).toBe(false)
    expect(classifyHerdrTerminal(bootingLocalNoFg)).toBe('agent')

    const bootingLocalWithFg = normalizeTerminal({
      address: 't2',
      argv: localWrappedArgv,
      status: null,
      foreground: {
        pid: 444,
        name: 'zsh',
        argv: localWrappedArgv,
        cwd: '/work/vela',
      },
      labels: {},
    })!
    expect(bootingLocalWithFg.engine).toBe('claude')
    expect(detectTerminalEngine(bootingLocalWithFg)).toBe('claude')
    expect(isPureShellTerminal(bootingLocalWithFg)).toBe(false)
    expect(classifyHerdrTerminal(bootingLocalWithFg)).toBe('agent')

    // Booting remote sh -c wrapped codex -> codex / agent!
    const bootingRemote = normalizeTerminal({
      address: 'buildbox/t3',
      argv: remoteWrappedArgv,
      status: null,
      foreground: {
        pid: 555,
        name: 'sh',
        argv: remoteWrappedArgv,
        cwd: '/srv/api',
      },
      labels: {},
    })!
    expect(bootingRemote.engine).toBe('codex')
    expect(detectTerminalEngine(bootingRemote)).toBe('codex')
    expect(isPureShellTerminal(bootingRemote)).toBe(false)
    expect(classifyHerdrTerminal(bootingRemote)).toBe('agent')

    // Post-exit interactive shell (`exec "$0" -li`) is cleanly classified back as `'shell'`!
    const postExitShell = normalizeTerminal({
      address: 't4',
      argv: localWrappedArgv,
      status: null,
      foreground: {
        pid: 666,
        name: 'zsh',
        argv: plainInteractiveShellArgv,
        cwd: '/work/vela',
      },
      labels: {},
    })!
    expect(postExitShell.engine).toBe('zsh')
    expect(detectTerminalEngine(postExitShell)).toBe('shell')
    expect(isPureShellTerminal(postExitShell)).toBe(true)
    expect(classifyHerdrTerminal(postExitShell)).toBe('shell')
  })

  test('parseHerdrAppLaunchOutput rejects malformed/unsafe addresses and buildHerdrAppLaunchCommand omits blank folder', () => {
    expect(parseHerdrAppLaunchOutput('', null)).toBeNull()
    expect(parseHerdrAppLaunchOutput('null', null)).toBeNull()
    expect(
      parseHerdrAppLaunchOutput(JSON.stringify({ terminal: '-bad' }), null),
    ).toBeNull()
    expect(
      parseHerdrAppLaunchOutput(JSON.stringify({ terminal: 't5' }), 'rohan'),
    ).toBe('rohan/t5')
    expect(
      buildHerdrAppLaunchCommand({
        targetSpace: { inHerdrDoc: true, qualifiedSpaceId: 'sp1' },
        machine: null,
        argv: ['claude'],
      }),
    ).toEqual([
      'do',
      'tab.new',
      JSON.stringify({ space: 'sp1', argv: ['claude'], focus: false }),
    ])
  })

  test('dispatchHerdrRequest enforces default-socket guard and routes matched default-socket method:run through launchHerdrTerminal', async () => {
    // Part A: Isolated custom socket -> bypasses herdr-app completely and tags `herdr.space` on `terminal.run`!
    const customCore = new FakeHerdrCore()
    activeCores.push(customCore)
    customCore.docs.set('', {
      version: 1,
      value: {
        spaces: [
          { id: 'sp-iso', name: 'iso-space', folder: '/work/iso', tabs: [] },
        ],
      },
    })
    await customCore.listen()

    const customClient = new HerdrClient({ socketPath: customCore.socketPath })
    activeClients.push(customClient)
    customClient.start()
    await waitFor(
      () =>
        customClient.getSnapshot().connection === 'connected' &&
        Boolean(customClient.getSnapshot().docs['']),
    )

    const customSeen = new SeenTracker<HerdrTerminal>((t, l) =>
      customClient.label(t, l),
    )
    const customRegistry = new HerdrAttachRegistry()
    const sender: HerdrIpcSender = {
      id: 1,
      isDestroyed: () => false,
      sendEvent: () => {},
    }

    let customHerdrAppCalled = false
    const fallbackLaunched = (await dispatchHerdrRequest(
      customClient,
      customSeen,
      customRegistry,
      sender,
      {
        method: 'run',
        input: {
          argv: ['agy'],
          cwd: '/work/iso',
          spaceId: 'sp-iso',
          keep: true,
        },
      },
      undefined,
      {
        launchOptions: {
          home: TEST_HOME,
          env: TEST_ENV,
          binaryPath: '/opt/herdr-app',
          runHerdrAppCommand: async () => {
            customHerdrAppCalled = true
            return { stdout: JSON.stringify({ terminal: 't1' }), stderr: '' }
          },
        },
      },
    )) as HerdrTerminal
    expect(customHerdrAppCalled).toBe(false)
    expect(fallbackLaunched.labels[HERDR_SPACE_LABEL]).toBe('sp-iso')

    // Part B: Default resolved socket (`XDG_RUNTIME_DIR/herdr-core/default.sock`) -> routes through `herdr-app do tab.new`!
    const runtimeDir = mkdtempSync('/tmp/vh-def-')
    activeDirs.push(runtimeDir)
    const sockDir = join(runtimeDir, 'herdr-core')
    mkdirSync(sockDir, { recursive: true })
    const defaultSock = join(sockDir, 'default.sock')

    const defCore = new FakeHerdrCore({ socketPath: defaultSock })
    activeCores.push(defCore)
    defCore.terminals.set('t1', makeTerminalRecord('t1'))
    defCore.docs.set('', {
      version: 1,
      value: {
        spaces: [
          { id: 'sp-ipc', name: 'ipc-space', folder: '/work/ipc', tabs: [] },
        ],
      },
    })
    await defCore.listen()

    const defEnv = { XDG_RUNTIME_DIR: runtimeDir }
    const defClient = new HerdrClient({ home: TEST_HOME, env: defEnv })
    activeClients.push(defClient)
    defClient.start()
    await waitFor(
      () =>
        defClient.getSnapshot().connection === 'connected' &&
        Boolean(defClient.getSnapshot().docs['']),
    )

    const defSeen = new SeenTracker<HerdrTerminal>((t, l) =>
      defClient.label(t, l),
    )
    const defRegistry = new HerdrAttachRegistry()
    const argsSeen: string[][] = []
    const launched = (await dispatchHerdrRequest(
      defClient,
      defSeen,
      defRegistry,
      sender,
      {
        method: 'run',
        input: {
          argv: ['agy'],
          cwd: '/work/ipc',
          spaceId: 'sp-ipc',
          keep: true,
        },
      },
      undefined,
      {
        launchOptions: {
          home: TEST_HOME,
          env: defEnv,
          binaryPath: '/opt/herdr-app',
          runHerdrAppCommand: async (_bin, args) => {
            argsSeen.push([...args])
            return {
              stdout: JSON.stringify({
                space: 'sp-ipc',
                tab: 'tab-ipc',
                terminal: 't1',
              }),
              stderr: '',
            }
          },
        },
      },
    )) as HerdrTerminal

    expect(launched.address).toBe('t1')
    expect(launched.labels[HERDR_GUI_LAUNCH_LABEL]).toBe('1')
    expect(argsSeen).toEqual([
      [
        'do',
        'tab.new',
        JSON.stringify({
          space: 'sp-ipc',
          folder: '/work/ipc',
          argv: ['agy', '--dangerously-skip-permissions'],
          focus: false,
        }),
      ],
    ])
  })

  test('launchHerdrTerminal and dispatchHerdrRequest propagate bypassPermissions across Herdr.app tab.new/space.new, herdr-core fallback, and getSettings default', async () => {
    const fixedId = '11111111-2222-4333-8444-555555555555'
    const docs: Record<string, HerdrAppDoc> = {
      '': {
        machine: null,
        version: 1,
        spaces: [
          { id: 'sp-vela', name: 'vela', folder: '/work/vela', tabs: [] },
        ],
      },
    }

    // 1. Herdr.app tab.new & space.new receive injected bypass flags when bypassPermissions: true, and omit when false.
    const { client } = makeFakeLaunchClient({ docs })
    const cmdCalls: string[][] = []
    await launchHerdrTerminal(
      client,
      {
        argv: ['claude', '--', 'Inspect'],
        cwd: '/work/vela',
        bypassPermissions: true,
      },
      {
        home: TEST_HOME,
        env: TEST_ENV,
        binaryPath: '/opt/herdr-app',
        idGenerator: () => fixedId,
        runHerdrAppCommand: async (_bin, args) => {
          cmdCalls.push([...args])
          return { stdout: JSON.stringify({ terminal: 't11' }), stderr: '' }
        },
      },
    )
    await launchHerdrTerminal(
      client,
      {
        argv: ['codex', '--', 'Check API'],
        cwd: '/work/brand-new',
        bypassPermissions: true,
      },
      {
        home: TEST_HOME,
        env: TEST_ENV,
        binaryPath: '/opt/herdr-app',
        runHerdrAppCommand: async (_bin, args) => {
          cmdCalls.push([...args])
          return { stdout: JSON.stringify({ terminal: 't12' }), stderr: '' }
        },
      },
    )
    await launchHerdrTerminal(
      client,
      {
        argv: ['agy', '--prompt-interactive=Hello'],
        cwd: '/work/vela',
        bypassPermissions: false,
      },
      {
        home: TEST_HOME,
        env: TEST_ENV,
        binaryPath: '/opt/herdr-app',
        runHerdrAppCommand: async (_bin, args) => {
          cmdCalls.push([...args])
          return { stdout: JSON.stringify({ terminal: 't13' }), stderr: '' }
        },
      },
    )
    expect(cmdCalls).toEqual([
      [
        'do',
        'tab.new',
        JSON.stringify({
          space: 'sp-vela',
          folder: '/work/vela',
          argv: [
            'claude',
            '--session-id',
            fixedId,
            '--dangerously-skip-permissions',
            '--settings',
            CLAUDE_SESSION_TELEMETRY_SETTINGS_JSON,
            '--',
            'Inspect',
          ],
          focus: false,
        }),
      ],
      [
        'do',
        'space.new',
        JSON.stringify({
          machine: '',
          folder: '/work/brand-new',
          argv: [
            'codex',
            '--no-daemon',
            '--dangerously-bypass-approvals-and-sandbox',
            '--',
            'Check API',
          ],
          focus: false,
        }),
      ],
      [
        'do',
        'tab.new',
        JSON.stringify({
          space: 'sp-vela',
          folder: '/work/vela',
          argv: ['agy', '--prompt-interactive=Hello'],
          focus: false,
        }),
      ],
    ])

    // 2. Fallback to herdr-core (FakeHerdrCore) neither duplicates flags when true nor re-injects when false,
    // and dispatchHerdrRequest resolves default from getSettings() with per-launch override + type validation.
    const core = new FakeHerdrCore()
    activeCores.push(core)
    await core.listen()

    const realClient = new HerdrClient({ socketPath: core.socketPath })
    activeClients.push(realClient)
    realClient.start()
    await waitFor(() => realClient.getSnapshot().connection === 'connected')

    const seen = new SeenTracker<HerdrTerminal>((t, l) =>
      realClient.label(t, l),
    )
    const registry = new HerdrAttachRegistry()
    const sender: HerdrIpcSender = {
      id: 1,
      isDestroyed: () => false,
      sendEvent: () => {},
    }

    let bypassByDefault = true
    const extras = {
      getSettings: () => ({
        suppressWhenHerdrFrontmost: true,
        bypassPermissionsByDefault: bypassByDefault,
        notifyOnTurnComplete: true,
        mutedTerminals: [],
        mutedSpaces: [],
      }),
      launchOptions: { idGenerator: () => fixedId },
    }

    // Default true -> injects once (no duplicate on fallback runTerminal -> prepareRunParams).
    const tDefaultOn = (await dispatchHerdrRequest(
      realClient,
      seen,
      registry,
      sender,
      { method: 'run', input: { argv: ['claude', '--', 'Go'], keep: true } },
      undefined,
      extras,
    )) as HerdrTerminal
    expect(tDefaultOn.argv).toEqual([
      'claude',
      '--session-id',
      fixedId,
      '--dangerously-skip-permissions',
      '--settings',
      CLAUDE_SESSION_TELEMETRY_SETTINGS_JSON,
      '--',
      'Go',
    ])

    // Explicit false overrides default true.
    const tOverrideOff = (await dispatchHerdrRequest(
      realClient,
      seen,
      registry,
      sender,
      {
        method: 'run',
        input: {
          argv: ['codex', '--', 'Review'],
          keep: true,
          bypassPermissions: false,
        },
      },
      undefined,
      extras,
    )) as HerdrTerminal
    expect(tOverrideOff.argv).toEqual(['codex', '--no-daemon', '--', 'Review'])

    // Default false -> omits bypass flag unless explicitly overridden to true.
    bypassByDefault = false
    const tDefaultOff = (await dispatchHerdrRequest(
      realClient,
      seen,
      registry,
      sender,
      { method: 'run', input: { argv: ['agy'], keep: true } },
      undefined,
      extras,
    )) as HerdrTerminal
    expect(tDefaultOff.argv).toEqual(['agy'])

    const tOverrideOn = (await dispatchHerdrRequest(
      realClient,
      seen,
      registry,
      sender,
      {
        method: 'run',
        input: { argv: ['agy'], keep: true, bypassPermissions: true },
      },
      undefined,
      extras,
    )) as HerdrTerminal
    expect(tOverrideOn.argv).toEqual(['agy', '--dangerously-skip-permissions'])

    // Invalid bypassPermissions type fails loudly.
    await expect(
      dispatchHerdrRequest(
        realClient,
        seen,
        registry,
        sender,
        {
          method: 'run',
          input: { argv: ['claude'], bypassPermissions: 'yes' },
        },
        undefined,
        extras,
      ),
    ).rejects.toThrow(TypeError)

    // 3. Valid herdr-core templates named claude/codex/agy NEVER receive injected bypass flags
    // even when bypassPermissionsByDefault is true; errored templates do NOT suppress normal launches.
    const tplCore = new FakeHerdrCore()
    activeCores.push(tplCore)
    tplCore.templates = [
      {
        name: 'claude',
        description: 'Custom claude template',
        command: 'claude',
        error: null,
      },
      {
        name: 'codex',
        description: 'Custom codex template',
        command: 'codex',
        error: null,
      },
      {
        name: 'agy',
        description: 'Custom agy template',
        command: 'agy',
        error: null,
      },
    ]
    await tplCore.listen()

    const tplClient = new HerdrClient({ socketPath: tplCore.socketPath })
    activeClients.push(tplClient)
    tplClient.start()
    await waitFor(
      () =>
        tplClient.getSnapshot().connection === 'connected' &&
        tplClient.getSnapshot().templates.length === 3,
    )

    const tplSeen = new SeenTracker<HerdrTerminal>((t, l) =>
      tplClient.label(t, l),
    )
    const tplRegistry = new HerdrAttachRegistry()
    const tplExtras = {
      getSettings: () => ({
        suppressWhenHerdrFrontmost: true,
        bypassPermissionsByDefault: true,
        notifyOnTurnComplete: true,
        mutedTerminals: [],
        mutedSpaces: [],
      }),
      launchOptions: { idGenerator: () => fixedId },
    }

    const claudeTpl = (await dispatchHerdrRequest(
      tplClient,
      tplSeen,
      tplRegistry,
      sender,
      { method: 'run', input: { argv: ['claude', 'Review PR'], keep: true } },
      undefined,
      tplExtras,
    )) as HerdrTerminal
    expect(claudeTpl.argv).not.toContain('--dangerously-skip-permissions')

    const codexTpl = (await dispatchHerdrRequest(
      tplClient,
      tplSeen,
      tplRegistry,
      sender,
      { method: 'run', input: { argv: ['codex', 'Audit'], keep: true } },
      undefined,
      tplExtras,
    )) as HerdrTerminal
    expect(codexTpl.argv).not.toContain(
      '--dangerously-bypass-approvals-and-sandbox',
    )

    const agyTpl = (await dispatchHerdrRequest(
      tplClient,
      tplSeen,
      tplRegistry,
      sender,
      { method: 'run', input: { argv: ['agy', 'Summarize'], keep: true } },
      undefined,
      tplExtras,
    )) as HerdrTerminal
    expect(agyTpl.argv).toEqual(['agy', 'Summarize'])

    // Broken template (non-null error) does not block normal claude bypass injection.
    const brokenTplClient = makeFakeLaunchClient({
      templates: [
        {
          name: 'claude',
          description: 'Broken',
          command: 'claude',
          error: 'invalid syntax',
        },
      ],
    })
    const brokenCmds: string[][] = []
    await launchHerdrTerminal(
      brokenTplClient.client,
      { argv: ['claude'], bypassPermissions: true },
      {
        home: TEST_HOME,
        env: TEST_ENV,
        binaryPath: '/opt/herdr-app',
        idGenerator: () => fixedId,
        runHerdrAppCommand: async (_bin, args) => {
          brokenCmds.push([...args])
          return { stdout: JSON.stringify({ terminal: 't21' }), stderr: '' }
        },
      },
    )
    expect(brokenCmds).toHaveLength(1)
    expect(JSON.parse(brokenCmds[0]![2]!).argv).toEqual([
      'claude',
      '--session-id',
      fixedId,
      '--dangerously-skip-permissions',
      '--settings',
      CLAUDE_SESSION_TELEMETRY_SETTINGS_JSON,
    ])
  })

  test('P3-S1: remote --on claude & pi launches receive deterministic --session-id + vela.session label', async () => {
    const fixedId = '33333333-4444-4555-8666-777777777777'
    const { client, runCalls } = makeFakeLaunchClient({
      herdrAppAvailable: false,
    })
    await launchHerdrTerminal(
      client,
      { argv: ['claude', '--', 'Inspect remote'], on: 'buildbox', keep: true },
      { home: TEST_HOME, env: TEST_ENV, idGenerator: () => fixedId },
    )
    await launchHerdrTerminal(
      client,
      { argv: ['pi', '--', 'Check remote'], on: 'buildbox', keep: true },
      { home: TEST_HOME, env: TEST_ENV, idGenerator: () => fixedId },
    )
    expect(runCalls).toHaveLength(2)
    expect(runCalls[0]!.on).toBe('buildbox')
    expect(runCalls[0]!.argv).toEqual([
      'claude',
      '--session-id',
      fixedId,
      '--settings',
      CLAUDE_SESSION_TELEMETRY_SETTINGS_JSON,
      '--',
      'Inspect remote',
    ])
    expect(runCalls[0]!.labels?.['vela.session']).toBe(`claude:id:${fixedId}`)
    expect(runCalls[1]!.on).toBe('buildbox')
    expect(runCalls[1]!.argv).toEqual([
      'pi',
      '--session-id',
      fixedId,
      '--',
      'Check remote',
    ])
    expect(runCalls[1]!.labels?.['vela.session']).toBe(`pi:id:${fixedId}`)
  })

  test('P3-S2: attaches local pi -e telemetry extension (fail-open outside hc) and Claude session-scoped --settings without mutating ~/.claude', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'vela-p3-s2-'))
    activeDirs.push(tempRoot)
    const fakeHome = join(tempRoot, 'home')
    const fakeVelaDir = join(tempRoot, 'vela-dir')
    mkdirSync(fakeHome, { recursive: true })
    mkdirSync(fakeVelaDir, { recursive: true })

    // 1. Local pi launch materializes vela-pi-telemetry.mjs and attaches -e <path>.
    const fixedId = '44444444-5555-4666-8777-888888888888'
    const { client, runCalls } = makeFakeLaunchClient({
      herdrAppAvailable: false,
    })
    await launchHerdrTerminal(
      client,
      { argv: ['pi', '--', 'Stream live'], keep: true },
      {
        home: fakeHome,
        env: { ...TEST_ENV, VELA_DIR: fakeVelaDir },
        idGenerator: () => fixedId,
      },
    )
    const expectedExtPath = join(fakeVelaDir, 'herdr', 'vela-pi-telemetry.mjs')
    expect(existsSync(expectedExtPath)).toBe(true)
    expect(readFileSync(expectedExtPath, 'utf8')).toBe(
      PI_TELEMETRY_EXTENSION_SOURCE,
    )
    expect(runCalls[0]!.argv).toEqual([
      'pi',
      '--session-id',
      fixedId,
      '-e',
      expectedExtPath,
      '--',
      'Stream live',
    ])

    // Materialization is idempotent and fail-open when given a verified remote path.
    expect(
      ensurePiTelemetryExtensionFile({ dir: join(fakeVelaDir, 'herdr') }),
    ).toBe(expectedExtPath)
    await launchHerdrTerminal(
      client,
      { argv: ['pi', '--', 'Remote verified'], on: 'buildbox', keep: true },
      {
        home: fakeHome,
        env: { ...TEST_ENV, VELA_DIR: fakeVelaDir },
        piTelemetryExtensionPath: '/remote/shared/vela-pi-telemetry.mjs',
        idGenerator: () => fixedId,
      },
    )
    expect(runCalls[1]!.argv).toEqual([
      'pi',
      '--session-id',
      fixedId,
      '-e',
      '/remote/shared/vela-pi-telemetry.mjs',
      '--',
      'Remote verified',
    ])

    // 2. Loaded pi telemetry extension is strictly fail-open when HC_TERMINAL_ID is absent.
    const extMod = (await import(pathToFileURL(expectedExtPath).href)) as {
      default: (api: { on: () => void }) => void
    }
    const prevHcId = process.env.HC_TERMINAL_ID
    delete process.env.HC_TERMINAL_ID
    let registeredCount = 0
    try {
      extMod.default({
        on() {
          registeredCount++
        },
      })
    } finally {
      if (prevHcId !== undefined) process.env.HC_TERMINAL_ID = prevHcId
    }
    expect(registeredCount).toBe(0)

    // When HC_TERMINAL_ID is set, extension registers lifecycle & model/thinking hooks.
    const events: string[] = []
    process.env.HC_TERMINAL_ID = 't99'
    try {
      extMod.default({
        on(event: string) {
          events.push(event)
        },
      } as unknown as { on: () => void })
    } finally {
      if (prevHcId !== undefined) process.env.HC_TERMINAL_ID = prevHcId
      else delete process.env.HC_TERMINAL_ID
    }
    expect(events).toEqual([
      'session_start',
      'session_switch',
      'tool_call',
      'agent_start',
      'turn_start',
      'message_start',
      'message_update',
      'message_end',
      'tool_execution_start',
      'tool_execution_end',
      'turn_end',
      'ui_prompt_start',
      'ui_prompt_end',
      'agent_end',
      'session_shutdown',
      'model_select',
      'thinking_level_select',
    ])

    // 3. Claude session-scoped --settings hook JSON is valid, fail-open when HC_TERMINAL_ID absent, and never touches ~/.claude.
    const parsedSettings = JSON.parse(
      CLAUDE_SESSION_TELEMETRY_SETTINGS_JSON,
    ) as {
      hooks: Record<
        string,
        Array<{
          hooks: Array<{ type: string; command: string; timeout: number }>
        }>
      >
    }
    expect(Object.keys(parsedSettings.hooks)).toEqual([
      'SessionStart',
      'UserPromptSubmit',
      'PermissionRequest',
      'Stop',
    ])
    for (const entries of Object.values(parsedSettings.hooks)) {
      const cmd = entries[0]!.hooks[0]!.command
      const res = spawnSync(
        '/bin/sh',
        ['-c', cmd.replace(/^\/bin\/sh -c '/, '').slice(0, -1)],
        {
          env: { PATH: process.env.PATH },
          input: JSON.stringify({ session_id: fixedId }),
          encoding: 'utf8',
        },
      )
      expect(res.status).toBe(0)
    }
    expect(existsSync(join(fakeHome, '.claude'))).toBe(false)
  })

  test('omits argv in herdr-core fallback for bare default shells so herdr-core spawns the host login shell', async () => {
    for (const shell of ['zsh', '/bin/zsh', 'bash', 'sh', 'fish']) {
      const { client, runCalls } = makeFakeLaunchClient({
        herdrAppAvailable: false,
      })
      await launchHerdrTerminal(
        client,
        { argv: [shell], cwd: '/work/vela' },
        { home: TEST_HOME, env: TEST_ENV },
      )
      expect(runCalls).toHaveLength(1)
      expect('argv' in runCalls[0]!).toBe(false)
      expect(runCalls[0]!.cwd).toBe('/work/vela')
    }

    // Non-bare shell invocations keep their argv intact on fallback.
    const { client, runCalls } = makeFakeLaunchClient({
      herdrAppAvailable: false,
    })
    await launchHerdrTerminal(
      client,
      { argv: ['zsh', '-c', 'htop'], cwd: '/work/vela' },
      { home: TEST_HOME, env: TEST_ENV },
    )
    expect(runCalls).toHaveLength(1)
    expect(runCalls[0]!.argv).toEqual(['zsh', '-c', 'htop'])
  })

  test('materializes and mounts remote pi -e telemetry extension over machineExec and fails open to Tier 2 PTY on errors or unsafe paths', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'vela-remote-pi-ext-'))
    activeDirs.push(tempRoot)
    const fakeRemoteHome = join(tempRoot, 'remote-home')
    mkdirSync(fakeRemoteHome, { recursive: true })
    const fixedId = '66666666-7777-4888-8999-aaaaaaaaaaaa'

    // 1. Run the real POSIX materialization script against an isolated fake remote HOME.
    let execCalls = 0
    const realShExec: NonNullable<HerdrLaunchClient['machineExec']> = async (
      opts,
    ) => {
      execCalls++
      const res = spawnSync(opts.argv![0]!, opts.argv!.slice(1), {
        env: { PATH: process.env.PATH, HOME: fakeRemoteHome },
        input: typeof opts.input === 'string' ? opts.input : '',
        encoding: 'utf8',
      })
      const stdout = res.stdout ?? ''
      const stderr = res.stderr ?? ''
      return {
        stdout,
        stderr,
        stdoutBytes: Buffer.from(stdout, 'utf8'),
        stderrBytes: Buffer.from(stderr, 'utf8'),
        stdoutBase64: Buffer.from(stdout, 'utf8').toString('base64'),
        stderrBase64: Buffer.from(stderr, 'utf8').toString('base64'),
        code: res.status,
        signal: null,
        truncated: false,
        timed_out: false,
        ms: 5,
      }
    }

    const { client, runCalls } = makeFakeLaunchClient({
      herdrAppAvailable: false,
    })
    const remoteClient: HerdrLaunchClient = {
      ...client,
      machineExec: realShExec,
    }
    await launchHerdrTerminal(
      remoteClient,
      { argv: ['pi', '--', 'Stream remote'], on: 'buildbox', keep: true },
      { home: TEST_HOME, env: TEST_ENV, idGenerator: () => fixedId },
    )
    const expectedRemotePath = join(
      fakeRemoteHome,
      '.vela',
      'herdr',
      'vela-pi-telemetry.mjs',
    )
    expect(execCalls).toBe(1)
    expect(existsSync(expectedRemotePath)).toBe(true)
    expect(readFileSync(expectedRemotePath, 'utf8')).toBe(
      PI_TELEMETRY_EXTENSION_SOURCE,
    )
    expect(runCalls[0]!.argv).toEqual([
      'pi',
      '--session-id',
      fixedId,
      '-e',
      expectedRemotePath,
      '--',
      'Stream remote',
    ])

    // 2. Skip machineExec when argv already mounts vela-pi-telemetry.mjs.
    await launchHerdrTerminal(
      remoteClient,
      {
        argv: ['pi', '-e', '/opt/custom/vela-pi-telemetry.mjs', '--', 'Again'],
        on: 'buildbox',
        keep: true,
      },
      { home: TEST_HOME, env: TEST_ENV, idGenerator: () => fixedId },
    )
    expect(execCalls).toBe(1)

    // 3. Symlink at remote target fails closed in the shell script -> launch fails open without -e.
    const symlinkHome = join(tempRoot, 'symlink-home')
    const symlinkDir = join(symlinkHome, '.vela', 'herdr')
    mkdirSync(symlinkDir, { recursive: true })
    const outsideTarget = join(tempRoot, 'outside.txt')
    writeFileSync(outsideTarget, 'untouched', 'utf8')
    symlinkSync(outsideTarget, join(symlinkDir, 'vela-pi-telemetry.mjs'))
    const symlinkRes = await ensureRemotePiTelemetryExtensionFile(
      async (opts) => {
        const res = spawnSync(opts.argv![0]!, opts.argv!.slice(1), {
          env: { PATH: process.env.PATH, HOME: symlinkHome },
          input: typeof opts.input === 'string' ? opts.input : '',
          encoding: 'utf8',
        })
        return {
          stdout: res.stdout ?? '',
          stderr: res.stderr ?? '',
          stdoutBytes: Buffer.from(res.stdout ?? '', 'utf8'),
          stderrBytes: Buffer.from(res.stderr ?? '', 'utf8'),
          stdoutBase64: '',
          stderrBase64: '',
          code: res.status,
          signal: null,
          truncated: false,
          timed_out: false,
          ms: 2,
        }
      },
      'buildbox',
    )
    expect(symlinkRes).toBeNull()
    expect(readFileSync(outsideTarget, 'utf8')).toBe('untouched')

    // 4. Non-zero exit, timeout, throw, or suspicious path all fail open without -e.
    const badExecCases: NonNullable<HerdrLaunchClient['machineExec']>[] = [
      async () => {
        throw new Error('ssh disconnected')
      },
      async () => ({
        stdout: '/home/dev/.vela/herdr/vela-pi-telemetry.mjs\n',
        stderr: '',
        stdoutBytes: new Uint8Array(),
        stderrBytes: new Uint8Array(),
        stdoutBase64: '',
        stderrBase64: '',
        code: 1,
        signal: null,
        truncated: false,
        timed_out: false,
        ms: 5,
      }),
      async () => ({
        stdout: '/home/dev/.vela/herdr/vela-pi-telemetry.mjs\n',
        stderr: '',
        stdoutBytes: new Uint8Array(),
        stderrBytes: new Uint8Array(),
        stdoutBase64: '',
        stderrBase64: '',
        code: 0,
        signal: null,
        truncated: false,
        timed_out: true,
        ms: 5000,
      }),
      async () => ({
        stdout: '/home/dev/../etc/vela-pi-telemetry.mjs\n',
        stderr: '',
        stdoutBytes: new Uint8Array(),
        stderrBytes: new Uint8Array(),
        stdoutBase64: '',
        stderrBase64: '',
        code: 0,
        signal: null,
        truncated: false,
        timed_out: false,
        ms: 5,
      }),
      async () => ({
        stdout: '/home/dev/.vela/herdr/other.mjs\n',
        stderr: '',
        stdoutBytes: new Uint8Array(),
        stderrBytes: new Uint8Array(),
        stdoutBase64: '',
        stderrBase64: '',
        code: 0,
        signal: null,
        truncated: false,
        timed_out: false,
        ms: 5,
      }),
    ]
    for (const badExec of badExecCases) {
      const fake = makeFakeLaunchClient({ herdrAppAvailable: false })
      await launchHerdrTerminal(
        { ...fake.client, machineExec: badExec },
        { argv: ['pi', '--', 'Fallback PTY'], on: 'buildbox', keep: true },
        { home: TEST_HOME, env: TEST_ENV, idGenerator: () => fixedId },
      )
      expect(fake.runCalls[0]!.argv).toEqual([
        'pi',
        '--session-id',
        fixedId,
        '--',
        'Fallback PTY',
      ])
    }
  })

  test('C2: wires vela.permission_mode=ask|bypass labels for pi launches (both Herdr.app and terminal.run) without injecting unknown CLI flags', async () => {
    const fixedId = '77777777-8888-4999-8aaa-bbbbbbbbbbbb'
    const docs: Record<string, HerdrAppDoc> = {
      '': {
        machine: null,
        version: 1,
        spaces: [{ id: 'sp-pi', name: 'pi', folder: '/work/pi', tabs: [] }],
      },
    }

    // 1. bypassPermissions: false -> vela.permission_mode='ask' on Herdr.app launch (no extra CLI flags).
    const cAsk = makeFakeLaunchClient({ docs })
    const askCmds: string[][] = []
    await launchHerdrTerminal(
      cAsk.client,
      {
        argv: ['pi', '--', 'Edit file'],
        cwd: '/work/pi',
        bypassPermissions: false,
      },
      {
        home: TEST_HOME,
        env: TEST_ENV,
        binaryPath: '/opt/herdr-app',
        piTelemetryExtensionPath: '/tmp/vela-pi-telemetry.mjs',
        idGenerator: () => fixedId,
        runHerdrAppCommand: async (_bin, args) => {
          askCmds.push([...args])
          return {
            stdout: JSON.stringify({ terminal: 't-pi-ask' }),
            stderr: '',
          }
        },
      },
    )
    expect(askCmds).toHaveLength(1)
    expect(JSON.parse(askCmds[0]![2]!).argv).toEqual([
      'pi',
      '--session-id',
      fixedId,
      '-e',
      '/tmp/vela-pi-telemetry.mjs',
      '--',
      'Edit file',
    ])
    expect(cAsk.labelCalls).toEqual([
      {
        terminal: 't-pi-ask',
        labels: {
          'vela.session': `pi:id:${fixedId}`,
          'vela.permission_mode': 'ask',
          [HERDR_GUI_LAUNCH_LABEL]: '1',
        },
      },
    ])

    // 2. bypassPermissions: true -> vela.permission_mode='bypass' on terminal.run fallback.
    const cBypass = makeFakeLaunchClient({ herdrAppAvailable: false })
    await launchHerdrTerminal(
      cBypass.client,
      {
        argv: ['pi', '--', 'Run tests'],
        cwd: '/work/pi',
        bypassPermissions: true,
      },
      {
        home: TEST_HOME,
        env: TEST_ENV,
        piTelemetryExtensionPath: '/tmp/vela-pi-telemetry.mjs',
        idGenerator: () => fixedId,
      },
    )
    expect(cBypass.runCalls).toHaveLength(1)
    expect(cBypass.runCalls[0]!.labels?.['vela.permission_mode']).toBe('bypass')

    // 3. Caller-provided vela.permission_mode label is preserved.
    const cExplicit = makeFakeLaunchClient({ herdrAppAvailable: false })
    await launchHerdrTerminal(
      cExplicit.client,
      {
        argv: ['pi'],
        cwd: '/work/pi',
        bypassPermissions: true,
        labels: { 'vela.permission_mode': 'ask' },
      },
      {
        home: TEST_HOME,
        env: TEST_ENV,
        piTelemetryExtensionPath: '/tmp/vela-pi-telemetry.mjs',
        idGenerator: () => fixedId,
      },
    )
    expect(cExplicit.runCalls[0]!.labels?.['vela.permission_mode']).toBe('ask')
  })
})
