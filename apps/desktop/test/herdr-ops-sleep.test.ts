import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startIsolatedHerdrCore } from '../../../test/support/isolated-herdr.ts'
import { resolveSessionBinding } from '../src/main/herdr/binding.ts'
import { HerdrClient } from '../src/main/herdr/client.ts'
import type { TranscriptIO } from '../src/main/herdr/parsers/types.ts'
import { selectReclaimableSleepingTabs } from '../src/main/herdr/pty-headroom.ts'
import {
  buildRestExecCommand,
  buildSignedOsc7577Frame,
  ensureVelaRestScript,
  findActiveShellChildren,
  hasBlockingShellPrompt,
  isRestingTerminal,
  parseProcessTable,
  posixShellQuote,
  resolveRestorableShellArgv,
  restShellTerminal,
  type ShellRestClient,
  signOsc7577Body,
  VELA_REST_SCRIPT,
  verifySignedOsc7577Frame,
  wakeRestingShell,
} from '../src/main/herdr/shell-rest.ts'
import { HerdrSleepService } from '../src/main/herdr/sleep-service.ts'
import { GitWorktreeService } from '../src/main/herdr/worktree-service.ts'
import { ProjectHandoffService } from '../src/main/projects/handoff.ts'
import { ProjectLauncher } from '../src/main/projects/launcher.ts'
import { ProjectLibraryService } from '../src/main/projects/library-service.ts'
import { ProjectOrchestrator } from '../src/main/projects/orchestrator.ts'
import { ProjectSleepPolicy } from '../src/main/projects/sleep-policy.ts'
import { ProjectStore } from '../src/main/projects/store.ts'
import type {
  HerdrAttachHandle,
  HerdrSleepState,
  HerdrSnapshot,
  HerdrTerminal,
} from '../src/shared/herdr.ts'
import {
  buildResumedEngineArgv,
  extractAllowedLaunchFlags,
} from '../src/shared/herdr-ops.ts'

const UUID_1 = '11111111-2222-3333-4444-555555555501'
const UUID_2 = '11111111-2222-3333-4444-555555555502'

const tempDirs: string[] = []
function makeTempDir(prefix = 'vela-c3-sleep-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTerminal(overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address: 't1',
    machine: null,
    engine: 'claude',
    name: null,
    title: 'Claude Work',
    labels: { 'vela.session': `claude:id:${UUID_1}` },
    argv: ['/bin/zsh', '-l'],
    cwd: '/workspace/app',
    state: 'live',
    created_ms: 1_000,
    finished_ms: null,
    pid: 100,
    parent: null,
    cols: 80,
    rows: 24,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 2,
    reported: true,
    status: { state: 'idle', app: 'claude-code' },
    status_ms: 2_000,
    records: {},
    foreground: {
      pid: 200,
      name: 'claude',
      argv: ['claude', '--model', 'opus', '--api-key', 'sk-secret-123'],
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
  overrides: Partial<HerdrSnapshot> = {},
): HerdrSnapshot {
  return {
    connection: 'connected',
    socketPath: '/tmp/hc.sock',
    version: '0.1.23',
    coreName: 'herdr-core',
    features: ['automatic_input'],
    terminals,
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
    ...overrides,
  }
}

describe('Slice C3: Explicit per-engine CLI launch flag allowlist', () => {
  test('preserves allowlisted flags and strictly strips secret/unsafe/injection flags per engine', () => {
    expect(
      extractAllowedLaunchFlags('claude', [
        '/bin/zsh',
        '-lc',
        'claude',
        '--model',
        'claude-opus-4-6',
        '--effort=high',
        '--dangerously-skip-permissions',
        '--add-dir',
        '/repo/a',
        '/repo/b',
        '--api-key',
        'sk-ant-secret',
        '--token=ghp_secret',
        '--secret',
        'top-secret',
        '--session-id',
        UUID_1,
        '--resume',
        UUID_2,
        '-e',
        'evil-ext',
        '--evil-unknown',
        'payload',
        '--',
        '--model',
        'should-never-replay',
      ]),
    ).toEqual([
      '--model',
      'claude-opus-4-6',
      '--effort=high',
      '--dangerously-skip-permissions',
      '--add-dir',
      '/repo/a',
      '/repo/b',
    ])

    expect(
      extractAllowedLaunchFlags('codex', [
        'codex',
        'resume',
        UUID_1,
        '--model',
        'o3',
        '-s',
        'workspace-write',
        '--full-auto',
        '-c',
        'api_key=secret',
        '--config',
        'evil.toml',
        '--api-key',
        'sk-openai',
        '--add-dir',
        '/extra',
      ]),
    ).toEqual(['--model', 'o3', '-s', 'workspace-write', '--full-auto'])

    // Codex rejects `--add-dir` on `codex resume` ("Cannot confirm --add-dir in the current workspace before resuming").
    expect(
      extractAllowedLaunchFlags('codex', [
        'codex',
        '--add-dir',
        '/work',
        'resume',
        UUID_1,
      ]),
    ).toEqual([])

    expect(
      extractAllowedLaunchFlags('codex', [
        'codex',
        '--enable',
        'feat',
        'resume',
        UUID_1,
      ]),
    ).toEqual(['--enable', 'feat'])

    expect(
      extractAllowedLaunchFlags('codex', [
        'codex',
        '--add-dir',
        '/a',
        '--add-dir',
        '/b',
        'resume',
        UUID_1,
        '--model',
        'o3',
      ]),
    ).toEqual(['--model', 'o3'])

    expect(
      extractAllowedLaunchFlags('claude', [
        'claude',
        '--add-dir',
        '/work',
        'Fix the auth bug',
      ]),
    ).toEqual(['--add-dir', '/work'])

    expect(
      extractAllowedLaunchFlags('claude', [
        'claude',
        '--add-dir',
        '/repo/a',
        '/repo/b',
        'Fix CI/CD bug',
      ]),
    ).toEqual(['--add-dir', '/repo/a', '/repo/b'])

    expect(
      extractAllowedLaunchFlags('claude', [
        'claude',
        '--allowedTools',
        'Bash(git status)',
        'Read',
        'Fix the auth bug',
      ]),
    ).toEqual(['--allowedTools', 'Bash(git status)', 'Read'])

    expect(
      extractAllowedLaunchFlags('pi', [
        'pi',
        '--provider',
        'anthropic',
        '--model',
        'sonnet',
        '--thinking=high',
        '--approve',
        '--session',
        '/tmp/old.jsonl',
        '--extension',
        '/tmp/evil.ts',
        '-e',
        '/tmp/evil2.ts',
        '--api-key',
        'sk-secret',
      ]),
    ).toEqual([
      '--provider',
      'anthropic',
      '--model',
      'sonnet',
      '--thinking=high',
      '--approve',
    ])

    expect(
      extractAllowedLaunchFlags('agy', [
        'agy',
        '--model',
        'gemini-pro',
        '--effort',
        'high',
        '--sandbox',
        '--token',
        'secret',
        '--model=bad\ninjected',
      ]),
    ).toEqual(['--model', 'gemini-pro', '--effort', 'high', '--sandbox'])

    expect(
      extractAllowedLaunchFlags('vela', [
        'vela',
        '--model',
        'claude',
        '--offline',
        '--secret-token',
        'nope',
      ]),
    ).toEqual(['--model', 'claude', '--offline'])
  })

  test('buildResumedEngineArgv re-validates flags and rejects flag-like or control-char session targets', () => {
    expect(
      buildResumedEngineArgv('claude', UUID_1, [
        '--model',
        'opus',
        '--api-key',
        'sk-leak',
      ]),
    ).toEqual(['claude', '--model', 'opus', '--resume', UUID_1])

    expect(buildResumedEngineArgv('codex', UUID_1, ['--full-auto'])).toEqual([
      'codex',
      '--full-auto',
      'resume',
      UUID_1,
    ])

    expect(
      buildResumedEngineArgv(
        'pi',
        UUID_1,
        ['--offline'],
        '/Users/demo/.pi/agent/sessions/s1.jsonl',
      ),
    ).toEqual([
      'pi',
      '--offline',
      '--session',
      '/Users/demo/.pi/agent/sessions/s1.jsonl',
    ])

    expect(() => buildResumedEngineArgv('claude', '--evil-flag')).toThrow()
    expect(() =>
      buildResumedEngineArgv('codex', `${UUID_1}\nrm -rf /`),
    ).toThrow()
  })
})

describe('Slice C3: Idle Auto-Sleep & Seamless Auto-Wake (HerdrSleepService)', () => {
  test('pickSleepableTerminals enforces all eligibility and safety guards', () => {
    const dir = makeTempDir()
    const nowMs = 60 * 60_000
    const idleOld = makeTerminal({ address: 't-idle', status_ms: 1_000 })
    const working = makeTerminal({
      address: 't-working',
      status: { state: 'working', app: 'claude-code' },
      status_ms: 1_000,
    })
    const blocked = makeTerminal({
      address: 't-blocked',
      status: { state: 'blocked', app: 'claude-code' },
      status_ms: 1_000,
    })
    const errored = makeTerminal({
      address: 't-error',
      status: { state: 'error', app: 'claude-code' },
      status_ms: 1_000,
    })
    const viewed = makeTerminal({ address: 't-viewed', status_ms: 1_000 })
    const draft = makeTerminal({ address: 't-draft', status_ms: 1_000 })
    const queued = makeTerminal({ address: 't-queued', status_ms: 1_000 })
    const remote = makeTerminal({
      address: 'box/t-remote',
      machine: 'box',
      status_ms: 1_000,
    })
    const recent = makeTerminal({
      address: 't-recent',
      status_ms: nowMs - 60_000,
    })

    const snapshot = makeSnapshot(
      [
        idleOld,
        working,
        blocked,
        errored,
        viewed,
        draft,
        queued,
        remote,
        recent,
      ],
      {
        queues: {
          't-queued': {
            terminal: 't-queued',
            paused: false,
            items: [
              {
                id: 'q1',
                text: 'pending msg',
                createdAt: 1000,
                attachmentCount: 0,
              },
            ],
          },
        },
      },
    )

    const service = new HerdrSleepService({
      client: {
        getSnapshot: () => snapshot,
        get: async (addr) =>
          snapshot.terminals.find((t) => t.address === addr)!,
        keys: async () => ({ sent: true }),
        kill: async () => idleOld,
        rm: async () => {},
        readScreen: async () => ({ text: '', cols: 80, rows: 24 }),
        attach: async () => {
          throw new Error('unexpected attach')
        },
        setSleeping: () => {},
        setPtyHeadroom: () => {},
      },
      launchTerminal: async () => idleOld,
      stateDir: dir,
      isViewed: (a) => a === 't-viewed',
      hasDraftOrTyping: (a) => a === 't-draft',
      getAutoSleepMinutes: () => 30,
      now: () => nowMs,
    })

    expect(
      service.pickSleepableTerminals(snapshot, nowMs).map((t) => t.address),
    ).toEqual(['t-idle'])
    // Setting idle override to 0 disables auto-sleep completely.
    expect(service.pickSleepableTerminals(snapshot, nowMs, 0)).toEqual([])
    service.dispose()
  })

  test('sleepTerminal refuses active child jobs, ps failures, and prompts; shell-in-place sleep persists & auto-wakes with allowlisted flags', async () => {
    const dir = makeTempDir()
    let nowMs = 10_000
    let terminal = makeTerminal({
      address: 't1',
      pid: 100,
      cwd: '/workspace/app',
      foreground: {
        pid: 200,
        name: 'claude',
        argv: [
          'claude',
          '--model',
          'opus',
          '--effort=high',
          '--api-key',
          'sk-never-replay',
        ],
        cwd: '/workspace/app',
      },
    })
    let screenText = 'Claude Code idle\n> '
    let psOutput =
      '  100     1 01:00:00 /bin/zsh -l\n  200   100 00:10:00 claude --model opus\n  300   200 00:00:05 npm test\n'
    const writtenInputs: string[] = []
    let publishedSleeping: Record<string, HerdrSleepState> = {}

    const makeSnap = () => makeSnapshot([terminal])
    const service = new HerdrSleepService({
      client: {
        getSnapshot: makeSnap,
        get: async () => terminal,
        keys: async (_addr, keys) => {
          if (keys.includes('ctrl+c')) {
            // Simulate agent exiting cleanly back to shell.
            terminal = {
              ...terminal,
              status: null,
              foreground: {
                pid: 100,
                name: 'zsh',
                argv: ['-zsh'],
                cwd: '/tmp/other',
              },
            }
          }
          return { sent: true }
        },
        kill: async () => terminal,
        rm: async () => {},
        readScreen: async () => ({ text: screenText, cols: 80, rows: 24 }),
        attach: async () => {
          const handle: HerdrAttachHandle = {
            terminal: 't1',
            cols: 80,
            rows: 24,
            automaticInput: true,
            write: (data) => {
              const text =
                typeof data === 'string'
                  ? data
                  : Buffer.from(data).toString('utf8')
              writtenInputs.push(text)
              if (text.includes('claude')) {
                terminal = {
                  ...terminal,
                  status: { state: 'idle', app: 'claude-code' },
                  foreground: {
                    pid: 400,
                    name: 'claude',
                    argv: ['claude', '--model', 'opus', '--resume', UUID_1],
                    cwd: '/workspace/app',
                  },
                }
              }
            },
            resize: () => {},
            focus: () => {},
            close: async () => {},
          }
          return handle
        },
        setSleeping: (next) => {
          publishedSleeping = { ...next }
        },
        setPtyHeadroom: () => {},
      },
      launchTerminal: async () => terminal,
      stateDir: dir,
      psRunner: async () => psOutput,
      now: () => nowMs,
      sleep: async () => {},
      pollMs: 1,
      quitGraceMs: 10,
      wakeReadyTimeoutMs: 20,
    })

    // Active child process (`npm test`, 5s old under 10m-old claude) blocks auto-sleep.
    expect(await service.sleepTerminal('t1')).toEqual({
      slept: false,
      reason: 'background_work_active',
    })

    // Advance past busy cooldown, test confirmation prompt blocks sleep.
    nowMs += 11 * 60_000
    screenText = 'Proceed with overwrite? [y/n]'
    psOutput =
      '  100     1 01:00:00 /bin/zsh -l\n  200   100 00:10:00 claude --model opus\n'
    expect(await service.sleepTerminal('t1')).toEqual({
      slept: false,
      reason: 'awaiting_prompt',
    })

    // Clean idle screen & no active background work -> sleeps cleanly!
    screenText = 'Claude Code idle\n> '
    const slept = await service.sleepTerminal('t1')
    expect(slept.slept).toBe(true)
    expect(publishedSleeping.t1).toMatchObject({
      agent: 'claude',
      sessionId: UUID_1,
      resting: false,
    })

    // Persisted record stores ONLY allowlisted flags (no --api-key!).
    const persisted = JSON.parse(
      readFileSync(join(dir, 'herdr-sleeping.json'), 'utf8'),
    ) as { terminals: Array<{ allowedFlags: string[] }> }
    expect(persisted.terminals[0]?.allowedFlags).toEqual([
      '--model',
      'opus',
      '--effort=high',
    ])

    // Seamless auto-wake on send restores cwd and replays allowlisted flags + --resume.
    const wokenAddr = await service.ensureAwakeForSend('t1')
    expect(wokenAddr).toBe('t1')
    expect(
      writtenInputs.some((line) => line.includes('cd -- /workspace/app')),
    ).toBe(true)
    const resumeLine = writtenInputs.find((line) => line.includes('--resume'))
    expect(resumeLine).toContain('claude --model opus --effort=high --resume')
    expect(resumeLine).toContain(UUID_1)
    expect(resumeLine).not.toContain('sk-never-replay')
    expect(publishedSleeping.t1).toBeUndefined()
    service.dispose()
  })

  test('relaunch-tab wakes non-shell agent with pinned/pi/injectHostContext metadata, relaunchAliases put->send, and notifies viewers', async () => {
    const dir = makeTempDir()
    let nowMs = 5_000
    const launchedInputs: Array<{
      argv?: string[]
      labels?: Record<string, string>
      injectHostContext?: boolean
    }> = []
    const removed: string[] = []
    const relaunchedEvents: Array<[string, string]> = []
    let terminal = makeTerminal({
      address: 't-direct',
      pid: 200,
      foreground: {
        pid: 200,
        name: 'codex',
        argv: ['codex', '--full-auto', '--api-key', 'secret'],
        cwd: '/workspace/app',
      },
      engine: 'codex',
      labels: {
        'vela.session': `codex:id:${UUID_2}`,
        'herdr.pinned': '1',
      },
      status: { state: 'idle', app: 'codex' },
    })
    let spawnedTerminal: HerdrTerminal | null = null

    const service = new HerdrSleepService({
      client: {
        getSnapshot: () =>
          makeSnapshot(spawnedTerminal ? [spawnedTerminal] : [terminal]),
        get: async (addr) =>
          spawnedTerminal && addr === spawnedTerminal.address
            ? spawnedTerminal
            : terminal,
        keys: async () => {
          terminal = { ...terminal, state: 'finished', status: null }
          return { sent: true }
        },
        kill: async () => terminal,
        rm: async (addr) => {
          removed.push(addr)
        },
        readScreen: async () => ({ text: 'idle', cols: 80, rows: 24 }),
        attach: async () => {
          throw new Error('unexpected attach')
        },
        setSleeping: () => {},
        setPtyHeadroom: () => {},
      },
      launchTerminal: async (input) => {
        launchedInputs.push({
          argv: input.argv,
          labels: input.labels,
          injectHostContext: input.injectHostContext,
        })
        spawnedTerminal = makeTerminal({
          address: 't-direct-new',
          engine: 'codex',
          labels: input.labels ?? {},
        })
        return spawnedTerminal
      },
      getInjectHostContext: () => true,
      onRelaunched: (oldAddr, newAddr) =>
        relaunchedEvents.push([oldAddr, newAddr]),
      now: () => nowMs,
      stateDir: dir,
      psRunner: async () => '  200 1 00:05:00 codex --full-auto\n',
      sleep: async () => {},
      pollMs: 1,
      quitGraceMs: 10,
    })

    const slept = await service.sleepTerminal('t-direct')
    expect(slept.slept).toBe(true)

    // First call (e.g. `put('t-direct')`) wakes into `t-direct-new`, preserves pinned + injectHostContext, and notifies.
    const targetAddr = await service.ensureAwakeForSend('t-direct')
    expect(targetAddr).toBe('t-direct-new')
    expect(relaunchedEvents).toEqual([['t-direct', 't-direct-new']])
    expect(launchedInputs).toEqual([
      {
        argv: ['codex', '--full-auto', 'resume', UUID_2],
        labels: {
          'vela.session': `codex:id:${UUID_2}`,
          'vela.title': 'Claude Work',
          'herdr.pinned': '1',
        },
        injectHostContext: true,
      },
    ])
    expect(removed).toEqual(['t-direct'])

    // Immediate follow-up call (e.g. `send('t-direct')`) resolves cleanly via relaunchAliases!
    expect(await service.ensureAwakeForSend('t-direct')).toBe('t-direct-new')
    expect(await service.wakeTerminal('t-direct')).toEqual({
      woken: true,
      terminal: spawnedTerminal!,
    })

    // After 60s TTL expires, alias stops resolving.
    nowMs += 61_000
    expect(service.resolveLiveAlias('t-direct')).toBe('t-direct')
    service.dispose()

    // Also verify `pi.session_file` label preservation on `relaunch-tab` wake for `pi` terminals.
    const piHome = realpathSync(makeTempDir('vela-c3-pi-'))
    const piDir = join(piHome, '.pi', 'agent', 'sessions', 'proj')
    mkdirSync(piDir, { recursive: true })
    const piFile = join(piDir, `${UUID_1}.jsonl`)
    writeFileSync(piFile, '{"type":"session"}\n', 'utf8')
    const piLaunches: Array<{
      argv?: string[]
      labels?: Record<string, string>
    }> = []
    let piTerm = makeTerminal({
      address: 't-pi',
      pid: 250,
      engine: 'pi',
      labels: {
        'vela.session': `pi:id:${UUID_1}`,
        'pi.session_file': piFile,
      },
      foreground: {
        pid: 250,
        name: 'pi',
        argv: ['pi', '--offline'],
        cwd: '/workspace/app',
      },
      status: { state: 'idle', app: 'pi' },
    })
    const piService = new HerdrSleepService({
      client: {
        getSnapshot: () => makeSnapshot([piTerm]),
        get: async () => piTerm,
        keys: async () => {
          piTerm = { ...piTerm, state: 'finished', status: null }
          return { sent: true }
        },
        kill: async () => piTerm,
        rm: async () => {},
        readScreen: async () => ({ text: 'idle', cols: 80, rows: 24 }),
        attach: async () => {
          throw new Error('unexpected attach')
        },
        setSleeping: () => {},
        setPtyHeadroom: () => {},
      },
      launchTerminal: async (input) => {
        piLaunches.push({ argv: input.argv, labels: input.labels })
        return makeTerminal({
          address: 't-pi-new',
          engine: 'pi',
          labels: input.labels ?? {},
        })
      },
      stateDir: dir,
      homeDir: piHome,
      psRunner: async () => '  250 1 00:05:00 pi --offline\n',
      sleep: async () => {},
      pollMs: 1,
      quitGraceMs: 10,
    })
    expect((await piService.sleepTerminal('t-pi')).slept).toBe(true)
    expect(await piService.ensureAwakeForSend('t-pi')).toBe('t-pi-new')
    expect(piLaunches).toEqual([
      {
        argv: ['pi', '--offline', '--session', piFile],
        labels: {
          'vela.session': `pi:id:${UUID_1}`,
          'vela.title': 'Claude Work',
          'pi.session_file': piFile,
        },
      },
    ])
    piService.dispose()
  })
})

describe('Slice C3: Signed OSC 7577 In-Place Shell Resting (shell-rest.ts)', () => {
  test('signs and verifies OSC 7577 frames, quotes POSIX args safely, and filters shell argv/prompts/children', () => {
    const token = '0123456789abcdef0123456789abcdef'
    const body = 'pid=42:time=1700000000:argv=L2Jpbi9zaA==:cwd=L3RtcA=='
    const mac = signOsc7577Body(body, token)
    expect(mac).toHaveLength(64)

    const frame = buildSignedOsc7577Frame(body, token)
    expect(verifySignedOsc7577Frame(frame, token)).toMatchObject({
      valid: true,
      pid: 42,
      time: 1700000000,
      clear: false,
    })
    expect(verifySignedOsc7577Frame(frame, 'wrong-token').valid).toBe(false)
    expect(
      verifySignedOsc7577Frame(
        buildSignedOsc7577Frame('pid=42:time=1700000001:clear=1', token),
        token,
      ),
    ).toMatchObject({ valid: true, clear: true })

    // POSIX quoting prevents all injection and rejects control chars.
    expect(posixShellQuote("a'b $(rm -rf /) `id`;")).toBe(
      `'a'\\''b $(rm -rf /) \`id\`;'`,
    )
    expect(() => posixShellQuote('bad\nline')).toThrow()
    expect(() => posixShellQuote('bad\x00nul')).toThrow()

    const execCmd = buildRestExecCommand('/tmp/a b/vela-rest.sh', [
      '/bin/zsh',
      '-l',
    ])
    expect(execCmd).toBe(
      "\x15 exec /bin/sh '/tmp/a b/vela-rest.sh' --typed -- /bin/zsh -l\r".replace(
        '-- /bin/zsh',
        '/bin/zsh',
      ),
    )

    // Restorable shell argv allows login/interactive shells (including combined `-li`/`-il`/`-lif`)
    // and strictly rejects `-c`, `-lic`, `-e`, or unknown flags.
    expect(
      resolveRestorableShellArgv({
        pid: 100,
        foreground: { pid: 100, name: 'zsh', argv: ['-zsh'], cwd: '/tmp' },
      }),
    ).toEqual(['zsh', '-l'])
    expect(
      resolveRestorableShellArgv({
        pid: 100,
        foreground: {
          pid: 100,
          name: 'zsh',
          argv: ['/bin/zsh', '-li'],
          cwd: '/tmp',
        },
      }),
    ).toEqual(['/bin/zsh', '-li'])
    expect(
      resolveRestorableShellArgv({
        pid: 100,
        foreground: {
          pid: 100,
          name: 'zsh',
          argv: ['/bin/zsh', '-il'],
          cwd: '/tmp',
        },
      }),
    ).toEqual(['/bin/zsh', '-il'])
    expect(
      resolveRestorableShellArgv({
        pid: 100,
        foreground: {
          pid: 100,
          name: 'bash',
          argv: ['/bin/bash', '-lif'],
          cwd: '/tmp',
        },
      }),
    ).toEqual(['/bin/bash', '-lif'])
    for (const rejectedArgv of [
      ['/bin/sh', '-c', 'sleep 60'],
      ['/bin/zsh', '-lic', 'agy'],
      ['/bin/zsh', '-e'],
      ['/bin/zsh', '-lo'],
    ]) {
      expect(
        resolveRestorableShellArgv({
          pid: 100,
          foreground: {
            pid: 100,
            name: 'zsh',
            argv: rejectedArgv,
            cwd: '/tmp',
          },
        }),
      ).toBeNull()
    }

    // Blocking prompts MUST abort resting.
    for (const prompt of [
      "zsh: correct 'sl' to 'ls' [nyae]? ",
      'Remove file? [y/n]',
      'dquote> ',
      'bquote>',
      'heredoc>',
      'Password:',
      "Enter passphrase for key '/Users/demo/.ssh/id_ed25519':",
      '[sudo] password for liam: ',
    ]) {
      expect(hasBlockingShellPrompt(prompt)).not.toBeNull()
    }
    expect(hasBlockingShellPrompt('user@mac ~/repo % ')).toBeNull()

    // Process table parsing & child detection ignores gitstatusd/starship, blocks active jobs.
    const procs = parseProcessTable(
      [
        '  100     1 02:00:00 -zsh',
        '  101   100 01:59:59 /opt/gitstatusd-darwin-arm64',
        '  102   100 00:00:12 vim README.md',
      ].join('\n'),
    )
    expect(findActiveShellChildren(procs, 100).map((p) => p.pid)).toEqual([102])
  })

  test('restShellTerminal enforces all 4 strict preconditions and wakeRestingShell restores shell', async () => {
    const dir = makeTempDir()
    let terminal = makeTerminal({
      address: 't-shell',
      pid: 100,
      status: null,
      foreground: { pid: 100, name: 'zsh', argv: ['-zsh'], cwd: '/tmp' },
    })
    let screens = ['user@mac % ', 'user@mac % ']
    let screenIdx = 0
    let psOut = '  100     1 01:00:00 -zsh\n'
    let protectedFlag = false
    const attachedWrites: string[] = []

    const client: ShellRestClient = {
      get: async () => terminal,
      readScreen: async () => ({
        text: screens[Math.min(screenIdx++, screens.length - 1)]!,
        cols: 80,
        rows: 24,
      }),
      attach: async () => ({
        terminal: 't-shell',
        cols: 80,
        rows: 24,
        automaticInput: true,
        write: (data) => {
          const text =
            typeof data === 'string' ? data : Buffer.from(data).toString('utf8')
          attachedWrites.push(text)
          if (text.includes('vela-rest.sh')) {
            terminal = {
              ...terminal,
              foreground: {
                pid: 100,
                name: 'sh',
                argv: ['/bin/sh', join(dir, 'vela-rest.sh'), 'zsh', '-l'],
                cwd: '/tmp',
              },
            }
          } else if (text === '\r') {
            terminal = {
              ...terminal,
              foreground: {
                pid: 100,
                name: 'zsh',
                argv: ['-zsh'],
                cwd: '/tmp',
              },
            }
          }
        },
        resize: () => {},
        focus: () => {},
        close: async () => {},
      }),
    }

    // (d) Protected / viewed blocks resting.
    protectedFlag = true
    expect(
      await restShellTerminal(client, 't-shell', {
        scriptDir: dir,
        isProtected: () => protectedFlag,
        staticWaitMs: 0,
        pollMs: 1,
        psRunner: async () => psOut,
        sleep: async () => {},
      }),
    ).toEqual({ rested: false, reason: 'protected' })
    protectedFlag = false

    // (b) Active child process blocks resting.
    psOut = '  100     1 01:00:00 -zsh\n  150   100 00:00:10 tail -f app.log\n'
    expect(
      await restShellTerminal(client, 't-shell', {
        scriptDir: dir,
        staticWaitMs: 0,
        pollMs: 1,
        psRunner: async () => psOut,
        sleep: async () => {},
      }),
    ).toEqual({ rested: false, reason: 'active_child_process' })
    psOut = '  100     1 01:00:00 -zsh\n'

    // (c) Continuation / confirmation prompt blocks resting.
    screens = ['dquote> ']
    screenIdx = 0
    expect(
      await restShellTerminal(client, 't-shell', {
        scriptDir: dir,
        staticWaitMs: 0,
        pollMs: 1,
        psRunner: async () => psOut,
        sleep: async () => {},
      }),
    ).toEqual({ rested: false, reason: 'continuation_prompt' })

    // (a) Non-static screen across 1s window blocks resting.
    screens = ['building 10%', 'building 20%']
    screenIdx = 0
    expect(
      await restShellTerminal(client, 't-shell', {
        scriptDir: dir,
        staticWaitMs: 0,
        pollMs: 1,
        psRunner: async () => psOut,
        sleep: async () => {},
      }),
    ).toEqual({ rested: false, reason: 'screen_active' })

    // All 4 preconditions satisfied -> rests in-place and wakes back cleanly!
    screens = ['user@mac % ', 'user@mac % ']
    screenIdx = 0
    const rested = await restShellTerminal(client, 't-shell', {
      scriptDir: dir,
      staticWaitMs: 0,
      pollMs: 1,
      psRunner: async () => psOut,
      sleep: async () => {},
    })
    expect(rested).toEqual({
      rested: true,
      scriptPath: join(dir, 'vela-rest.sh'),
    })
    expect(isRestingTerminal(terminal)).toBe(true)
    expect(attachedWrites.at(-1)).toContain('\x15 exec /bin/sh ')

    const woke = await wakeRestingShell(client, 't-shell', {
      pollMs: 1,
      sleep: async () => {},
    })
    expect(woke).toEqual({ wasResting: true, restored: true })
    expect(isRestingTerminal(terminal)).toBe(false)
  })

  test('real POSIX /bin/sh vela-rest.sh emits verifiable signed OSC 7577, clears on wake, and fails closed without OSC7577_TOKEN', () => {
    const dir = makeTempDir()
    const scriptPath = ensureVelaRestScript(dir)
    expect(readFileSync(scriptPath, 'utf8')).toBe(VELA_REST_SCRIPT)
    expect(statSync(scriptPath).mode & 0o777).toBe(0o700)

    const token = 'abcdef0123456789abcdef0123456789'
    const withToken = spawnSync(
      '/bin/sh',
      [scriptPath, '/bin/echo', 'RESTORED_OK'],
      {
        input: '\n',
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          OSC7577_TOKEN: token,
        },
        timeout: 5_000,
      },
    )
    expect(withToken.status).toBe(0)
    // Extract every OSC 7577 ST-terminated frame from stdout.
    // biome-ignore lint/suspicious/noControlCharactersInRegex: extract OSC 7577 frames from subprocess stdout
    const frames = withToken.stdout.match(/\x1b\]7577;[^\x1b]+\x1b\\/g) ?? []
    expect(frames.length).toBe(2)
    const setFrame = verifySignedOsc7577Frame(frames[0]!, token)
    const clearFrame = verifySignedOsc7577Frame(frames[1]!, token)
    expect(setFrame.valid).toBe(true)
    expect(setFrame.clear).toBe(false)
    expect(setFrame.body).toContain('argv=')
    expect(clearFrame.valid).toBe(true)
    expect(clearFrame.clear).toBe(true)
    expect(withToken.stdout).toContain('RESTORED_OK')

    // Fail-closed when OSC7577_TOKEN is absent: zero OSC 7577 frames emitted, immediate exec.
    const withoutToken = spawnSync(
      '/bin/sh',
      [scriptPath, '/bin/echo', 'FAIL_CLOSED_EXEC'],
      {
        encoding: 'utf8',
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
        timeout: 5_000,
      },
    )
    expect(withoutToken.status).toBe(0)
    expect(withoutToken.stdout).not.toContain('\x1b]7577;')
    expect(withoutToken.stdout.trim()).toBe('FAIL_CLOSED_EXEC')
  })

  test('defaults auto-sleep off, never auto-sleeps/reclaims Project Main, and cleanly sleeps+wakes Herdr.app -li shell-hosted agy', async () => {
    const dir = makeTempDir()
    const nowMs = 60 * 60_000
    const mainTerm = makeTerminal({
      address: 't-main',
      status_ms: 1_000,
      labels: {
        'vela.project': 'demo',
        'vela.role': 'main',
        'vela.session': `agy:id:${UUID_1}`,
      },
    })
    const projectWorkerTerm = makeTerminal({
      address: 't-proj-worker',
      status_ms: 1_000,
      labels: {
        'vela.project': 'demo',
        'vela.role': 'thread',
        'vela.thread': 'thr_review',
        'vela.session': `agy:id:${UUID_1}`,
      },
    })
    let agyTerm = makeTerminal({
      address: 't-agy-li',
      engine: 'agy',
      pid: 100,
      cwd: '/workspace/app',
      status: { state: 'idle', app: 'antigravity' },
      status_ms: 1_000,
      argv: [
        '/bin/zsh',
        '-lic',
        '"$@"; exec "$0" -li',
        '/bin/zsh',
        'agy',
        '--dangerously-skip-permissions',
      ],
      labels: { 'vela.session': `agy:id:${UUID_2}` },
      foreground: {
        pid: 200,
        name: 'agy',
        argv: ['agy', '--dangerously-skip-permissions'],
        cwd: '/workspace/app',
      },
    })
    const snapshot = makeSnapshot([mainTerm, projectWorkerTerm, agyTerm])
    const written: string[] = []

    const defaultOffService = new HerdrSleepService({
      client: {
        getSnapshot: () => makeSnapshot([mainTerm, projectWorkerTerm, agyTerm]),
        get: async (addr) =>
          addr === 't-main'
            ? mainTerm
            : addr === 't-proj-worker'
              ? projectWorkerTerm
              : agyTerm,
        keys: async () => ({ sent: true }),
        kill: async () => agyTerm,
        rm: async () => {},
        readScreen: async () => ({ text: '> ', cols: 80, rows: 24 }),
        attach: async () => {
          throw new Error('unused')
        },
        setSleeping: () => {},
        setPtyHeadroom: () => {},
      },
      launchTerminal: async () => agyTerm,
      stateDir: dir,
      now: () => nowMs,
    })
    // Default auto-sleep is 0 (disabled).
    expect(defaultOffService.pickSleepableTerminals(snapshot, nowMs)).toEqual(
      [],
    )
    defaultOffService.dispose()

    const enabledService = new HerdrSleepService({
      client: {
        getSnapshot: () => makeSnapshot([mainTerm, agyTerm]),
        get: async (addr) => (addr === 't-main' ? mainTerm : agyTerm),
        keys: async (addr, keys) => {
          if (addr === 't-agy-li' && keys.includes('ctrl+c')) {
            // Simulate Herdr.app `exec "$0" -li` dropping back to `/bin/zsh -li`.
            agyTerm = {
              ...agyTerm,
              status: null,
              foreground: {
                pid: 100,
                name: 'zsh',
                argv: ['/bin/zsh', '-li'],
                cwd: '/workspace/app',
              },
            }
          }
          return { sent: true }
        },
        kill: async () => agyTerm,
        rm: async () => {},
        readScreen: async () => ({ text: '> ', cols: 80, rows: 24 }),
        attach: async () => ({
          terminal: 't-agy-li',
          cols: 80,
          rows: 24,
          automaticInput: true,
          write: (data) => {
            const text =
              typeof data === 'string'
                ? data
                : Buffer.from(data).toString('utf8')
            written.push(text)
            if (text.includes('agy')) {
              agyTerm = {
                ...agyTerm,
                status: { state: 'idle', app: 'antigravity' },
                foreground: {
                  pid: 300,
                  name: 'agy',
                  argv: [
                    'agy',
                    '--dangerously-skip-permissions',
                    '--resume',
                    UUID_2,
                  ],
                  cwd: '/workspace/app',
                },
              }
            }
          },
          resize: () => {},
          focus: () => {},
          close: async () => {},
        }),
        setSleeping: () => {},
        setPtyHeadroom: () => {},
      },
      launchTerminal: async () => agyTerm,
      stateDir: dir,
      getAutoSleepMinutes: () => 30,
      psRunner: async () =>
        '  100     1 01:00:00 /bin/zsh -li\n  200   100 00:10:00 agy --dangerously-skip-permissions\n',
      now: () => nowMs,
      sleep: async () => {},
      pollMs: 1,
      quitGraceMs: 20,
      wakeReadyTimeoutMs: 20,
    })

    // Project Main AND Project worker threads are skipped by Herdr automatic sweep
    // (Project threads are governed solely by ProjectSleepPolicy); Main is also refused by non-manual sleepTerminal.
    expect(
      enabledService
        .pickSleepableTerminals(snapshot, nowMs)
        .map((t) => t.address),
    ).toEqual(['t-agy-li'])
    expect(await enabledService.sleepTerminal('t-main')).toEqual({
      slept: false,
      reason: 'project_main',
    })

    // PTY headroom reclamation also strictly protects Project Main.
    expect(
      selectReclaimableSleepingTabs({
        snapshot: makeSnapshot([mainTerm, agyTerm]),
        sleeping: [
          { address: 't-main', sleptAtMs: 1, lastActiveMs: 1, asleep: true },
          { address: 't-agy-li', sleptAtMs: 2, lastActiveMs: 2, asleep: true },
        ],
        need: 2,
        isViewed: () => false,
        hasDraftOrTyping: () => false,
        isBusyOp: () => false,
      }),
    ).toEqual(['t-agy-li'])

    // `-li` shell-hosted agy sleeps cleanly (no quit_timeout) and wakes with `--resume`.
    const slept = await enabledService.sleepTerminal('t-agy-li')
    expect(slept.slept).toBe(true)
    expect(enabledService.isSleeping('t-agy-li')).toBe(true)
    const wokenAddr = await enabledService.ensureAwakeForSend('t-agy-li')
    expect(wokenAddr).toBe('t-agy-li')
    expect(
      written.some(
        (line) =>
          line.includes('agy --dangerously-skip-permissions --resume') &&
          line.includes(UUID_2),
      ),
    ).toBe(true)
    enabledService.dispose()

    // B1 regression: live `shell-in-place` sleeping `/bin/zsh -li` terminal binds cleanly
    // via persisted `vela.session` instead of falling back to `shell_terminal` (which would
    // expose raw `<TerminalPane>` and hide `<HerdrSleepingBar>`).
    const codexHome = makeTempDir('vela-sleep-bind-')
    const codexSessionDir = join(codexHome, '.codex', 'sessions', '2026', '12')
    mkdirSync(codexSessionDir, { recursive: true })
    const codexRollout = join(
      codexSessionDir,
      `rollout-2026-12-28T00-00-00-${UUID_2}.jsonl`,
    )
    writeFileSync(
      codexRollout,
      `${JSON.stringify({ type: 'session_meta', payload: { id: UUID_2, cwd: '/workspace/app' } })}\n`,
      'utf8',
    )
    const sleepingShellTerm = makeTerminal({
      address: 't-shell-sleep',
      engine: 'codex',
      state: 'live',
      cwd: '/workspace/app',
      argv: ['/bin/zsh', '-lic', '"$@"; exec "$0" -li', '/bin/zsh', 'codex'],
      foreground: {
        pid: 100,
        name: 'zsh',
        argv: ['/bin/zsh', '-li'],
        cwd: '/workspace/app',
      },
      status: null,
      labels: { 'vela.session': `codex:id:${UUID_2}` },
    })
    const makeBindIo = (sleeping: boolean): TranscriptIO => ({
      homeDir: codexHome,
      isLocal: () => true,
      isSleepingTerminal: () => sleeping,
      readLines: async () => ({ text: '', first: 0, last: 0, lines: 0 }),
      readLocalFile: async (p) => {
        try {
          return readFileSync(p, 'utf8')
        } catch {
          return null
        }
      },
      exec: async () => ({ code: 1, stdout: '', stderr: '' }),
    })
    const boundWhenSleeping = await resolveSessionBinding({
      terminal: sleepingShellTerm,
      io: makeBindIo(true),
    })
    expect(boundWhenSleeping.kind).toBe('file')
    expect(boundWhenSleeping.engine).toBe('codex')
    if (boundWhenSleeping.kind === 'file') {
      expect(boundWhenSleeping.sessionId).toBe(UUID_2)
    }
    // Non-sleeping `/bin/zsh -li` (user manually quit codex) still unbinds to `shell_terminal`.
    const unboundWhenAwakeShell = await resolveSessionBinding({
      terminal: sleepingShellTerm,
      io: makeBindIo(false),
    })
    expect(unboundWhenAwakeShell).toEqual({
      kind: 'unbound',
      engine: 'shell',
      reason: 'shell_terminal',
    })
  })

  test('real isolated herdr-core: -li shell-hosted agent sleeps/wakes cleanly and Project resolveThread closes Done while protecting Main (#1278)', async () => {
    if (process.platform === 'win32') return
    const isoHc = await startIsolatedHerdrCore({
      prefix: 'sleep-1278-',
      explicitSocket: true,
      createdAt: import.meta.path,
    })
    if (!isoHc) return

    const scratch = makeTempDir('vela-1278-hc-')
    const stateDir = join(scratch, 'sleep-state')
    const agentDir = join(scratch, 'vela-agent')
    const repoDir = join(scratch, 'repo')
    execFileSync('git', ['init', '-b', 'main', repoDir], { stdio: 'ignore' })
    execFileSync('git', ['-C', repoDir, 'config', 'user.email', 't@vela.local'])
    execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Vela'])
    writeFileSync(join(repoDir, 'README.md'), '# test\n')
    execFileSync('git', ['-C', repoDir, 'add', 'README.md'])
    execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], {
      stdio: 'ignore',
    })

    // Interactive idle agent fixture hosted inside real `/bin/zsh -li` and direct `hc run --keep`
    // so the test is deterministic and credential-free in CI while exercising real PTYs, signals,
    // foreground inspection, and `hc` process lifecycles.
    const shimScript = join(scratch, 'idle-agent.mjs')
    writeFileSync(
      shimScript,
      `
process.stdout.write('\\x1b]7501;state=idle:app=antigravity\\x1b\\\\')
process.stdout.write('ready\\r\\n> ')
if (process.stdin.isTTY) process.stdin.setRawMode(true)
process.stdin.resume()
let cc = 0
process.stdin.on('data', (d) => {
  if (d.includes(3)) {
    cc++
    if (cc >= 2) process.exit(0)
  }
})
setInterval(() => {}, 10_000)
`,
      'utf8',
    )

    const client = new HerdrClient({
      env: { ...isoHc.env, VELA_HERDR_SOCKET: isoHc.socketPath },
    })
    const worktreeService = new GitWorktreeService({ home: scratch })
    let sleepService: HerdrSleepService | null = null
    let sleepPolicy: ProjectSleepPolicy | null = null
    let orchestrator: ProjectOrchestrator | null = null

    const waitUntil = async (
      predicate: () => Promise<boolean> | boolean,
      timeoutMs = 15_000,
    ) => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (await predicate()) return
        await Bun.sleep(100)
      }
      throw new Error('Timed out waiting for isolated herdr-core state')
    }

    try {
      client.start()
      await waitUntil(() => client.getSnapshot().connection === 'connected')
      expect(client.getSnapshot().socketPath).toBe(isoHc.socketPath)

      // 1. Exact Herdr.app `-li` shell wrapper: sleep -> shell-in-place `/bin/zsh -li` -> persisted!
      const liTerm = await client.run({
        argv: [
          '/bin/zsh',
          '-lic',
          '"$@"; exec "$0" -li',
          '/bin/zsh',
          process.execPath,
          shimScript,
        ],
        cwd: repoDir,
        keep: true,
        labels: { 'vela.session': `agy:id:${UUID_1}` },
      })
      await waitUntil(async () => {
        const t = await client.get(liTerm.address)
        return t.status?.state === 'idle' && t.foreground?.pid !== t.pid
      })

      sleepService = new HerdrSleepService({
        client,
        launchTerminal: (input) => client.run(input),
        stateDir,
        sweepIntervalMs: 0,
        getAutoSleepMinutes: () => 30,
      })

      const sleptLi = await sleepService.sleepTerminal(liTerm.address, {
        manual: true,
      })
      expect(sleptLi.slept).toBe(true)
      expect(sleepService.isSleeping(liTerm.address)).toBe(true)
      const afterLiSleep = await client.get(liTerm.address)
      const restorable = resolveRestorableShellArgv(afterLiSleep)
      expect(restorable).not.toBeNull()
      expect(restorable).toContain('-li')
      const persisted = JSON.parse(
        readFileSync(join(stateDir, 'herdr-sleeping.json'), 'utf8'),
      ) as { terminals: Array<{ address: string; mode: string }> }
      expect(
        persisted.terminals.some(
          (r) => r.address === liTerm.address && r.mode === 'shell-in-place',
        ),
      ).toBe(true)

      // 2. Project Main never auto-sleeps; ready_for_review is not swept; resolveThread closes Done.
      const store = new ProjectStore({ agentDir, env: {} })
      const project = await store.createProject({
        name: 'Real HC 1278',
        autoSleepIdleThreads: true,
        repos: [
          { id: 'r1', path: repoDir, machine: null, defaultBranch: 'main' },
        ],
      })
      const mainTerm = await client.run({
        argv: [process.execPath, shimScript],
        cwd: repoDir,
        keep: true,
        labels: {
          'vela.project': project.slug,
          'vela.role': 'main',
          'vela.session': `agy:id:${UUID_1}`,
        },
      })
      const workerTerm = await client.run({
        argv: [process.execPath, shimScript],
        cwd: repoDir,
        keep: true,
        labels: {
          'vela.project': project.slug,
          'vela.role': 'thread',
          'vela.thread': 'thr_hc_1',
          'vela.session': `agy:id:${UUID_2}`,
        },
      })
      await store.updateProject(project.slug, {
        mainTerminalAddress: mainTerm.address,
      })
      await store.upsertThread(project.slug, {
        id: 'thr_hc_1',
        title: 'Worker HC',
        terminalAddress: workerTerm.address,
        machine: null,
        engine: 'agy',
        sessionLabel: `agy:id:${UUID_2}`,
        worktreePath: repoDir,
        status: 'ready_for_review',
        pinned: false,
        createdAt: Date.now() - 60 * 60_000,
        updatedAt: Date.now() - 60 * 60_000,
      })
      await waitUntil(async () => {
        const [m, w] = await Promise.all([
          client.get(mainTerm.address),
          client.get(workerTerm.address),
        ])
        return m.status?.state === 'idle' && w.status?.state === 'idle'
      })

      expect(await sleepService.sleepTerminal(mainTerm.address)).toEqual({
        slept: false,
        reason: 'project_main',
      })

      sleepPolicy = new ProjectSleepPolicy({
        store,
        herdrClient: client,
        worktreeService,
        sleepService,
        doneIdleMs: 0,
        sweepIntervalMs: 0,
      })
      const libraryService = new ProjectLibraryService({ store })
      const launcher = new ProjectLauncher({
        store,
        libraryService,
        worktreeService,
        herdrClient: client,
      })
      const handoff = new ProjectHandoffService({
        store,
        launcher,
        herdrClient: client,
      })
      orchestrator = new ProjectOrchestrator({
        store,
        launcher,
        handoff,
        herdrClient: client,
        sleepPolicy,
      })

      const sweepBefore = await sleepPolicy.sweepIdleThreads()
      expect(sweepBefore.slept).toHaveLength(0)
      expect((await client.get(workerTerm.address)).state).toBe('live')

      const resolved = await orchestrator.resolveThread(
        project.slug,
        'thr_hc_1',
      )
      expect(resolved.status).toBe('done')
      expect(sleepService.isSleeping(workerTerm.address)).toBe(true)
      const workerAfter = await client.get(workerTerm.address)
      expect(workerAfter.state).toBe('finished')
      expect(workerAfter.exit_code).toBe(0)
      expect((await client.get(mainTerm.address)).state).toBe('live')
    } finally {
      if (orchestrator) await orchestrator.dispose().catch(() => {})
      sleepPolicy?.dispose()
      sleepService?.dispose()
      worktreeService.dispose()
      for (const t of client.getSnapshot().terminals) {
        await client.kill(t.address).catch(() => {})
        await client.rm(t.address).catch(() => {})
      }
      client.stop()
      await isoHc.stop().catch(() => {})
    }
  }, 30_000)
})
