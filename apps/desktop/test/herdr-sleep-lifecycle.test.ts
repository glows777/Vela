import { afterEach, describe, expect, test } from 'bun:test'
import { executeDisconnectedRelaunch } from '../src/main/herdr/disconnected-reconnect.ts'
import {
  type ResumeTerminalClient,
  resumeHerdrTerminal,
} from '../src/main/herdr/resume-terminal.ts'
import {
  findActiveAgentBackgroundWork,
  findActiveShellChildren,
  parseProcessTable,
} from '../src/main/herdr/shell-rest.ts'
import { HerdrSleepService } from '../src/main/herdr/sleep-service.ts'
import {
  buildRelaunchLabels,
  buildSleepDraftRecord,
  type HerdrSleepClient,
} from '../src/main/herdr/terminal-lifecycle/sleep-records.ts'
import { overlayRemoteProjectSnapshot } from '../src/main/remote-hosts/snapshot-overlay.ts'
import type {
  HerdrRunInput,
  HerdrSleepState,
  HerdrSnapshot,
  HerdrTerminal,
} from '../src/shared/herdr.ts'
import {
  classifyTerminalKind,
  engineTagOf,
} from '../src/shared/herdr-projectors/terminal-classify.ts'
import {
  createTempDirTracker,
  makeSnapshot,
  makeTerminal,
} from './support/fixtures.ts'

const UUID_1 = '11111111-2222-4333-8444-555555555501'
const UUID_2 = '11111111-2222-4333-8444-555555555502'

const dirs = createTempDirTracker()
afterEach(() => dirs.cleanup())
const makeTempDir = (prefix: string) => dirs.makeTempDir(prefix)

describe('Sleep head-of-line backoff and git fsmonitor--daemon exclusion (P1-1)', () => {
  test('applies 10m backoff to all non-success sleep outcomes so 4 un-sleepable oldest panes cannot starve pane 5', async () => {
    let nowMs = 10 * 3_600_000
    const idleStart = nowMs - 2 * 3_600_000
    const terms: HerdrTerminal[] = [
      // 4 oldest panes each fail sleep for different non-background_work_active reasons:
      makeTerminal({
        address: 't1-nosess',
        engine: 'claude',
        argv: ['claude'],
        labels: {},
        created_ms: idleStart,
        status_ms: idleStart,
        status: { state: 'idle', app: 'claude-code' },
        pid: 101,
        foreground: { pid: 101, name: 'claude', argv: ['claude'], cwd: '/w' },
      }),
      makeTerminal({
        address: 't2-prompt',
        engine: 'claude',
        argv: ['claude'],
        labels: { 'vela.session': `claude:id:${UUID_1}` },
        created_ms: idleStart + 1_000,
        status_ms: idleStart + 1_000,
        status: { state: 'idle', app: 'claude-code' },
        pid: 102,
        foreground: { pid: 102, name: 'claude', argv: ['claude'], cwd: '/w' },
      }),
      makeTerminal({
        address: 't3-psfail',
        engine: 'claude',
        argv: ['claude'],
        labels: { 'vela.session': `claude:id:${UUID_1}` },
        created_ms: idleStart + 2_000,
        status_ms: idleStart + 2_000,
        status: { state: 'idle', app: 'claude-code' },
        pid: 103,
        foreground: { pid: 103, name: 'claude', argv: ['claude'], cwd: '/w' },
      }),
      makeTerminal({
        address: 't4-quittimeout',
        engine: 'claude',
        argv: ['claude'],
        labels: { 'vela.session': `claude:id:${UUID_1}` },
        created_ms: idleStart + 3_000,
        status_ms: idleStart + 3_000,
        status: { state: 'idle', app: 'claude-code' },
        pid: 104,
        foreground: { pid: 104, name: 'claude', argv: ['claude'], cwd: '/w' },
      }),
      // 5th pane is completely sleepable.
      makeTerminal({
        address: 't5-sleepable',
        engine: 'claude',
        argv: ['claude'],
        labels: { 'vela.session': `claude:id:${UUID_2}` },
        created_ms: idleStart + 4_000,
        status_ms: idleStart + 4_000,
        status: { state: 'idle', app: 'claude-code' },
        pid: 105,
        foreground: { pid: 105, name: 'claude', argv: ['claude'], cwd: '/w' },
      }),
    ]
    const killed = new Set<string>()
    let sleeping: Record<string, HerdrSleepState> = {}
    const snapOf = (): HerdrSnapshot =>
      makeSnapshot({
        terminals: terms.map((t) =>
          killed.has(t.address)
            ? { ...t, state: 'finished', foreground: null }
            : t,
        ),
        sleeping,
      })

    let psCall = 0
    const client: HerdrSleepClient = {
      getSnapshot: snapOf,
      get: async (addr) => snapOf().terminals.find((t) => t.address === addr)!,
      kill: async (addr) => {
        if (addr !== 't4-quittimeout') killed.add(addr)
        return snapOf().terminals.find((t) => t.address === addr)!
      },
      rm: async () => {},
      keys: async () => ({ turn: 1, status: 'idle' }),
      readScreen: async (addr) => ({
        text: addr === 't2-prompt' ? 'Do you want to proceed? [y/N]' : '❯ ',
        complete: true,
        how: 'screen',
        why: null,
      }),
      attach: async () => {
        throw new Error('unused')
      },
      setSleeping: (next) => {
        sleeping = { ...next }
      },
      setPtyHeadroom: () => {},
    }

    const svc = new HerdrSleepService({
      client,
      launchTerminal: async () => terms[0]!,
      getAutoSleepMinutes: () => 30,
      sweepIntervalMs: 0,
      quitGraceMs: 20,
      pollMs: 10,
      platform: 'darwin',
      now: () => nowMs,
      sleep: async () => {},
      psRunner: async () => {
        psCall++
        if (psCall === 1) throw new Error('ps failed for t3')
        return '104 1 01:00:00 claude\n105 1 01:00:00 claude\n'
      },
    })

    try {
      // Sweep 1 attempts the 4 oldest panes; all 4 fail for different reasons.
      const s1 = await svc.sweep()
      expect(s1.slept).toBe(0)

      // Sweep 2 (60s later): all 4 failed panes are in 10m backoff, so t5-sleepable MUST be picked and slept!
      nowMs += 60_000
      const picked = svc.pickSleepableTerminals(snapOf(), nowMs)
      expect(picked.map((t) => t.address)).toEqual(['t5-sleepable'])

      const s2 = await svc.sweep()
      expect(s2.slept).toBe(1)
      expect(svc.isSleeping('t5-sleepable')).toBe(true)
    } finally {
      svc.dispose()
    }
  })

  test('excludes git fsmonitor--daemon from agent background work and shell children while keeping real work', () => {
    const table = parseProcessTable(
      [
        '100 1 01:00:00 /bin/zsh -l',
        '200 100 00:50:00 claude --model opus',
        '201 200 00:05:00 git fsmonitor--daemon run --detach --ipc-threads=8',
        '202 200 00:04:00 /opt/homebrew/libexec/git-core/git-fsmonitor--daemon run',
        '203 200 00:03:00 /usr/bin/git -C /repo/vela fsmonitor--daemon run',
        '204 100 00:02:00 git fsmonitor--daemon run',
      ].join('\n'),
    )
    expect(findActiveAgentBackgroundWork(table, [200], 30)).toEqual([])
    expect(findActiveShellChildren(table, 100).map((p) => p.pid)).toEqual([200])

    // Real background shell command mentioning fsmonitor--daemon is NOT excluded.
    const withRealWork = parseProcessTable(
      [
        '200 1 00:50:00 codex',
        '205 200 00:02:00 sh -c "git fsmonitor--daemon && sleep 300"',
        '206 200 00:01:00 bun test',
      ].join('\n'),
    )
    expect(
      findActiveAgentBackgroundWork(withRealWork, [200], 30).map((p) => p.pid),
    ).toEqual([205, 206])
  })
})

describe('Permission mode preservation across sleep/wake, resume, and disconnected reconnect (P1-3)', () => {
  test('persists vela.permission_mode=ask across StoredSleepRecord, buildRelaunchLabels, and relaunch-tab wake', async () => {
    const stateDir = makeTempDir('vela-sleep-perm-')
    const piTerm = makeTerminal({
      address: 't-pi-ask',
      engine: 'pi',
      argv: ['pi', '--session-id', UUID_1],
      labels: {
        'vela.session': `pi:id:${UUID_1}`,
        'vela.permission_mode': 'ask',
      },
      pid: 300,
      foreground: { pid: 300, name: 'pi', argv: ['pi'], cwd: '/repo' },
      status: { state: 'idle', app: 'pi' },
    })
    const snap = makeSnapshot({ terminals: [piTerm] })
    const draft = buildSleepDraftRecord({
      address: 't-pi-ask',
      terminal: piTerm,
      snapshot: snap,
      ref: { engine: 'pi', sessionId: UUID_1 },
      shellHosted: false,
      nowMs: 5_000,
    })
    expect(buildRelaunchLabels(draft)['vela.permission_mode']).toBe('ask')

    let killed = false
    const launched: HerdrRunInput[] = []
    const finishState = () =>
      killed
        ? { ...piTerm, state: 'finished' as const, foreground: null }
        : piTerm
    const client: HerdrSleepClient = {
      getSnapshot: () => makeSnapshot({ terminals: [finishState()] }),
      get: async () => finishState(),
      kill: async () => {
        killed = true
        return finishState()
      },
      rm: async () => {},
      keys: async () => ({ turn: 1, status: 'idle' }),
      readScreen: async () => ({
        text: '❯ ',
        complete: true,
        how: 'screen',
        why: null,
      }),
      attach: async () => {
        throw new Error('unused')
      },
      setSleeping: () => {},
      setPtyHeadroom: () => {},
    }

    const svc1 = new HerdrSleepService({
      client,
      launchTerminal: async (input) => {
        launched.push(input)
        return makeTerminal({
          address: 't-pi-woken',
          labels: input.labels ?? {},
        })
      },
      stateDir,
      sweepIntervalMs: 0,
      quitGraceMs: 20,
      pollMs: 10,
      platform: 'darwin',
      sleep: async () => {},
      psRunner: async () => '300 1 01:00:00 pi\n',
    })
    const sleepRes = await svc1.sleepTerminal('t-pi-ask', { manual: true })
    expect(sleepRes.slept).toBe(true)
    svc1.dispose()

    // Reload persisted sleep record from disk and wake -> MUST keep vela.permission_mode=ask!
    const svc2 = new HerdrSleepService({
      client,
      launchTerminal: async (input) => {
        launched.push(input)
        return makeTerminal({
          address: 't-pi-woken',
          labels: input.labels ?? {},
        })
      },
      stateDir,
      sweepIntervalMs: 0,
      sleep: async () => {},
    })
    try {
      const wakeRes = await svc2.wakeTerminal('t-pi-ask')
      expect(wakeRes.woken).toBe(true)
      expect(launched).toHaveLength(1)
      expect(launched[0]!.labels?.['vela.permission_mode']).toBe('ask')
    } finally {
      svc2.dispose()
    }
  })

  test('resumeHerdrTerminal and executeDisconnectedRelaunch never upgrade explicit Ask sessions to Bypass when bypassPermissionsByDefault is true', async () => {
    const claudeAskLabeled = makeTerminal({
      address: 't-cl-ask-label',
      engine: 'claude',
      state: 'finished',
      argv: ['claude'],
      labels: {
        'vela.session': `claude:id:${UUID_1}`,
        'vela.permission_mode': 'ask',
      },
    })
    const codexAskArgv = makeTerminal({
      address: 't-cx-ask-argv',
      engine: 'codex',
      state: 'finished',
      argv: ['codex', '--model', 'gpt-5.4'],
      labels: { 'vela.session': `codex:id:${UUID_2}` },
    })
    const piAskLabeled = makeTerminal({
      address: 't-pi-ask-fin',
      engine: 'pi',
      state: 'finished',
      argv: ['pi'],
      labels: {
        'vela.session': `pi:id:${UUID_1}`,
        'vela.permission_mode': 'ask',
      },
    })

    const runCalls: HerdrRunInput[] = []
    const snap = makeSnapshot({
      terminals: [claudeAskLabeled, codexAskArgv, piAskLabeled],
    })
    const client: ResumeTerminalClient = {
      getSnapshot: () => snap,
      get: async (addr) => snap.terminals.find((t) => t.address === addr)!,
      label: async (addr, labels) => makeTerminal({ address: addr, labels }),
      run: async (input) => {
        runCalls.push(input)
        return makeTerminal({
          address: `resumed-${runCalls.length}`,
          argv: input.argv ?? [],
          labels: input.labels ?? {},
        })
      },
    }
    const home = makeTempDir('vela-resume-perm-')
    const bypassDefault = () => ({
      bypassPermissionsByDefault: true,
      injectHostContext: false,
    })

    await resumeHerdrTerminal(client, 't-cl-ask-label', {
      getSettings: bypassDefault,
      launchOptions: { home, env: {} },
    })
    expect(runCalls[0]!.argv).not.toContain('--dangerously-skip-permissions')
    expect(runCalls[0]!.labels?.['vela.permission_mode']).toBe('ask')

    await resumeHerdrTerminal(client, 't-cx-ask-argv', {
      getSettings: bypassDefault,
      launchOptions: { home, env: {} },
    })
    expect(runCalls[1]!.argv).not.toContain(
      '--dangerously-bypass-approvals-and-sandbox',
    )

    await resumeHerdrTerminal(client, 't-pi-ask-fin', {
      getSettings: bypassDefault,
      launchOptions: {
        home,
        env: {},
        piTelemetryExtensionPath: '/tmp/ext.mjs',
      },
    })
    expect(runCalls[2]!.labels?.['vela.permission_mode']).toBe('ask')

    // Disconnected relaunch also preserves Ask when global bypassPermissionsByDefault is true.
    const relaunched: HerdrRunInput[] = []
    await executeDisconnectedRelaunch({
      address: 't-cl-ask-label',
      terminal: { ...claudeAskLabeled, state: 'live' },
      snapshot: snap,
      engine: 'claude',
      sessionId: UUID_1,
      resumeArgv: ['claude', '--resume', UUID_1],
      settings: { bypassPermissionsByDefault: true, injectHostContext: false },
      launchTerminal: async (input) => {
        relaunched.push(input)
        return makeTerminal({ address: 't-reconnected' })
      },
    })
    expect(relaunched[0]!.bypassPermissions).toBe(false)
    expect(relaunched[0]!.labels?.['vela.permission_mode']).toBe('ask')
  })
})

describe('Cross-machine sleeping propagation and terminal classification (P2-6)', () => {
  test('tags vela.sleeping=1 on sleep, clears on wake, classifies bare-shell sleeping/session terminals as agent, and overlays standalone sleeping state by identity', async () => {
    const labelUpdates: Array<{
      addr: string
      labels: Record<string, string>
    }> = []
    let fg: HerdrTerminal['foreground'] = {
      pid: 202,
      name: 'claude',
      argv: ['claude'],
      cwd: '/repo',
    }
    const baseTerm = makeTerminal({
      address: 't-sleep-mark',
      engine: 'claude',
      argv: ['/bin/zsh', '-l'],
      labels: { 'vela.session': `claude:id:${UUID_1}` },
      pid: 200,
      status: { state: 'idle', app: 'claude-code' },
    })
    const currentTerm = (): HerdrTerminal => ({
      ...baseTerm,
      engine: fg?.name === 'zsh' ? 'shell' : 'claude',
      foreground: fg,
    })

    const svc = new HerdrSleepService({
      client: {
        getSnapshot: () => makeSnapshot({ terminals: [currentTerm()] }),
        get: async () => currentTerm(),
        kill: async () => currentTerm(),
        rm: async () => {},
        keys: async () => {
          fg = { pid: 200, name: 'zsh', argv: ['-zsh'], cwd: '/repo' }
          return { turn: 1, status: 'idle' }
        },
        readScreen: async () => ({
          text: '❯ ',
          complete: true,
          how: 'screen',
          why: null,
        }),
        label: async (addr, labels) => {
          labelUpdates.push({ addr, labels })
          return currentTerm()
        },
        attach: async () => ({
          terminal: currentTerm(),
          automaticInput: true,
          resizeNotifications: false,
          write: () => {
            fg = {
              pid: 203,
              name: 'claude',
              argv: ['claude', '--resume', UUID_1],
              cwd: '/repo',
            }
          },
          resize: () => {},
          focus: () => {},
          ack: () => {},
          close: async () => {},
        }),
        setSleeping: () => {},
        setPtyHeadroom: () => {},
      },
      launchTerminal: async () => currentTerm(),
      sweepIntervalMs: 0,
      quitGraceMs: 20,
      pollMs: 10,
      platform: 'darwin',
      sleep: async () => {},
      psRunner: async () => '200 1 01:00:00 zsh\n202 200 00:50:00 claude\n',
    })

    try {
      const slept = await svc.sleepTerminal('t-sleep-mark', { manual: true })
      expect(slept.slept).toBe(true)
      expect(
        labelUpdates.some(
          (u) => u.addr === 't-sleep-mark' && u.labels['vela.sleeping'] === '1',
        ),
      ).toBe(true)

      const woken = await svc.wakeTerminal('t-sleep-mark')
      expect(woken.woken).toBe(true)
      expect(
        labelUpdates.some(
          (u) => u.addr === 't-sleep-mark' && u.labels['vela.sleeping'] === '',
        ),
      ).toBe(true)
    } finally {
      svc.dispose()
    }

    // Remote SSH shell-in-place sleeping terminal with vela.sleeping / vela.session classifies as 'agent' (not 'shell').
    const remoteSleepingShell = makeTerminal({
      address: 'macb/t1',
      machine: 'macb',
      engine: 'shell',
      argv: ['/bin/zsh', '-l'],
      status: null,
      foreground: { pid: 900, name: 'zsh', argv: ['-zsh'], cwd: '/repo' },
      labels: {
        'vela.session': `claude:id:${UUID_1}`,
        'vela.sleeping': '1',
      },
      identity: 'ident-remote-sleep-1',
    })
    expect(classifyTerminalKind(remoteSleepingShell)).toBe('agent')
    expect(engineTagOf(remoteSleepingShell)).toBe('claude')

    // Standalone remote sleeping state passes through to matching SSH-federated terminal by identity without adding bridge:t-plain.
    const localSnap = makeSnapshot({ terminals: [remoteSleepingShell] })
    const remoteHostTerm = makeTerminal({
      address: 't1',
      machine: null,
      engine: 'shell',
      identity: 'ident-remote-sleep-1',
      labels: { 'vela.session': `claude:id:${UUID_1}` },
    })
    const remoteSnap = makeSnapshot({
      terminals: [remoteHostTerm],
      sleeping: {
        t1: {
          agent: 'claude',
          sessionId: UUID_1,
          sleptAtMs: 123_456,
          resting: true,
        },
      },
    })
    const merged = overlayRemoteProjectSnapshot(localSnap, [
      { hostId: 'macb', snapshot: remoteSnap },
    ])
    expect(merged.sleeping?.['macb/t1']).toEqual({
      agent: 'claude',
      sessionId: UUID_1,
      sleptAtMs: 123_456,
      resting: true,
    })
    expect(merged.sleeping?.['bridge:macb:t1']).toBeUndefined()
  })
})
