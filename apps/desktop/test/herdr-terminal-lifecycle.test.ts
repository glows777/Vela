import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HerdrDisconnectedService } from '../src/main/herdr/disconnected-service.ts'
import { HerdrSleepService } from '../src/main/herdr/sleep-service.ts'
import {
  CoalescedOpTracker,
  createManagedTerminalLifecycle,
  evaluateSleepPreconditions,
  normalizeSleepBackend,
  PendingWakeOverlayTracker,
  PeriodicSweepController,
  reconcileSleepingRecordsWithSnapshot,
  SleepActivityLedger,
  type StoredSleepRecord,
} from '../src/main/herdr/terminal-lifecycle/index.ts'
import type { ManagedSleepBackend } from '../src/main/herdr/terminal-lifecycle/types.ts'
import { GitWorktreeService } from '../src/main/herdr/worktree-service.ts'
import { ProjectRuntime } from '../src/main/projects/runtime.ts'
import { ProjectSleepPolicy } from '../src/main/projects/sleep-policy.ts'
import { ProjectStore } from '../src/main/projects/store.ts'
import type {
  HerdrRunInput,
  HerdrSendOptions,
  HerdrSendResult,
  HerdrSleepState,
  HerdrSleepTerminalResult,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrWakeTerminalResult,
} from '../src/shared/herdr.ts'

const tempDirs: string[] = []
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
    title: 'Session 1',
    labels: {
      'vela.session': 'claude:id:11111111-2222-3333-4444-555555555501',
    },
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
    turn: 1,
    reported: true,
    status: { state: 'idle', app: 'claude-code' },
    status_ms: 2_000,
    records: {},
    foreground: {
      pid: 200,
      name: 'claude',
      argv: ['claude'],
      cwd: '/workspace/app',
    },
    first_message: null,
    template: null,
    identity: 'id-t1',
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
    templates: [],
    docs: [],
    sessionTitles: {},
    ...overrides,
  }
}

function createFakeSleepBackend() {
  const sleeping = new Set<string>()
  const touched: string[] = []
  const forgotten: string[] = []
  const sleepCalls: Array<{ address: string; manual?: boolean }> = []
  const wakeAlias = new Map<string, string>()
  const wakeCalls: string[] = []
  let wakeDelegate:
    | ((address: string) => Promise<HerdrWakeTerminalResult | null>)
    | null = null

  const backend: ManagedSleepBackend = {
    isSleeping: (address) => sleeping.has(address),
    isSleepingOrBusy: (address) => sleeping.has(address),
    async sleepTerminal(
      address: string,
      options?: { manual?: boolean },
    ): Promise<HerdrSleepTerminalResult> {
      sleepCalls.push({ address, manual: options?.manual })
      sleeping.add(address)
      return {
        slept: true,
        state: {
          agent: 'claude',
          sessionId: '11111111-2222-3333-4444-555555555501',
          sleptAtMs: 5_000,
          resting: false,
        },
      }
    },
    async wakeTerminal(address: string): Promise<HerdrWakeTerminalResult> {
      wakeCalls.push(address)
      if (wakeDelegate) {
        const delegated = await wakeDelegate(address)
        if (delegated !== null) return delegated
      }
      sleeping.delete(address)
      return {
        woken: true,
        terminal: makeTerminal({ address: wakeAlias.get(address) ?? address }),
      }
    },
    async ensureAwakeForSend(address: string): Promise<string> {
      sleeping.delete(address)
      return wakeAlias.get(address) ?? address
    },
    touchActivity(address: string): void {
      touched.push(address)
    },
    forgetTerminal(address: string): void {
      sleeping.delete(address)
      forgotten.push(address)
    },
    setWakeDelegate(delegate): void {
      wakeDelegate = delegate
    },
  }

  return {
    backend,
    sleeping,
    touched,
    forgotten,
    sleepCalls,
    wakeCalls,
    wakeAlias,
    getWakeDelegate: () => wakeDelegate,
  }
}

describe('ManagedTerminalLifecycle hub', () => {
  test('routes owned replacements through TerminalOwnerLease and propagates lease errors without bare fallback', async () => {
    const fakeSleep = createFakeSleepBackend()
    const source = makeTerminal({
      address: 'proj-main-1',
      labels: { 'vela.project': 'alpha', 'vela.role': 'main' },
    })
    const launched: HerdrRunInput[] = []
    const relaunched: Array<[string, string]> = []
    const leaseEvents: Array<[string, string]> = []
    const seenReasons: Array<string | undefined> = []

    const lifecycle = createManagedTerminalLifecycle({
      client: { getSnapshot: () => makeSnapshot([source]) },
      sleepBackend: fakeSleep.backend,
      launchTerminal: async (input) => {
        launched.push(input)
        return makeTerminal({ address: 'bare-spawn' })
      },
      onRelaunched: (oldAddr, newAddr) => relaunched.push([oldAddr, newAddr]),
    })

    const unregister = lifecycle.registerOwnerLease({
      id: 'projects',
      ownsTerminal: (t) => Boolean(t.labels['vela.project']),
      async replaceTerminal(req) {
        seenReasons.push(req.reason)
        if (req.sourceTerminal.labels['vela.readonly'] === '1') {
          throw new Error('Archived Project Main session is read-only.')
        }
        if (!req.sourceTerminal.labels['vela.project']) return null
        return makeTerminal({ address: `leased-${req.reason ?? 'none'}` })
      },
      onTerminalRelaunched: (oldAddr, newAddr) =>
        leaseEvents.push([oldAddr, newAddr]),
    })

    const baseRunInput: HerdrRunInput = { argv: ['claude', '--resume', 's1'] }
    for (const reason of [
      'disconnected',
      'resume',
      'permission',
      'restart',
      'rewind',
    ] as const) {
      const next = await lifecycle.replace({
        sourceTerminal: source,
        engine: 'claude',
        sessionId: '11111111-2222-3333-4444-555555555501',
        baseRunInput,
        reason,
      })
      expect(next.address).toBe(`leased-${reason}`)
    }

    expect(launched).toHaveLength(0)
    expect(seenReasons).toEqual([
      'disconnected',
      'resume',
      'permission',
      'restart',
      'rewind',
    ])
    expect(relaunched).toHaveLength(5)
    expect(leaseEvents).toHaveLength(5)

    // Lease error must fail loudly and never run beforeSpawn or bare spawn.
    let beforeSpawnRan = false
    const readonlyMain = makeTerminal({
      address: 'proj-main-old',
      labels: { 'vela.project': 'alpha', 'vela.readonly': '1' },
    })
    await expect(
      lifecycle.replace({
        sourceTerminal: readonlyMain,
        engine: 'claude',
        sessionId: null,
        baseRunInput,
        reason: 'restart',
        beforeSpawn: async () => {
          beforeSpawnRan = true
        },
      }),
    ).rejects.toThrow('Archived Project Main session is read-only.')
    expect(beforeSpawnRan).toBe(false)
    expect(launched).toHaveLength(0)

    // Non-project terminal falls back to beforeSpawn + bare spawn and notifies relaunch.
    const events: string[] = []
    const standalone = makeTerminal({ address: 'plain-1', labels: {} })
    const replaced = await lifecycle.replace({
      sourceTerminal: standalone,
      engine: 'claude',
      sessionId: null,
      baseRunInput,
      beforeSpawn: async () => {
        events.push('beforeSpawn')
      },
      spawn: async () => {
        events.push('spawn')
        return makeTerminal({ address: 'plain-2' })
      },
    })
    expect(replaced.address).toBe('plain-2')
    expect(events).toEqual(['beforeSpawn', 'spawn'])
    expect(relaunched).toHaveLength(6)
    expect(leaseEvents).toHaveLength(6)

    unregister()
    lifecycle.dispose()
    await expect(
      lifecycle.replace({
        sourceTerminal: source,
        engine: 'claude',
        sessionId: null,
        baseRunInput,
        reason: 'restart',
      }),
    ).rejects.toThrow('ManagedTerminalLifecycle is disposed')
  })

  test('serializes concurrent replacements per terminal address and blocks sleep mid-replace', async () => {
    const fakeSleep = createFakeSleepBackend()
    const t1 = makeTerminal({ address: 't1', labels: {} })
    const t2 = makeTerminal({ address: 't2', labels: {} })
    const trace: string[] = []

    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })

    const lifecycle = createManagedTerminalLifecycle({
      client: { getSnapshot: () => makeSnapshot([t1, t2]) },
      sleepBackend: fakeSleep.backend,
      launchTerminal: async () => makeTerminal({ address: 'unused' }),
    })

    const p1 = lifecycle.replace({
      sourceTerminal: t1,
      engine: 'claude',
      sessionId: null,
      baseRunInput: { argv: ['claude'] },
      spawn: async () => {
        trace.push('t1-op1-start')
        await firstGate
        trace.push('t1-op1-end')
        return makeTerminal({ address: 't1-next-1' })
      },
    })

    // Wait a microtask so op1 enters spawn.
    await Promise.resolve()
    expect(lifecycle.isSleepingOrBusy('t1')).toBe(true)
    expect(lifecycle.isSleepingOrBusy('t2')).toBe(false)
    expect(await lifecycle.sleep('t1')).toEqual({
      slept: false,
      reason: 'busy',
    })
    expect(await lifecycle.wake('t1')).toEqual({
      woken: false,
      reason: 'busy',
    })
    await expect(lifecycle.ensureAwakeForSend('t1')).rejects.toThrow(
      'while replacement is in progress',
    )
    expect(fakeSleep.sleepCalls).toHaveLength(0)
    expect(fakeSleep.wakeCalls).toHaveLength(0)

    // Queued second replace on t1 must wait for op1, while t2 runs immediately in parallel.
    const p2 = lifecycle.replace({
      sourceTerminal: t1,
      engine: 'claude',
      sessionId: null,
      baseRunInput: { argv: ['claude'] },
      spawn: async () => {
        trace.push('t1-op2-start')
        return makeTerminal({ address: 't1-next-2' })
      },
    })
    const pOther = lifecycle.replace({
      sourceTerminal: t2,
      engine: 'claude',
      sessionId: null,
      baseRunInput: { argv: ['claude'] },
      spawn: async () => {
        trace.push('t2-parallel')
        return makeTerminal({ address: 't2-next' })
      },
    })

    await pOther
    expect(trace).toEqual(['t1-op1-start', 't2-parallel'])

    releaseFirst()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.address).toBe('t1-next-1')
    expect(r2.address).toBe('t1-next-2')
    expect(trace).toEqual([
      't1-op1-start',
      't2-parallel',
      't1-op1-end',
      't1-op2-start',
    ])
    expect(lifecycle.isSleepingOrBusy('t1')).toBe(false)
    lifecycle.dispose()
  })

  test('syncs wake delegate on lease register/unregister and bridges asProjectTerminalReplacer', async () => {
    const fakeSleep = createFakeSleepBackend()
    const source = makeTerminal({
      address: 't-proj',
      labels: { 'vela.project': 'beta' },
    })
    const lifecycle = createManagedTerminalLifecycle({
      client: { getSnapshot: () => makeSnapshot([source]) },
      sleepBackend: fakeSleep.backend,
      launchTerminal: async () => makeTerminal({ address: 'fallback' }),
    })

    expect(fakeSleep.getWakeDelegate()).toBeNull()
    const unregister = lifecycle.registerOwnerLease({
      id: 'projects',
      async replaceTerminal() {
        return makeTerminal({ address: 't-proj-replaced' })
      },
      async wakeTerminal(address) {
        if (address !== 't-proj') return null
        return {
          woken: true,
          terminal: makeTerminal({ address: 't-proj-woken' }),
        }
      },
    })
    expect(fakeSleep.getWakeDelegate()).not.toBeNull()

    const wakeRes = await lifecycle.wake('t-proj')
    expect(wakeRes).toEqual({
      woken: true,
      terminal: expect.objectContaining({ address: 't-proj-woken' }),
    })

    const bridge = lifecycle.asProjectTerminalReplacer()
    expect(bridge.terminalLifecycle).toBe(lifecycle)
    const bridged = await bridge({
      sourceTerminal: source,
      engine: 'claude',
      sessionId: null,
      baseRunInput: { argv: ['claude'] },
      spawn: async () => makeTerminal({ address: 'never' }),
    })
    expect(bridged?.address).toBe('t-proj-replaced')

    // Clearing legacy replacer disables lease replacement until re-registered.
    lifecycle.setLegacyProjectReplacer(null)
    const disabled = await bridge({
      sourceTerminal: source,
      engine: 'claude',
      sessionId: null,
      baseRunInput: { argv: ['claude'] },
      spawn: async () => makeTerminal({ address: 'never' }),
    })
    expect(disabled).toBeNull()

    unregister()
    expect(fakeSleep.getWakeDelegate()).toBeNull()
    lifecycle.dispose()
  })

  test('deliverText wakes sleeping terminal when ensureAwake is set and invokes hooks', async () => {
    const fakeSleep = createFakeSleepBackend()
    fakeSleep.sleeping.add('t-old')
    fakeSleep.wakeAlias.set('t-old', 't-new')

    const liveTerm = makeTerminal({ address: 't-new' })
    const sent: Array<{ addr: string; text: string; opts?: HerdrSendOptions }> =
      []
    const beforeSendAddrs: string[] = []
    const sendErrors: unknown[] = []

    const lifecycle = createManagedTerminalLifecycle({
      client: {
        getSnapshot: () => makeSnapshot([liveTerm]),
        async send(
          address: string,
          text: string,
          opts?: HerdrSendOptions,
        ): Promise<HerdrSendResult> {
          sent.push({ addr: address, text, opts })
          return { delivered: true }
        },
        async readScreen() {
          return { text: '❯ ', cols: 80, rows: 24 }
        },
      },
      sleepBackend: fakeSleep.backend,
      launchTerminal: async () => liveTerm,
    })

    const ok = await lifecycle.deliverText({
      address: 't-old',
      text: 'hello worker',
      ensureAwake: true,
      retryDelaysMs: [],
      onBeforeSend: (addr) => beforeSendAddrs.push(addr),
      onSendFailed: (err) => sendErrors.push(err),
    })

    expect(ok.ok).toBe(true)
    expect(beforeSendAddrs).toEqual(['t-new'])
    expect(sent.map((item) => item.addr)).toEqual(['t-new'])
    expect(sendErrors).toHaveLength(0)
    expect(fakeSleep.touched).toEqual(['t-new'])

    // Failed send notifies onSendFailed and does not touch activity.
    const failed = await lifecycle.deliverText({
      address: 't-new',
      text: 'fail me',
      retryDelaysMs: [],
      send: async () => {
        throw new Error('terminal t-new not found')
      },
      onSendFailed: (err) => sendErrors.push(err),
    })
    expect(failed.ok).toBe(false)
    if (!failed.ok) {
      expect(failed.kind).toBe('not_found')
      expect(failed.retryable).toBe(false)
    }
    expect(sendErrors).toHaveLength(1)
    expect(fakeSleep.touched).toEqual(['t-new'])

    // Activity touch tracks redirected address returned by beforeAttempt.
    const redirected = await lifecycle.deliverText({
      address: 't-new',
      text: 'redirected',
      retryDelaysMs: [],
      beforeAttempt: () => ({ ok: true, address: 't-redirected' }),
      send: async () => ({ delivered: true }),
    })
    expect(redirected.ok).toBe(true)
    expect(fakeSleep.touched).toEqual(['t-new', 't-redirected'])

    lifecycle.dispose()
  })
})

describe('shared terminal-lifecycle sleep primitives', () => {
  test('SleepActivityLedger tracks active terminals and optional filters', () => {
    const ledger = new SleepActivityLedger()
    const proj = makeTerminal({
      address: 'p1',
      labels: { 'vela.project': 'alpha' },
      status: { state: 'working', app: 'claude-code' },
      status_ms: 1_000,
    })
    const plain = makeTerminal({
      address: 'u1',
      labels: {},
      status: { state: 'idle', app: 'claude-code' },
      status_ms: 3_000,
    })
    ledger.observeSnapshot(makeSnapshot([proj, plain]), 10_000, {
      filter: (t) => Boolean(t.labels['vela.project']),
    })
    expect(ledger.get('p1')).toBe(10_000)
    expect(ledger.get('u1')).toBe(0)
    ledger.forget('p1')
    expect(ledger.get('p1')).toBe(0)
  })

  test('CoalescedOpTracker deduplicates concurrent calls and cleans up after failure', async () => {
    const tracker = new CoalescedOpTracker<string>()
    let runs = 0
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const a = tracker.run('k', async () => {
      runs += 1
      await gate
      return 'ok'
    })
    const b = tracker.run('k', async () => {
      runs += 1
      return 'duplicate'
    })
    expect(tracker.has('k')).toBe(true)
    release()
    expect(await Promise.all([a, b])).toEqual(['ok', 'ok'])
    expect(runs).toBe(1)
    expect(tracker.has('k')).toBe(false)

    await expect(
      tracker.run('err', async () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(tracker.has('err')).toBe(false)
  })

  test('PeriodicSweepController prevents overlapping ticks and honors pause/dispose', async () => {
    const sweeper = new PeriodicSweepController()
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const first = sweeper.runExclusive('skipped', async () => {
      await gate
      return 'ran'
    })
    const overlap = await sweeper.runExclusive('skipped', async () => 'second')
    expect(overlap).toBe('skipped')
    release()
    expect(await first).toBe('ran')

    sweeper.setPaused(true)
    expect(await sweeper.runExclusive('paused', async () => 'nope')).toBe(
      'paused',
    )
    sweeper.dispose()
    expect(sweeper.isDisposed()).toBe(true)
  })

  test('evaluateSleepPreconditions enforces busy/queued even when manual and guards auto-sleep', async () => {
    const idleTerm = makeTerminal({ address: 't1' })
    const busyTerm = makeTerminal({
      address: 't1',
      status: { state: 'working', app: 'claude-code' },
    })
    const baseSnap = makeSnapshot([idleTerm])

    expect(
      await evaluateSleepPreconditions({
        address: 't1',
        terminal: busyTerm,
        snapshot: baseSnap,
        manual: true,
      }),
    ).toBe('busy')

    expect(
      await evaluateSleepPreconditions({
        address: 't1',
        terminal: idleTerm,
        snapshot: baseSnap,
        isViewed: () => true,
      }),
    ).toBe('viewed')

    expect(
      await evaluateSleepPreconditions({
        address: 't1',
        terminal: idleTerm,
        snapshot: baseSnap,
        manual: true,
        isViewed: () => true,
        checkOngoingBeforeSleep: async () => true,
      }),
    ).toBeNull()

    expect(
      await evaluateSleepPreconditions({
        address: 't1',
        terminal: idleTerm,
        snapshot: baseSnap,
        manual: true,
        hasQueuedMessages: () => true,
      }),
    ).toBe('queued_messages')
  })

  test('reconcileSleepingRecordsWithSnapshot prunes missing terminals after threshold', () => {
    const records = new Map<string, StoredSleepRecord>([
      [
        'gone',
        {
          address: 'gone',
          agent: 'claude',
          sessionId: '11111111-2222-3333-4444-555555555501',
          allowedFlags: [],
          cwd: '/tmp',
          title: null,
          sleptAtMs: 1_000,
          asleep: true,
          resting: false,
          mode: 'relaunch-tab',
        },
      ],
    ])
    const missingSinceMs = new Map<string, number>()
    const restCheckedMs = new Map<string, number>()
    const activity = new SleepActivityLedger()

    expect(
      reconcileSleepingRecordsWithSnapshot({
        records,
        byAddr: new Map(),
        missingSinceMs,
        restCheckedMs,
        activity,
        nowMs: 10_000,
        pruneMissingMs: 5_000,
        isBusy: () => false,
      }),
    ).toBe(false)
    expect(records.has('gone')).toBe(true)

    expect(
      reconcileSleepingRecordsWithSnapshot({
        records,
        byAddr: new Map(),
        missingSinceMs,
        restCheckedMs,
        activity,
        nowMs: 15_000,
        pruneMissingMs: 5_000,
        isBusy: () => false,
      }),
    ).toBe(true)
    expect(records.has('gone')).toBe(false)
  })

  test('normalizeSleepBackend adapts ManagedTerminalLifecycle uniformly', async () => {
    const fakeSleep = createFakeSleepBackend()
    const lifecycle = createManagedTerminalLifecycle({
      client: { getSnapshot: () => makeSnapshot([]) },
      sleepBackend: fakeSleep.backend,
      launchTerminal: async () => makeTerminal(),
    })
    const normalized = normalizeSleepBackend(lifecycle, null)
    expect(normalized).not.toBeNull()
    const slept = await normalized!.sleepTerminal('t1', { manual: true })
    expect(slept.slept).toBe(true)
    expect(normalized!.isSleeping('t1')).toBe(true)
    normalized!.forgetTerminal?.('t1')
    expect(normalized!.isSleeping('t1')).toBe(false)
    lifecycle.dispose()
  })

  test('overlapping HerdrSleepService.sleepTerminal calls preserve committed sleeping record without overwriting draft', async () => {
    let liveTerm = makeTerminal({
      address: 't-race',
      pid: 100,
      foreground: {
        pid: 200,
        name: 'claude',
        argv: ['claude'],
        cwd: '/workspace/app',
      },
    })
    let releasePrecheck!: () => void
    const precheckGate = new Promise<void>((r) => {
      releasePrecheck = r
    })
    let screenReads = 0
    let published: Readonly<Record<string, HerdrSleepState>> = {}

    const sleepService = new HerdrSleepService({
      client: {
        getSnapshot: () => makeSnapshot([liveTerm]),
        get: async () => liveTerm,
        kill: async () => {
          liveTerm = { ...liveTerm, state: 'finished', foreground: null }
          return liveTerm
        },
        rm: async () => {},
        keys: async () => {
          liveTerm = {
            ...liveTerm,
            foreground: {
              pid: 100,
              name: 'zsh',
              argv: ['/bin/zsh', '-l'],
              cwd: '/workspace/app',
            },
          }
          return { delivered: true }
        },
        readScreen: async () => {
          screenReads += 1
          if (screenReads === 1) await precheckGate
          return { text: '❯ ', cols: 80, rows: 24 }
        },
        attach: async () => ({
          write: () => {},
          close: async () => {},
          automaticInput: true,
        }),
        setSleeping: (next) => {
          published = next
        },
        setPtyHeadroom: () => {},
      },
      launchTerminal: async () => liveTerm,
      platform: 'win32',
      pollMs: 10,
      quitGraceMs: 100,
      sleep: async () => {},
      sweepIntervalMs: 0,
    })

    const first = sleepService.sleepTerminal('t-race', { manual: true })
    await Promise.resolve()
    const second = sleepService.sleepTerminal('t-race', { manual: false })
    releasePrecheck()

    const [res1, res2] = await Promise.all([first, second])
    expect(res1.slept).toBe(true)
    expect(res2).toEqual({ slept: false, reason: 'busy' })
    expect(screenReads).toBe(1)
    expect(sleepService.isSleeping('t-race')).toBe(true)
    expect(sleepService.getRecord('t-race')?.asleep).toBe(true)
    expect(published['t-race']).toBeDefined()
    sleepService.dispose()
  })

  test('HerdrDisconnectedService respects mid-replace busy guard and routes relaunch notifications through TerminalOwnerLease', async () => {
    const fakeSleep = createFakeSleepBackend()
    const bareTerm = makeTerminal({
      address: 't-disc',
      labels: {
        'vela.session': 'claude:id:11111111-2222-3333-4444-555555555501',
      },
      argv: ['pwsh.exe'],
      foreground: {
        pid: 100,
        name: 'pwsh.exe',
        argv: ['pwsh.exe'],
        cwd: '/workspace/app',
      },
    })
    const hubRelaunched: Array<[string, string]> = []
    const leaseRelaunched: Array<[string, string]> = []
    const standaloneRelaunched: Array<[string, string]> = []

    const lifecycle = createManagedTerminalLifecycle({
      client: { getSnapshot: () => makeSnapshot([bareTerm]) },
      sleepBackend: fakeSleep.backend,
      launchTerminal: async () => makeTerminal({ address: 't-disc-new' }),
      onRelaunched: (oldAddr, newAddr) =>
        hubRelaunched.push([oldAddr, newAddr]),
    })
    lifecycle.registerOwnerLease({
      id: 'observer',
      onTerminalRelaunched: (oldAddr, newAddr) =>
        leaseRelaunched.push([oldAddr, newAddr]),
    })

    const disconnectedService = new HerdrDisconnectedService({
      client: {
        getSnapshot: () => makeSnapshot([bareTerm]),
        get: async () => bareTerm,
        readScreen: async () => ({ text: 'PS C:\\> ', cols: 80, rows: 24 }),
        attach: async () => ({
          write: () => {},
          close: async () => {},
          automaticInput: true,
        }),
        setDisconnected: () => {},
      },
      lifecycle,
      onRelaunched: (oldAddr, newAddr) =>
        standaloneRelaunched.push([oldAddr, newAddr]),
      pollMs: 10,
      sleep: async () => {},
    })

    // Mid-replace reconnect returns busy instead of returning the doomed pre-replace terminal.
    let releaseReplace!: () => void
    const gate = new Promise<void>((r) => {
      releaseReplace = r
    })
    const inFlight = lifecycle.replace({
      sourceTerminal: bareTerm,
      engine: 'claude',
      sessionId: '11111111-2222-3333-4444-555555555501',
      baseRunInput: { argv: ['claude'] },
      spawn: async () => {
        await gate
        return makeTerminal({ address: 't-disc-replaced' })
      },
    })
    await Promise.resolve()
    const midReconnect =
      await disconnectedService.reconnectDisconnected('t-disc')
    expect(midReconnect).toEqual({ reconnected: false, reason: 'busy' })
    expect(fakeSleep.wakeCalls).toHaveLength(0)

    releaseReplace()
    await inFlight
    hubRelaunched.length = 0
    leaseRelaunched.length = 0

    // Disconnected relaunch notifies hub + lease once without double-firing standalone onRelaunched.
    const relaunchRes =
      await disconnectedService.reconnectDisconnected('t-disc')
    expect(relaunchRes.reconnected).toBe(true)
    expect(hubRelaunched).toEqual([['t-disc', 't-disc-new']])
    expect(leaseRelaunched).toEqual([['t-disc', 't-disc-new']])
    expect(standaloneRelaunched).toHaveLength(0)

    disconnectedService.dispose()
    lifecycle.dispose()
  })

  test('ProjectSleepPolicy zero-PTY wake persists new terminalAddress before removing old terminal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vela-sleep-order-'))
    tempDirs.push(dir)
    const store = new ProjectStore({ agentDir: dir })
    const project = await store.createProject({ name: 'OrderCheck' })
    await store.upsertThread(project.slug, {
      id: 'thr_1',
      title: 'Worker',
      terminalAddress: 't-old',
      machine: null,
      engine: 'claude',
      status: 'done',
      pinned: false,
      sessionLabel: 'claude:id:11111111-2222-3333-4444-555555555501',
      createdAt: 1_000,
      updatedAt: 1_000,
    })

    const oldFinished = makeTerminal({
      address: 't-old',
      state: 'finished',
      labels: {
        'vela.project': project.slug,
        'vela.thread': 'thr_1',
        'vela.session': 'claude:id:11111111-2222-3333-4444-555555555501',
      },
    })
    const events: string[] = []
    let failPersist = true
    const origMutate = store.mutateThreads.bind(store)
    store.mutateThreads = (async (slug, fn) => {
      events.push('persist')
      if (failPersist) throw new Error('disk full')
      return await origMutate(slug, fn)
    }) as typeof store.mutateThreads

    const policy = new ProjectSleepPolicy({
      store,
      herdrClient: {
        getSnapshot: () => makeSnapshot([oldFinished]),
        get: async () => oldFinished,
        run: async () => makeTerminal({ address: 't-new' }),
        label: async () => oldFinished,
        rm: async (addr) => {
          events.push(`rm:${addr}`)
        },
      },
      worktreeService: new GitWorktreeService(),
      launchOptions: { home: dir },
      sweepIntervalMs: 0,
    })

    // Failure during threads.json persistence must NOT destroy old terminal in hc.
    await expect(policy.wakeThread(project.slug, 'thr_1')).rejects.toThrow(
      'disk full',
    )
    expect(events).toEqual(['persist'])

    // Successful persistence removes old terminal strictly AFTER threads.json commits.
    events.length = 0
    failPersist = false
    const woken = await policy.wakeThread(project.slug, 'thr_1')
    expect(woken.woken).toBe(true)
    expect(events).toEqual(['persist', 'rm:t-old'])
    policy.dispose()
  })

  test('sleepThread -> wakeThread and ensureMainAwake pass atomic Project labels at spawn time and preserve fresh MCP tokens across snapshot reconciliation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vela-wake-token-race-'))
    tempDirs.push(dir)

    const listeners = new Set<(snap: HerdrSnapshot) => void>()
    const terminals = new Map<string, HerdrTerminal>()
    let sleeping: Readonly<Record<string, HerdrSleepState>> = {}
    const spawnedInputs: HerdrRunInput[] = []
    let nextId = 0
    let delaySpawnSnapshot = false

    const buildSnap = (): HerdrSnapshot =>
      makeSnapshot([...terminals.values()], {
        sleeping: { ...sleeping },
      })
    const notify = () => {
      const snap = buildSnap()
      for (const fn of [...listeners]) fn(snap)
    }

    const client = {
      getSnapshot: buildSnap,
      get: async (addr: string) => {
        const found = terminals.get(addr)
        if (!found) throw new Error(`terminal ${addr} not found`)
        return found
      },
      run: async (input: HerdrRunInput) => {
        spawnedInputs.push(input)
        const addr = `t-${++nextId}`
        const term = makeTerminal({
          address: addr,
          state: 'live',
          pid: 500 + nextId,
          foreground: null,
          argv: input.argv ?? ['pi'],
          labels: { ...(input.labels ?? {}) },
        })
        if (!delaySpawnSnapshot) terminals.set(addr, term)
        return term
      },
      kill: async (addr: string) => {
        const cur = terminals.get(addr)
        if (!cur) throw new Error(`terminal ${addr} not found`)
        const finished: HerdrTerminal = {
          ...cur,
          state: 'finished',
          foreground: null,
        }
        terminals.set(addr, finished)
        return finished
      },
      rm: async (addr: string) => {
        terminals.delete(addr)
      },
      label: async (addr: string, labels: Record<string, string>) => {
        const cur = terminals.get(addr)
        if (!cur) throw new Error(`terminal ${addr} not found`)
        const updated: HerdrTerminal = {
          ...cur,
          labels: { ...cur.labels, ...labels },
        }
        terminals.set(addr, updated)
        return updated
      },
      keys: async () => ({ delivered: true }),
      readScreen: async () => ({ text: '❯ ', cols: 80, rows: 24 }),
      attach: async () => ({
        write: () => {},
        close: async () => {},
        automaticInput: true,
      }),
      setSleeping: (next: Readonly<Record<string, HerdrSleepState>>) => {
        sleeping = { ...next }
        notify()
      },
      setPtyHeadroom: () => {},
    }

    const sleepService = new HerdrSleepService({
      client,
      launchTerminal: (input) => client.run(input),
      platform: 'win32',
      pollMs: 10,
      quitGraceMs: 60,
      sleep: async () => {},
      sweepIntervalMs: 0,
    })
    const lifecycle = createManagedTerminalLifecycle({
      client,
      sleepBackend: sleepService,
      launchTerminal: (input) => client.run(input),
    })

    const runtime = new ProjectRuntime({
      paths: { agentDir: dir },
      herdr: {
        client,
        worktreeService: new GitWorktreeService(),
        terminalLifecycle: lifecycle,
        sleepService,
        subscribeSnapshot: (fn) => {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
      },
      launchOptions: { home: dir },
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      worktreeGcOptions: { sweepIntervalMs: 0 },
      v3Options: { mcpServer: { enabled: true, port: 0 } },
    })

    await runtime.start()
    const mintedByThread = new Map<string, string>()
    const origMint = runtime.rpcAuth.mintToken.bind(runtime.rpcAuth)
    runtime.rpcAuth.mintToken = ((input) => {
      const minted = origMint(input)
      mintedByThread.set(
        input.role === 'main' ? 'main' : input.threadId,
        minted.token,
      )
      return minted
    }) as typeof runtime.rpcAuth.mintToken
    const project = await runtime.createProject({ name: 'TokenSurvive' })

    // Seed live main + worker terminals with valid session labels.
    const mainTerm = makeTerminal({
      address: 't-main-1',
      pid: 300,
      foreground: null,
      labels: {
        'vela.project': project.slug,
        'vela.project.id': project.id,
        'vela.role': 'main',
        'vela.thread': 'main_1',
        'vela.session': 'claude:id:11111111-2222-3333-4444-555555555501',
      },
    })
    const workerTerm = makeTerminal({
      address: 't-worker-1',
      pid: 301,
      foreground: null,
      labels: {
        'vela.project': project.slug,
        'vela.project.id': project.id,
        'vela.role': 'thread',
        'vela.thread': 'thr_w1',
        'vela.session': 'claude:id:11111111-2222-3333-4444-555555555502',
      },
    })
    terminals.set(mainTerm.address, mainTerm)
    terminals.set(workerTerm.address, workerTerm)
    await runtime.store.updateProject(project.slug, {
      mainTerminalAddress: mainTerm.address,
    })
    await runtime.store.upsertThread(project.slug, {
      id: 'thr_w1',
      title: 'Worker One',
      terminalAddress: workerTerm.address,
      machine: null,
      engine: 'claude',
      status: 'done',
      pinned: false,
      sessionLabel: 'claude:id:11111111-2222-3333-4444-555555555502',
      createdAt: 1_000,
      updatedAt: 1_000,
    })

    // Case A: worker sleepThread -> direct sleepPolicy.wakeThread (relaunch-tab).
    const sleptWorker = await runtime.sleepPolicy.sleepThread(
      project.slug,
      'thr_w1',
      { manual: true },
    )
    expect(sleptWorker.slept).toBe(true)

    const wokenWorker = await runtime.sleepPolicy.wakeThread(
      project.slug,
      'thr_w1',
    )
    expect(wokenWorker.woken).toBe(true)
    if (wokenWorker.woken) {
      expect(wokenWorker.mode).toBe('sleep_service')
      // Verify launchTerminal received atomic Project labels at spawn time.
      const workerSpawn = spawnedInputs[0]!
      expect(workerSpawn.labels?.['vela.project']).toBe(project.slug)
      expect(workerSpawn.labels?.['vela.project.id']).toBe(project.id)
      expect(workerSpawn.labels?.['vela.role']).toBe('thread')
      expect(workerSpawn.labels?.['vela.thread']).toBe('thr_w1')
      expect(workerSpawn.labels?.['vela.session']).toBe(
        'claude:id:11111111-2222-3333-4444-555555555502',
      )
    }

    // Wait for queued snapshot reconciliation, then verify worker token survived!
    await runtime.reconcileNow()
    const workerToken = mintedByThread.get('thr_w1')
    expect(typeof workerToken).toBe('string')
    const verifiedWorker = runtime.rpcAuth.verifyToken(workerToken!)
    expect(verifiedWorker?.projectSlug).toBe(project.slug)
    expect(verifiedWorker?.threadId).toBe('thr_w1')

    // Case B: main sleep -> ensureMainAwake with delayed terminal.created snapshot delivery.
    const sleptMain = await lifecycle.sleep('t-main-1', { manual: true })
    expect(sleptMain.slept).toBe(true)
    delaySpawnSnapshot = true
    const wokenMainAddr = await runtime.sleepPolicy.ensureMainAwake(
      project.slug,
    )
    expect(wokenMainAddr).toBe('t-2')
    const mainSpawn = spawnedInputs[1]!
    expect(mainSpawn.labels?.['vela.project']).toBe(project.slug)
    expect(mainSpawn.labels?.['vela.role']).toBe('main')
    expect(mainSpawn.labels?.['vela.thread']).toBe('main_1')

    // Reconcile BEFORE t-2 lands in snapshot.terminals: overlay must preserve main token!
    await runtime.reconcileNow()
    const mainToken = mintedByThread.get('main')
    expect(typeof mainToken).toBe('string')
    const verifiedMain = runtime.rpcAuth.verifyToken(mainToken!)
    expect(verifiedMain?.projectSlug).toBe(project.slug)
    expect(verifiedMain?.role).toBe('main')

    // PendingWakeOverlayTracker expires phantom woken entries after TTL and clears on finished snapshot.
    let fakeNow = 10_000
    const tracker = new PendingWakeOverlayTracker(() => fakeNow, 5_000)
    const wokenTerm = makeTerminal({ address: 't-ephemeral', state: 'live' })
    tracker.begin('k1', 't-src', null, { 'vela.project': project.slug })
    tracker.markWoken('k1', wokenTerm)
    expect(
      tracker.augmentSnapshot(makeSnapshot([])).terminals.map((t) => t.address),
    ).toEqual(['t-ephemeral'])
    fakeNow += 5_000
    expect(tracker.augmentSnapshot(makeSnapshot([])).terminals).toHaveLength(0)

    tracker.begin('k2', 't-src2', null, { 'vela.project': project.slug })
    tracker.markWoken('k2', makeTerminal({ address: 't-fin', state: 'live' }))
    tracker.observeSnapshot(
      makeSnapshot([makeTerminal({ address: 't-fin', state: 'finished' })]),
    )
    expect(tracker.augmentSnapshot(makeSnapshot([])).terminals).toHaveLength(0)

    await runtime.dispose()
    lifecycle.dispose()
    sleepService.dispose()
  })
})
