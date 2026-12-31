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
  ProjectTargetQueuePauseReason,
  ProjectTargetQueueState,
  ProjectTurnStatus,
} from '../../shared/projects.ts'
import type {
  ProjectPresenceSnapshot,
  ProjectPresenceTracker,
  ProjectWakeReason,
} from './presence.ts'
import { ProjectTurnStatusTracker } from './turn-status.ts'
import {
  buildEventWakeItem,
  cancelSlotQueuedHumanItems,
  drainWakeSlot,
  emitSlotQueueState,
  popSlotQueuedHumanItem,
  prepareSlotSteerPacket,
  projectSlotQueueState,
  resetWakeSlotSession,
  restoreSlotQueuedHumanItem,
  runSerializedCoordinatorSlotDelivery,
  stopSlotInFlightTurn,
} from './wake-scheduler-control.ts'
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

  recordRecoveryFallbackError(
    slug: string,
    target: H.ProjectWakeTarget,
    error: string,
    reason: ProjectWakeReason,
  ): boolean {
    if (this.disposed || this.isTargetBusy(slug, target)) return false
    return this.turnTracker.recordRecoveryFallbackError(
      slug,
      target,
      error,
      reason,
    )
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

  getQueueState(
    projectSlug: string,
    target: H.ProjectWakeTarget,
  ): ProjectTargetQueueState {
    return projectSlotQueueState(
      this.slots.get(H.sessionSlotKey(projectSlug, target)),
    )
  }

  stopInFlightTurn(projectSlug: string, target: H.ProjectWakeTarget) {
    this.assertUsable()
    const slot = this.slots.get(H.sessionSlotKey(projectSlug, target))
    if (target.role === 'coordinator') {
      this.holdMgr.clearHoldState(projectSlug)
    }
    return stopSlotInFlightTurn({
      cfg: this.cfg,
      turnTracker: this.turnTracker,
      slot,
      projectSlug,
      target,
    })
  }

  enqueueQueuedHumanWake(
    projectSlug: string,
    target: H.ProjectWakeTarget,
    item: H.QueuedWakeItem,
  ): ProjectTargetQueueState {
    this.assertUsable()
    const slot = this.slotFor(projectSlug, target)
    slot.pending.push(item)
    return emitSlotQueueState(this.cfg, slot)
  }

  cancelQueuedHumanMessage(
    projectSlug: string,
    target: H.ProjectWakeTarget,
    itemId?: string,
  ) {
    this.assertUsable()
    const slot = this.slots.get(H.sessionSlotKey(projectSlug, target))
    return cancelSlotQueuedHumanItems(this.cfg, slot, itemId)
  }

  popQueuedHumanMessage(
    projectSlug: string,
    target: H.ProjectWakeTarget,
    itemId?: string,
  ): H.QueuedWakeItem | null {
    this.assertUsable()
    const slot = this.slots.get(H.sessionSlotKey(projectSlug, target))
    return popSlotQueuedHumanItem(this.cfg, slot, itemId)
  }

  restoreQueuedHumanMessage(
    projectSlug: string,
    target: H.ProjectWakeTarget,
    item: H.QueuedWakeItem,
    pause?: { reason: ProjectTargetQueuePauseReason; error?: string },
  ): ProjectTargetQueueState {
    this.assertUsable()
    const slot = this.slotFor(projectSlug, target)
    return restoreSlotQueuedHumanItem(this.cfg, slot, item, pause)
  }

  drainPendingIfIdle(
    projectSlug: string,
    target: H.ProjectWakeTarget,
  ): Promise<void> | undefined {
    if (this.disposed) return undefined
    const slot = this.slots.get(H.sessionSlotKey(projectSlug, target))
    if (
      !slot ||
      slot.paused ||
      slot.draining ||
      slot.inFlight !== null ||
      slot.pending.length === 0
    ) {
      return undefined
    }
    return this.drainSlot(slot)
  }

  async unpauseAndDrainSlot(
    projectSlug: string,
    target: H.ProjectWakeTarget,
  ): Promise<void> {
    this.assertUsable()
    const slot = this.slots.get(H.sessionSlotKey(projectSlug, target))
    if (!slot) return
    slot.paused = false
    slot.pausedReason = undefined
    slot.lastQueueError = undefined
    emitSlotQueueState(this.cfg, slot)
    await this.drainSlot(slot)
  }

  async prepareSteerActiveTurn(params: {
    projectSlug: string
    target: H.ProjectWakeTarget
    item: H.QueuedWakeItem
    terminalAddress: string
  }): Promise<{ active: H.ActiveWakeState; packet: H.ProjectWakePacket }> {
    this.assertUsable()
    const slot = this.slotFor(params.projectSlug, params.target)
    const epoch = slot.stopEpoch
    const nowMs = this.cfg.now()
    const presence = await this.presence.getPresenceSnapshot(
      params.projectSlug,
      { nowMs },
    )
    if (!this.isSlotAlive(slot) || slot.stopEpoch !== epoch) {
      throw new Error('Turn was stopped before steer could be delivered.')
    }
    const hold =
      params.target.role === 'coordinator'
        ? this.holdMgr.getHold(params.projectSlug)
        : undefined
    if (hold) this.holdMgr.cancelHoldTimers(hold)
    return prepareSlotSteerPacket({
      cfg: this.cfg,
      turnTracker: this.turnTracker,
      slot,
      item: params.item,
      presence,
      hold,
      nowMs,
      terminalAddress: params.terminalAddress,
    })
  }

  finishSteerDelivery(
    projectSlug: string,
    target: H.ProjectWakeTarget,
    active: H.ActiveWakeState,
    delivered?: H.DeliveredWakeInfo,
  ): void {
    const slot = this.slots.get(H.sessionSlotKey(projectSlug, target))
    if (!slot) return
    this.finishWakeDelivery(slot, active, delivered)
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
      buildEventWakeItem(input, this.cfg.now()),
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

  private finishWakeDelivery(
    slot: H.SessionWakeSlot,
    active: H.ActiveWakeState,
    delivered?: H.DeliveredWakeInfo,
  ): void {
    if (
      !this.isSlotAlive(slot) ||
      slot.inFlight !== active ||
      active.turnClosed
    ) {
      return
    }
    const replayIdle = this.markWakeDelivered(slot, active, delivered)
    this.turnTracker.recordWorking(slot.projectSlug, slot.target, active)
    if (replayIdle) this.scheduleIdleReplay(slot, active)
  }

  /** Runs a custom Coordinator wake delivery atomically inside the single-flight slot when idle. */
  async runSerializedCoordinatorDelivery<T>(
    projectSlug: string,
    item: H.QueuedWakeItem,
    deliver: (packet: H.ProjectWakePacket) => Promise<T>,
  ): Promise<{ mode: 'delivered'; result: T } | { mode: 'queued' }> {
    this.assertUsable()
    return await runSerializedCoordinatorSlotDelivery({
      cfg: this.cfg,
      turnTracker: this.turnTracker,
      slot: this.slotFor(projectSlug, H.COORDINATOR_TARGET),
      projectSlug,
      item,
      deliver,
      isSlotAlive: (s) => this.isSlotAlive(s),
      buildWakeTurn: (s, items, reason, nowMs, presence) =>
        this.buildWakeTurn(s, items, reason, nowMs, presence),
      finishWakeDelivery: (s, active, delivered) =>
        this.finishWakeDelivery(s, active, delivered),
      drainSlot: (s) => this.drainSlot(s),
      rearmHoldIfIdle: (slug) => this.holdMgr.rearmIfIdle(slug),
    })
  }

  private async drainSlot(slot: H.SessionWakeSlot): Promise<void> {
    await drainWakeSlot({
      cfg: this.cfg,
      turnTracker: this.turnTracker,
      slot,
      isDisposed: () => this.disposed,
      isSlotAlive: (s) => this.isSlotAlive(s),
      buildWakeTurn: (s, items, reason, nowMs, presence) =>
        this.buildWakeTurn(s, items, reason, nowMs, presence),
      finishWakeDelivery: (s, active, delivered) =>
        this.finishWakeDelivery(s, active, delivered),
      rearmHoldIfIdle: (slug) => this.holdMgr.rearmIfIdle(slug),
      reportError: (cause, slug) => this.reportError(cause, slug),
    })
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
    if (
      slot &&
      slot.inFlight === null &&
      !slot.paused &&
      slot.pending.length > 0
    ) {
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
    if (this.disposed) return { hadUnclosedInFlight: false, wakeId: null }
    return await resetWakeSlotSession({
      cfg: this.cfg,
      turnTracker: this.turnTracker,
      slots: this.slots,
      isSlotAlive: (s) => this.isSlotAlive(s),
      enqueueWake: (slug, t, item) => this.enqueueWake(slug, t, item),
      drainSlot: (s) => this.drainSlot(s),
      rearmHoldIfIdle: (slug) => this.holdMgr.rearmIfIdle(slug),
      projectSlug,
      target,
      options,
    })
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
