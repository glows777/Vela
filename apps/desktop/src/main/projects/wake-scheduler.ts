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

import type { ProjectTurnStatus } from '../../shared/projects.ts'
import type {
  ProjectPresenceSnapshot,
  ProjectPresenceTracker,
  ProjectWakeReason,
} from './presence.ts'
import { ProjectTurnStatusTracker } from './turn-status.ts'
import * as H from './wake-scheduler-helpers.ts'
import {
  applyWakeDeliveredState,
  armUnstartedWakeTimer,
  ProjectWakeHoldManager,
  runSessionIdleGuard,
  scheduleScopedIdleReplay,
} from './wake-scheduler-holds.ts'

export {
  DEFAULT_CATCH_UP_WAKE_MS,
  DEFAULT_MAX_UNCLOSED_TURN_NUDGES,
  DEFAULT_QUIET_DRAFT_POLL_MS,
  DEFAULT_QUIET_WAKE_MS,
  DEFAULT_TIME_LIMIT_WAKE_MS,
  type ProjectNoReplyReason,
  type ProjectWakePacket,
  type ProjectWakeSchedulerOptions,
  type ProjectWakeTarget,
  UNCLOSED_TURN_NUDGE_TEXT,
  type UnrecoverableTurnFailure,
  type WakeTimerDriver,
  type WakeTimerHandle,
} from './wake-scheduler-helpers.ts'

/** Serialized Wake scheduler, `holding_updates` Follow-up Wakes, and Unclosed Turn Guard. */
export class ProjectWakeScheduler {
  readonly presence: ProjectPresenceTracker
  private readonly cfg: H.ResolvedWakeSchedulerConfig
  private readonly slots = new Map<string, H.SessionWakeSlot>()
  private readonly holdMgr: ProjectWakeHoldManager
  private readonly turnTracker: ProjectTurnStatusTracker
  private disposed = false

  constructor(options: H.ProjectWakeSchedulerOptions) {
    this.cfg = H.resolveWakeSchedulerConfig(options)
    this.presence = this.cfg.presence
    this.turnTracker = new ProjectTurnStatusTracker({
      onStatus: this.cfg.onTurnStatus,
      now: this.cfg.now,
    })
    this.holdMgr = new ProjectWakeHoldManager({
      cfg: this.cfg,
      isDisposed: () => this.disposed,
      isCoordinatorInFlight: (slug) => Boolean(this.coordSlot(slug)?.inFlight),
      getCoordSlot: (slug) => this.coordSlot(slug),
      enqueueCoordinatorWake: (slug, reason, nowMs) =>
        this.enqueueWake(slug, H.COORDINATOR_TARGET, {
          reason,
          timestamp: nowMs,
        }),
      reportError: (cause, slug) => this.reportError(cause, slug),
    })
  }

  private assertUsable(): void {
    if (this.disposed) throw new Error('ProjectWakeScheduler is disposed.')
  }

  private reportError(cause: unknown, projectSlug?: string): void {
    if (this.disposed) return
    const error = cause instanceof Error ? cause : new Error(String(cause))
    this.cfg.onError?.(error, projectSlug ? { projectSlug } : undefined)
  }

  private slotFor(
    slug: string,
    target: H.ProjectWakeTarget,
  ): H.SessionWakeSlot {
    const key = H.sessionSlotKey(slug, target)
    let slot = this.slots.get(key)
    if (!slot) {
      slot = H.createSessionSlot(slug, target)
      this.slots.set(key, slot)
    }
    return slot
  }

  private coordSlot(slug: string): H.SessionWakeSlot | undefined {
    return this.slots.get(H.sessionSlotKey(slug, H.COORDINATOR_TARGET))
  }

  private isSlotAlive(slot: H.SessionWakeSlot): boolean {
    return (
      !this.disposed &&
      this.slots.get(H.sessionSlotKey(slot.projectSlug, slot.target)) === slot
    )
  }

  private async enqueueRecordedThreadActivity(
    projectSlug: string,
    threadId: string,
    messageId: string,
    target: H.ProjectWakeTarget,
    item: Omit<H.QueuedWakeItem, 'timestamp' | 'messageId' | 'threadId'> & {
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
    let unstarted = 0
    for (const slot of this.slots.values()) {
      if (slot.inFlight?.unstartedTimer) unstarted++
    }
    return this.holdMgr.pendingTimerCount() + unstarted
  }

  getHoldState(
    projectSlug: string,
  ): { heldSince: number; heldUpdateCount: number } | null {
    return this.holdMgr.getHoldState(projectSlug)
  }

  getTurnStatus(
    projectSlug: string,
    target: H.ProjectWakeTarget,
  ): ProjectTurnStatus | null {
    return this.turnTracker.get(projectSlug, target)
  }

  getInFlightWake(projectSlug: string, target: H.ProjectWakeTarget) {
    const active = this.slots.get(
      H.sessionSlotKey(projectSlug, target),
    )?.inFlight
    if (!active) return null
    return {
      wakeId: active.wakeId,
      reason: active.reason,
      delivered: active.delivered,
      turnClosed: active.turnClosed,
      nudgeCount: active.nudgeCount,
    }
  }

  isTargetBusy(projectSlug: string, target: H.ProjectWakeTarget): boolean {
    const slot = this.slots.get(H.sessionSlotKey(projectSlug, target))
    return Boolean(
      slot &&
        (slot.inFlight !== null || slot.draining || slot.pending.length > 0),
    )
  }

  async enqueueWake(
    projectSlug: string,
    target: H.ProjectWakeTarget,
    item: H.QueuedWakeItem | readonly H.QueuedWakeItem[],
  ): Promise<void> {
    this.assertUsable()
    const slot = this.slotFor(projectSlug, target)
    if (Array.isArray(item)) slot.pending.push(...item)
    else slot.pending.push(item as H.QueuedWakeItem)
    await this.drainSlot(slot)
  }

  async enqueueUserMessageWake(
    input: H.EnqueueUserMessageWakeInput,
  ): Promise<void> {
    this.assertUsable()
    const timestamp = input.timestamp ?? this.cfg.now()
    this.presence.recordHumanMessage(input.projectSlug, {
      target:
        input.target.role === 'coordinator' ? 'channel' : input.target.threadId,
      messageId: input.messageId,
      timestamp,
    })
    const absorbed =
      input.target.role === 'coordinator'
        ? this.holdMgr.absorbForUserMessage(input.projectSlug)
        : undefined
    await this.enqueueWake(
      input.projectSlug,
      input.target,
      H.buildUserMessageWakeItem(input, timestamp, absorbed),
    )
    if (input.target.role === 'thread') {
      await this.holdMgr.rearmIfIdle(input.projectSlug)
    }
  }

  async enqueueThreadMessageWake(
    input: H.EnqueueThreadMessageWakeInput,
  ): Promise<void> {
    this.holdMgr.incrementHeldUpdates(input.projectSlug)
    await this.enqueueRecordedThreadActivity(
      input.projectSlug,
      input.threadId,
      input.messageId,
      H.COORDINATOR_TARGET,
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

  async enqueueRelayWake(input: H.EnqueueRelayWakeInput): Promise<void> {
    await this.enqueueRecordedThreadActivity(
      input.projectSlug,
      input.threadId,
      input.messageId,
      { role: 'thread', threadId: input.threadId },
      H.buildRelayWakeItem(input),
    )
  }

  async enqueueEventWake(input: H.EnqueueEventWakeInput): Promise<void> {
    await this.enqueueWake(
      input.projectSlug,
      { role: 'thread', threadId: input.threadId },
      H.buildEventWakeItem(input, this.cfg.now()),
    )
  }

  private buildWakeTurn(
    slot: H.SessionWakeSlot,
    items: H.QueuedWakeItem[],
    reason: ProjectWakeReason,
    nowMs: number,
    presence: ProjectPresenceSnapshot,
  ): { active: H.ActiveWakeState; packet: H.ProjectWakePacket } {
    const hold =
      slot.target.role === 'coordinator'
        ? this.holdMgr.getHold(slot.projectSlug)
        : undefined
    if (hold) this.holdMgr.cancelHoldTimers(hold)
    return H.buildWakeTurnState({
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
    item: H.QueuedWakeItem,
    deliver: (packet: H.ProjectWakePacket) => Promise<T>,
  ): Promise<{ mode: 'delivered'; result: T } | { mode: 'queued' }> {
    this.assertUsable()
    const slot = this.slotFor(projectSlug, H.COORDINATOR_TARGET)
    if (slot.inFlight !== null || slot.draining || slot.pending.length > 0) {
      slot.pending.push(item)
      if (slot.inFlight === null && !slot.draining) await this.drainSlot(slot)
      return { mode: 'queued' }
    }
    slot.draining = true
    let active: H.ActiveWakeState | null = null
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
      this.turnTracker.recordWaking(projectSlug, H.COORDINATOR_TARGET, active)
      item.onDispatchStart?.({ wakeId: active.wakeId })
      const result = await deliver(turn.packet)
      if (
        this.isSlotAlive(slot) &&
        slot.inFlight === active &&
        !active.turnClosed
      ) {
        const maybeAddr =
          result && typeof result === 'object'
            ? ((
                result as {
                  targetMainTerminalAddress?: unknown
                  terminalAddress?: unknown
                }
              ).targetMainTerminalAddress ??
              (result as { terminalAddress?: unknown }).terminalAddress)
            : undefined
        const replayIdle = this.markWakeDelivered(
          slot,
          active,
          typeof maybeAddr === 'string' && maybeAddr.trim()
            ? { terminalAddress: maybeAddr.trim() }
            : undefined,
        )
        this.turnTracker.recordWorking(
          projectSlug,
          H.COORDINATOR_TARGET,
          active,
        )
        if (replayIdle) {
          this.scheduleIdleReplay(slot, active)
        }
      }
      item.onDispatched?.({ wakeId: active.wakeId })
      return { mode: 'delivered', result }
    } catch (error) {
      H.clearUnstartedWakeTimer(this.cfg.timers, active)
      const wasActive =
        Boolean(active) &&
        this.isSlotAlive(slot) &&
        slot.inFlight === active &&
        !active!.turnClosed
      if (active && slot.inFlight === active) slot.inFlight = null
      if (wasActive && active) {
        const msg = error instanceof Error ? error.message : String(error)
        this.turnTracker.recordError(
          projectSlug,
          H.COORDINATOR_TARGET,
          active,
          msg,
        )
      }
      throw error
    } finally {
      slot.draining = false
      if (slot.inFlight === null && this.isSlotAlive(slot)) {
        if (slot.pending.length > 0) void this.drainSlot(slot)
        else void this.holdMgr.rearmIfIdle(projectSlug)
      }
    }
  }

  private async drainSlot(slot: H.SessionWakeSlot): Promise<void> {
    if (this.disposed || slot.draining) return
    slot.draining = true
    try {
      while (
        !this.disposed &&
        slot.inFlight === null &&
        slot.pending.length > 0
      ) {
        const rawItems = H.takeNextWakeBatch(slot.pending)
        const items = rawItems.some((it) => it.beforeDeliver)
          ? await H.filterDeliverableWakeItems(rawItems)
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
          H.pickPrimaryWakeReason(items),
          nowMs,
          presence,
        )
        slot.inFlight = turn.active
        this.turnTracker.recordWaking(
          slot.projectSlug,
          slot.target,
          turn.active,
        )
        for (const it of items) {
          it.onDispatchStart?.({ wakeId: turn.active.wakeId })
        }
        try {
          const delivered = await this.cfg.deliverWake(turn.packet)
          if (
            this.isSlotAlive(slot) &&
            slot.inFlight === turn.active &&
            !turn.active.turnClosed
          ) {
            const replayIdle = this.markWakeDelivered(
              slot,
              turn.active,
              delivered ?? undefined,
            )
            this.turnTracker.recordWorking(
              slot.projectSlug,
              slot.target,
              turn.active,
            )
            if (replayIdle) {
              this.scheduleIdleReplay(slot, turn.active)
            }
          }
          const terminalAddress = delivered?.terminalAddress
          for (const it of items) {
            it.onDispatched?.({
              wakeId: turn.active.wakeId,
              ...(terminalAddress ? { terminalAddress } : {}),
            })
          }
        } catch (cause) {
          H.clearUnstartedWakeTimer(this.cfg.timers, turn.active)
          const wasActive =
            this.isSlotAlive(slot) &&
            slot.inFlight === turn.active &&
            !turn.active.turnClosed
          if (slot.inFlight === turn.active) slot.inFlight = null
          const err = cause instanceof Error ? cause : new Error(String(cause))
          if (wasActive) {
            this.turnTracker.recordError(
              slot.projectSlug,
              slot.target,
              turn.active,
              err.message,
            )
          }
          for (const it of items) it.onDeliveryError?.(err)
          this.reportError(err, slot.projectSlug)
          if (slot.pending.length > 0 && this.isSlotAlive(slot)) continue
          if (slot.target.role === 'coordinator') {
            await this.holdMgr.rearmIfIdle(slot.projectSlug)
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
    target: H.ProjectWakeTarget,
    event: H.ProjectTurnCloseEvent,
  ): Promise<{ turnClosed: boolean; holdArmed: boolean }> {
    this.assertUsable()
    const slot = this.slots.get(H.sessionSlotKey(projectSlug, target))
    let closesTurn = false
    let holdArmed = false

    if (event.kind === 'post_message') {
      closesTurn = event.lastMessage !== false
      if (target.role === 'coordinator' && event.target === 'channel') {
        this.holdMgr.clearHoldState(projectSlug)
      }
    } else {
      closesTurn = true
      if (target.role === 'coordinator') {
        if (event.reason === 'holding_updates') {
          this.holdMgr.ensureHolding(projectSlug)
          holdArmed = true
        } else {
          this.holdMgr.clearHoldState(projectSlug)
        }
      }
    }

    const closedActive = slot?.inFlight ?? null
    if (!closesTurn && slot?.inFlight && !slot.inFlight.turnClosed) {
      slot.inFlight.sawWorking = true
      H.clearUnstartedWakeTimer(this.cfg.timers, slot.inFlight)
    }
    if (closesTurn && slot?.inFlight) {
      H.clearUnstartedWakeTimer(this.cfg.timers, slot.inFlight)
      slot.inFlight.turnClosed = true
      slot.inFlight = null
    }
    if (closesTurn) {
      this.turnTracker.recordClosed(projectSlug, target, closedActive, event)
    }
    if (slot && slot.inFlight === null && slot.pending.length > 0) {
      await this.drainSlot(slot)
    }
    if (target.role === 'coordinator') {
      await this.holdMgr.rearmIfIdle(projectSlug)
    }
    return { turnClosed: closesTurn, holdArmed }
  }

  async onUserReturnedToProject(projectSlug: string): Promise<boolean> {
    this.assertUsable()
    const hold = this.holdMgr.getHold(projectSlug)
    if (
      !hold ||
      hold.returningCheckInFlight ||
      H.hasActiveOrPendingCatchUp(this.coordSlot(projectSlug))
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
        this.holdMgr.getHold(projectSlug) !== hold ||
        H.hasActiveOrPendingCatchUp(this.coordSlot(projectSlug))
      ) {
        return false
      }
      if (snap.state !== 'away') {
        await this.holdMgr.rearmIfIdle(projectSlug)
        return false
      }
      await this.holdMgr.fireFollowUpWake(projectSlug, 'catch_up_wake')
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
    const hold = this.holdMgr.getHold(projectSlug)
    if (!hold) return
    const snap = await this.holdMgr.getIdleHoldSnapshot(projectSlug, hold)
    if (!snap) return
    if (
      !hasDraft &&
      snap.state === 'present' &&
      hold.timers.quiet_wake !== undefined
    ) {
      await this.holdMgr.fireFollowUpWake(projectSlug, 'quiet_wake')
      return
    }
    await this.holdMgr.armFollowUpWakes(projectSlug)
  }

  private scheduleIdleReplay(
    slot: H.SessionWakeSlot,
    expectedActive: H.ActiveWakeState,
  ): void {
    scheduleScopedIdleReplay({
      cfg: this.cfg,
      isDisposed: () => this.disposed,
      isSlotAlive: (s) => this.isSlotAlive(s),
      onIdle: (slug, target) =>
        this.onSessionIdle(slug, target, { prevWasWorking: true }),
      reportError: (cause, slug) => this.reportError(cause, slug),
      slot,
      expectedActive,
    })
  }

  private markWakeDelivered(
    slot: H.SessionWakeSlot,
    active: H.ActiveWakeState,
    delivered?: H.DeliveredWakeInfo,
  ): boolean {
    return applyWakeDeliveredState({
      cfg: this.cfg,
      slot,
      active,
      delivered,
      armWatchdog: (s, a) => this.armUnstartedWakeWatchdog(s, a),
    })
  }

  private armUnstartedWakeWatchdog(
    slot: H.SessionWakeSlot,
    active: H.ActiveWakeState,
  ): void {
    armUnstartedWakeTimer({
      cfg: this.cfg,
      turnTracker: this.turnTracker,
      holdMgr: this.holdMgr,
      isDisposed: () => this.disposed,
      isSlotAlive: (s) => this.isSlotAlive(s),
      enqueueWake: (slug, target, item) => this.enqueueWake(slug, target, item),
      drainSlot: (s) => this.drainSlot(s),
      reportError: (cause, slug) => this.reportError(cause, slug),
      slot,
      active,
    })
  }

  /** Clears pre-send working/idle state right before `terminal.send` dispatches the active wake. */
  markWakeSendDispatched(
    projectSlug: string,
    target: H.ProjectWakeTarget,
  ): void {
    if (this.disposed) return
    const slot = this.slots.get(H.sessionSlotKey(projectSlug, target))
    if (!slot?.inFlight || slot.inFlight.turnClosed) return
    slot.inFlight.sawWorking = false
    slot.inFlight.pendingIdleAfterDeliver = false
  }

  /** Marks an in-flight wake as having entered live execution, disarming the unstarted watchdog. */
  observeSessionWorking(
    projectSlug: string,
    target: H.ProjectWakeTarget,
  ): void {
    if (this.disposed) return
    const slot = this.slots.get(H.sessionSlotKey(projectSlug, target))
    if (!slot?.inFlight || slot.inFlight.turnClosed) return
    slot.inFlight.sawWorking = true
    slot.inFlight.pendingIdleAfterDeliver = false
    H.clearUnstartedWakeTimer(this.cfg.timers, slot.inFlight)
  }

  async onSessionIdle(
    projectSlug: string,
    target: H.ProjectWakeTarget,
    options?: {
      terminalTurn?: number
      prevWasWorking?: boolean
      isDone?: boolean
    },
  ): Promise<H.SessionIdleGuardResult> {
    this.assertUsable()
    const slot = this.slots.get(H.sessionSlotKey(projectSlug, target))
    if (!slot?.inFlight || slot.inFlight.turnClosed) {
      return { action: 'noop' }
    }

    const active = slot.inFlight
    if (!active.delivered || active.nudging) {
      if (active.sawWorking || options?.prevWasWorking || options?.isDone) {
        active.sawWorking = true
        active.pendingIdleAfterDeliver = true
      }
      return { action: 'noop' }
    }

    if (
      options &&
      !active.sawWorking &&
      !options.prevWasWorking &&
      active.deliveredTurn !== null &&
      typeof options.terminalTurn === 'number' &&
      options.terminalTurn <= active.deliveredTurn
    ) {
      return { action: 'noop' }
    }

    return runSessionIdleGuard({
      cfg: this.cfg,
      presence: this.presence,
      turnTracker: this.turnTracker,
      holdMgr: this.holdMgr,
      isSlotAlive: (s) => this.isSlotAlive(s),
      markWakeDelivered: (s, a, d) => this.markWakeDelivered(s, a, d),
      replayIdle: (s, a) => this.scheduleIdleReplay(s, a),
      enqueueWake: (slug, t, item) => this.enqueueWake(slug, t, item),
      drainSlot: (s) => this.drainSlot(s),
      reportError: (cause, slug) => this.reportError(cause, slug),
      projectSlug,
      target,
      slot,
      active,
    })
  }

  async resetSession(
    projectSlug: string,
    target: H.ProjectWakeTarget,
    options?: {
      drainPending?: boolean
      clearPending?: boolean
      notifyCoordinatorReason?: string
      errorReason?: string
    },
  ): Promise<{ hadUnclosedInFlight: boolean; wakeId: string | null }> {
    if (this.disposed) {
      return { hadUnclosedInFlight: false, wakeId: null }
    }
    const key = H.sessionSlotKey(projectSlug, target)
    const slot = this.slots.get(key)
    if (!slot) {
      if (!options?.errorReason) {
        this.turnTracker.clearTarget(projectSlug, target)
      }
      return { hadUnclosedInFlight: false, wakeId: null }
    }

    const active = slot.inFlight
    H.clearUnstartedWakeTimer(this.cfg.timers, active)
    const hadUnclosedInFlight = Boolean(active && !active.turnClosed)
    const wakeId = active?.wakeId ?? null
    slot.inFlight = null
    if (options?.clearPending === true) {
      slot.pending = []
      if (!slot.draining) this.slots.delete(key)
    }

    if (hadUnclosedInFlight && active && options?.errorReason) {
      this.turnTracker.recordError(
        projectSlug,
        target,
        active,
        options.errorReason,
      )
    } else if (!options?.errorReason) {
      this.turnTracker.clearTarget(projectSlug, target)
    }

    if (
      target.role === 'thread' &&
      active &&
      hadUnclosedInFlight &&
      options?.notifyCoordinatorReason
    ) {
      await this.enqueueWake(
        projectSlug,
        H.COORDINATOR_TARGET,
        H.buildThreadExitedWakeItem(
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
      await this.holdMgr.rearmIfIdle(projectSlug)
    }
    return { hadUnclosedInFlight, wakeId }
  }

  clearProject(projectSlug: string): void {
    this.holdMgr.clearHoldState(projectSlug)
    this.turnTracker.clearProject(projectSlug)
    const prefix = `${projectSlug}::`
    for (const [key, slot] of [...this.slots.entries()]) {
      if (key.startsWith(prefix)) {
        H.clearUnstartedWakeTimer(this.cfg.timers, slot.inFlight)
        this.slots.delete(key)
      }
    }
    this.presence.clearProject(projectSlug)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.holdMgr.dispose()
    for (const slot of this.slots.values()) {
      H.clearUnstartedWakeTimer(this.cfg.timers, slot.inFlight)
    }
    this.slots.clear()
    this.turnTracker.clearAll()
    this.presence.clearAll()
  }
}
