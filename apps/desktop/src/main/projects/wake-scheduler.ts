/**
 * Electron-free 1:1 Claude Project Wake Scheduler (`ProjectWakeScheduler`):
 * - Serialized single-flight Wake queue (`inFlightWake`) per `(projectSlug, target)`
 *   coalescing concurrent Thread/User events cleanly into the next Wake packet.
 * - `no_reply_needed("holding_updates")` deterministic 3-timer Follow-up Wake engine:
 *   Time Limit Wake (>= 10m), Quiet Wake (>= 60s + no draft), Catch-up Wake (Away >= 30m).
 * - Unclosed Turn Guard (`onSessionIdle`): nudges up to 2 times when a session falls
 *   idle without `post_message(last_message=true)` or `no_reply_needed`, then fails cleanly.
 * - Every timer `.unref()`ed and cleaned up on `dispose()` (`leaks=0`).
 */

import type {
  ProjectPresenceSnapshot,
  ProjectPresenceTracker,
  ProjectWakeReason,
} from './presence.ts'
import {
  type ActiveWakeState,
  buildCoordinatorStalledError,
  buildEventWakeItem,
  buildRelayWakeItem,
  buildThreadExitedWakeItem,
  buildThreadStalledWakeItem,
  buildUnclosedTurnNudgePacket,
  buildUnrecoverableTurnFailure,
  buildUserMessageWakeItem,
  buildWakeTurnState,
  COORDINATOR_TARGET,
  computeFollowUpTimerPlan,
  computeHoldRetryDelayMs,
  createInitialHoldState,
  createSessionSlot,
  type EnqueueEventWakeInput,
  type EnqueueRelayWakeInput,
  type EnqueueThreadMessageWakeInput,
  type EnqueueUserMessageWakeInput,
  type FollowUpWakeReason,
  filterDeliverableWakeItems,
  hasActiveOrPendingCatchUp,
  isFollowUpWakeReason,
  type ProjectHoldState,
  type ProjectTurnCloseEvent,
  type ProjectWakePacket,
  type ProjectWakeSchedulerOptions,
  type ProjectWakeTarget,
  pickPrimaryWakeReason,
  type QueuedWakeItem,
  type ResolvedWakeSchedulerConfig,
  resolveWakeSchedulerConfig,
  type SessionIdleGuardResult,
  type SessionWakeSlot,
  sessionSlotKey,
  shouldFireFollowUpTimer,
  takeNextWakeBatch,
  type WakeTimerHandle,
} from './wake-scheduler-helpers.ts'

export {
  DEFAULT_CATCH_UP_WAKE_MS,
  DEFAULT_MAX_UNCLOSED_TURN_NUDGES,
  DEFAULT_QUIET_DRAFT_POLL_MS,
  DEFAULT_QUIET_WAKE_MS,
  DEFAULT_TIME_LIMIT_WAKE_MS,
  type ProjectNoReplyReason,
  type ProjectTurnCloseEvent,
  type ProjectWakePacket,
  type ProjectWakeSchedulerOptions,
  type ProjectWakeTarget,
  type QueuedWakeItem,
  type SessionIdleGuardResult,
  UNCLOSED_TURN_NUDGE_TEXT,
  type UnrecoverableTurnFailure,
  type WakeTimerDriver,
  type WakeTimerHandle,
} from './wake-scheduler-helpers.ts'

/** Serialized Wake scheduler, `holding_updates` Follow-up Wakes, and Unclosed Turn Guard. */
export class ProjectWakeScheduler {
  readonly presence: ProjectPresenceTracker
  private readonly cfg: ResolvedWakeSchedulerConfig
  private readonly slots = new Map<string, SessionWakeSlot>()
  private readonly holds = new Map<string, ProjectHoldState>()
  private readonly activeTimers = new Set<WakeTimerHandle>()
  private disposed = false

  constructor(options: ProjectWakeSchedulerOptions) {
    this.cfg = resolveWakeSchedulerConfig(options)
    this.presence = this.cfg.presence
  }

  private assertUsable(): void {
    if (this.disposed) throw new Error('ProjectWakeScheduler is disposed.')
  }

  private reportError(cause: unknown, projectSlug?: string): void {
    if (this.disposed) return
    const error = cause instanceof Error ? cause : new Error(String(cause))
    this.cfg.onError?.(error, projectSlug ? { projectSlug } : undefined)
  }

  private slotFor(slug: string, target: ProjectWakeTarget): SessionWakeSlot {
    const key = sessionSlotKey(slug, target)
    let slot = this.slots.get(key)
    if (!slot) {
      slot = createSessionSlot(slug, target)
      this.slots.set(key, slot)
    }
    return slot
  }

  private coordSlot(slug: string): SessionWakeSlot | undefined {
    return this.slots.get(sessionSlotKey(slug, COORDINATOR_TARGET))
  }

  private isCoordinatorInFlight(slug: string): boolean {
    return Boolean(this.coordSlot(slug)?.inFlight)
  }

  private isSlotAlive(slot: SessionWakeSlot): boolean {
    return (
      !this.disposed &&
      this.slots.get(sessionSlotKey(slot.projectSlug, slot.target)) === slot
    )
  }

  private scheduleFollowUpTimer(
    projectSlug: string,
    hold: ProjectHoldState,
    reason: FollowUpWakeReason,
    delayMs: number,
  ): void {
    const prev = hold.timers[reason]
    if (prev !== undefined) {
      this.cfg.timers.clearTimeout(prev)
      this.activeTimers.delete(prev)
    }
    let handle!: WakeTimerHandle
    handle = this.cfg.timers.setTimeout(
      () => {
        this.activeTimers.delete(handle)
        if (!this.disposed)
          void this.handleFollowUpTimerFired(projectSlug, reason)
      },
      Math.max(0, Math.floor(delayMs)),
    )
    this.activeTimers.add(handle)
    hold.timers[reason] = handle
  }

  private async rearmHoldIfIdle(projectSlug: string): Promise<void> {
    if (
      !this.disposed &&
      this.holds.has(projectSlug) &&
      !this.isCoordinatorInFlight(projectSlug)
    ) {
      await this.armFollowUpWakes(projectSlug)
    }
  }

  private cancelHoldTimers(hold: ProjectHoldState): void {
    for (const reason of Object.keys(hold.timers) as FollowUpWakeReason[]) {
      const handle = hold.timers[reason]
      if (handle !== undefined) {
        this.cfg.timers.clearTimeout(handle)
        this.activeTimers.delete(handle)
      }
      delete hold.timers[reason]
    }
  }

  private clearHoldState(projectSlug: string): void {
    const hold = this.holds.get(projectSlug)
    if (hold) {
      this.cancelHoldTimers(hold)
      this.holds.delete(projectSlug)
    }
    const coord = this.coordSlot(projectSlug)
    if (coord?.pending.length) {
      coord.pending = coord.pending.filter(
        (item) => !isFollowUpWakeReason(item.reason),
      )
    }
  }

  private async getIdleHoldSnapshot(
    projectSlug: string,
    hold: ProjectHoldState,
    nowMs = this.cfg.now(),
  ): Promise<ProjectPresenceSnapshot | null> {
    const isIdleHold = () =>
      !this.disposed &&
      this.holds.get(projectSlug) === hold &&
      !this.isCoordinatorInFlight(projectSlug)
    if (!isIdleHold()) return null
    const snapshot = await this.presence.getPresenceSnapshot(projectSlug, {
      nowMs,
    })
    return isIdleHold() ? snapshot : null
  }

  private async enqueueRecordedThreadActivity(
    projectSlug: string,
    threadId: string,
    messageId: string,
    target: ProjectWakeTarget,
    item: Omit<QueuedWakeItem, 'timestamp' | 'messageId' | 'threadId'> & {
      timestamp?: number
    },
  ): Promise<void> {
    this.assertUsable()
    const timestamp = item.timestamp ?? this.cfg.now()
    this.presence.recordNonHumanMessage(projectSlug, {
      target: threadId,
      messageId,
      timestamp,
    })
    await this.enqueueWake(projectSlug, target, {
      ...item,
      timestamp,
      messageId,
      threadId,
    })
  }

  pendingTimerCount(): number {
    return this.activeTimers.size
  }

  getHoldState(
    projectSlug: string,
  ): { heldSince: number; heldUpdateCount: number } | null {
    const hold = this.holds.get(projectSlug)
    return hold
      ? { heldSince: hold.heldSince, heldUpdateCount: hold.heldUpdateCount }
      : null
  }

  getInFlightWake(
    projectSlug: string,
    target: ProjectWakeTarget,
  ): {
    wakeId: string
    reason: ProjectWakeReason
    turnClosed: boolean
    nudgeCount: number
  } | null {
    const active = this.slots.get(sessionSlotKey(projectSlug, target))?.inFlight
    return active
      ? {
          wakeId: active.wakeId,
          reason: active.reason,
          turnClosed: active.turnClosed,
          nudgeCount: active.nudgeCount,
        }
      : null
  }

  async enqueueWake(
    projectSlug: string,
    target: ProjectWakeTarget,
    item: QueuedWakeItem,
  ): Promise<void> {
    this.assertUsable()
    const slot = this.slotFor(projectSlug, target)
    slot.pending.push(item)
    await this.drainSlot(slot)
  }

  async enqueueUserMessageWake(
    input: EnqueueUserMessageWakeInput,
  ): Promise<void> {
    this.assertUsable()
    const timestamp = input.timestamp ?? this.cfg.now()
    this.presence.recordHumanMessage(input.projectSlug, {
      target:
        input.target.role === 'coordinator' ? 'channel' : input.target.threadId,
      messageId: input.messageId,
      timestamp,
    })
    let absorbed: { heldSince: number; heldUpdateCount: number } | undefined
    if (input.target.role === 'coordinator') {
      const existing = this.holds.get(input.projectSlug)
      if (existing) {
        absorbed = {
          heldSince: existing.heldSince,
          heldUpdateCount: existing.heldUpdateCount,
        }
        this.clearHoldState(input.projectSlug)
      }
    }
    await this.enqueueWake(
      input.projectSlug,
      input.target,
      buildUserMessageWakeItem(input, timestamp, absorbed),
    )
    if (input.target.role === 'thread') {
      await this.rearmHoldIfIdle(input.projectSlug)
    }
  }

  async enqueueThreadMessageWake(
    input: EnqueueThreadMessageWakeInput,
  ): Promise<void> {
    const hold = this.holds.get(input.projectSlug)
    if (hold) hold.heldUpdateCount++
    await this.enqueueRecordedThreadActivity(
      input.projectSlug,
      input.threadId,
      input.messageId,
      COORDINATOR_TARGET,
      {
        reason: 'thread_message',
        timestamp: input.timestamp,
        content: input.content,
        ...(input.threadTitle ? { threadTitle: input.threadTitle } : {}),
        ...(input.attachedOutputs?.length
          ? { attachedOutputs: input.attachedOutputs }
          : {}),
      },
    )
  }

  async enqueueRelayWake(input: EnqueueRelayWakeInput): Promise<void> {
    await this.enqueueRecordedThreadActivity(
      input.projectSlug,
      input.threadId,
      input.messageId,
      { role: 'thread', threadId: input.threadId },
      buildRelayWakeItem(input),
    )
  }

  async enqueueEventWake(input: EnqueueEventWakeInput): Promise<void> {
    await this.enqueueWake(
      input.projectSlug,
      { role: 'thread', threadId: input.threadId },
      buildEventWakeItem(input, this.cfg.now()),
    )
  }

  private buildWakeTurn(
    slot: SessionWakeSlot,
    items: QueuedWakeItem[],
    reason: ProjectWakeReason,
    nowMs: number,
    presence: ProjectPresenceSnapshot,
  ): { active: ActiveWakeState; packet: ProjectWakePacket } {
    const hold =
      slot.target.role === 'coordinator'
        ? this.holds.get(slot.projectSlug)
        : undefined
    if (hold) this.cancelHoldTimers(hold)
    return buildWakeTurnState({
      slot,
      items,
      reason,
      nowMs,
      presence,
      hold,
      wakeId: `wake_${this.cfg.idGenerator()}`,
    })
  }

  /** Runs a custom Coordinator wake delivery atomically inside the single-flight slot when idle. */
  async runSerializedCoordinatorDelivery<T>(
    projectSlug: string,
    item: QueuedWakeItem,
    deliver: (packet: ProjectWakePacket) => Promise<T>,
  ): Promise<{ mode: 'delivered'; result: T } | { mode: 'queued' }> {
    this.assertUsable()
    const slot = this.slotFor(projectSlug, COORDINATOR_TARGET)
    if (slot.inFlight !== null || slot.draining || slot.pending.length > 0) {
      slot.pending.push(item)
      if (slot.inFlight === null && !slot.draining) await this.drainSlot(slot)
      return { mode: 'queued' }
    }
    slot.draining = true
    let active: ActiveWakeState | null = null
    try {
      const nowMs = this.cfg.now()
      const presence = await this.presence.getPresenceSnapshot(projectSlug, {
        nowMs,
      })
      if (!this.isSlotAlive(slot)) {
        throw new Error(`Project "${projectSlug}" wake slot was cleared.`)
      }
      const turn = this.buildWakeTurn(
        slot,
        [item],
        item.reason,
        nowMs,
        presence,
      )
      active = turn.active
      slot.inFlight = active
      item.onDispatchStart?.({ wakeId: active.wakeId })
      const result = await deliver(turn.packet)
      item.onDispatched?.({ wakeId: active.wakeId })
      return { mode: 'delivered', result }
    } catch (error) {
      if (active && slot.inFlight === active) slot.inFlight = null
      throw error
    } finally {
      slot.draining = false
      if (slot.inFlight === null && this.isSlotAlive(slot)) {
        if (slot.pending.length > 0) void this.drainSlot(slot)
        else void this.rearmHoldIfIdle(projectSlug)
      }
    }
  }

  private async drainSlot(slot: SessionWakeSlot): Promise<void> {
    if (this.disposed || slot.draining) return
    slot.draining = true
    try {
      while (
        !this.disposed &&
        slot.inFlight === null &&
        slot.pending.length > 0
      ) {
        const rawItems = takeNextWakeBatch(slot.pending)
        const items = rawItems.some((it) => it.beforeDeliver)
          ? await filterDeliverableWakeItems(rawItems)
          : rawItems
        if (items.length === 0) continue
        const nowMs = this.cfg.now()
        const presence = await this.presence.getPresenceSnapshot(
          slot.projectSlug,
          { nowMs },
        )
        if (!this.isSlotAlive(slot)) return
        const turn = this.buildWakeTurn(
          slot,
          items,
          pickPrimaryWakeReason(items),
          nowMs,
          presence,
        )
        slot.inFlight = turn.active
        for (const it of items) {
          it.onDispatchStart?.({ wakeId: turn.active.wakeId })
        }
        try {
          const delivered = await this.cfg.deliverWake(turn.packet)
          const terminalAddress = delivered?.terminalAddress
          for (const it of items) {
            it.onDispatched?.({
              wakeId: turn.active.wakeId,
              ...(terminalAddress ? { terminalAddress } : {}),
            })
          }
        } catch (cause) {
          if (slot.inFlight === turn.active) slot.inFlight = null
          const err = cause instanceof Error ? cause : new Error(String(cause))
          for (const it of items) it.onDeliveryError?.(err)
          this.reportError(err, slot.projectSlug)
          if (slot.pending.length > 0 && this.isSlotAlive(slot)) continue
          if (slot.target.role === 'coordinator') {
            await this.rearmHoldIfIdle(slot.projectSlug)
          }
          break
        }
      }
    } finally {
      slot.draining = false
    }
  }

  async recordToolTurnClose(
    projectSlug: string,
    target: ProjectWakeTarget,
    event: ProjectTurnCloseEvent,
  ): Promise<{ turnClosed: boolean; holdArmed: boolean }> {
    this.assertUsable()
    const slot = this.slots.get(sessionSlotKey(projectSlug, target))
    let closesTurn = false
    let holdArmed = false

    if (event.kind === 'post_message') {
      closesTurn = event.lastMessage !== false
      if (target.role === 'coordinator' && event.target === 'channel') {
        this.clearHoldState(projectSlug)
      }
    } else {
      closesTurn = true
      if (target.role === 'coordinator') {
        if (event.reason === 'holding_updates') {
          if (!this.holds.has(projectSlug)) {
            this.holds.set(projectSlug, createInitialHoldState(this.cfg.now()))
          }
          holdArmed = true
        } else {
          this.clearHoldState(projectSlug)
        }
      }
    }

    if (closesTurn && slot?.inFlight) {
      slot.inFlight.turnClosed = true
      slot.inFlight = null
    }
    if (slot && slot.inFlight === null && slot.pending.length > 0) {
      await this.drainSlot(slot)
    }
    if (target.role === 'coordinator') {
      await this.rearmHoldIfIdle(projectSlug)
    }
    return { turnClosed: closesTurn, holdArmed }
  }

  private async armFollowUpWakes(projectSlug: string): Promise<void> {
    const hold = this.holds.get(projectSlug)
    if (!hold) return
    const nowMs = this.cfg.now()
    const snapshot = await this.getIdleHoldSnapshot(projectSlug, hold, nowMs)
    if (!snapshot) return
    hold.retryCount = 0
    this.cancelHoldTimers(hold)
    const plan = computeFollowUpTimerPlan({
      snapshot,
      nowMs,
      heldSince: hold.heldSince,
      lastFollowUpWakeAt: hold.lastFollowUpWakeAt,
      timeLimitMs: this.cfg.timeLimitMs,
      quietWindowMs: this.cfg.quietWindowMs,
      quietDraftPollMs: this.cfg.quietDraftPollMs,
      catchUpMs: this.cfg.catchUpMs,
    })
    for (const { reason, delayMs } of plan) {
      this.scheduleFollowUpTimer(projectSlug, hold, reason, delayMs)
    }
  }

  private async fireFollowUpWake(
    projectSlug: string,
    reason: FollowUpWakeReason,
  ): Promise<void> {
    const hold = this.holds.get(projectSlug)
    if (!hold || this.disposed) return
    const nowMs = this.cfg.now()
    this.cancelHoldTimers(hold)
    hold.retryCount = 0
    hold.lastFollowUpWakeAt = nowMs
    await this.enqueueWake(projectSlug, COORDINATOR_TARGET, {
      reason,
      timestamp: nowMs,
    })
  }

  private async handleFollowUpTimerFired(
    projectSlug: string,
    reason: FollowUpWakeReason,
  ): Promise<void> {
    const hold = this.holds.get(projectSlug)
    if (!hold) return
    delete hold.timers[reason]
    try {
      const snap = await this.getIdleHoldSnapshot(projectSlug, hold)
      if (!snap) return
      hold.retryCount = 0
      if (shouldFireFollowUpTimer(reason, snap.state))
        await this.fireFollowUpWake(projectSlug, reason)
      else await this.armFollowUpWakes(projectSlug)
    } catch (cause) {
      this.reportError(cause, projectSlug)
      if (
        !this.disposed &&
        this.holds.get(projectSlug) === hold &&
        !this.isCoordinatorInFlight(projectSlug) &&
        Object.keys(hold.timers).length === 0
      ) {
        const delayMs = computeHoldRetryDelayMs(
          hold.retryCount,
          this.cfg.quietDraftPollMs,
          this.cfg.timeLimitMs,
        )
        hold.retryCount = Math.min(hold.retryCount + 1, 10)
        this.scheduleFollowUpTimer(projectSlug, hold, reason, delayMs)
      }
    }
  }

  async onUserReturnedToProject(projectSlug: string): Promise<boolean> {
    this.assertUsable()
    const hold = this.holds.get(projectSlug)
    if (
      !hold ||
      hold.returningCheckInFlight ||
      hasActiveOrPendingCatchUp(this.coordSlot(projectSlug))
    ) {
      return false
    }
    hold.returningCheckInFlight = true
    try {
      const snap = await this.presence.getPresenceSnapshot(projectSlug, {
        nowMs: this.cfg.now(),
      })
      if (
        this.disposed ||
        this.holds.get(projectSlug) !== hold ||
        hasActiveOrPendingCatchUp(this.coordSlot(projectSlug))
      ) {
        return false
      }
      if (snap.state !== 'away') {
        await this.rearmHoldIfIdle(projectSlug)
        return false
      }
      await this.fireFollowUpWake(projectSlug, 'catch_up_wake')
      return true
    } finally {
      hold.returningCheckInFlight = false
    }
  }

  async onMainDraftChanged(
    projectSlug: string,
    hasDraft: boolean,
  ): Promise<void> {
    this.assertUsable()
    this.presence.setMainDraft(projectSlug, hasDraft)
    const hold = this.holds.get(projectSlug)
    if (!hold) return
    const snap = await this.getIdleHoldSnapshot(projectSlug, hold)
    if (!snap) return
    if (
      !hasDraft &&
      snap.state === 'present' &&
      hold.timers.quiet_wake !== undefined
    ) {
      await this.fireFollowUpWake(projectSlug, 'quiet_wake')
      return
    }
    await this.armFollowUpWakes(projectSlug)
  }

  async onSessionIdle(
    projectSlug: string,
    target: ProjectWakeTarget,
  ): Promise<SessionIdleGuardResult> {
    this.assertUsable()
    const slot = this.slots.get(sessionSlotKey(projectSlug, target))
    if (!slot?.inFlight || slot.inFlight.turnClosed || slot.inFlight.nudging) {
      return { action: 'noop' }
    }

    const active = slot.inFlight
    const nowMs = this.cfg.now()
    active.nudging = true
    try {
      if (active.nudgeCount < this.cfg.maxUnclosedTurnNudges) {
        const attempt = ++active.nudgeCount
        const presence = await this.presence.getPresenceSnapshot(projectSlug, {
          nowMs,
        })
        if (
          !this.isSlotAlive(slot) ||
          slot.inFlight !== active ||
          active.turnClosed
        ) {
          return { action: 'noop' }
        }
        const hold =
          target.role === 'coordinator'
            ? this.holds.get(projectSlug)
            : undefined
        const packet = buildUnclosedTurnNudgePacket({
          projectSlug,
          target,
          active,
          nowMs,
          presence,
          hold,
          attempt,
          maxNudges: this.cfg.maxUnclosedTurnNudges,
        })
        try {
          await this.cfg.deliverWake(packet)
        } catch (cause) {
          this.reportError(cause, projectSlug)
        }
        return { action: 'nudged', wakeId: active.wakeId, attempt }
      }

      slot.inFlight = null
      const failure = buildUnrecoverableTurnFailure(
        projectSlug,
        target,
        active,
        nowMs,
      )
      try {
        await this.cfg.onUnrecoverableTurnFailure?.(failure)
      } catch (cause) {
        this.reportError(cause, projectSlug)
      }

      if (this.isSlotAlive(slot)) {
        if (target.role === 'thread') {
          await this.enqueueWake(
            projectSlug,
            COORDINATOR_TARGET,
            buildThreadStalledWakeItem(target.threadId, active, nowMs),
          )
        } else {
          this.reportError(
            buildCoordinatorStalledError(projectSlug, active),
            projectSlug,
          )
        }
        if (slot.pending.length > 0 && this.isSlotAlive(slot)) {
          await this.drainSlot(slot)
        }
        if (target.role === 'coordinator') {
          await this.rearmHoldIfIdle(projectSlug)
        }
      }
      return { action: 'failed', failure }
    } finally {
      active.nudging = false
    }
  }

  async resetSession(
    projectSlug: string,
    target: ProjectWakeTarget,
    options?: {
      drainPending?: boolean
      clearPending?: boolean
      notifyCoordinatorReason?: string
    },
  ): Promise<{ hadUnclosedInFlight: boolean; wakeId: string | null }> {
    if (this.disposed) {
      return { hadUnclosedInFlight: false, wakeId: null }
    }
    const key = sessionSlotKey(projectSlug, target)
    const slot = this.slots.get(key)
    if (!slot) return { hadUnclosedInFlight: false, wakeId: null }

    const active = slot.inFlight
    const hadUnclosedInFlight = Boolean(active && !active.turnClosed)
    const wakeId = active?.wakeId ?? null
    slot.inFlight = null
    if (options?.clearPending === true) {
      slot.pending = []
      if (!slot.draining) this.slots.delete(key)
    }

    if (
      target.role === 'thread' &&
      active &&
      hadUnclosedInFlight &&
      options?.notifyCoordinatorReason
    ) {
      await this.enqueueWake(
        projectSlug,
        COORDINATOR_TARGET,
        buildThreadExitedWakeItem(
          target.threadId,
          active,
          options.notifyCoordinatorReason,
          this.cfg.now(),
        ),
      )
    }

    if (
      options?.drainPending === true &&
      slot.pending.length > 0 &&
      this.isSlotAlive(slot)
    ) {
      await this.drainSlot(slot)
    }
    if (target.role === 'coordinator' && options?.drainPending === true) {
      await this.rearmHoldIfIdle(projectSlug)
    }
    return { hadUnclosedInFlight, wakeId }
  }

  clearProject(projectSlug: string): void {
    this.clearHoldState(projectSlug)
    const prefix = `${projectSlug}::`
    for (const key of [...this.slots.keys()]) {
      if (key.startsWith(prefix)) this.slots.delete(key)
    }
    this.presence.clearProject(projectSlug)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const handle of [...this.activeTimers])
      this.cfg.timers.clearTimeout(handle)
    this.activeTimers.clear()
    this.holds.clear()
    this.slots.clear()
    this.presence.clearAll()
  }
}
