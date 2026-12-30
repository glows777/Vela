import { afterEach, describe, expect, test } from 'bun:test'
import { HerdrClientPresence } from '../../src/main/herdr/client-presence.ts'
import { ProjectPresenceTracker } from '../../src/main/projects/presence.ts'
import {
  type ProjectWakePacket,
  ProjectWakeScheduler,
  type WakeTimerDriver,
  type WakeTimerHandle,
} from '../../src/main/projects/wake-scheduler.ts'
import type { ProjectTurnStatus } from '../../src/shared/projects.ts'

/** Deterministic virtual clock + timer scheduler for regression tests. */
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
      for (let i = 0; i < 6; i++) await Promise.resolve()
    }
    this.nowMs = target
    for (let i = 0; i < 4; i++) await Promise.resolve()
  }
}

const activeSchedulers: ProjectWakeScheduler[] = []

afterEach(() => {
  while (activeSchedulers.length > 0) {
    activeSchedulers.pop()!.dispose()
  }
})

function makeScheduler(opts?: {
  timeLimitMs?: number
  quietDraftPollMs?: number
  catchUpMs?: number
  deliverWake?: (packet: ProjectWakePacket) => Promise<void> | void
}) {
  const clock = new FakeClock()
  const delivered: ProjectWakePacket[] = []
  const errors: Error[] = []
  const presence = new ProjectPresenceTracker({ now: clock.now })
  const scheduler = new ProjectWakeScheduler({
    presenceTracker: presence,
    now: clock.now,
    timers: clock.timers,
    timeLimitMs: opts?.timeLimitMs,
    quietDraftPollMs: opts?.quietDraftPollMs,
    catchUpMs: opts?.catchUpMs,
    deliverWake: async (packet) => {
      delivered.push(packet)
      await opts?.deliverWake?.(packet)
    },
    onError: (err) => errors.push(err),
  })
  activeSchedulers.push(scheduler)
  return { clock, presence, scheduler, delivered, errors }
}

describe('ProjectWakeScheduler & ProjectPresenceTracker regressions', () => {
  test('active_conversation past timeLimitMs does not spin-loop time_limit_wake timers and wakes cleanly once draft clears', async () => {
    const { clock, scheduler, delivered } = makeScheduler({
      timeLimitMs: 10 * 60_000,
      quietDraftPollMs: 5_000,
    })

    await scheduler.enqueueUserMessageWake({
      projectSlug: 'demo',
      target: { role: 'coordinator' },
      messageId: 'msg_spin_u1',
      content: 'Start working',
    })
    await scheduler.recordToolTurnClose(
      'demo',
      { role: 'coordinator' },
      { kind: 'post_message', target: 'channel', lastMessage: true },
    )

    // User keeps a draft open for > 10 minutes while updates are held
    await scheduler.onMainDraftChanged('demo', true)
    await scheduler.enqueueThreadMessageWake({
      projectSlug: 'demo',
      threadId: 'thr_spin',
      messageId: 'msg_spin_t1',
      content: 'Held update during long draft',
    })
    await scheduler.recordToolTurnClose(
      'demo',
      { role: 'coordinator' },
      { kind: 'no_reply_needed', reason: 'holding_updates' },
    )
    expect(scheduler.pendingTimerCount()).toBe(1)

    // Advance 11 minutes (past timeLimitMs) while draft remains open:
    // only the quiet poll timer ticks cleanly — NO wake fires & NO spin!
    await clock.advance(11 * 60_000)
    expect(delivered).toHaveLength(2)
    expect(scheduler.pendingTimerCount()).toBe(1)

    // Once user clears draft, presence becomes `present` and quiet_wake fires immediately
    await scheduler.onMainDraftChanged('demo', false)
    expect(delivered).toHaveLength(3)
    expect(delivered[2]!.reason).toBe('quiet_wake')

    // Regression (P1 #5): re-holding after quiet_wake past timeLimitMs must wait
    // a full timeLimitMs instead of firing a redundant time_limit_wake 1ms later
    await scheduler.recordToolTurnClose(
      'demo',
      { role: 'coordinator' },
      { kind: 'no_reply_needed', reason: 'holding_updates' },
    )
    await clock.advance(5 * 60_000)
    expect(delivered).toHaveLength(3)
    await clock.advance(5 * 60_000)
    expect(delivered).toHaveLength(4)
    expect(delivered[3]!.reason).toBe('time_limit_wake')

    scheduler.dispose()
    expect(clock.activeCount()).toBe(0)
  })

  test('re-arms follow-up timers after deliverWake / Coordinator turn failure and blocks ghost wakes after clearProject (P1 #1)', async () => {
    let failTimeLimit = true
    const { clock, scheduler, delivered, errors } = makeScheduler({
      timeLimitMs: 10 * 60_000,
      deliverWake: (packet) => {
        if (packet.reason === 'time_limit_wake' && failTimeLimit) {
          failTimeLimit = false
          throw new Error('transient send error')
        }
      },
    })

    await scheduler.enqueueUserMessageWake({
      projectSlug: 'demo',
      target: { role: 'coordinator' },
      messageId: 'msg_p1_u1',
      content: 'Track progress',
    })
    await scheduler.recordToolTurnClose(
      'demo',
      { role: 'coordinator' },
      { kind: 'post_message', target: 'channel', lastMessage: true },
    )
    await clock.advance(2 * 60_000)
    await scheduler.enqueueThreadMessageWake({
      projectSlug: 'demo',
      threadId: 'thr_p1',
      messageId: 'msg_p1_t1',
      content: 'Update 1',
    })
    await scheduler.recordToolTurnClose(
      'demo',
      { role: 'coordinator' },
      { kind: 'no_reply_needed', reason: 'holding_updates' },
    )
    expect(scheduler.pendingTimerCount()).toBe(1)

    // At +10m, time_limit_wake delivery fails -> timers MUST be re-armed (not orphaned!)
    await clock.advance(10 * 60_000)
    expect(errors).toHaveLength(1)
    expect(scheduler.getHoldState('demo')).not.toBeNull()
    expect(scheduler.pendingTimerCount()).toBe(1)

    // At +20m, re-armed time_limit_wake fires and succeeds
    await clock.advance(10 * 60_000)
    expect(delivered.at(-1)?.reason).toBe('time_limit_wake')

    // Coordinator exhausts 2 nudges on this wake -> hold timers still re-arm cleanly
    await scheduler.onSessionIdle('demo', { role: 'coordinator' })
    await scheduler.onSessionIdle('demo', { role: 'coordinator' })
    const failed = await scheduler.onSessionIdle('demo', {
      role: 'coordinator',
    })
    expect(failed.action).toBe('failed')
    expect(scheduler.getHoldState('demo')).not.toBeNull()
    expect(scheduler.pendingTimerCount()).toBe(1)

    // Ghost wake guard: clearProject while getPresenceSnapshot is awaiting aborts delivery
    let releaseSnapshot!: () => void
    const blockedPresence = new ProjectPresenceTracker({
      now: clock.now,
      resolveProjectBindings: () =>
        new Promise((resolve) => {
          releaseSnapshot = () => resolve(null)
        }),
    })
    const ghostDelivered: ProjectWakePacket[] = []
    const ghostScheduler = new ProjectWakeScheduler({
      presenceTracker: blockedPresence,
      now: clock.now,
      timers: clock.timers,
      deliverWake: (p) => {
        ghostDelivered.push(p)
      },
    })
    activeSchedulers.push(ghostScheduler)

    const enqueuePromise = ghostScheduler.enqueueThreadMessageWake({
      projectSlug: 'ephemeral',
      threadId: 'thr_g',
      messageId: 'msg_g1',
      content: 'Should be cancelled on clearProject',
    })
    await Promise.resolve()
    ghostScheduler.clearProject('ephemeral')
    releaseSnapshot()
    await enqueuePromise
    expect(ghostDelivered).toHaveLength(0)

    scheduler.dispose()
    ghostScheduler.dispose()
  })

  test('onUserReturnedToProject ignores present state to preserve 10m batching and thread message re-arms away->present timer (P1 #2)', async () => {
    const { clock, scheduler, delivered } = makeScheduler({
      timeLimitMs: 10 * 60_000,
      catchUpMs: 30 * 60_000,
    })

    await scheduler.enqueueUserMessageWake({
      projectSlug: 'demo',
      target: { role: 'coordinator' },
      messageId: 'msg_p2_u1',
      content: 'Start tasks',
    })
    await scheduler.recordToolTurnClose(
      'demo',
      { role: 'coordinator' },
      { kind: 'post_message', target: 'channel', lastMessage: true },
    )
    await clock.advance(2 * 60_000)

    // Coordinator holds updates while user is `present`
    await scheduler.enqueueThreadMessageWake({
      projectSlug: 'demo',
      threadId: 'thr_a',
      messageId: 'msg_p2_t1',
      content: 'Thread A half done',
    })
    await scheduler.recordToolTurnClose(
      'demo',
      { role: 'coordinator' },
      { kind: 'no_reply_needed', reason: 'holding_updates' },
    )
    const countBeforeReturn = delivered.length

    // Switching tabs back while `present` must NOT fire catch_up_wake
    expect(await scheduler.onUserReturnedToProject('demo')).toBe(false)
    expect(delivered).toHaveLength(countBeforeReturn)

    // Let user go fully away (>= 30m) and hold a fresh update
    await clock.advance(35 * 60_000)
    await scheduler.recordToolTurnClose(
      'demo',
      { role: 'coordinator' },
      { kind: 'post_message', target: 'channel', lastMessage: true },
    )
    await scheduler.enqueueThreadMessageWake({
      projectSlug: 'demo',
      threadId: 'thr_b',
      messageId: 'msg_p2_t2',
      content: 'Update while away',
    })
    await scheduler.recordToolTurnClose(
      'demo',
      { role: 'coordinator' },
      { kind: 'no_reply_needed', reason: 'holding_updates' },
    )
    const countAfterAwayHold = delivered.length

    // Human posts directly in a Thread -> transitions away -> present, switching
    // Coordinator's armed catch_up_wake (30m) to time_limit_wake (10m)
    await scheduler.enqueueUserMessageWake({
      projectSlug: 'demo',
      target: { role: 'thread', threadId: 'thr_b' },
      messageId: 'msg_p2_u2',
      content: 'Looks good in thread',
    })
    await scheduler.recordToolTurnClose(
      'demo',
      { role: 'thread', threadId: 'thr_b' },
      { kind: 'post_message', target: 'thr_b', lastMessage: true },
    )
    await clock.advance(10 * 60_000)
    expect(delivered.length).toBeGreaterThan(countAfterAwayHold)
    expect(delivered.at(-1)?.reason).toBe('time_limit_wake')
  })

  test('overlapping onSessionIdle calls are single-flight and never burn 2 nudges or send duplicate attempt=2 (P1 #3)', async () => {
    const clock = new FakeClock()
    let releasePresence!: () => void
    let gateNextPresence = false
    const presence = new ProjectPresenceTracker({
      now: clock.now,
      resolveProjectBindings: async () => {
        if (gateNextPresence) {
          gateNextPresence = false
          await new Promise<void>((resolve) => {
            releasePresence = resolve
          })
        }
        return null
      },
    })
    const delivered: ProjectWakePacket[] = []
    const scheduler = new ProjectWakeScheduler({
      presenceTracker: presence,
      now: clock.now,
      timers: clock.timers,
      deliverWake: (p) => {
        delivered.push(p)
      },
    })
    activeSchedulers.push(scheduler)

    const target = { role: 'thread' as const, threadId: 'thr_race' }
    await scheduler.enqueueRelayWake({
      projectSlug: 'demo',
      threadId: 'thr_race',
      messageId: 'msg_race_1',
      content: 'Check race',
    })

    gateNextPresence = true
    const p1 = scheduler.onSessionIdle('demo', target)
    const p2 = scheduler.onSessionIdle('demo', target)
    releasePresence()
    const [r1, r2] = await Promise.all([p1, p2])

    expect(r1).toMatchObject({ action: 'nudged', attempt: 1 })
    expect(r2).toEqual({ action: 'noop' })
    const nudges = delivered.filter((p) => p.reason === 'turn_unclosed_nudge')
    expect(nudges).toHaveLength(1)
    expect(nudges[0]!.nudgeAttempt).toBe(1)

    const r3 = await scheduler.onSessionIdle('demo', target)
    expect(r3).toMatchObject({ action: 'nudged', attempt: 2 })
    expect(delivered.at(-1)?.nudgeAttempt).toBe(2)
  })

  test('resolveUiPresence falls back to setUserActiveThread in Messages mode when clientPresence + bindings are wired (P1 #4)', async () => {
    const clock = new FakeClock()
    const clientPresence = new HerdrClientPresence()
    let focused = true
    const tracker = new ProjectPresenceTracker({
      clientPresence,
      isWindowFocused: () => focused,
      now: clock.now,
      resolveProjectBindings: () => ({
        mainTerminalAddress: 'local:term_main',
        threads: [{ id: 'thr_log', terminalAddress: 'local:term_log' }],
      }),
    })

    tracker.setUserActiveThread('demo', 'thr_log')
    const snapMessagesMode = await tracker.getPresenceSnapshot('demo')
    expect(snapMessagesMode.userActiveThreadId).toBe('thr_log')

    tracker.setUserActiveThread('demo', 'thr_other')
    clientPresence.setActiveTerminal(1, 'local:term_log')
    const snapTerminalMode = await tracker.getPresenceSnapshot('demo')
    expect(snapTerminalMode.userActiveThreadId).toBe('thr_log')

    focused = false
    const snapBlurred = await tracker.getPresenceSnapshot('demo')
    expect(snapBlurred.userActiveThreadId).toBeNull()
  })

  test('drains pending wakes queued during a failed async deliverWake (Codex P2 #1)', async () => {
    const clock = new FakeClock()
    let rejectFirst!: (err: Error) => void
    const delivered: ProjectWakePacket[] = []
    const errors: Error[] = []
    let call = 0

    const scheduler = new ProjectWakeScheduler({
      presenceTracker: new ProjectPresenceTracker({ now: clock.now }),
      now: clock.now,
      timers: clock.timers,
      onError: (err) => errors.push(err),
      deliverWake: (packet) => {
        call++
        if (call === 1) {
          return new Promise<void>((_, reject) => {
            rejectFirst = reject
          })
        }
        delivered.push(packet)
      },
    })
    activeSchedulers.push(scheduler)

    const p1 = scheduler.enqueueThreadMessageWake({
      projectSlug: 'demo',
      threadId: 'thr_1',
      messageId: 'msg_fail_1',
      content: 'First delivery will fail',
    })
    await Promise.resolve()
    await Promise.resolve()

    const p2 = scheduler.enqueueThreadMessageWake({
      projectSlug: 'demo',
      threadId: 'thr_2',
      messageId: 'msg_ok_2',
      content: 'Queued while first delivery is in flight',
    })
    rejectFirst(new Error('transient send failure'))
    await Promise.all([p1, p2])

    expect(errors).toHaveLength(1)
    expect(delivered).toHaveLength(1)
    expect(delivered[0]!.text).toContain(
      'Queued while first delivery is in flight',
    )
  })

  test('re-arms bounded retry timer when follow-up presence lookup throws transiently (Codex P2 #2)', async () => {
    const clock = new FakeClock()
    let failPresence = false
    const delivered: ProjectWakePacket[] = []
    const errors: Error[] = []

    const presence = new ProjectPresenceTracker({
      now: clock.now,
      resolveProjectBindings: async () => {
        if (failPresence) throw new Error('EIO reading channel log')
        return null
      },
    })
    const scheduler = new ProjectWakeScheduler({
      presenceTracker: presence,
      now: clock.now,
      timers: clock.timers,
      timeLimitMs: 10 * 60_000,
      quietDraftPollMs: 5_000,
      onError: (err) => errors.push(err),
      deliverWake: (p) => {
        delivered.push(p)
      },
    })
    activeSchedulers.push(scheduler)

    await scheduler.enqueueUserMessageWake({
      projectSlug: 'demo',
      target: { role: 'coordinator' },
      messageId: 'msg_retry_u1',
      content: 'Work on it',
    })
    await scheduler.recordToolTurnClose(
      'demo',
      { role: 'coordinator' },
      { kind: 'post_message', target: 'channel', lastMessage: true },
    )
    await clock.advance(2 * 60_000)
    await scheduler.enqueueThreadMessageWake({
      projectSlug: 'demo',
      threadId: 'thr_retry',
      messageId: 'msg_retry_t1',
      content: 'Held update',
    })
    await scheduler.recordToolTurnClose(
      'demo',
      { role: 'coordinator' },
      { kind: 'no_reply_needed', reason: 'holding_updates' },
    )

    failPresence = true
    await clock.advance(10 * 60_000)
    expect(errors).toHaveLength(1)
    expect(delivered).toHaveLength(2)
    expect(scheduler.getHoldState('demo')).not.toBeNull()
    expect(scheduler.pendingTimerCount()).toBe(1)

    failPresence = false
    await clock.advance(5_000)
    expect(delivered).toHaveLength(3)
    expect(delivered[2]!.reason).toBe('time_limit_wake')
  })

  test('overlapping onUserReturnedToProject calls deduplicate catch_up_wake cleanly (Codex P2 #3)', async () => {
    const clock = new FakeClock()
    let releasePresence!: () => void
    let gatePresence = false
    const delivered: ProjectWakePacket[] = []

    const presence = new ProjectPresenceTracker({
      now: clock.now,
      resolveProjectBindings: async () => {
        if (gatePresence) {
          gatePresence = false
          await new Promise<void>((resolve) => {
            releasePresence = resolve
          })
        }
        return null
      },
    })
    const scheduler = new ProjectWakeScheduler({
      presenceTracker: presence,
      now: clock.now,
      timers: clock.timers,
      deliverWake: (p) => {
        delivered.push(p)
      },
    })
    activeSchedulers.push(scheduler)

    await scheduler.enqueueThreadMessageWake({
      projectSlug: 'demo',
      threadId: 'thr_ret',
      messageId: 'msg_ret_1',
      content: 'Update while away',
    })
    await scheduler.recordToolTurnClose(
      'demo',
      { role: 'coordinator' },
      { kind: 'no_reply_needed', reason: 'holding_updates' },
    )

    gatePresence = true
    const r1Promise = scheduler.onUserReturnedToProject('demo')
    const r2Promise = scheduler.onUserReturnedToProject('demo')
    releasePresence()
    const [r1, r2] = await Promise.all([r1Promise, r2Promise])

    expect([r1, r2]).toEqual([true, false])
    expect(delivered.filter((p) => p.reason === 'catch_up_wake')).toHaveLength(
      1,
    )

    await scheduler.recordToolTurnClose(
      'demo',
      { role: 'coordinator' },
      { kind: 'no_reply_needed', reason: 'holding_updates' },
    )
    expect(delivered.filter((p) => p.reason === 'catch_up_wake')).toHaveLength(
      1,
    )
  })

  test('emits ProjectTurnStatus transitions for waking/working/completed/holding/silent/nudging/error without overwriting early close', async () => {
    const clock = new FakeClock()
    const statuses: ProjectTurnStatus[] = []
    let mode: 'ok' | 'fail' | 'close-during-deliver' = 'ok'

    const scheduler = new ProjectWakeScheduler({
      presenceTracker: new ProjectPresenceTracker({ now: clock.now }),
      now: clock.now,
      timers: clock.timers,
      maxUnclosedTurnNudges: 1,
      onTurnStatus: (s) => statuses.push(s),
      onError: () => {},
      deliverWake: async (packet) => {
        if (mode === 'fail') throw new Error('hc send timeout')
        if (mode === 'close-during-deliver') {
          await scheduler.recordToolTurnClose(
            packet.projectSlug,
            packet.target,
            {
              kind: 'post_message',
              target: 'channel',
              lastMessage: true,
            },
          )
        }
      },
    })
    activeSchedulers.push(scheduler)

    // 1. waking -> working -> completed
    await scheduler.enqueueUserMessageWake({
      projectSlug: 'demo',
      target: { role: 'coordinator' },
      messageId: 'm_1',
      content: 'Hi',
    })
    await clock.advance(2_500)
    await scheduler.recordToolTurnClose(
      'demo',
      { role: 'coordinator' },
      { kind: 'post_message', target: 'channel', lastMessage: true },
    )
    expect(statuses.map((s) => s.phase)).toEqual([
      'waking',
      'working',
      'completed',
    ])
    expect(statuses[2]!.durationMs).toBe(2_500)
    expect(
      scheduler.getTurnStatus('demo', { role: 'coordinator' })?.phase,
    ).toBe('completed')

    // 2. holding_updates & silent no_reply_needed
    statuses.length = 0
    await scheduler.enqueueThreadMessageWake({
      projectSlug: 'demo',
      threadId: 'thr_1',
      messageId: 'm_2',
      content: 'Step done',
    })
    await scheduler.recordToolTurnClose(
      'demo',
      { role: 'coordinator' },
      { kind: 'no_reply_needed', reason: 'holding_updates' },
    )
    expect(statuses.at(-1)).toMatchObject({
      phase: 'holding',
      reason: 'holding_updates',
      target: 'channel',
    })

    await scheduler.enqueueThreadMessageWake({
      projectSlug: 'demo',
      threadId: 'thr_1',
      messageId: 'm_3',
      content: 'Noise',
    })
    await scheduler.recordToolTurnClose(
      'demo',
      { role: 'coordinator' },
      { kind: 'no_reply_needed', reason: 'nothing_to_add' },
    )
    expect(statuses.at(-1)).toMatchObject({
      phase: 'silent',
      reason: 'nothing_to_add',
    })

    // 3. Coordinator nudge exhaustion surfaces error (never swallowed)
    statuses.length = 0
    await scheduler.enqueueUserMessageWake({
      projectSlug: 'demo',
      target: { role: 'coordinator' },
      messageId: 'm_4',
      content: 'Stall test',
    })
    expect(
      (await scheduler.onSessionIdle('demo', { role: 'coordinator' })).action,
    ).toBe('nudged')
    expect(statuses.at(-1)).toMatchObject({ phase: 'nudging', nudgeCount: 1 })
    expect(
      (await scheduler.onSessionIdle('demo', { role: 'coordinator' })).action,
    ).toBe('failed')
    expect(statuses.at(-1)).toMatchObject({
      phase: 'error',
      target: 'channel',
    })
    expect(statuses.at(-1)!.error).toContain('failed to close wake')

    // 4. deliverWake error surfaces phase=error with exact detail
    statuses.length = 0
    mode = 'fail'
    await scheduler.enqueueUserMessageWake({
      projectSlug: 'demo',
      target: { role: 'coordinator' },
      messageId: 'm_5',
      content: 'Will fail',
    })
    expect(statuses.map((s) => s.phase)).toEqual(['waking', 'error'])
    expect(statuses.at(-1)!.error).toBe('hc send timeout')

    // 5. Close during deliverWake MUST NOT be overwritten back to working
    statuses.length = 0
    mode = 'close-during-deliver'
    await scheduler.enqueueUserMessageWake({
      projectSlug: 'demo',
      target: { role: 'coordinator' },
      messageId: 'm_6',
      content: 'Fast close',
    })
    expect(statuses.map((s) => s.phase)).toEqual(['waking', 'completed'])

    // 6. Nudge packet never re-carries attachments & failed nudge clears inFlight (no queue deadlock)
    let failNextDeliver = false
    const deliveredPackets: Array<{ reason: string; itemCount: number }> = []
    const s2 = new ProjectWakeScheduler({
      presenceTracker: new ProjectPresenceTracker({ now: clock.now }),
      maxUnclosedTurnNudges: 2,
      now: clock.now,
      timers: clock.timers,
      onTurnStatus: (st) => statuses.push(st),
      onError: () => {},
      deliverWake: async (packet) => {
        deliveredPackets.push({
          reason: packet.reason,
          itemCount: packet.items.length,
        })
        if (failNextDeliver) {
          failNextDeliver = false
          throw new Error('nudge send failed')
        }
      },
    })
    activeSchedulers.push(s2)
    await s2.enqueueUserMessageWake({
      projectSlug: 'demo2',
      target: { role: 'coordinator' },
      messageId: 'm_att',
      content: 'With file',
      attachments: [
        {
          name: 'a.png',
          mimeType: 'image/png',
          isImage: true,
          size: 4,
          dataBase64: 'AAAA',
        },
      ],
    })
    failNextDeliver = true
    await s2.onSessionIdle('demo2', { role: 'coordinator' })
    expect(deliveredPackets.at(-1)).toEqual({
      reason: 'turn_unclosed_nudge',
      itemCount: 0,
    })
    expect(s2.getInFlightWake('demo2', { role: 'coordinator' })).toBeNull()
    expect(s2.getTurnStatus('demo2', { role: 'coordinator' })?.phase).toBe(
      'error',
    )
    // Subsequent user retry is NOT deadlocked behind the failed nudge
    await s2.enqueueUserMessageWake({
      projectSlug: 'demo2',
      target: { role: 'coordinator' },
      messageId: 'm_retry',
      content: 'Retry',
    })
    expect(s2.getTurnStatus('demo2', { role: 'coordinator' })?.phase).toBe(
      'working',
    )
    // Resetting session without errorReason clears stale working/error status
    await s2.resetSession('demo2', { role: 'coordinator' })
    expect(s2.getTurnStatus('demo2', { role: 'coordinator' })).toBeNull()

    // 7. clearProject mid-deliver never resurrects working/error turnStatus
    let notifyDeliverStarted!: () => void
    const deliverStarted = new Promise<void>((r) => {
      notifyDeliverStarted = r
    })
    let rejectStale!: (err: Error) => void
    const staleEvents: ProjectTurnStatus[] = []
    const s3 = new ProjectWakeScheduler({
      presenceTracker: new ProjectPresenceTracker({ now: clock.now }),
      now: clock.now,
      timers: clock.timers,
      onTurnStatus: (st) => staleEvents.push(st),
      onError: () => {},
      deliverWake: async () => {
        notifyDeliverStarted()
        await new Promise<void>((_res, rej) => {
          rejectStale = rej
        })
      },
    })
    activeSchedulers.push(s3)
    const p3 = s3.enqueueUserMessageWake({
      projectSlug: 'gone',
      target: { role: 'coordinator' },
      messageId: 'm_gone',
      content: 'Will be deleted',
    })
    await deliverStarted
    s3.clearProject('gone')
    staleEvents.length = 0
    rejectStale(new Error('killed'))
    await p3
    expect(staleEvents).toEqual([])
    expect(s3.getTurnStatus('gone', { role: 'coordinator' })).toBeNull()
  })

  test('startup idle gating and unstarted-wake watchdog prevent premature nudges and permanent queue deadlock', async () => {
    const clock = new FakeClock()
    const delivered: ProjectWakePacket[] = []
    const failures: Array<{
      failureKind?: string
      wakeId: string
      nudgeCount: number
    }> = []
    const rollbacks: Array<{ wakeId: string; target: string }> = []
    const statuses: ProjectTurnStatus[] = []

    let releaseFirstDeliver!: () => void
    let firstDeliverStarted!: () => void
    const firstStartedPromise = new Promise<void>((r) => {
      firstDeliverStarted = r
    })
    let terminalState: {
      state: 'live' | 'finished'
      statusState: string | null
      turn: number
    } = { state: 'live', statusState: 'idle', turn: 1 }
    let deliverCount = 0

    const scheduler = new ProjectWakeScheduler({
      presenceTracker: new ProjectPresenceTracker({ now: clock.now }),
      now: clock.now,
      timers: clock.timers,
      unstartedWakeGraceMs: 15_000,
      maxUnclosedTurnNudges: 2,
      onTurnStatus: (st) => statuses.push(st),
      onUnrecoverableTurnFailure: (f) => {
        failures.push({
          failureKind: f.failureKind,
          wakeId: f.wakeId,
          nudgeCount: f.nudgeCount,
        })
      },
      inspectDeliveredTerminal: () => terminalState,
      onRollbackUnstartedTurnState: (_slug, target, wakeId) => {
        rollbacks.push({
          wakeId,
          target: target.role === 'thread' ? target.threadId : 'coordinator',
        })
      },
      deliverWake: async (packet) => {
        delivered.push(packet)
        deliverCount += 1
        if (deliverCount === 1) {
          firstDeliverStarted()
          await new Promise<void>((r) => {
            releaseFirstDeliver = r
          })
          return {
            terminalAddress: 't1',
            baselineTurn: 1,
            startedWorking: false,
          }
        }
        return {
          terminalAddress: 't1',
          baselineTurn: 2,
          startedWorking: false,
        }
      },
    })
    activeSchedulers.push(scheduler)

    const threadTarget = { role: 'thread' as const, threadId: 'thr_agy' }

    // 1. Cold-boot idle while deliverWake is still pending MUST be ignored (0 premature nudges).
    const firstWakePromise = scheduler.enqueueUserMessageWake({
      projectSlug: 'demo',
      target: threadTarget,
      messageId: 'm_1',
      content: 'Initial prompt',
    })
    await firstStartedPromise
    expect(scheduler.getInFlightWake('demo', threadTarget)?.delivered).toBe(
      false,
    )
    const preDeliveryIdle = await scheduler.onSessionIdle(
      'demo',
      threadTarget,
      { terminalTurn: 1, prevWasWorking: false },
    )
    expect(preDeliveryIdle).toEqual({ action: 'noop' })
    expect(delivered.some((p) => p.reason === 'turn_unclosed_nudge')).toBe(
      false,
    )

    // Queue a follow-up user message while wake #1 is stuck in flight.
    const secondWakePromise = scheduler.enqueueUserMessageWake({
      projectSlug: 'demo',
      target: threadTarget,
      messageId: 'm_2',
      content: 'Follow-up after drop',
    })
    releaseFirstDeliver()
    await firstWakePromise

    // 2. Post-delivery stray idle with terminalTurn <= deliveredTurn and !sawWorking is ignored.
    const strayIdle = await scheduler.onSessionIdle('demo', threadTarget, {
      terminalTurn: 1,
      prevWasWorking: false,
    })
    expect(strayIdle).toEqual({ action: 'noop' })
    expect(delivered.some((p) => p.reason === 'turn_unclosed_nudge')).toBe(
      false,
    )

    // 3. After 15s grace with terminal still idle at turn <= 1, watchdog rolls back turn-state,
    //    emits never_started failure + Coordinator alert, and drains queued follow-up message!
    await clock.advance(15_000)
    await secondWakePromise

    expect(rollbacks).toHaveLength(1)
    expect(rollbacks[0]!.target).toBe('thr_agy')
    expect(failures).toHaveLength(1)
    expect(failures[0]).toMatchObject({
      failureKind: 'never_started',
      nudgeCount: 0,
    })
    expect(
      statuses.some(
        (s) =>
          s.phase === 'error' && s.error?.includes('remained idle after wake'),
      ),
    ).toBe(true)
    expect(
      delivered.some(
        (p) =>
          p.target.role === 'coordinator' &&
          p.items.some((it) => it.content.includes('without starting a turn')),
      ),
    ).toBe(true)
    // Follow-up user message drained instead of deadlocking permanently!
    expect(
      delivered.some(
        (p) =>
          p.target.role === 'thread' &&
          p.items.some((it) => it.content === 'Follow-up after drop'),
      ),
    ).toBe(true)

    // 4. observeSessionWorking disarms the unstarted watchdog and allows normal Unclosed Turn Guard nudges.
    scheduler.observeSessionWorking('demo', threadTarget)
    scheduler.observeSessionWorking('demo', { role: 'coordinator' })
    await clock.advance(20_000)
    expect(failures).toHaveLength(1)
    const afterWorkIdle = await scheduler.onSessionIdle('demo', threadTarget, {
      terminalTurn: 2,
      prevWasWorking: true,
    })
    expect(afterWorkIdle.action).toBe('nudged')

    // Complete wake #2 and verify blocked state disarms watchdog on a fresh wake with 0 leaked timers.
    await scheduler.recordToolTurnClose('demo', threadTarget, {
      kind: 'post_message',
      target: 'thr_agy',
      lastMessage: true,
    })
    await scheduler.recordToolTurnClose(
      'demo',
      { role: 'coordinator' },
      { kind: 'no_reply_needed', reason: 'nothing_to_add' },
    )

    terminalState = { state: 'live', statusState: 'blocked', turn: 2 }
    await scheduler.enqueueUserMessageWake({
      projectSlug: 'demo',
      target: threadTarget,
      messageId: 'm_3',
      content: 'Blocked approval check',
    })
    await clock.advance(20_000)
    expect(rollbacks).toHaveLength(1)
    expect(failures).toHaveLength(1)
    expect(scheduler.getInFlightWake('demo', threadTarget)).not.toBeNull()

    await scheduler.recordToolTurnClose('demo', threadTarget, {
      kind: 'post_message',
      target: 'thr_agy',
      lastMessage: true,
    })
    expect(scheduler.pendingTimerCount()).toBe(0)
    expect(clock.activeCount()).toBe(0)
  })

  test('replays mid-delivery working->idle transitions and serializes async unstarted-wake rollback against concurrent wakes and clearProject', async () => {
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
    // Hold the nudge delivery too, and fire working -> idle while active.nudging === true!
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
    // Concurrent wake arrives while rollback is suspended: MUST wait in slot.pending!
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
    // Wake #1 error MUST precede Wake #2 waking -> working (never overwrite Wake #2!).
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
  })
})
