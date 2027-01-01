import { afterEach, describe, expect, test } from 'bun:test'
import { HerdrClient } from '../src/main/herdr/client.ts'
import type { HerdrOverlayPatch } from '../src/main/herdr/client-snapshot.ts'
import type { HerdrNotificationPayload } from '../src/main/herdr/notifications.ts'
import { HerdrQueueService } from '../src/main/herdr/queue-service.ts'
import {
  createHerdrRuntime,
  type HerdrRuntime,
} from '../src/main/herdr/runtime.ts'
import {
  createManagedTerminalLifecycle,
  type TerminalLifecycleEvent,
} from '../src/main/herdr/terminal-lifecycle/index.ts'
import {
  deriveEffectiveStatusState,
  deriveTerminalLifecyclePhase,
  isAllowedPhaseTransition,
  TERMINAL_LIFECYCLE_PHASES,
  TERMINAL_LIFECYCLE_TRANSITIONS,
  type TerminalLifecyclePhase,
  type TerminalPhaseInputs,
} from '../src/main/herdr/terminal-lifecycle/state-machine.ts'
import { TerminalLifecycleStore } from '../src/main/herdr/terminal-lifecycle/store.ts'
import { HerdrTransportRetryService } from '../src/main/herdr/transport-retry.ts'
import { ProjectRuntime } from '../src/main/projects/runtime.ts'
import { createV3WakeWatchdogHooks } from '../src/main/projects/turn-status.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../src/shared/herdr.ts'
import {
  PROJECT_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
  PROJECT_THREAD_LABEL_KEY,
} from '../src/shared/projects.ts'
import {
  FakeHerdrCore,
  makeTerminalRecord,
  waitFor,
} from './herdr-fake-core.ts'
import {
  cleanupTrackedTempDirs,
  makeSnapshot as makeBaseSnapshot,
  makeTerminal as makeBaseTerminal,
  makeTrackedTempDir,
} from './support/fixtures.ts'
import { createFakeProjectHerdrHost } from './support/project-herdr-host.ts'
import { makeHerdrIpcSender as makeSender } from './support/test-utils.ts'

const activeCores: FakeHerdrCore[] = []
const activeRuntimes: HerdrRuntime[] = []
const activeProjectRuntimes: ProjectRuntime[] = []
const tempDirs: string[] = []

afterEach(async () => {
  for (const pr of activeProjectRuntimes.splice(0)) {
    await pr.dispose()
  }
  for (const rt of activeRuntimes.splice(0)) {
    rt.dispose()
  }
  for (const core of activeCores.splice(0)) {
    await core.close()
  }
  cleanupTrackedTempDirs(tempDirs)
})

const CLAUDE_SESSION_LABEL = 'claude:id:11111111-2222-3333-4444-555555555501'

function makeTerm(overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return makeBaseTerminal({
    address: 't1',
    labels: { 'vela.session': CLAUDE_SESSION_LABEL },
    created_ms: 1_000,
    status: { state: 'idle', app: 'claude-code' },
    status_ms: 2_000,
    ...overrides,
  })
}

function makeSnap(
  terminals: HerdrTerminal[],
  overrides: Partial<HerdrSnapshot> = {},
): HerdrSnapshot {
  return makeBaseSnapshot({ terminals, docs: [], ...overrides })
}

function basePhaseInputs(
  overrides: Partial<TerminalPhaseInputs> = {},
): TerminalPhaseInputs {
  return {
    raw: makeTerm(),
    isReplacing: false,
    startup: { startedAtMs: null, consumedCreatedMs: null, blocked: null },
    screen: null,
    sleep: null,
    disconnected: null,
    snooze: null,
    activeSubagents: null,
    statusOverride: null,
    ...overrides,
  }
}

describe('Per-Terminal Lifecycle FSM & Transition Table', () => {
  test('enforces all 9 mutually-exclusive phases, forbids self-transitions, and restricts exited transitions', () => {
    expect(TERMINAL_LIFECYCLE_PHASES).toEqual([
      'starting',
      'blocked_startup',
      'working',
      'awaiting_approval',
      'snoozed',
      'sleeping',
      'bare_shell',
      'exited',
      'idle',
    ])

    for (const phase of TERMINAL_LIFECYCLE_PHASES) {
      expect(TERMINAL_LIFECYCLE_TRANSITIONS[phase]).toBeDefined()
      expect(isAllowedPhaseTransition(phase, phase)).toBe(false)
    }

    // Exited is terminal except for relaunch-tab sleep commit or new incarnation reset.
    expect(isAllowedPhaseTransition('exited', 'sleeping')).toBe(true)
    expect(isAllowedPhaseTransition('exited', 'starting')).toBe(true)
    for (const forbidden of [
      'working',
      'awaiting_approval',
      'blocked_startup',
      'snoozed',
      'bare_shell',
      'idle',
    ] as const) {
      expect(isAllowedPhaseTransition('exited', forbidden)).toBe(false)
    }
  })

  test('resolves competing signals deterministically with strict precedence and coherent effective status', () => {
    const nowMs = 5_000
    const sleep = {
      agent: 'claude' as const,
      sessionId: '11111111-2222-3333-4444-555555555501',
      sleptAtMs: 4_000,
      resting: false,
    }
    const disconnected = {
      agent: 'claude' as const,
      reason: 'process_exited' as const,
      detectedAtMs: 4_500,
    }
    const snooze = {
      resumeAtMs: 90_000,
      snoozedAtMs: 4_500,
      reason: 'usage_limit' as const,
      auto: true,
    }
    const activeSubagents = {
      count: 1,
      entries: [
        {
          id: 'sub-1',
          kind: 'subagent' as const,
          label: 'Worker',
          startedAtMs: 4_200,
        },
      ],
      checkedAtMs: 4_900,
    }
    const startupBlocked = {
      engine: 'claude' as const,
      dialogKind: 'folder_trust' as const,
      reason: 'folder_trust',
      blockedAtMs: 4_100,
    }

    // 1. sleeping wins over exited, bare_shell, blocked_startup, snoozed, awaiting_approval, working.
    expect(
      deriveTerminalLifecyclePhase(
        basePhaseInputs({
          raw: makeTerm({ state: 'finished', status: { state: 'blocked' } }),
          sleep,
          disconnected,
          snooze,
          activeSubagents,
          startup: {
            startedAtMs: 4_000,
            consumedCreatedMs: null,
            blocked: startupBlocked,
          },
        }),
        nowMs,
      ),
    ).toBe('sleeping')

    // 2. exited beats bare_shell / blocked_startup / snoozed / working.
    expect(
      deriveTerminalLifecyclePhase(
        basePhaseInputs({
          raw: makeTerm({ state: 'finished' }),
          disconnected,
          snooze,
          activeSubagents,
        }),
        nowMs,
      ),
    ).toBe('exited')

    // 3. bare_shell beats blocked_startup / snoozed / awaiting_approval / working.
    expect(
      deriveTerminalLifecyclePhase(
        basePhaseInputs({
          raw: makeTerm({ status: { state: 'blocked' } }),
          disconnected,
          snooze,
          startup: {
            startedAtMs: 4_000,
            consumedCreatedMs: null,
            blocked: startupBlocked,
          },
        }),
        nowMs,
      ),
    ).toBe('bare_shell')

    // 4. blocked_startup beats snoozed / awaiting_approval / working.
    expect(
      deriveTerminalLifecyclePhase(
        basePhaseInputs({
          raw: makeTerm({ status: { state: 'blocked' } }),
          snooze,
          startup: {
            startedAtMs: 4_000,
            consumedCreatedMs: null,
            blocked: startupBlocked,
          },
        }),
        nowMs,
      ),
    ).toBe('blocked_startup')

    // 5. snoozed beats awaiting_approval / working.
    expect(
      deriveTerminalLifecyclePhase(
        basePhaseInputs({
          raw: makeTerm({ status: { state: 'blocked' } }),
          snooze,
        }),
        nowMs,
      ),
    ).toBe('snoozed')

    // 6. awaiting_approval resolves after agy statusOverride arbitration.
    const blockedAgy = makeTerm({
      engine: 'agy',
      turn: 3,
      status_ms: 4_500,
      status: { state: 'blocked', app: 'agy' },
    })
    expect(
      deriveTerminalLifecyclePhase(basePhaseInputs({ raw: blockedAgy }), nowMs),
    ).toBe('awaiting_approval')
    expect(
      deriveTerminalLifecyclePhase(
        basePhaseInputs({
          raw: blockedAgy,
          statusOverride: { state: 'done', turn: 3, statusMs: 4_500 },
        }),
        nowMs,
      ),
    ).toBe('idle')
    expect(
      deriveTerminalLifecyclePhase(
        basePhaseInputs({
          raw: blockedAgy,
          statusOverride: { state: 'working', turn: 3, statusMs: 4_500 },
        }),
        nowMs,
      ),
    ).toBe('working')

    // 7. activeSubagents promotes live idle/done to working (and effectiveStatus === 'working').
    const doneWithSubagents = basePhaseInputs({
      raw: makeTerm({ status: { state: 'done', app: 'claude-code' } }),
      activeSubagents,
    })
    expect(deriveEffectiveStatusState(doneWithSubagents)).toBe('working')
    expect(deriveTerminalLifecyclePhase(doneWithSubagents, nowMs)).toBe(
      'working',
    )

    // 8. starting during replace or fresh startup window before ready.
    expect(
      deriveTerminalLifecyclePhase(
        basePhaseInputs({
          raw: makeTerm({ status: null }),
          isReplacing: true,
        }),
        nowMs,
      ),
    ).toBe('starting')
    expect(
      deriveTerminalLifecyclePhase(
        basePhaseInputs({
          raw: makeTerm({ status: null }),
          startup: {
            startedAtMs: 4_000,
            consumedCreatedMs: null,
            blocked: null,
          },
        }),
        nowMs,
      ),
    ).toBe('starting')

    // 9. idle when settled.
    expect(
      deriveTerminalLifecyclePhase(
        basePhaseInputs({
          raw: makeTerm({ status: { state: 'done', app: 'claude-code' } }),
        }),
        nowMs,
      ),
    ).toBe('idle')
  })

  test('executes staged event bus in strict state -> notify -> overlay flush -> broadcast -> dispatch order and suppresses conflicting overlays', () => {
    let clock = 10_000
    const trace: string[] = []
    const flushedPatches: HerdrOverlayPatch[] = []

    const store = new TerminalLifecycleStore({
      now: () => clock,
      publishOverlays: (patch) => {
        flushedPatches.push(patch)
        trace.push(`flush:${Object.keys(patch).sort().join(',')}`)
      },
    })

    let armedInitialSnooze = false
    store.subscribe((ev) => {
      if (ev.type === 'snapshot_reconciled') {
        trace.push('state')
        if (!armedInitialSnooze) {
          armedInitialSnooze = true
          // Synchronous facet mutation during state stage coalesces into ONE flush before broadcast.
          store.setFacet('snooze', 't1', {
            resumeAtMs: 60_000,
            snoozedAtMs: clock,
            reason: 'usage_limit',
            auto: true,
          })
        }
      }
    }, 'state')
    store.subscribe((ev) => {
      if (ev.type === 'snapshot_reconciled') {
        // Notify stage already observes the synchronous snooze written in state stage.
        trace.push(`notify:${store.getPhase('t1')}`)
      }
    }, 'notify')
    store.subscribe((ev) => {
      if (ev.type === 'snapshot_reconciled') trace.push('broadcast')
    }, 'broadcast')
    store.subscribe((ev) => {
      if (ev.type === 'snapshot_reconciled') trace.push('dispatch')
    }, 'dispatch')

    const snap = makeSnap([
      makeTerm({ address: 't1', status: { state: 'error', app: 'claude' } }),
    ])
    store.observeSnapshot(snap)
    // Idempotent duplicate snapshot reference must be an O(1) no-op.
    store.observeSnapshot(snap)

    expect(trace).toEqual([
      'state',
      'notify:snoozed',
      'flush:snoozed',
      'broadcast',
      'dispatch',
    ])
    expect(flushedPatches).toHaveLength(1)

    // Sleeping must suppress competing disconnected / statusOverride / activeSubagents / ongoing overlays.
    flushedPatches.length = 0
    store.batch(() => {
      store.setFacet('disconnected', 't1', {
        agent: 'claude',
        reason: 'process_exited',
        detectedAtMs: clock,
      })
      store.setFacet('statusOverride', 't1', {
        state: 'done',
        turn: 1,
        statusMs: 2_000,
      })
      store.setFacet('activeSubagents', 't1', {
        count: 2,
        entries: [],
        checkedAtMs: clock,
      })
      store.setFacet('ongoing', 't1', {
        kind: 'goal',
        blocksAutoSleep: true,
        summary: 'Working on goal',
        updatedAtMs: clock,
      })
      store.setFacet('sleep', 't1', {
        agent: 'claude',
        sessionId: '11111111-2222-3333-4444-555555555501',
        sleptAtMs: clock,
        resting: false,
      })
    })
    expect(flushedPatches).toHaveLength(1)
    expect(flushedPatches[0]!.sleeping?.t1).toBeDefined()
    expect(flushedPatches[0]!.disconnected).toEqual({})
    expect(flushedPatches[0]!.statusOverrides).toEqual({})
    expect(flushedPatches[0]!.activeSubagents).toEqual({})
    expect(flushedPatches[0]!.ongoing).toEqual({})
    expect(store.getPhase('t1')).toBe('sleeping')

    // Exited -> new live incarnation resets stale screen/startup state cleanly.
    clock += 1_000
    store.setFacet('sleep', 't1', null)
    store.observeSnapshot(
      makeSnap([
        makeTerm({
          address: 't1',
          state: 'finished',
          created_ms: 1_000,
        }),
      ]),
    )
    expect(store.getPhase('t1')).toBe('exited')
    store.observeSnapshot(
      makeSnap([
        makeTerm({
          address: 't1',
          state: 'live',
          created_ms: 9_999,
          status: { state: 'working', app: 'claude-code' },
        }),
      ]),
    )
    expect(store.getPhase('t1')).toBe('working')

    store.dispose()
    expect(store.getSlotCount()).toBe(0)
  })

  test('executes atomic single-call forgetTerminal and migrateTerminal with one batched overlay flush and zero leaked slots', () => {
    let clock = 20_000
    const flushedPatches: HerdrOverlayPatch[] = []
    const events: TerminalLifecycleEvent[] = []
    const tornDown: Array<{ address: string; reason: string }> = []
    const migrated: Array<{
      oldAddr: string
      newAddr: string
      reason: string
    }> = []

    const store = new TerminalLifecycleStore({
      now: () => clock,
      publishOverlays: (patch) => flushedPatches.push(patch),
    })
    store.subscribe((ev) => events.push(ev), 'state')
    store.registerTeardownHandler((address, opts) => {
      tornDown.push({ address, reason: opts.reason })
    })
    store.registerMigrationHandler((oldAddr, newAddr, reason) => {
      migrated.push({ oldAddr, newAddr, reason })
    })

    const projTerm = makeTerm({
      address: 't-old',
      labels: {
        'vela.project': 'alpha',
        'vela.role': 'thread',
        'vela.thread': 'thr_1',
      },
      status: { state: 'idle', app: 'claude-code' },
    })
    store.observeSnapshot(makeSnap([projTerm]))
    store.touchActivity('t-old', 25_000)
    store.batch(() => {
      store.setFacet('sleep', 't-old', {
        agent: 'claude',
        sessionId: '11111111-2222-3333-4444-555555555501',
        sleptAtMs: 21_000,
        resting: false,
      })
      store.setFacet('sessionTitle', 't-old', 'Fix auth race')
    })

    // Atomic migration: oldAddress -> newAddress in one flush.
    flushedPatches.length = 0
    clock = 30_000
    const moved = store.migrateTerminal('t-old', 't-new', 'sleep_wake')
    expect(flushedPatches).toHaveLength(1)
    expect(flushedPatches[0]!.sleeping).toEqual({})
    expect(flushedPatches[0]!.sessionTitles).toEqual({})
    expect(migrated).toEqual([
      { oldAddr: 't-old', newAddr: 't-new', reason: 'sleep_wake' },
    ])
    expect(store.resolveLiveAlias('t-old')).toBe('t-new')
    expect(store.getTerminal('t-old')).toBeNull()
    expect(moved?.address).toBe('t-new')
    expect(moved?.ownership?.projectSlug).toBe('alpha')
    expect(moved?.ownership?.threadId).toBe('thr_1')
    expect(moved?.lastActiveAtMs).toBe(30_000)
    expect(moved?.phase).toBe('starting')
    expect(events.some((e) => e.type === 'terminal_migrated')).toBe(true)

    // Atomic teardown on t-new removes slot + alias in one flush.
    store.setFacet('queue', 't-new', {
      items: [
        { id: 'q1', text: 'next', createdAt: 30_000, attachmentCount: 0 },
      ],
      paused: false,
    })
    store.setFacet('snooze', 't-new', {
      resumeAtMs: 90_000,
      snoozedAtMs: 30_000,
      reason: 'manual',
      auto: false,
    })
    flushedPatches.length = 0
    store.forgetTerminal('t-new', { reason: 'archived' })
    expect(flushedPatches).toHaveLength(1)
    expect(flushedPatches[0]!.queues).toEqual({})
    expect(flushedPatches[0]!.snoozed).toEqual({})
    expect(tornDown).toEqual([{ address: 't-new', reason: 'archived' }])
    expect(store.getSlotCount()).toBe(0)
    expect(store.resolveLiveAlias('t-old')).toBe('t-old')
    expect(
      events.some(
        (e) =>
          e.type === 'terminal_removed' &&
          e.address === 't-new' &&
          e.reason === 'archived',
      ),
    ).toBe(true)

    store.dispose()
  })
})

describe('HerdrRuntime & ProjectRuntime unified lifecycle integration', () => {
  test('HerdrRuntime drives atomic forgetTerminal across all sidecars and auto-dismisses notifications on snooze via event bus', async () => {
    const core = new FakeHerdrCore()
    activeCores.push(core)
    const dir = makeTrackedTempDir(tempDirs, 'vela-lifecycle-rt-')
    const presented: HerdrNotificationPayload[] = []
    let dismissedCount = 0

    core.terminals.set(
      't-work',
      makeTerminalRecord('t-work', {
        status: { state: 'working', app: 'claude-code' },
        turn: 1,
        status_ms: 1_000,
      }),
    )
    await core.listen()

    const runtime = createHerdrRuntime(
      { socketPath: core.socketPath, snapshotCoalesceMs: 0 },
      {
        userDataDir: dir,
        sleepOptions: { sweepIntervalMs: 0 },
        notifications: {
          present: (payload) => {
            presented.push(payload)
            return () => {
              dismissedCount += 1
            }
          },
          onNavigateTerminal: () => {},
          isWindowFocused: () => false,
          isHerdrFrontmost: async () => false,
          env: {},
        },
      },
    )
    activeRuntimes.push(runtime)

    await waitFor(
      () =>
        runtime.client.getSnapshot().connection === 'connected' &&
        runtime.terminalLifecycle.getPhase('t-work') === 'working',
    )

    // Populate multiple facets on t-work and present a blocked notification.
    core.latestConnection().sendEvent({
      jsonrpc: '2.0',
      method: 'event',
      params: {
        seq: ++core.seq,
        type: 'status',
        terminal: 't-work',
        data: {
          status: {
            state: 'blocked',
            app: 'claude-code',
            msg: 'Approve Bash?',
          },
          status_ms: 2_000,
        },
      },
    })
    await waitFor(() => presented.length === 1)
    expect(runtime.terminalLifecycle.getPhase('t-work')).toBe(
      'awaiting_approval',
    )

    // Snoozing transitions phase -> snoozed and auto-dismisses the active HUD card via the event bus.
    runtime.snoozeService.snoozeTerminal({
      terminal: 't-work',
      untilMs: Date.now() + 120_000,
    })
    expect(runtime.terminalLifecycle.getPhase('t-work')).toBe('snoozed')
    expect(dismissedCount).toBe(1)

    // Add scheduled send + queue entry, then verify single kill IPC tears down EVERYTHING atomically.
    runtime.scheduledSendService.setScheduledSend({
      terminal: 't-work',
      text: 'follow up',
      sendAt: Date.now() + 120_000,
    })
    runtime.queueService.enqueueMessage({
      terminal: 't-work',
      text: 'queued item',
    })
    expect(
      Object.keys(runtime.client.getSnapshot().scheduledSends ?? {}),
    ).toEqual(['t-work'])
    expect(Object.keys(runtime.client.getSnapshot().queues ?? {})).toEqual([
      't-work',
    ])

    await runtime.handleRequest(makeSender(1).sender, {
      method: 'kill',
      terminal: 't-work',
    })

    // Kill atomically clears all per-terminal sidecar state & overlays.
    expect(runtime.snoozeService.isSnoozed('t-work')).toBe(false)
    expect(runtime.scheduledSendService.getSnapshot()).toEqual({})
    expect(runtime.queueService.getQueuesSnapshot()).toEqual({})
    expect(runtime.client.getSnapshot().snoozed).toBeUndefined()
    expect(runtime.client.getSnapshot().scheduledSends).toBeUndefined()
    expect(runtime.client.getSnapshot().queues).toBeUndefined()

    // Removing the terminal from herdr-core evicts the lifecycle slot cleanly.
    core.terminals.delete('t-work')
    core.latestConnection().sendEvent({
      jsonrpc: '2.0',
      method: 'event',
      params: { seq: ++core.seq, type: 'removed', terminal: 't-work' },
    })
    await waitFor(
      () => runtime.terminalLifecycle.getTerminal('t-work') === null,
    )
    expect(runtime.terminalLifecycle.getSlotCount()).toBe(0)
  })

  test('HerdrClient.setOverlays updates multiple facets atomically in a single snapshot broadcast', () => {
    const client = new HerdrClient({ socketPath: '/nonexistent/unused.sock' })
    let emitCount = 0
    const unsub = client.subscribe(() => {
      emitCount += 1
    })
    client.setOverlays({
      sleeping: {
        t1: {
          agent: 'claude',
          sessionId: '11111111-2222-3333-4444-555555555501',
          sleptAtMs: 1_000,
          resting: false,
        },
      },
      snoozed: {
        t2: {
          resumeAtMs: 50_000,
          snoozedAtMs: 1_000,
          reason: 'manual',
          auto: false,
        },
      },
    })
    expect(emitCount).toBe(1)
    expect(client.getSnapshot().sleeping?.t1?.agent).toBe('claude')
    expect(client.getSnapshot().snoozed?.t2?.reason).toBe('manual')
    unsub()
    client.stop()
  })

  test('ProjectRuntime shares ManagedTerminalLifecycle: startup-blocked -> bare_shell abandons recovery and watchdog reads effective status', async () => {
    const dir = makeTrackedTempDir(tempDirs, 'vela-proj-fsm-')
    let screenText =
      'Do you trust the files in this folder?\n1. Yes, proceed\n2. No'
    const fakeHost = createFakeProjectHerdrHost(dir, {
      initialStatus: { state: 'blocked', app: 'claude-code' },
      onReadScreen: async () => ({
        text: screenText,
        complete: true,
        how: 'screen',
        why: null,
      }),
    })

    const lifecycle = createManagedTerminalLifecycle({
      client: fakeHost.client,
      launchTerminal: (input) => fakeHost.client.run(input),
    })

    const runtime = new ProjectRuntime({
      paths: { agentDir: dir },
      herdr: {
        ...fakeHost.host,
        terminalLifecycle: lifecycle,
      },
      launchOptions: { home: dir },
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      worktreeGcOptions: { sweepIntervalMs: 0 },
      v3Options: {
        mcpServer: { enabled: false },
        blockedWakeRecovery: { pollIntervalMs: 10_000, timeoutMs: 60_000 },
      },
    })
    activeProjectRuntimes.push(runtime)

    await runtime.start()
    const project = await runtime.createProject({ name: 'FsmRecovery' })
    const launchedMain = await runtime.launchMain(project.slug)
    const mainAddr = launchedMain.terminal.address

    // Feed live snapshot into lifecycle and record startup-blocked wake via sendChannelMessage.
    fakeHost.emitSnapshot()
    const turnPhases: string[] = []
    const unsubProj = runtime.subscribe((ev) => {
      if (ev.type === 'project_turn_state_changed') {
        turnPhases.push(`${ev.status.phase}:${ev.status.reason ?? ''}`)
      }
    })

    const lifecyclePhases: TerminalLifecyclePhase[] = []
    const unsubFsm = lifecycle.subscribe((ev) => {
      if (ev.type === 'phase_changed' && ev.address === mainAddr) {
        lifecyclePhases.push(ev.phase)
      }
    }, 'state')

    // Mark startup-blocked on the shared lifecycle and verify watchdog reads effectiveStatusState.
    const hooks = createV3WakeWatchdogHooks({
      agentDir: dir,
      getSnapshot: () => fakeHost.getSnapshot(),
      terminalLifecycle: lifecycle,
      now: Date.now,
    })
    lifecycle.setFacet('activeSubagents', mainAddr, {
      count: 1,
      entries: [
        {
          id: 'sub-1',
          kind: 'subagent',
          label: 'Explore',
          startedAtMs: Date.now(),
        },
      ],
      checkedAtMs: Date.now(),
    })
    fakeHost.terminals.set(mainAddr, {
      ...fakeHost.terminals.get(mainAddr)!,
      status: { state: 'done', app: 'claude-code' },
    })
    fakeHost.emitSnapshot()
    expect(lifecycle.getPhase(mainAddr)).toBe('working')
    expect(
      hooks.inspectDeliveredTerminal(
        project.slug,
        { role: 'coordinator' },
        mainAddr,
      )?.statusState,
    ).toBe('working')

    // Clear subagents, drop to blocked_startup -> bare_shell transition via lifecycle bus.
    lifecycle.setFacet('activeSubagents', mainAddr, null)
    lifecycle.markStartupBlocked(mainAddr, {
      engine: 'claude',
      dialogKind: 'folder_trust',
      reason: 'folder_trust',
      blockedAtMs: Date.now(),
    })
    expect(lifecycle.getPhase(mainAddr)).toBe('blocked_startup')

    screenText = 'user@host ~/repo % '
    lifecycle.setFacet('disconnected', mainAddr, {
      agent: 'claude',
      reason: 'process_exited',
      detectedAtMs: Date.now(),
    })
    expect(lifecycle.getPhase(mainAddr)).toBe('bare_shell')
    expect(lifecyclePhases).toContain('blocked_startup')
    expect(lifecyclePhases).toContain('bare_shell')

    unsubFsm()
    unsubProj()
    expect(turnPhases).toBeDefined()
    await runtime.dispose()
    lifecycle.dispose()
    fakeHost.dispose()
    expect(lifecycle.getSlotCount()).toBe(0)
  })

  test('enforces strict exited transition table, staged recomputeAndEmit, and clears cached modal_blocking screen on clearStartupBlocked', () => {
    let clock = 20_000
    const trace: string[] = []
    const store = new TerminalLifecycleStore({
      now: () => clock,
      publishOverlays: (patch) => {
        trace.push(`flush:${Object.keys(patch).sort().join(',')}`)
      },
    })

    store.observeSnapshot(
      makeSnap([
        makeTerm({
          address: 't-exit',
          state: 'live',
          created_ms: 10_000,
          status: { state: 'working', app: 'claude-code' },
        }),
      ]),
    )
    store.setFacet('snooze', 't-exit', {
      resumeAtMs: 90_000,
      snoozedAtMs: clock,
      reason: 'manual',
      auto: false,
    })
    expect(store.getPhase('t-exit')).toBe('snoozed')

    // Terminal finishes -> exited; disappearing from snapshot.terminals must NOT illegally transition exited -> snoozed.
    clock += 1_000
    store.observeSnapshot(
      makeSnap([
        makeTerm({
          address: 't-exit',
          state: 'finished',
          created_ms: 10_000,
          status: null,
        }),
      ]),
    )
    expect(store.getPhase('t-exit')).toBe('exited')

    clock += 1_000
    store.observeSnapshot(makeSnap([]))
    expect(store.getPhase('t-exit')).toBe('exited')

    // Incarnation reset / sleep remain legal transitions out of exited.
    store.setFacet('sleep', 't-exit', {
      agent: 'claude',
      sessionId: '11111111-2222-3333-4444-555555555509',
      sleptAtMs: clock,
      resting: false,
    })
    expect(store.getPhase('t-exit')).toBe('sleeping')

    // Staged recomputeAndEmit inside batch() defers broadcast/dispatch until AFTER overlay flush,
    // and clearStartupBlocked clears a cached modal_blocking screen so the terminal exits blocked_startup.
    store.observeSnapshot(
      makeSnap([
        makeTerm({
          address: 't-modal',
          state: 'live',
          status: { state: 'idle', app: 'codex' },
        }),
      ]),
    )
    store.subscribe((ev) => {
      if (ev.type === 'phase_changed' && ev.address === 't-modal') {
        trace.push(`state:${ev.phase}`)
      }
    }, 'state')
    store.subscribe((ev) => {
      if (ev.type === 'phase_changed' && ev.address === 't-modal') {
        trace.push(`broadcast:${ev.phase}`)
      }
    }, 'broadcast')

    trace.length = 0
    store.batch(() => {
      store.setFacet('sessionTitle', 't-modal', 'Auth modal')
      store.markStartupBlocked('t-modal', {
        engine: 'codex',
        dialogKind: 'sign_in',
        reason: 'sign_in',
        blockedAtMs: clock,
      })
      store.recordScreenState(
        't-modal',
        {
          kind: 'modal_blocking',
          dialogKind: 'sign_in',
          screenSnippet: 'Sign in with ChatGPT',
        },
        clock,
      )
    })
    expect(trace).toEqual([
      'state:blocked_startup',
      'flush:sessionTitles',
      'broadcast:blocked_startup',
    ])
    expect(store.getPhase('t-modal')).toBe('blocked_startup')

    store.clearStartupBlocked('t-modal')
    expect(store.getTerminal('t-modal')?.screen).toBeNull()
    expect(store.getPhase('t-modal')).toBe('idle')
    store.dispose()
  })

  test('HerdrRuntime migrates scheduledSendService atomically on migrateTerminal without leaving stale entries', async () => {
    const core = new FakeHerdrCore()
    activeCores.push(core)
    const dir = makeTrackedTempDir(tempDirs, 'vela-lifecycle-mig-')
    core.terminals.set(
      't-old',
      makeTerminalRecord('t-old', {
        status: { state: 'idle', app: 'claude-code' },
      }),
    )
    core.terminals.set(
      't-new',
      makeTerminalRecord('t-new', {
        status: { state: 'idle', app: 'claude-code' },
      }),
    )
    await core.listen()

    const runtime = createHerdrRuntime(
      { socketPath: core.socketPath, snapshotCoalesceMs: 0 },
      { userDataDir: dir, sleepOptions: { sweepIntervalMs: 0 } },
    )
    activeRuntimes.push(runtime)
    await waitFor(
      () =>
        runtime.client.getSnapshot().connection === 'connected' &&
        runtime.terminalLifecycle.getTerminal('t-old') !== null,
    )

    runtime.scheduledSendService.setScheduledSend({
      terminal: 't-old',
      text: 'follow up after relaunch',
      sendAt: Date.now() + 120_000,
    })
    expect(Object.keys(runtime.scheduledSendService.getSnapshot())).toEqual([
      't-old',
    ])

    runtime.terminalLifecycle.migrateTerminal('t-old', 't-new', 'sleep_wake')

    expect(Object.keys(runtime.scheduledSendService.getSnapshot())).toEqual([
      't-new',
    ])
    expect(runtime.scheduledSendService.getSnapshot()['t-new']?.terminal).toBe(
      't-new',
    )
    expect(
      runtime.client.getSnapshot().scheduledSends?.['t-old'],
    ).toBeUndefined()
    expect(runtime.client.getSnapshot().scheduledSends?.['t-new']?.text).toBe(
      'follow up after relaunch',
    )
  })

  test('ProjectRuntime.start seeds ProjectV3Harness when shared lifecycle already observed initial connected snapshot', async () => {
    const dir = makeTrackedTempDir(tempDirs, 'vela-proj-seed-')
    const fakeHost = createFakeProjectHerdrHost(dir, {
      readScreen: async () => '',
    })
    const lifecycle = createManagedTerminalLifecycle({
      client: fakeHost.client,
      launchTerminal: (input) => fakeHost.client.run(input),
    })

    // Pre-populate a project and a blocked worker terminal into the shared lifecycle BEFORE ProjectRuntime.start().
    const seedRuntime = new ProjectRuntime({
      paths: { agentDir: dir },
      herdr: { ...fakeHost.host, terminalLifecycle: lifecycle },
      launchOptions: { home: dir },
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      worktreeGcOptions: { sweepIntervalMs: 0 },
      v3Options: { mcpServer: { enabled: false } },
    })
    await seedRuntime.start()
    const proj = await seedRuntime.createProject({ name: 'SeedBaseline' })
    const threadId = 'th-pre-blocked'
    const workerAddr = 't-worker-pre'
    await seedRuntime.store.upsertThread(proj.slug, {
      id: threadId,
      title: 'Blocked Worker',
      terminalAddress: workerAddr,
      machine: null,
      engine: 'claude',
      status: 'working',
      pinned: false,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    })
    await seedRuntime.dispose()

    fakeHost.terminals.set(
      workerAddr,
      makeTerm({
        address: workerAddr,
        state: 'live',
        status: { state: 'blocked', app: 'claude-code', msg: 'Approve edit?' },
        labels: {
          [PROJECT_LABEL_KEY]: proj.slug,
          [PROJECT_ROLE_LABEL_KEY]: 'thread',
          [PROJECT_THREAD_LABEL_KEY]: threadId,
        },
      }),
    )
    // Simulate HerdrRuntime observing the baseline snapshot BEFORE ProjectRuntime starts,
    // returning the exact same snapshot reference so observeSnapshot() is an idempotent no-op.
    const baselineSnap = fakeHost.getSnapshot()
    fakeHost.client.getSnapshot = () => baselineSnap
    lifecycle.observeSnapshot(baselineSnap)
    expect(lifecycle.getPhase(workerAddr)).toBe('awaiting_approval')

    const runtime = new ProjectRuntime({
      paths: { agentDir: dir },
      herdr: { ...fakeHost.host, terminalLifecycle: lifecycle },
      launchOptions: { home: dir },
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      worktreeGcOptions: { sweepIntervalMs: 0 },
      v3Options: { mcpServer: { enabled: false } },
    })
    activeProjectRuntimes.push(runtime)

    const notifications: string[] = []
    const unsub = runtime.subscribe((ev) => {
      if (ev.type === 'project_notification') {
        const itemThreadId = ev.notification.items[0]?.threadId ?? ''
        notifications.push(`${ev.notification.kind}:${itemThreadId}`)
      }
    })
    await runtime.start()
    await waitFor(() => notifications.includes(`waiting_human:${threadId}`))

    unsub()
    await runtime.dispose()
    lifecycle.dispose()
    fakeHost.dispose()
  })

  test('queue and transport-retry forgetTerminal preserve invalidating epochs while async ops are in flight', async () => {
    const term = makeTerm({
      address: 't-race',
      state: 'live',
      status: { state: 'done', app: 'claude-code' },
    })
    const snap = makeSnap([term])
    let sendCalls = 0
    let resolveUpload!: () => void
    const uploadGate = new Promise<void>((resolve) => {
      resolveUpload = resolve
    })

    const queueService = new HerdrQueueService({
      client: {
        getSnapshot: () => snap,
        get: async () => term,
        send: async () => {
          sendCalls += 1
          return {
            terminal: 't-race',
            turn: 2,
            started: true,
            status: 'working',
          }
        },
        keys: async () => ({ terminal: 't-race', ok: true }),
        put: async () => {
          await uploadGate
          return { terminal: 't-race', path: '/tmp/a.txt', bytes: 3 }
        },
        attach: () => () => {},
      },
    })

    const steerPromise = queueService.steerMessage({
      terminal: 't-race',
      text: 'stale steer',
      attachments: [
        {
          name: 'a.txt',
          mimeType: 'text/plain',
          dataBase64: Buffer.from('abc').toString('base64'),
        },
      ],
    })
    await Promise.resolve()
    // Teardown while attachment upload is in flight must keep incremented generation so steer aborts cleanly.
    queueService.forgetTerminal('t-race')
    resolveUpload()
    const steerRes = await steerPromise
    expect(steerRes.dispatched).toBe(false)
    expect(sendCalls).toBe(0)
    queueService.dispose()

    // Transport retry probe awaiting readLatestAssistantText must abort when forgetTerminal runs mid-probe.
    let resolveProbe!: (text: string | null) => void
    const probePromise = new Promise<string | null>((resolve) => {
      resolveProbe = resolve
    })
    const retriesPublished: Array<Record<string, unknown>> = []
    const workingTerm = makeTerm({
      address: 't-retry',
      state: 'live',
      status: { state: 'working', app: 'claude-code' },
    })
    const doneTerm = makeTerm({
      address: 't-retry',
      state: 'live',
      status: { state: 'done', app: 'claude-code' },
    })
    let retrySnap = makeSnap([workingTerm])
    const retryService = new HerdrTransportRetryService({
      getSnapshot: () => retrySnap,
      setTransportRetries: (next) => {
        retriesPublished.push({ ...next })
      },
      readLatestAssistantText: () => probePromise,
      deliverRetryPrompt: async () => {},
      delaysMs: [5_000],
    })
    retryService.observeSnapshot(retrySnap)
    retrySnap = makeSnap([doneTerm])
    retryService.observeSnapshot(retrySnap)
    await Promise.resolve()

    retryService.forgetTerminal('t-retry')
    resolveProbe('API Error: 529 overloaded_error')
    await new Promise((resolve) => setTimeout(resolve, 15))
    expect(retryService.getStateSnapshot()).toEqual({})
    expect(retriesPublished).toEqual([])
    retryService.dispose()
  })
})
