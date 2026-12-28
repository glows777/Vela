import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveSessionIdentityWithBinding } from '../src/main/herdr/binding.ts'
import { HerdrDisconnectedService } from '../src/main/herdr/disconnected-service.ts'
import { dispatchHerdrRequest } from '../src/main/herdr/ipc-dispatch.ts'
import type { TranscriptIO } from '../src/main/herdr/parsers/types.ts'
import { HerdrSleepService } from '../src/main/herdr/sleep-service.ts'
import { HerdrSnoozeService } from '../src/main/herdr/snooze-service.ts'
import type {
  HerdrDisconnectedInfo,
  HerdrSnapshot,
  HerdrTerminal,
} from '../src/shared/herdr.ts'
import { waitFor } from './herdr-fake-core.ts'

const CODEX_UUID = '019d9444-1111-7222-8333-444455556666'
const CLAUDE_UUID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'

function makeTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  return {
    address,
    machine: null,
    engine: 'shell',
    name: null,
    title: address,
    labels: { 'herdr.space': 'sp-main', 'vela.gui': '1' },
    argv: ['/bin/zsh', '-l'],
    cwd: '/repo/vela',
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
    turn: 3,
    reported: true,
    status: { state: 'done', app: 'codex' },
    status_ms: 1_700_000_020_000,
    records: {},
    foreground: {
      pid: 500,
      name: 'zsh',
      argv: ['-zsh'],
      cwd: '/repo/vela',
    },
    first_message: null,
    template: null,
    identity: `id-${address}`,
    ...overrides,
  }
}

function makeSnapshot(
  terminals: HerdrTerminal[],
  extra: Partial<HerdrSnapshot> = {},
): HerdrSnapshot {
  return {
    connection: 'connected',
    socketPath: '/tmp/herdr-a4.sock',
    version: '0.1.24',
    coreName: 'test',
    features: ['automatic_input'],
    terminals,
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
    ...extra,
  }
}

describe('HerdrDisconnectedService lifecycle, retries, relaunch suppression & integration', () => {
  test('detects agent -> bare shell disconnect, skips plain shells, and clears on sleep/restart', async () => {
    const runningCodex = makeTerminal('t-1', {
      engine: 'codex',
      status: { state: 'working', app: 'codex' },
      foreground: {
        pid: 601,
        name: 'codex',
        argv: ['codex', '--sandbox', 'workspace-write'],
        cwd: '/repo/vela',
      },
    })
    const droppedCodex = makeTerminal('t-1', {
      engine: 'shell',
      status: { state: 'done', app: 'codex' },
      foreground: { pid: 500, name: 'zsh', argv: ['-zsh'], cwd: '/repo/vela' },
    })
    const plainShell = makeTerminal('t-shell', {
      engine: 'shell',
      labels: { 'herdr.space': 'sp-main' },
      reported: false,
      status: null,
      pid: 700,
      foreground: { pid: 700, name: 'zsh', argv: ['-zsh'], cwd: '/repo/vela' },
    })

    let currentSnap = makeSnapshot([runningCodex, plainShell])
    let published: Record<string, HerdrDisconnectedInfo> = {}
    let readScreenCalls = 0
    let sleepingBusy = false

    const service = new HerdrDisconnectedService({
      client: {
        getSnapshot: () => currentSnap,
        get: async (addr) =>
          currentSnap.terminals.find((t) => t.address === addr)!,
        readScreen: async () => {
          readScreenCalls++
          return {
            text: [
              '■ Disconnected from this task',
              `To reconnect, run: codex resume ${CODEX_UUID}`,
              'dev@mac vela % ',
            ].join('\n'),
            complete: true,
            how: 'screen',
            why: null,
          }
        },
        attach: async () => {
          throw new Error('unused')
        },
        setDisconnected: (next) => {
          published = { ...next }
        },
      },
      launchTerminal: async () => runningCodex,
      isSleepingOrBusy: () => sleepingBusy,
      now: () => 1_700_000_999_000,
    })

    service.observeSnapshot(currentSnap)
    expect(readScreenCalls).toBe(0)
    expect(published).toEqual({})

    currentSnap = makeSnapshot([droppedCodex, plainShell])
    service.observeSnapshot(currentSnap)
    await service.flushProbe('t-1')
    expect(readScreenCalls).toBe(1)
    expect(published['t-1']).toEqual({
      agent: 'codex',
      sessionId: CODEX_UUID,
      command: `codex resume ${CODEX_UUID}`,
      reason: 'Disconnected from this task',
      detectedAtMs: 1_700_000_999_000,
    })
    expect(published['t-shell']).toBeUndefined()

    sleepingBusy = true
    service.observeSnapshot(currentSnap)
    expect(published).toEqual({})
    sleepingBusy = false

    currentSnap = makeSnapshot([runningCodex])
    service.observeSnapshot(currentSnap)
    expect(service.isDisconnected('t-1')).toBe(false)
    service.dispose()
  })

  test('recovers cleanly from transient readScreen errors and delayed zsh precmd prompt rendering (PR #1293 blocker #2)', async () => {
    const dropped = makeTerminal('t-retry', {
      engine: 'shell',
      labels: { 'herdr.space': 'sp-main', 'vela.gui': '1' },
      foreground: { pid: 500, name: 'zsh', argv: ['-zsh'], cwd: '/repo/vela' },
    })
    const snap = makeSnapshot([dropped])

    // Case A: transient readScreen failure on attempt 0 -> succeeds on retry 1 without needing a new snapshot!
    let attemptsA = 0
    let publishedA: Record<string, HerdrDisconnectedInfo> = {}
    const serviceA = new HerdrDisconnectedService({
      client: {
        getSnapshot: () => snap,
        get: async () => dropped,
        readScreen: async () => {
          attemptsA++
          if (attemptsA === 1) throw new Error('transient EAGAIN')
          return {
            text: `Disconnected from this task. To reconnect, run: codex resume ${CODEX_UUID}\ndev@mac % `,
            complete: true,
            how: 'screen',
            why: null,
          }
        },
        attach: async () => {
          throw new Error('unused')
        },
        setDisconnected: (next) => {
          publishedA = { ...next }
        },
      },
      launchTerminal: async () => dropped,
      probeRetryDelaysMs: [10, 20],
    })
    try {
      serviceA.observeSnapshot(snap)
      await waitFor(() => Boolean(publishedA['t-retry']), 1_000)
      expect(attemptsA).toBe(2)
      expect(publishedA['t-retry']?.sessionId).toBe(CODEX_UUID)
    } finally {
      serviceA.dispose()
    }

    // Case B: delayed zsh/starship precmd prompt paint -> attempt 0 sees banner without prompt, retry 1 sees prompt!
    let attemptsB = 0
    let publishedB: Record<string, HerdrDisconnectedInfo> = {}
    const serviceB = new HerdrDisconnectedService({
      client: {
        getSnapshot: () => snap,
        get: async () => dropped,
        readScreen: async () => {
          attemptsB++
          if (attemptsB === 1) {
            return {
              text: `Session disconnected. Resume this session with: claude --resume ${CLAUDE_UUID}\n`,
              complete: true,
              how: 'screen',
              why: null,
            }
          }
          return {
            text: `Session disconnected. Resume this session with: claude --resume ${CLAUDE_UUID}\n❯ `,
            complete: true,
            how: 'screen',
            why: null,
          }
        },
        attach: async () => {
          throw new Error('unused')
        },
        setDisconnected: (next) => {
          publishedB = { ...next }
        },
      },
      launchTerminal: async () => dropped,
      probeRetryDelaysMs: [10, 20],
    })
    try {
      serviceB.observeSnapshot(snap)
      await waitFor(() => Boolean(publishedB['t-retry']), 1_000)
      expect(attemptsB).toBe(2)
      expect(publishedB['t-retry']).toMatchObject({
        agent: 'claude',
        sessionId: CLAUDE_UUID,
        reason: 'Session disconnected.',
      })
    } finally {
      serviceB.dispose()
    }

    // Case C: persistent readScreen error surfaces error callback after bounded retries instead of swallowing silently
    const errors: Array<{ addr: string; err: unknown }> = []
    let attemptsC = 0
    const serviceC = new HerdrDisconnectedService({
      client: {
        getSnapshot: () => snap,
        get: async () => dropped,
        readScreen: async () => {
          attemptsC++
          throw new Error('socket closed')
        },
        attach: async () => {
          throw new Error('unused')
        },
        setDisconnected: () => {},
      },
      launchTerminal: async () => dropped,
      probeRetryDelaysMs: [5, 10],
      onProbeError: (addr, err) => errors.push({ addr, err }),
    })
    try {
      serviceC.observeSnapshot(snap)
      await waitFor(() => errors.length === 1, 1_000)
      expect(attemptsC).toBe(3)
      expect(errors[0]?.addr).toBe('t-retry')
    } finally {
      serviceC.dispose()
    }
  })

  test('reconnectDisconnected resumes POSIX in-place, suppresses re-detection on PowerShell relaunch until new agent crashes (PR #1293 blocker #3), and handles IPC', async () => {
    const writes: string[] = []
    let fgSwitched = false
    const dropped = makeTerminal('t-posix', {
      argv: ['/bin/zsh', '-l'],
      pid: 500,
      foreground: { pid: 500, name: 'zsh', argv: ['-zsh'], cwd: '/repo/vela' },
    })
    const restarted = makeTerminal('t-posix', {
      engine: 'codex',
      argv: ['/bin/zsh', '-l'],
      pid: 500,
      foreground: {
        pid: 612,
        name: 'codex',
        argv: ['codex', 'resume', CODEX_UUID],
        cwd: '/repo/vela',
      },
    })
    const winDropped = makeTerminal('t-win', {
      argv: ['pwsh.exe'],
      pid: 800,
      labels: { 'herdr.space': 'sp-main', 'vela.title': 'Win Agent' },
      foreground: {
        pid: 800,
        name: 'pwsh.exe',
        argv: ['pwsh.exe'],
        cwd: 'C:\\repo',
      },
    })
    const winRunningNewAgent = makeTerminal('t-win', {
      engine: 'codex',
      argv: ['pwsh.exe'],
      pid: 800,
      labels: { 'herdr.space': 'sp-main', 'vela.title': 'Win Agent' },
      foreground: {
        pid: 899,
        name: 'codex',
        argv: ['codex'],
        cwd: 'C:\\repo',
      },
    })
    const noSidDropped = makeTerminal('t-nosid', {
      argv: ['/bin/zsh', '-l'],
      pid: 900,
      labels: { 'herdr.space': 'sp-main', 'vela.gui': '1' },
      foreground: { pid: 900, name: 'zsh', argv: ['-zsh'], cwd: '/repo/vela' },
    })

    const launchedInputs: unknown[] = []
    let winScreen = `Resume this session with: claude --resume ${CLAUDE_UUID}\nPS C:\\repo>`
    let currentSnap = makeSnapshot([dropped, winDropped, noSidDropped])
    let published: Record<string, HerdrDisconnectedInfo> = {}

    const service = new HerdrDisconnectedService({
      client: {
        getSnapshot: () => currentSnap,
        get: async (addr) => {
          if (addr === 't-posix') return fgSwitched ? restarted : dropped
          return currentSnap.terminals.find((t) => t.address === addr)!
        },
        readScreen: async (addr) => {
          if (addr === 't-posix') {
            return {
              text: `■ Disconnected from this task\nTo reconnect, run: codex resume ${CODEX_UUID}\ndev@mac % `,
              complete: true,
              how: 'screen',
              why: null,
            }
          }
          if (addr === 't-win') {
            return { text: winScreen, complete: true, how: 'screen', why: null }
          }
          return {
            text: 'Killed: 9\ndev@mac % ',
            complete: true,
            how: 'screen',
            why: null,
          }
        },
        attach: async () => ({
          terminal: dropped,
          automaticInput: true,
          resizeNotifications: false,
          write: (data: string) => {
            writes.push(data)
            fgSwitched = true
          },
          resize: () => {},
          focus: () => {},
          ack: () => {},
          close: async () => {},
        }),
        setDisconnected: (next) => {
          published = { ...next }
        },
      },
      launchTerminal: async (input) => {
        launchedInputs.push(input)
        return makeTerminal('t-win-new', {
          engine: 'claude',
          argv: input.argv,
          cwd: input.cwd ?? '/repo',
        })
      },
      psRunner: async () => '500 1 S zsh\n',
      pollMs: 10,
      reconnectTimeoutMs: 500,
      probeRetryDelaysMs: [5],
      sleep: async () => {},
    })

    // 1. In-place POSIX resume with single-flight dedup
    const [r1, r2] = await Promise.all([
      service.reconnectDisconnected('t-posix'),
      service.reconnectDisconnected('t-posix'),
    ])
    expect(r1).toEqual({
      reconnected: true,
      terminal: restarted,
      mode: 'in-place',
    })
    expect(r2).toEqual(r1)
    expect(writes).toEqual([`\x15 codex resume ${CODEX_UUID}\r`])

    // 2. Non-POSIX PowerShell -> clean relaunch + suppress re-detecting the unchanged old shell
    service.observeSnapshot(makeSnapshot([winDropped]))
    await service.flushProbe('t-win')
    expect(published['t-win']?.sessionId).toBe(CLAUDE_UUID)

    const winRes = await service.reconnectDisconnected('t-win')
    expect(winRes).toMatchObject({
      reconnected: true,
      mode: 'relaunch',
      terminal: { address: 't-win-new' },
    })
    expect(launchedInputs).toHaveLength(1)
    expect((launchedInputs[0] as { argv: string[] }).argv).toEqual([
      'claude',
      '--resume',
      CLAUDE_UUID,
    ])
    expect(published['t-win']).toBeUndefined()

    // Subsequent snapshots with the unchanged original bare shell MUST NOT re-flag t-win!
    currentSnap = makeSnapshot([
      winDropped,
      makeTerminal('t-win-new', {
        engine: 'claude',
        foreground: {
          pid: 999,
          name: 'claude',
          argv: ['claude'],
          cwd: 'C:\\repo',
        },
      }),
    ])
    service.observeSnapshot(currentSnap)
    await service.flushProbe('t-win')
    expect(service.isDisconnected('t-win')).toBe(false)
    expect(published['t-win']).toBeUndefined()

    // If a NEW agent later starts in t-win and crashes, suppression clears and it IS detected!
    currentSnap = makeSnapshot([winRunningNewAgent])
    service.observeSnapshot(currentSnap)
    winScreen = `Disconnected from this task. To reconnect, run: codex resume ${CODEX_UUID}\nPS C:\\repo>`
    currentSnap = makeSnapshot([
      makeTerminal('t-win', {
        ...winDropped,
        turn: 4,
      }),
    ])
    service.observeSnapshot(currentSnap)
    await service.flushProbe('t-win')
    expect(published['t-win']).toMatchObject({
      agent: 'codex',
      sessionId: CODEX_UUID,
    })

    // 3. Missing session ID -> loud failure
    currentSnap = makeSnapshot([noSidDropped])
    const noSidRes = await service.reconnectDisconnected('t-nosid')
    expect(noSidRes).toEqual({
      reconnected: false,
      reason: 'unsupported_engine',
    })

    // 4. IPC dispatch check
    const ipcRes = await dispatchHerdrRequest(
      {} as never,
      {} as never,
      {} as never,
      { id: 1, isDestroyed: () => false, send: () => {} },
      { method: 'reconnectDisconnected', terminal: 't-win' },
      undefined,
      {
        disconnectedService: {
          reconnectDisconnected: async (addr) => ({
            reconnected: true,
            terminal: makeTerminal(addr, { engine: 'codex' }),
            mode: 'in-place',
          }),
          forgetTerminal: () => {},
          isDisconnected: () => true,
        },
      },
    )
    expect(ipcRes).toMatchObject({ reconnected: true, mode: 'in-place' })
    service.dispose()
  })

  test('SleepService refuses sleeping disconnected agents, SnoozeService reconnects before nudging, and binding.ts preserves disconnected transcript', async () => {
    const dropped = makeTerminal('t-disc', {
      engine: 'codex',
      labels: {
        'herdr.space': 'sp-main',
        'vela.gui': '1',
        'vela.session': `codex:id:${CODEX_UUID}`,
      },
      status: null,
      foreground: { pid: 500, name: 'zsh', argv: ['-zsh'], cwd: '/repo/vela' },
    })
    const discInfo: HerdrDisconnectedInfo = {
      agent: 'codex',
      sessionId: CODEX_UUID,
      command: `codex resume ${CODEX_UUID}`,
      reason: 'Disconnected from task',
      detectedAtMs: 1_700_000_999_000,
    }
    const snap = makeSnapshot([dropped], {
      disconnected: { 't-disc': discInfo },
    })

    const sleepService = new HerdrSleepService({
      client: {
        getSnapshot: () => snap,
        get: async () => dropped,
        readScreen: async () => ({
          text: '',
          complete: true,
          how: 'screen',
          why: null,
        }),
        keys: async () => ({}),
        kill: async () => dropped,
        rm: async () => {},
        attach: async () => {
          throw new Error('unused')
        },
        setSleeping: () => {},
        setPtyHeadroom: () => {},
      },
      launchTerminal: async () => dropped,
      getActiveTerminal: () => null,
      getAutoSleepMinutes: () => 5,
    })
    expect(sleepService.pickSleepableTerminals(snap)).toEqual([])
    expect(await sleepService.sleepTerminal('t-disc')).toEqual({
      slept: false,
      reason: 'disconnected',
    })
    sleepService.dispose()

    const scratchDir = mkdtempSync(join(tmpdir(), 'vela-a4-snooze-'))
    try {
      const sentInputs: string[] = []
      let reconnectedCalled = 0
      let isCurrentlyDisconnected = true
      const snoozeService = new HerdrSnoozeService({
        client: {
          getSnapshot: () =>
            isCurrentlyDisconnected
              ? snap
              : makeSnapshot([
                  makeTerminal('t-disc', {
                    engine: 'codex',
                    status: { state: 'idle', app: 'codex' },
                    foreground: {
                      pid: 777,
                      name: 'codex',
                      argv: ['codex'],
                      cwd: '/repo/vela',
                    },
                  }),
                ]),
          get: async () =>
            isCurrentlyDisconnected
              ? dropped
              : makeTerminal('t-disc', {
                  engine: 'codex',
                  status: { state: 'idle', app: 'codex' },
                  foreground: {
                    pid: 777,
                    name: 'codex',
                    argv: ['codex'],
                    cwd: '/repo/vela',
                  },
                }),
          readScreen: async () => ({
            text: '› ',
            complete: true,
            how: 'screen',
            why: null,
          }),
          send: async (_addr, text) => {
            sentInputs.push(text)
            return { turn: 4, started: true, status: 'working' }
          },
          keys: async () => ({}),
          setSnoozed: () => {},
        },
        reconnectDisconnectedTerminal: async () => {
          reconnectedCalled++
          isCurrentlyDisconnected = false
          return 't-disc'
        },
        filePath: join(scratchDir, 'herdr-snoozed.json'),
        settleMs: 5,
      })
      try {
        snoozeService.snoozeTerminal({
          terminal: 't-disc',
          untilMs: Date.now() + 60_000,
          prompt: 'continue',
        })
        const woke = await snoozeService.resumeSnoozedNow('t-disc')
        expect(woke).toBe(true)
        expect(reconnectedCalled).toBe(1)
        expect(sentInputs).toEqual(['continue'])
      } finally {
        snoozeService.dispose()
      }

      const rolloutDir = join(
        scratchDir,
        '.codex',
        'sessions',
        '2026',
        '12',
        '28',
      )
      mkdirSync(rolloutDir, { recursive: true })
      const rolloutPath = join(
        rolloutDir,
        `rollout-2026-12-28T10-00-00-${CODEX_UUID}.jsonl`,
      )
      writeFileSync(
        rolloutPath,
        `${JSON.stringify({ type: 'session_meta', payload: { id: CODEX_UUID, cwd: '/repo/vela' } })}\n`,
        'utf8',
      )
      let execCalled = false
      const fakeIo: TranscriptIO = {
        homeDir: scratchDir,
        isLocal: (on) => on === null,
        readLines: async () => ({ text: '', first: 1, last: 0, lines: 0 }),
        readLocalFile: async () => null,
        exec: async () => {
          execCalled = true
          return { code: 0, stdout: '', stderr: '' }
        },
        readScreen: async () =>
          `Disconnected from this task. To reconnect, run: codex resume ${CODEX_UUID}\ndev@mac % `,
        getDisconnectedInfo: () => discInfo,
      }
      const resolved = await resolveSessionIdentityWithBinding({
        terminal: makeTerminal('t-disc', {
          engine: 'shell',
          labels: { 'herdr.space': 'sp-main', 'vela.gui': '1' },
          status: null,
          foreground: {
            pid: 500,
            name: 'zsh',
            argv: ['-zsh'],
            cwd: '/repo/vela',
          },
        }),
        io: fakeIo,
      })
      expect(execCalled).toBe(false)
      expect(resolved.binding).toMatchObject({
        kind: 'file',
        engine: 'codex',
        sessionId: CODEX_UUID,
        path: rolloutPath,
      })
    } finally {
      rmSync(scratchDir, { recursive: true, force: true })
    }
  })
})
