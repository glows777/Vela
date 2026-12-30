import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HerdrClientPresence } from '../../src/main/herdr/client-presence.ts'
import { ProjectChannelStore } from '../../src/main/projects/channel-store.ts'
import {
  computeUserPresenceState,
  formatElapsedDuration,
  formatWakeContextHeader,
  PROJECT_PRESENCE_ACTIVE_WINDOW_MS,
  PROJECT_PRESENCE_AWAY_THRESHOLD_MS,
  ProjectPresenceTracker,
} from '../../src/main/projects/presence.ts'
import { ProjectStore } from '../../src/main/projects/store.ts'
import {
  DEFAULT_CATCH_UP_WAKE_MS,
  DEFAULT_MAX_UNCLOSED_TURN_NUDGES,
  DEFAULT_QUIET_DRAFT_POLL_MS,
  DEFAULT_QUIET_WAKE_MS,
  DEFAULT_TIME_LIMIT_WAKE_MS,
  type ProjectNoReplyReason,
  type ProjectWakePacket,
  ProjectWakeScheduler,
  UNCLOSED_TURN_NUDGE_TEXT,
  type UnrecoverableTurnFailure,
  type WakeTimerDriver,
  type WakeTimerHandle,
} from '../../src/main/projects/wake-scheduler.ts'
import type { ProjectTurnStatus } from '../../src/shared/projects.ts'

/** Deterministic virtual clock + timer scheduler (zero wall-clock flakiness). */
class FakeClock {
  nowMs: number
  private nextId = 1
  private readonly queue = new Map<number, { fireAt: number; fn: () => void }>()

  constructor(startMs = 1_700_000_000_000) {
    this.nowMs = startMs
  }

  readonly now = (): number => this.nowMs

  readonly timers: WakeTimerDriver = {
    setTimeout: (fn, delayMs) => {
      const id = this.nextId++
      this.queue.set(id, { fireAt: this.nowMs + Math.max(0, delayMs), fn })
      return id as unknown as WakeTimerHandle
    },
    clearTimeout: (handle) => {
      this.queue.delete(handle as unknown as number)
    },
  }

  activeCount(): number {
    return this.queue.size
  }

  async advance(ms: number): Promise<void> {
    const target = this.nowMs + ms
    for (;;) {
      let earliestId: number | null = null
      let earliestAt = Number.POSITIVE_INFINITY
      for (const [id, item] of this.queue) {
        if (item.fireAt <= target && item.fireAt < earliestAt) {
          earliestAt = item.fireAt
          earliestId = id
        }
      }
      if (earliestId === null) break
      const item = this.queue.get(earliestId)!
      this.queue.delete(earliestId)
      this.nowMs = item.fireAt
      item.fn()
      // Flush async timer callback microtasks before checking the next due timer.
      for (let i = 0; i < 6; i++) await Promise.resolve()
    }
    this.nowMs = target
    for (let i = 0; i < 4; i++) await Promise.resolve()
  }
}

const scratchDirs: string[] = []
const activeSchedulers: ProjectWakeScheduler[] = []

afterEach(() => {
  while (activeSchedulers.length > 0) {
    activeSchedulers.pop()!.dispose()
  }
  while (scratchDirs.length > 0) {
    rmSync(scratchDirs.pop()!, { recursive: true, force: true })
  }
})

function makeScheduler(opts?: {
  clock?: FakeClock
  presence?: ProjectPresenceTracker
  deliverWake?: (packet: ProjectWakePacket) => Promise<void> | void
  onUnrecoverableTurnFailure?: (
    failure: UnrecoverableTurnFailure,
  ) => Promise<void> | void
  onError?: (error: Error) => void
}) {
  const clock = opts?.clock ?? new FakeClock()
  const delivered: ProjectWakePacket[] = []
  const failures: UnrecoverableTurnFailure[] = []
  const errors: Error[] = []
  const presence =
    opts?.presence ?? new ProjectPresenceTracker({ now: clock.now })
  const scheduler = new ProjectWakeScheduler({
    presenceTracker: presence,
    now: clock.now,
    timers: clock.timers,
    deliverWake: async (packet) => {
      delivered.push(packet)
      await opts?.deliverWake?.(packet)
    },
    onUnrecoverableTurnFailure: async (failure) => {
      failures.push(failure)
      await opts?.onUnrecoverableTurnFailure?.(failure)
    },
    onError: (err) => {
      errors.push(err)
      opts?.onError?.(err)
    },
  })
  activeSchedulers.push(scheduler)
  return { clock, presence, scheduler, delivered, failures, errors }
}

describe('ProjectPresenceTracker & 3-state presence', () => {
  test('enforces exact 1:1 3-state timing boundaries (<60s active, draft active, 1-30m present, >=30m away) and formats dynamic Wake headers', async () => {
    const base = 1_700_000_000_000

    expect(
      computeUserPresenceState({
        nowMs: base,
        lastHumanChannelMessageAt: null,
        lastHumanAnyMessageAt: null,
        hasMainDraft: false,
      }),
    ).toBe('away')
    expect(
      computeUserPresenceState({
        nowMs: base,
        lastHumanChannelMessageAt: null,
        lastHumanAnyMessageAt: null,
        hasMainDraft: true,
      }),
    ).toBe('active_conversation')
    expect(
      computeUserPresenceState({
        nowMs: base + PROJECT_PRESENCE_ACTIVE_WINDOW_MS - 1,
        lastHumanChannelMessageAt: base,
        lastHumanAnyMessageAt: base,
        hasMainDraft: false,
      }),
    ).toBe('active_conversation')
    expect(
      computeUserPresenceState({
        nowMs: base + PROJECT_PRESENCE_ACTIVE_WINDOW_MS,
        lastHumanChannelMessageAt: base,
        lastHumanAnyMessageAt: base,
        hasMainDraft: false,
      }),
    ).toBe('present')
    expect(
      computeUserPresenceState({
        nowMs: base + PROJECT_PRESENCE_AWAY_THRESHOLD_MS - 1,
        lastHumanChannelMessageAt: base,
        lastHumanAnyMessageAt: base,
        hasMainDraft: false,
      }),
    ).toBe('present')
    expect(
      computeUserPresenceState({
        nowMs: base + PROJECT_PRESENCE_AWAY_THRESHOLD_MS,
        lastHumanChannelMessageAt: base,
        lastHumanAnyMessageAt: base,
        hasMainDraft: false,
      }),
    ).toBe('away')
    // Recent thread speech keeps user Present even if channel speech was > 30m ago
    expect(
      computeUserPresenceState({
        nowMs: base + 45 * 60_000,
        lastHumanChannelMessageAt: base,
        lastHumanAnyMessageAt: base + 40 * 60_000,
        hasMainDraft: false,
      }),
    ).toBe('present')

    expect(formatElapsedDuration(42_000)).toBe('42s')
    expect(formatElapsedDuration(12 * 60_000 + 5_000)).toBe('12m 5s')
    expect(formatElapsedDuration(75 * 60_000)).toBe('1h 15m')

    // End-to-end integration with ProjectChannelStore + HerdrClientPresence
    const agentDir = mkdtempSync(join(tmpdir(), 'vela-pres-'))
    scratchDirs.push(agentDir)
    const clock = new FakeClock(base)
    const store = new ProjectStore({ agentDir, env: {} })
    const proj = await store.createProject({ name: 'Presence Demo' })
    const channelStore = new ProjectChannelStore({
      agentDir,
      env: {},
      store,
      now: clock.now,
    })
    const clientPresence = new HerdrClientPresence()
    let focused = true

    const tracker = new ProjectPresenceTracker({
      channelStore,
      clientPresence,
      isWindowFocused: () => focused,
      resolveProjectBindings: () => ({
        mainTerminalAddress: 't_main',
        threads: [{ id: 'thr_1', terminalAddress: 't_thr1' }],
      }),
      now: clock.now,
    })

    const m1 = await channelStore.appendMessage(proj.slug, {
      target: 'channel',
      author: { kind: 'human' },
      content: 'Start Slice 3',
    })
    clientPresence.setActiveTerminal(1, 't_thr1')

    const snapActive = await tracker.getPresenceSnapshot(proj.slug)
    expect(snapActive.state).toBe('active_conversation')
    expect(snapActive.lastHumanChannelMessageId).toBe(m1.id)
    expect(snapActive.userActiveThreadId).toBe('thr_1')
    expect(snapActive.recentChannelCount).toBe(1)

    // Unfocused window clears userActiveThreadId
    focused = false
    expect(
      (await tracker.getPresenceSnapshot(proj.slug)).userActiveThreadId,
    ).toBeNull()
    focused = true

    // Advance 90s -> Present; draft in Main pulls back into active_conversation
    clock.nowMs += 90_000
    expect((await tracker.getPresenceSnapshot(proj.slug)).state).toBe('present')
    clientPresence.setDraftTerminals(1, ['t_main'])
    const snapDraft = await tracker.getPresenceSnapshot(proj.slug)
    expect(snapDraft.state).toBe('active_conversation')
    expect(snapDraft.hasMainDraft).toBe(true)

    const header = formatWakeContextHeader(snapDraft, 'thread_message', {
      nowMs: clock.nowMs,
      heldSinceMs: base,
      heldUpdateCount: 2,
    })
    expect(header).toContain('[Wake Context — applies to this wake turn only]')
    expect(header).toContain(
      `current_time: ${new Date(clock.nowMs).toISOString()}`,
    )
    expect(header).toContain('wake_reason: thread_message')
    expect(header).toContain(
      'user_presence: active_conversation (main composer draft active)',
    )
    expect(header).toContain(`message_id: ${m1.id}`)
    expect(header).toContain('user_active_thread: thr_1')
    expect(header).toContain('recent_message_counts: channel=1;')
    expect(header).toContain('pending_held_updates=2')

    // Clear draft + advance past 30m -> Away
    clientPresence.setDraftTerminals(1, [])
    clock.nowMs += PROJECT_PRESENCE_AWAY_THRESHOLD_MS
    expect((await tracker.getPresenceSnapshot(proj.slug)).state).toBe('away')
  })
})

describe('ProjectWakeScheduler', () => {
  test('serializes Coordinator wakes and coalesces concurrent Thread messages into the next Wake packet', async () => {
    const { clock, scheduler, delivered } = makeScheduler()
    scheduler.presence.recordHumanMessage('demo', {
      target: 'channel',
      messageId: 'msg_u1',
      timestamp: clock.nowMs - 120_000, // Present
    })

    // First thread message delivers immediately and marks Coordinator in-flight
    await scheduler.enqueueThreadMessageWake({
      projectSlug: 'demo',
      threadId: 'thr_a',
      threadTitle: 'Parser',
      messageId: 'msg_t1',
      content: 'Finished parser tests',
      attachedOutputs: [
        { kind: 'file', label: 'Parser diff', pathOrUrl: 'src/parser.ts' },
      ],
    })
    expect(delivered).toHaveLength(1)
    expect(delivered[0]!.reason).toBe('thread_message')
    expect(delivered[0]!.text).toContain('Finished parser tests')
    expect(delivered[0]!.text).toContain('Parser diff')
    expect(
      scheduler.getInFlightWake('demo', { role: 'coordinator' })?.turnClosed,
    ).toBe(false)

    // Two more thread messages arrive while Coordinator is still in-flight -> queued, NOT delivered yet
    await scheduler.enqueueThreadMessageWake({
      projectSlug: 'demo',
      threadId: 'thr_b',
      threadTitle: 'UI',
      messageId: 'msg_t2',
      content: 'UI build green',
    })
    await scheduler.enqueueThreadMessageWake({
      projectSlug: 'demo',
      threadId: 'thr_c',
      threadTitle: 'Docs',
      messageId: 'msg_t3',
      content: 'Docs updated',
    })
    expect(delivered).toHaveLength(1)

    // Closing the first turn drains BOTH queued messages coalesced into one Wake packet
    await scheduler.recordToolTurnClose(
      'demo',
      { role: 'coordinator' },
      { kind: 'no_reply_needed', reason: 'nothing_to_add' },
    )
    expect(delivered).toHaveLength(2)
    expect(delivered[1]!.items).toHaveLength(2)
    expect(delivered[1]!.items.map((i) => i.threadId)).toEqual([
      'thr_b',
      'thr_c',
    ])
    expect(delivered[1]!.text).toContain('UI build green')
    expect(delivered[1]!.text).toContain('Docs updated')
  })

  test('routes relay and cross-turn external event wakes directly to target Thread without waking Coordinator', async () => {
    const { scheduler, delivered } = makeScheduler()

    await scheduler.enqueueRelayWake({
      projectSlug: 'demo',
      threadId: 'thr_pr',
      messageId: 'msg_r1',
      content: 'Fix CI lint error',
      quotedMessageId: 'msg_orig',
      quotedMessage: {
        id: 'msg_orig',
        authorKind: 'human',
        content: 'Please land PR #42 cleanly',
        timestamp: 1_700_000_000_000,
      },
    })
    expect(delivered).toHaveLength(1)
    expect(delivered[0]!.target).toEqual({ role: 'thread', threadId: 'thr_pr' })
    expect(delivered[0]!.reason).toBe('relay')
    expect(delivered[0]!.text).toContain('Please land PR #42 cleanly')

    await scheduler.recordToolTurnClose(
      'demo',
      { role: 'thread', threadId: 'thr_pr' },
      { kind: 'post_message', target: 'thr_pr', lastMessage: true },
    )

    await scheduler.enqueueEventWake({
      projectSlug: 'demo',
      threadId: 'thr_pr',
      eventKind: 'ci_status',
      summary: 'CI failed on lint-quality',
      details: { prNumber: 42 },
    })
    expect(delivered).toHaveLength(2)
    expect(delivered[1]!.target).toEqual({ role: 'thread', threadId: 'thr_pr' })
    expect(delivered[1]!.reason).toBe('event')
    expect(delivered[1]!.text).toContain('CI failed on lint-quality')
    // Coordinator was never woken by direct thread events
    expect(
      delivered.filter((p) => p.target.role === 'coordinator'),
    ).toHaveLength(0)
  })

  test('handles all 4 no_reply_needed reasons: non-holding clears timers, holding_updates arms Follow-up Wakes', async () => {
    const { clock, scheduler } = makeScheduler()
    scheduler.presence.recordHumanMessage('demo', {
      target: 'channel',
      messageId: 'msg_u1',
      timestamp: clock.nowMs - 120_000, // Present
    })

    for (const reason of [
      'nothing_to_add',
      'not_for_me',
      'asked_to_be_quiet',
    ] satisfies ProjectNoReplyReason[]) {
      await scheduler.enqueueThreadMessageWake({
        projectSlug: 'demo',
        threadId: 'thr_1',
        messageId: `msg_${reason}`,
        content: 'Progress update',
      })
      const held = await scheduler.recordToolTurnClose(
        'demo',
        { role: 'coordinator' },
        { kind: 'no_reply_needed', reason: 'holding_updates' },
      )
      expect(held.holdArmed).toBe(true)
      expect(scheduler.pendingTimerCount()).toBe(1)

      await scheduler.enqueueThreadMessageWake({
        projectSlug: 'demo',
        threadId: 'thr_1',
        messageId: `msg_clear_${reason}`,
        content: 'Cleared',
      })
      const cleared = await scheduler.recordToolTurnClose(
        'demo',
        { role: 'coordinator' },
        { kind: 'no_reply_needed', reason },
      )
      expect(cleared.holdArmed).toBe(false)
      expect(scheduler.getHoldState('demo')).toBeNull()
      expect(scheduler.pendingTimerCount()).toBe(0)
    }

    // post_message(target='channel') also clears holding_updates, while relaying to a thread preserves hold
    await scheduler.enqueueThreadMessageWake({
      projectSlug: 'demo',
      threadId: 'thr_1',
      messageId: 'msg_h1',
      content: 'Done part 1',
    })
    await scheduler.recordToolTurnClose(
      'demo',
      { role: 'coordinator' },
      { kind: 'no_reply_needed', reason: 'holding_updates' },
    )
    expect(scheduler.getHoldState('demo')).not.toBeNull()

    // Coordinator unblocking a thread while holding pauses timers mid-turn and re-arms Time Limit Wake afterwards
    await scheduler.enqueueThreadMessageWake({
      projectSlug: 'demo',
      threadId: 'thr_2',
      messageId: 'msg_h2',
      content: 'Question from thr_2',
    })
    expect(scheduler.pendingTimerCount()).toBe(0) // paused while in-flight
    await scheduler.recordToolTurnClose(
      'demo',
      { role: 'coordinator' },
      { kind: 'post_message', target: 'thr_2', lastMessage: true },
    )
    expect(scheduler.getHoldState('demo')).not.toBeNull()
    expect(scheduler.pendingTimerCount()).toBe(1) // re-armed after thread relay!

    await scheduler.enqueueThreadMessageWake({
      projectSlug: 'demo',
      threadId: 'thr_2',
      messageId: 'msg_h3',
      content: 'All done',
    })
    await scheduler.recordToolTurnClose(
      'demo',
      { role: 'coordinator' },
      { kind: 'post_message', target: 'channel', lastMessage: true },
    )
    expect(scheduler.getHoldState('demo')).toBeNull()
    expect(scheduler.pendingTimerCount()).toBe(0)
  })

  test('Time Limit Wake (10m) fires when Present, avoids spin loop on repeated hold, and defers to Catch-up when Away', async () => {
    const { clock, scheduler, delivered } = makeScheduler()
    // User spoke 5m ago -> Present
    scheduler.presence.recordHumanMessage('demo', {
      target: 'channel',
      messageId: 'msg_u1',
      timestamp: clock.nowMs - 5 * 60_000,
    })

    await scheduler.enqueueThreadMessageWake({
      projectSlug: 'demo',
      threadId: 'thr_fast',
      messageId: 'msg_t1',
      content: 'Fast thread done',
    })
    const holdStart = clock.nowMs
    await scheduler.recordToolTurnClose(
      'demo',
      { role: 'coordinator' },
      { kind: 'no_reply_needed', reason: 'holding_updates' },
    )
    expect(delivered).toHaveLength(1)

    // 9m59s later -> NOT fired yet
    await clock.advance(DEFAULT_TIME_LIMIT_WAKE_MS - 1_000)
    expect(delivered).toHaveLength(1)

    // At 10m -> fires time_limit_wake!
    await clock.advance(1_000)
    expect(delivered).toHaveLength(2)
    expect(delivered[1]!.reason).toBe('time_limit_wake')
    expect(delivered[1]!.heldSinceMs).toBe(holdStart)

    // If Coordinator holds again, it does NOT spin immediately — waits another 10m;
    // by then user will be >30m silent (Away), so Time Limit defers to Catch-up Wake!
    await scheduler.recordToolTurnClose(
      'demo',
      { role: 'coordinator' },
      { kind: 'no_reply_needed', reason: 'holding_updates' },
    )
    await clock.advance(5 * 60_000) // user now 20m silent -> still waiting
    expect(delivered).toHaveLength(2)

    // Move user to 26m silent -> at +5m (t=20m total, user 25m silent) let's make user Away at fire time:
    scheduler.presence.clearProject('demo')
    scheduler.presence.recordHumanMessage('demo', {
      target: 'channel',
      messageId: 'msg_old',
      timestamp: clock.nowMs - PROJECT_PRESENCE_AWAY_THRESHOLD_MS,
    })
    await clock.advance(5 * 60_000)
    // Deferred to Catch-up Wake instead of firing time_limit_wake while Away!
    expect(delivered).toHaveLength(2)
    expect(scheduler.pendingTimerCount()).toBe(1)
  })

  test('Quiet Wake waits for >=60s quiet AND Main composer draft clear before firing', async () => {
    const { clock, scheduler, delivered } = makeScheduler()
    // User just spoke 10s ago -> Active Conversation
    scheduler.presence.recordHumanMessage('demo', {
      target: 'channel',
      messageId: 'msg_u1',
      timestamp: clock.nowMs - 10_000,
    })
    scheduler.presence.setMainDraft('demo', true)

    await scheduler.enqueueThreadMessageWake({
      projectSlug: 'demo',
      threadId: 'thr_1',
      messageId: 'msg_t1',
      content: 'Background task finished',
    })
    await scheduler.recordToolTurnClose(
      'demo',
      { role: 'coordinator' },
      { kind: 'no_reply_needed', reason: 'holding_updates' },
    )
    expect(delivered).toHaveLength(1)

    // Even after 90s, active GUI draft keeps Coordinator quiet
    await clock.advance(DEFAULT_QUIET_WAKE_MS + 30_000)
    expect(delivered).toHaveLength(1)

    // Clearing draft while >60s have elapsed fires quiet_wake promptly
    await scheduler.onMainDraftChanged('demo', false)
    expect(delivered).toHaveLength(2)
    expect(delivered[1]!.reason).toBe('quiet_wake')

    // Also test draft-clear detected via Quiet Draft Poll timer (no explicit event)
    await scheduler.recordToolTurnClose(
      'demo',
      { role: 'coordinator' },
      { kind: 'post_message', target: 'channel', lastMessage: true },
    )
    scheduler.presence.recordHumanMessage('demo', {
      target: 'channel',
      messageId: 'msg_u2',
      timestamp: clock.nowMs,
    })
    scheduler.presence.setMainDraft('demo', true)
    await scheduler.enqueueThreadMessageWake({
      projectSlug: 'demo',
      threadId: 'thr_2',
      messageId: 'msg_t2',
      content: 'Second background task finished',
    })
    await scheduler.recordToolTurnClose(
      'demo',
      { role: 'coordinator' },
      { kind: 'no_reply_needed', reason: 'holding_updates' },
    )
    await clock.advance(DEFAULT_QUIET_WAKE_MS + 1_000)
    expect(delivered).toHaveLength(3) // still holding due to draft
    scheduler.presence.setMainDraft('demo', false)
    await clock.advance(DEFAULT_QUIET_DRAFT_POLL_MS)
    expect(delivered).toHaveLength(4)
    expect(delivered[3]!.reason).toBe('quiet_wake')
  })

  test('Catch-up Wake suppresses scattered wakes during Away, fires on return/interval, and user_message absorbs held state', async () => {
    const { clock, scheduler, delivered } = makeScheduler()
    // User last spoke 40m ago -> Away
    scheduler.presence.recordHumanMessage('demo', {
      target: 'channel',
      messageId: 'msg_away',
      timestamp: clock.nowMs - 40 * 60_000,
    })

    await scheduler.enqueueThreadMessageWake({
      projectSlug: 'demo',
      threadId: 'thr_1',
      messageId: 'msg_t1',
      content: 'Needs user API key',
    })
    const heldStart = clock.nowMs
    await scheduler.recordToolTurnClose(
      'demo',
      { role: 'coordinator' },
      { kind: 'no_reply_needed', reason: 'holding_updates' },
    )

    // Past 10m Time Limit -> still silent during Away!
    await clock.advance(DEFAULT_TIME_LIMIT_WAKE_MS + 60_000)
    expect(delivered).toHaveLength(1)

    // At 30m catch-up interval -> fires catch_up_wake!
    await clock.advance(
      DEFAULT_CATCH_UP_WAKE_MS - DEFAULT_TIME_LIMIT_WAKE_MS - 60_000,
    )
    expect(delivered).toHaveLength(2)
    expect(delivered[1]!.reason).toBe('catch_up_wake')
    expect(delivered[1]!.heldSinceMs).toBe(heldStart)

    // Hold again -> explicit user return to project triggers catch_up_wake immediately
    await scheduler.recordToolTurnClose(
      'demo',
      { role: 'coordinator' },
      { kind: 'no_reply_needed', reason: 'holding_updates' },
    )
    const triggered = await scheduler.onUserReturnedToProject('demo')
    expect(triggered).toBe(true)
    expect(delivered).toHaveLength(3)
    expect(delivered[2]!.reason).toBe('catch_up_wake')

    // Hold again -> user posts a new channel message -> user_message Wake absorbs held state & clears timers
    await scheduler.recordToolTurnClose(
      'demo',
      { role: 'coordinator' },
      { kind: 'no_reply_needed', reason: 'holding_updates' },
    )
    expect(scheduler.pendingTimerCount()).toBe(1)

    await scheduler.enqueueUserMessageWake({
      projectSlug: 'demo',
      target: { role: 'coordinator' },
      messageId: 'msg_return',
      content: 'I am back, what happened?',
    })
    expect(delivered).toHaveLength(4)
    expect(delivered[3]!.reason).toBe('user_message')
    expect(delivered[3]!.heldSinceMs).toBe(heldStart)
    expect(delivered[3]!.text).toContain('held_updates: holding since')
    expect(scheduler.getHoldState('demo')).toBeNull()
    expect(scheduler.pendingTimerCount()).toBe(0)
  })

  test('Unclosed Turn Guard nudges twice then emits unrecoverable failure (waking Coordinator for failed Thread) and dispose() leaks 0 timers', async () => {
    const { clock, scheduler, delivered, failures, errors } = makeScheduler()
    const threadTarget = { role: 'thread' as const, threadId: 'thr_stuck' }

    // Idle when no wake in flight is a clean no-op
    expect(await scheduler.onSessionIdle('demo', threadTarget)).toEqual({
      action: 'noop',
    })

    // Deliver relay wake to thread
    await scheduler.enqueueRelayWake({
      projectSlug: 'demo',
      threadId: 'thr_stuck',
      messageId: 'msg_r1',
      content: 'Investigate flaky test',
    })
    expect(delivered).toHaveLength(1)

    // Intermediate post_message(lastMessage: false) does NOT close the turn
    const interim = await scheduler.recordToolTurnClose('demo', threadTarget, {
      kind: 'post_message',
      target: 'thr_stuck',
      lastMessage: false,
    })
    expect(interim.turnClosed).toBe(false)

    // Idle #1 -> nudge 1/2
    const r1 = await scheduler.onSessionIdle('demo', threadTarget)
    expect(r1.action).toBe('nudged')
    if (r1.action === 'nudged') expect(r1.attempt).toBe(1)
    expect(delivered).toHaveLength(2)
    expect(delivered[1]!.reason).toBe('turn_unclosed_nudge')
    expect(delivered[1]!.text).toContain(UNCLOSED_TURN_NUDGE_TEXT)
    expect(delivered[1]!.text).toContain(
      `(reminder 1/${DEFAULT_MAX_UNCLOSED_TURN_NUDGES})`,
    )

    // Idle #2 -> nudge 2/2
    const r2 = await scheduler.onSessionIdle('demo', threadTarget)
    expect(r2.action).toBe('nudged')
    if (r2.action === 'nudged') expect(r2.attempt).toBe(2)
    expect(delivered).toHaveLength(3)

    // Idle #3 -> unrecoverable failure, releases thread queue, emits failure, wakes Coordinator!
    const r3 = await scheduler.onSessionIdle('demo', threadTarget)
    expect(r3.action).toBe('failed')
    expect(failures).toHaveLength(1)
    expect(failures[0]!.target).toEqual(threadTarget)
    expect(failures[0]!.nudgeCount).toBe(DEFAULT_MAX_UNCLOSED_TURN_NUDGES)
    expect(scheduler.getInFlightWake('demo', threadTarget)).toBeNull()

    // Coordinator was automatically woken about the stalled/failed thread
    expect(delivered).toHaveLength(4)
    expect(delivered[3]!.target).toEqual({ role: 'coordinator' })
    expect(delivered[3]!.reason).toBe('thread_message')
    expect(delivered[3]!.text).toContain('thr_stuck')

    // Coordinator unclosed turn exhaustion logs error and releases queue without recursing
    await scheduler.onSessionIdle('demo', { role: 'coordinator' })
    await scheduler.onSessionIdle('demo', { role: 'coordinator' })
    const coordFail = await scheduler.onSessionIdle('demo', {
      role: 'coordinator',
    })
    expect(coordFail.action).toBe('failed')
    expect(errors).toHaveLength(1)
    expect(
      scheduler.getInFlightWake('demo', { role: 'coordinator' }),
    ).toBeNull()

    // Arm follow-up timer then dispose -> 0 leaked timers
    await scheduler.enqueueThreadMessageWake({
      projectSlug: 'demo',
      threadId: 'thr_clean',
      messageId: 'msg_c1',
      content: 'Arm timer before dispose',
    })
    await scheduler.recordToolTurnClose(
      'demo',
      { role: 'coordinator' },
      { kind: 'no_reply_needed', reason: 'holding_updates' },
    )
    expect(scheduler.pendingTimerCount()).toBeGreaterThan(0)
    expect(clock.activeCount()).toBeGreaterThan(0)

    scheduler.dispose()
    expect(scheduler.pendingTimerCount()).toBe(0)
    expect(clock.activeCount()).toBe(0)
    await expect(
      scheduler.enqueueThreadMessageWake({
        projectSlug: 'demo',
        threadId: 'thr_after',
        messageId: 'msg_after',
        content: 'Should fail after dispose',
      }),
    ).rejects.toThrow(/disposed/i)
  })

  test('handles synchronous turn close inside deliverWake and recovers cleanly when deliverWake throws', async () => {
    let failFirst = true
    const { scheduler, delivered, errors } = makeScheduler({
      deliverWake: async (packet) => {
        if (failFirst) {
          failFirst = false
          throw new Error('terminal send transient failure')
        }
        await scheduler.recordToolTurnClose(packet.projectSlug, packet.target, {
          kind: 'no_reply_needed',
          reason: 'nothing_to_add',
        })
      },
    })

    // First delivery throws -> reported via onError, slot released (not wedged!)
    await scheduler.enqueueThreadMessageWake({
      projectSlug: 'demo',
      threadId: 'thr_err',
      messageId: 'msg_e1',
      content: 'First attempt fails',
    })
    expect(errors).toHaveLength(1)
    expect(
      scheduler.getInFlightWake('demo', { role: 'coordinator' }),
    ).toBeNull()

    // Next wake succeeds and synchronously closes inside deliverWake -> queue clean
    await scheduler.enqueueThreadMessageWake({
      projectSlug: 'demo',
      threadId: 'thr_ok',
      messageId: 'msg_e2',
      content: 'Second attempt succeeds',
    })
    expect(delivered).toHaveLength(2)
    expect(
      scheduler.getInFlightWake('demo', { role: 'coordinator' }),
    ).toBeNull()

    scheduler.clearProject('demo')
    expect(scheduler.getHoldState('demo')).toBeNull()
  })

  test('replays mid-delivery working->idle transitions, serializes async watchdog rollback, and clears pre-send idle on dispatch', async () => {
    const clock = new FakeClock()
    const delivered: ProjectWakePacket[] = []
    const statuses: ProjectTurnStatus[] = []
    const failures: Array<{ wakeId: string; failureKind?: string }> = []
    let releaseDeliver: (() => void) | null = null
    let onDeliverEntered: (() => void) | null = null
    let holdNextDeliver = true
    const waitDeliverEntered = () =>
      new Promise<void>((r) => {
        onDeliverEntered = r
      })

    const s1 = new ProjectWakeScheduler({
      presenceTracker: new ProjectPresenceTracker({ now: clock.now }),
      now: clock.now,
      timers: clock.timers,
      maxUnclosedTurnNudges: 1,
      unstartedWakeGraceMs: 15_000,
      onTurnStatus: (st) => statuses.push(st),
      onUnrecoverableTurnFailure: (f) => {
        failures.push({ wakeId: f.wakeId, failureKind: f.failureKind })
      },
      deliverWake: async (packet) => {
        delivered.push(packet)
        if (holdNextDeliver) {
          holdNextDeliver = false
          onDeliverEntered?.()
          onDeliverEntered = null
          await new Promise<void>((r) => {
            releaseDeliver = r
          })
        }
        return {
          terminalAddress: 't1',
          baselineTurn: 1,
          startedWorking: false,
        }
      },
    })
    activeSchedulers.push(s1)

    const target = { role: 'thread' as const, threadId: 'thr_fast' }
    // 1. Codex P1: working -> idle occurs BEFORE deliverWake resolves; must replay after delivery
    //    (and again when nudge delivery observes working -> idle) so slot never deadlocks.
    const d1Entered = waitDeliverEntered()
    const w1 = s1.enqueueUserMessageWake({
      projectSlug: 'fast',
      target,
      messageId: 'm_fast_1',
      content: 'Fast unclosed turn',
    })
    await d1Entered
    s1.observeSessionWorking('fast', target)
    expect(
      await s1.onSessionIdle('fast', target, {
        terminalTurn: 2,
        prevWasWorking: true,
      }),
    ).toEqual({ action: 'noop' })
    const queuedFollowUp = s1.enqueueUserMessageWake({
      projectSlug: 'fast',
      target,
      messageId: 'm_fast_2',
      content: 'Must drain after nudge exhausts',
    })
    holdNextDeliver = true
    const nudgeEntered = waitDeliverEntered()
    releaseDeliver!()
    await w1
    await nudgeEntered
    expect(delivered.some((p) => p.reason === 'turn_unclosed_nudge')).toBe(true)
    s1.observeSessionWorking('fast', target)
    await s1.onSessionIdle('fast', target, {
      terminalTurn: 3,
      prevWasWorking: true,
    })
    releaseDeliver!()
    for (let i = 0; i < 12; i++) await Promise.resolve()
    await queuedFollowUp
    expect(failures).toHaveLength(1)
    expect(
      delivered.some(
        (p) =>
          p.target.role === 'thread' &&
          p.items.some(
            (it) => it.content === 'Must drain after nudge exhausts',
          ),
      ),
    ).toBe(true)

    // 2. Async unstarted-wake rollback holds slot.draining so concurrent wake #2 cannot race
    //    ahead and have its working turnStatus clobbered by wake #1's error.
    let releaseRollback!: () => void
    let rollbackStarted!: () => void
    const rollbackStartedP = new Promise<void>((r) => {
      rollbackStarted = r
    })
    const phases2: string[] = []
    const s2 = new ProjectWakeScheduler({
      presenceTracker: new ProjectPresenceTracker({ now: clock.now }),
      now: clock.now,
      timers: clock.timers,
      unstartedWakeGraceMs: 1_000,
      onTurnStatus: (st) => {
        if (st.target === 'thr_race') phases2.push(st.phase)
      },
      inspectDeliveredTerminal: () => ({
        state: 'live',
        statusState: 'idle',
        turn: 0,
      }),
      onRollbackUnstartedTurnState: async () => {
        rollbackStarted()
        await new Promise<void>((r) => {
          releaseRollback = r
        })
      },
      deliverWake: async () => ({
        terminalAddress: 't2',
        baselineTurn: 0,
        startedWorking: false,
      }),
    })
    activeSchedulers.push(s2)

    const raceTarget = { role: 'thread' as const, threadId: 'thr_race' }
    await s2.enqueueUserMessageWake({
      projectSlug: 'race',
      target: raceTarget,
      messageId: 'm_r1',
      content: 'Stalled wake',
    })
    const advP = clock.advance(1_000)
    await rollbackStartedP
    const w2 = s2.enqueueUserMessageWake({
      projectSlug: 'race',
      target: raceTarget,
      messageId: 'm_r2',
      content: 'Concurrent wake during rollback',
    })
    await w2
    expect(s2.getInFlightWake('race', raceTarget)).toBeNull()
    releaseRollback()
    await advP
    for (let i = 0; i < 8; i++) await Promise.resolve()
    expect(phases2).toEqual(['waking', 'working', 'error', 'waking', 'working'])
    expect(s2.getTurnStatus('race', raceTarget)?.phase).toBe('working')

    // 3. clearProject during async rollback emits zero zombie error/failure callbacks.
    let releaseClearRb!: () => void
    let clearRbStarted!: () => void
    const clearRbP = new Promise<void>((r) => {
      clearRbStarted = r
    })
    const zombieStatuses: ProjectTurnStatus[] = []
    const zombieFailures: unknown[] = []
    const s3 = new ProjectWakeScheduler({
      presenceTracker: new ProjectPresenceTracker({ now: clock.now }),
      now: clock.now,
      timers: clock.timers,
      unstartedWakeGraceMs: 1_000,
      onTurnStatus: (st) => zombieStatuses.push(st),
      onUnrecoverableTurnFailure: (f) => zombieFailures.push(f),
      inspectDeliveredTerminal: () => ({
        state: 'live',
        statusState: 'idle',
        turn: 0,
      }),
      onRollbackUnstartedTurnState: async () => {
        clearRbStarted()
        await new Promise<void>((r) => {
          releaseClearRb = r
        })
      },
      deliverWake: async () => ({
        terminalAddress: 't3',
        baselineTurn: 0,
        startedWorking: false,
      }),
    })
    activeSchedulers.push(s3)
    await s3.enqueueUserMessageWake({
      projectSlug: 'cleared',
      target: { role: 'thread', threadId: 'thr_z' },
      messageId: 'm_z',
      content: 'Will clear mid-rollback',
    })
    const advClear = clock.advance(1_000)
    await clearRbP
    s3.clearProject('cleared')
    zombieStatuses.length = 0
    releaseClearRb()
    await advClear
    expect(zombieStatuses).toEqual([])
    expect(zombieFailures).toEqual([])

    // 4. R2-2: pre-send working->done cleared by markWakeSendDispatched never triggers premature nudge
    //    into an actively working wake.
    let preSendDoneRelease!: () => void
    let preSendDoneEntered!: () => void
    const preSendEnteredP = new Promise<void>((r) => {
      preSendDoneEntered = r
    })
    const nudges4: ProjectWakePacket[] = []
    const s4 = new ProjectWakeScheduler({
      presenceTracker: new ProjectPresenceTracker({ now: clock.now }),
      now: clock.now,
      timers: clock.timers,
      unstartedWakeGraceMs: 15_000,
      inspectDeliveredTerminal: () => ({
        state: 'live',
        statusState: 'working',
        turn: 2,
      }),
      deliverWake: async (packet) => {
        if (packet.reason === 'turn_unclosed_nudge') nudges4.push(packet)
        preSendDoneEntered()
        await new Promise<void>((r) => {
          preSendDoneRelease = r
        })
        s4.markWakeSendDispatched('presend', {
          role: 'thread',
          threadId: 'thr_p',
        })
        return {
          terminalAddress: 't4',
          baselineTurn: 2,
          startedWorking: true,
        }
      },
    })
    activeSchedulers.push(s4)
    const preTarget = { role: 'thread' as const, threadId: 'thr_p' }
    const w4 = s4.enqueueUserMessageWake({
      projectSlug: 'presend',
      target: preTarget,
      messageId: 'm_p1',
      content: 'New wake while prior turn finishes',
    })
    await preSendEnteredP
    await s4.onSessionIdle('presend', preTarget, {
      terminalTurn: 2,
      prevWasWorking: true,
      isDone: true,
    })
    preSendDoneRelease()
    await w4
    for (let i = 0; i < 6; i++) await Promise.resolve()
    expect(nudges4).toHaveLength(0)
    expect(s4.getTurnStatus('presend', preTarget)?.phase).toBe('working')
  })
})
