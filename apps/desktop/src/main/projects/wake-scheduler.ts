/**
 * Cohesive Projects v3 Wake Scheduler (`ProjectWakeScheduler`):
 * - Single-flight serialized Wake queue (`inFlight`) per `(projectSlug, target)`
 * - Declarative `ProjectTurnStatusFsm` + Follow-up Hold & Turn Watchdog timers
 * - Mid-turn Steer, Queue Dock, Stop (`stopEpoch`), and session reset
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
import { ProjectTurnStatusFsm, ProjectWakeWatchdog } from './turn-status.ts'
import * as F from './wake-fsm.ts'
import {
  buildTurnInSlot,
  clearSlotPending,
  type EnqueueEventWakeInput,
  type EnqueueRelayWakeInput,
  type EnqueueThreadMsgWakeInput,
  type EnqueueUserWakeInput,
  ProjectWakeHoldManager,
  prepareSlotSteer,
  prepareSlotWakeBatch,
  runSerializedSlotDelivery,
  stopSlotPending,
} from './wake-holds.ts'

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
} from './wake-fsm.ts'

export class ProjectWakeScheduler {
  readonly presence: ProjectPresenceTracker
  private readonly cfg: F.ResolvedWakeConfig
  private readonly slots = new Map<string, F.SessionWakeSlot>()
  private readonly holdMgr: ProjectWakeHoldManager
  private readonly turnFsm: ProjectTurnStatusFsm
  private readonly watchdog: ProjectWakeWatchdog
  private disposed = false

  constructor(options: F.ProjectWakeSchedulerOptions) {
    this.cfg = F.resolveWakeConfig(options)
    this.presence = this.cfg.presence
    this.turnFsm = new ProjectTurnStatusFsm(this.cfg.onTurnStatus, this.cfg.now)
    const reportError = (c: unknown, s?: string) => this.reportError(c, s)
    const enqueueWake = (
      s: string,
      t: F.ProjectWakeTarget,
      i: F.QueuedWakeItem,
    ) => this.enqueueWake(s, t, i)
    this.holdMgr = new ProjectWakeHoldManager({
      cfg: this.cfg,
      isDisposed: () => this.disposed,
      getCoordSlot: (s) => this.getSlot(s, F.COORDINATOR_TARGET),
      enqueueFollowUp: (s, reason, timestamp) =>
        enqueueWake(s, F.COORDINATOR_TARGET, { reason, timestamp }),
      reportError,
    })
    this.watchdog = new ProjectWakeWatchdog({
      cfg: this.cfg,
      turnFsm: this.turnFsm,
      getHold: (s) => this.holdMgr.getHold(s),
      rearmHoldIfIdle: (s) => this.holdMgr.rearmIfIdle(s),
      isDisposed: () => this.disposed,
      isSlotAlive: (s) => this.isSlotAlive(s),
      isActiveInSlot: (s, a) => this.isActiveInSlot(s, a),
      enqueueWake,
      drainSlot: (s) => this.drainSlot(s),
      reportError,
    })
  }

  private assertUsable() {
    if (this.disposed) throw new Error('ProjectWakeScheduler is disposed.')
  }
  private reportError(cause: unknown, slug?: string) {
    if (this.disposed) return
    const err = cause instanceof Error ? cause : new Error(String(cause))
    this.cfg.onError?.(err, slug ? { projectSlug: slug } : undefined)
  }
  private getSlot = (s: string, t: F.ProjectWakeTarget) =>
    this.slots.get(F.sessionSlotKey(s, t))
  private slotFor(
    slug: string,
    target: F.ProjectWakeTarget,
  ): F.SessionWakeSlot {
    const key = F.sessionSlotKey(slug, target)
    let slot = this.slots.get(key)
    if (!slot) {
      slot = {
        projectSlug: slug,
        target,
        inFlight: null,
        pending: [],
        draining: false,
        paused: false,
        stopEpoch: 0,
      }
      this.slots.set(key, slot)
    }
    return slot
  }
  private isSlotAlive = (s: F.SessionWakeSlot) =>
    !this.disposed && this.getSlot(s.projectSlug, s.target) === s
  private isActiveInSlot = (s: F.SessionWakeSlot, a: F.ActiveWakeState) =>
    this.isSlotAlive(s) && s.inFlight === a && !a.turnClosed

  private cancelInFlight(slot: F.SessionWakeSlot): F.ActiveWakeState | null {
    const active = slot.inFlight
    slot.stopEpoch += 1
    F.clearUnstartedWakeTimer(this.cfg.timers, active)
    if (active) {
      active.turnClosed = true
      active.pendingIdleAfterDeliver = false
      slot.inFlight = null
    }
    return active
  }

  private beginTurnInSlot(
    slot: F.SessionWakeSlot,
    items: F.QueuedWakeItem[],
    reason: ProjectWakeReason,
    nowMs: number,
    presence: ProjectPresenceSnapshot,
    epoch: number,
  ): { active: F.ActiveWakeState; packet: F.ProjectWakePacket } {
    const hold =
      slot.target.role === 'coordinator'
        ? this.holdMgr.getHold(slot.projectSlug)
        : undefined
    if (hold) this.holdMgr.cancelHoldTimers(hold)
    const turn = buildTurnInSlot({
      cfg: this.cfg,
      slot,
      items,
      reason,
      nowMs,
      presence,
      hold,
      epoch,
      isActive: (s, a) => this.isActiveInSlot(s, a),
    })
    slot.inFlight = turn.active
    this.turnFsm.transition(slot.projectSlug, slot.target, {
      kind: 'waking',
      active: turn.active,
    })
    for (const it of items) it.onDispatchStart?.({ wakeId: turn.active.wakeId })
    return turn
  }

  private failTurnInSlot(
    slot: F.SessionWakeSlot,
    active: F.ActiveWakeState | null,
    cause: unknown,
  ): void {
    F.clearUnstartedWakeTimer(this.cfg.timers, active)
    const wasActive = Boolean(active && this.isActiveInSlot(slot, active))
    if (active && slot.inFlight === active) slot.inFlight = null
    if (wasActive && active) {
      this.turnFsm.recordCaughtError(
        slot.projectSlug,
        slot.target,
        active,
        cause,
      )
    }
  }

  private finishWakeDelivery(
    slot: F.SessionWakeSlot,
    active: F.ActiveWakeState,
    delivered?: F.DeliveredWakeInfo,
  ): void {
    if (!this.isActiveInSlot(slot, active)) return
    const replay = this.watchdog.applyDeliveredState(slot, active, delivered)
    this.turnFsm.transition(slot.projectSlug, slot.target, {
      kind: 'working',
      active,
    })
    if (replay) this.watchdog.scheduleIdleReplay(slot, active)
  }

  // --- Accessors ---

  pendingTimerCount(): number {
    let n = this.holdMgr.pendingTimerCount()
    for (const s of this.slots.values()) if (s.inFlight?.unstartedTimer) n++
    return n
  }

  getHoldState = (slug: string) => this.holdMgr.getHoldState(slug)
  getTurnStatus = (
    slug: string,
    target: F.ProjectWakeTarget,
  ): ProjectTurnStatus | null => this.turnFsm.get(slug, target)
  getQueueState = (
    slug: string,
    target: F.ProjectWakeTarget,
  ): ProjectTargetQueueState =>
    F.projectSlotQueueState(this.getSlot(slug, target))

  recordRecoveryFallbackError = (
    slug: string,
    target: F.ProjectWakeTarget,
    error: string,
    reason: ProjectWakeReason,
  ): boolean =>
    !this.disposed &&
    !this.isTargetBusy(slug, target) &&
    this.turnFsm.recordRecoveryFallbackError(slug, target, error, reason)

  getInFlightWake(slug: string, target: F.ProjectWakeTarget) {
    const a = this.getSlot(slug, target)?.inFlight
    if (!a) return null
    const { wakeId, reason, delivered, turnClosed, nudgeCount } = a
    return { wakeId, reason, delivered, turnClosed, nudgeCount }
  }

  isTargetBusy(slug: string, target: F.ProjectWakeTarget): boolean {
    const s = this.getSlot(slug, target)
    return Boolean(
      s && (s.inFlight !== null || s.draining || s.pending.length > 0),
    )
  }

  // --- Stop, Queue Dock & Mid-Turn Steer ---

  stopInFlightTurn(slug: string, target: F.ProjectWakeTarget) {
    this.assertUsable()
    const slot = this.getSlot(slug, target)
    if (target.role === 'coordinator') this.holdMgr.clearHoldState(slug)
    const hadInFlightTurn = Boolean(
      (slot?.inFlight && !slot.inFlight.turnClosed) || slot?.draining,
    )
    const active = slot ? this.cancelInFlight(slot) : null
    if (slot) stopSlotPending(this.cfg, slot)
    const turnStatus = this.turnFsm.transition(slug, target, {
      kind: 'stopped',
      active,
    })
    return {
      hadInFlightTurn,
      wakeId: active?.wakeId ?? null,
      terminalAddress: active?.terminalAddress ?? null,
      turnStatus,
    }
  }

  enqueueQueuedHumanWake(
    s: string,
    t: F.ProjectWakeTarget,
    item: F.QueuedWakeItem,
  ): ProjectTargetQueueState {
    this.assertUsable()
    const slot = this.slotFor(s, t)
    slot.pending.push(item)
    return F.emitSlotQueue(this.cfg, slot)
  }
  cancelQueuedHumanMessage(s: string, t: F.ProjectWakeTarget, itemId?: string) {
    this.assertUsable()
    const { popped: _p, ...res } = F.removeSlotHumanItems(
      this.cfg,
      this.getSlot(s, t),
      'cancel',
      itemId,
    )
    return res
  }
  popQueuedHumanMessage(
    s: string,
    t: F.ProjectWakeTarget,
    itemId?: string,
  ): F.QueuedWakeItem | null {
    this.assertUsable()
    return F.removeSlotHumanItems(this.cfg, this.getSlot(s, t), 'pop', itemId)
      .popped
  }
  restoreQueuedHumanMessage(
    s: string,
    t: F.ProjectWakeTarget,
    item: F.QueuedWakeItem,
    pause?: { reason: ProjectTargetQueuePauseReason; error?: string },
  ): ProjectTargetQueueState {
    this.assertUsable()
    const slot = this.slotFor(s, t)
    slot.pending.unshift(item)
    if (pause) F.resetSlotPause(slot, pause)
    return F.emitSlotQueue(this.cfg, slot)
  }
  drainPendingIfIdle(s: string, t: F.ProjectWakeTarget) {
    if (this.disposed) return undefined
    const slot = this.getSlot(s, t)
    return slot &&
      !slot.paused &&
      !slot.draining &&
      slot.inFlight === null &&
      slot.pending.length
      ? this.drainSlot(slot)
      : undefined
  }

  async prepareSteerActiveTurn(params: {
    projectSlug: string
    target: F.ProjectWakeTarget
    item: F.QueuedWakeItem
    terminalAddress: string
  }): Promise<{ active: F.ActiveWakeState; packet: F.ProjectWakePacket }> {
    this.assertUsable()
    const slot = this.slotFor(params.projectSlug, params.target)
    const res = await prepareSlotSteer({
      cfg: this.cfg,
      slot,
      item: params.item,
      terminalAddress: params.terminalAddress,
      getHold: (s) => this.holdMgr.getHold(s),
      cancelHoldTimers: (h) => this.holdMgr.cancelHoldTimers(h),
      isSlotAlive: (s) => this.isSlotAlive(s),
    })
    this.turnFsm.transition(slot.projectSlug, slot.target, {
      kind: 'working',
      active: res.active,
    })
    return res
  }

  finishSteerDelivery(
    slug: string,
    target: F.ProjectWakeTarget,
    active: F.ActiveWakeState,
    delivered?: F.DeliveredWakeInfo,
  ): void {
    const slot = this.getSlot(slug, target)
    if (slot) this.finishWakeDelivery(slot, active, delivered)
  }

  // --- Wake Enqueue Entry Points ---

  async enqueueWake(
    slug: string,
    target: F.ProjectWakeTarget,
    item: F.QueuedWakeItem | readonly F.QueuedWakeItem[],
    opts?: { deferDrain?: boolean },
  ): Promise<void> {
    this.assertUsable()
    const slot = this.slotFor(slug, target)
    if (Array.isArray(item)) slot.pending.push(...item)
    else slot.pending.push(item as F.QueuedWakeItem)
    if (!opts?.deferDrain) await this.drainSlot(slot)
  }

  async enqueueUserMessageWake(input: EnqueueUserWakeInput): Promise<void> {
    this.assertUsable()
    const { deferDrain, ...rest } = input
    const timestamp = rest.timestamp ?? this.cfg.now()
    this.presence.recordHumanMessage(rest.projectSlug, {
      target: F.wakeTargetId(rest.target),
      messageId: rest.messageId,
      timestamp,
    })
    const absorbed =
      rest.target.role === 'coordinator'
        ? this.holdMgr.absorbForUserMessage(rest.projectSlug)
        : undefined
    await this.enqueueWake(
      rest.projectSlug,
      rest.target,
      {
        ...rest,
        reason: 'user_message',
        timestamp,
        absorbedHeldSinceMs: absorbed?.heldSince,
        absorbedHeldUpdateCount: absorbed?.heldUpdateCount,
      },
      deferDrain ? { deferDrain: true } : undefined,
    )
    if (rest.target.role === 'thread') {
      await this.holdMgr.rearmIfIdle(rest.projectSlug)
    }
  }

  private async enqueueRecordedThread(
    slug: string,
    threadId: string,
    messageId: string,
    target: F.ProjectWakeTarget,
    item: Omit<F.QueuedWakeItem, 'timestamp' | 'messageId' | 'threadId'> & {
      timestamp?: number
    },
  ): Promise<void> {
    this.assertUsable()
    const timestamp = item.timestamp ?? this.cfg.now()
    this.presence.recordNonHumanMessage(slug, {
      target: threadId,
      messageId,
      timestamp,
    })
    await this.enqueueWake(slug, target, {
      ...item,
      timestamp,
      messageId,
      threadId,
    })
  }

  enqueueThreadMessageWake = (i: EnqueueThreadMsgWakeInput) => {
    this.holdMgr.incrementHeldUpdates(i.projectSlug)
    return this.enqueueRecordedThread(
      i.projectSlug,
      i.threadId,
      i.messageId,
      F.COORDINATOR_TARGET,
      {
        ...i,
        reason: 'thread_message',
      },
    )
  }
  enqueueRelayWake = (i: EnqueueRelayWakeInput) =>
    this.enqueueRecordedThread(
      i.projectSlug,
      i.threadId,
      i.messageId,
      { role: 'thread', threadId: i.threadId },
      { ...i, reason: 'relay' },
    )
  enqueueEventWake = (i: EnqueueEventWakeInput) =>
    this.enqueueWake(
      i.projectSlug,
      { role: 'thread', threadId: i.threadId },
      {
        reason: 'event',
        timestamp: i.timestamp ?? this.cfg.now(),
        threadId: i.threadId,
        eventKind: i.eventKind,
        content: i.summary,
        details: i.details,
      },
    )

  // --- Single-Flight Execution ---

  runSerializedCoordinatorDelivery<T>(
    slug: string,
    item: F.QueuedWakeItem,
    deliver: (packet: F.ProjectWakePacket) => Promise<T>,
  ): Promise<{ mode: 'delivered'; result: T } | { mode: 'queued' }> {
    this.assertUsable()
    return runSerializedSlotDelivery({
      cfg: this.cfg,
      slot: this.slotFor(slug, F.COORDINATOR_TARGET),
      item,
      deliver,
      isSlotAlive: (s) => this.isSlotAlive(s),
      beginTurn: (s, items, reason, nowMs, presence, epoch) =>
        this.beginTurnInSlot(s, items, reason, nowMs, presence, epoch),
      finishDelivery: (s, a, d) => this.finishWakeDelivery(s, a, d),
      failTurn: (s, a, c) => this.failTurnInSlot(s, a, c),
      drainSlot: (s) => this.drainSlot(s),
      rearmHoldIfIdle: (s) => this.holdMgr.rearmIfIdle(s),
    })
  }

  private async drainSlot(slot: F.SessionWakeSlot): Promise<void> {
    if (this.disposed || slot.draining || slot.paused) return
    slot.draining = true
    try {
      while (
        !this.disposed &&
        !slot.paused &&
        slot.inFlight === null &&
        slot.pending.length > 0
      ) {
        const epoch = slot.stopEpoch
        const rawItems = F.takeNextWakeBatch(slot.pending)
        if (rawItems.some((it) => Boolean(it.queuedHumanId)))
          F.emitSlotQueue(this.cfg, slot)
        const nowMs = this.cfg.now()
        const presence = await this.presence.getPresenceSnapshot(
          slot.projectSlug,
          { nowMs },
        )
        if (!this.isSlotAlive(slot)) return
        if (slot.stopEpoch !== epoch || slot.paused) {
          F.restoreUnpersistedHumanItems(
            this.cfg,
            slot,
            rawItems,
            slot.stopEpoch !== epoch ? { reason: 'interrupted' } : undefined,
          )
          return
        }
        const items = rawItems.some((it) => it.beforeDeliver)
          ? await prepareSlotWakeBatch({
              cfg: this.cfg,
              slot,
              rawItems,
              epoch,
              isSlotAlive: (s) => this.isSlotAlive(s),
              reportError: (c, s) => this.reportError(c, s),
            })
          : rawItems
        if (!items?.length) {
          if (items === null) return
          continue
        }
        const turn = this.beginTurnInSlot(
          slot,
          items,
          F.pickPrimaryWakeReason(items),
          nowMs,
          presence,
          epoch,
        )
        try {
          const delivered = await this.cfg.deliverWake(turn.packet)
          this.finishWakeDelivery(slot, turn.active, delivered ?? undefined)
          const terminalAddress = delivered?.terminalAddress
          for (const it of items) {
            it.onDispatched?.({
              wakeId: turn.active.wakeId,
              ...(terminalAddress ? { terminalAddress } : {}),
            })
          }
        } catch (cause) {
          this.failTurnInSlot(slot, turn.active, cause)
          const err = cause instanceof Error ? cause : new Error(String(cause))
          for (const it of items) it.onDeliveryError?.(err)
          this.reportError(err, slot.projectSlug)
          if (!slot.paused && slot.pending.length > 0 && this.isSlotAlive(slot))
            continue
          if (slot.target.role === 'coordinator')
            await this.holdMgr.rearmIfIdle(slot.projectSlug)
          break
        }
      }
    } finally {
      slot.draining = false
    }
  }

  // --- Turn Close, Presence Hooks, Idle Guard & Reset ---

  async recordToolTurnClose(
    slug: string,
    target: F.ProjectWakeTarget,
    event: F.ProjectTurnCloseEvent,
  ): Promise<{ turnClosed: boolean; holdArmed: boolean }> {
    this.assertUsable()
    const slot = this.getSlot(slug, target)
    const closesTurn =
      event.kind === 'no_reply_needed' || event.lastMessage !== false
    let holdArmed = false
    if (target.role === 'coordinator') {
      if (
        event.kind === 'no_reply_needed' &&
        event.reason === 'holding_updates'
      ) {
        this.holdMgr.ensureHolding(slug)
        holdArmed = true
      } else if (
        event.kind === 'no_reply_needed' ||
        event.target === 'channel'
      ) {
        this.holdMgr.clearHoldState(slug)
      }
    }
    const active = slot?.inFlight ?? null
    if (!closesTurn && active && !active.turnClosed) {
      active.sawWorking = true
      F.clearUnstartedWakeTimer(this.cfg.timers, active)
    } else if (closesTurn && slot && active) {
      F.clearUnstartedWakeTimer(this.cfg.timers, active)
      active.turnClosed = true
      slot.inFlight = null
    }
    if (closesTurn) {
      this.turnFsm.transition(slug, target, { kind: 'closed', active, event })
    }
    if (slot && slot.inFlight === null && !slot.paused && slot.pending.length) {
      await this.drainSlot(slot)
    }
    if (target.role === 'coordinator') await this.holdMgr.rearmIfIdle(slug)
    return { turnClosed: closesTurn, holdArmed }
  }

  onUserReturnedToProject(slug: string): Promise<boolean> {
    this.assertUsable()
    return this.holdMgr.onUserReturned(slug, () => {
      const c = this.getSlot(slug, F.COORDINATOR_TARGET)
      return Boolean(
        c?.inFlight?.reason === 'catch_up_wake' ||
          c?.inFlight?.reason === 'user_message' ||
          c?.pending.some(
            (it) =>
              it.reason === 'catch_up_wake' || it.reason === 'user_message',
          ),
      )
    })
  }

  onMainDraftChanged = (slug: string, hasDraft: boolean): Promise<void> => {
    this.assertUsable()
    return this.holdMgr.onMainDraftChanged(slug, hasDraft)
  }

  private updateInFlightFlags(
    slug: string,
    target: F.ProjectWakeTarget,
    sawWorking: boolean,
  ): void {
    const a = !this.disposed ? this.getSlot(slug, target)?.inFlight : null
    if (!a || a.turnClosed) return
    a.sawWorking = sawWorking
    a.pendingIdleAfterDeliver = false
    if (sawWorking) F.clearUnstartedWakeTimer(this.cfg.timers, a)
  }

  markWakeSendDispatched = (slug: string, target: F.ProjectWakeTarget) =>
    this.updateInFlightFlags(slug, target, false)
  observeSessionWorking = (slug: string, target: F.ProjectWakeTarget) =>
    this.updateInFlightFlags(slug, target, true)

  onSessionIdle(
    slug: string,
    target: F.ProjectWakeTarget,
    options?: {
      terminalTurn?: number
      prevWasWorking?: boolean
      isDone?: boolean
    },
  ): Promise<F.SessionIdleGuardResult> {
    this.assertUsable()
    return this.watchdog.onSessionIdle(this.getSlot(slug, target), options)
  }

  async resetSession(
    slug: string,
    target: F.ProjectWakeTarget,
    options?: {
      drainPending?: boolean
      clearPending?: boolean
      notifyCoordinatorReason?: string
      errorReason?: string
    },
  ): Promise<{ hadUnclosedInFlight: boolean; wakeId: string | null }> {
    if (this.disposed) return { hadUnclosedInFlight: false, wakeId: null }
    const key = F.sessionSlotKey(slug, target)
    const slot = this.slots.get(key)
    if (!slot) {
      if (!options?.errorReason) this.turnFsm.clearTarget(slug, target)
      return { hadUnclosedInFlight: false, wakeId: null }
    }
    const hadUnclosedInFlight = Boolean(
      slot.inFlight && !slot.inFlight.turnClosed,
    )
    const active = this.cancelInFlight(slot)
    if (options?.clearPending === true) {
      clearSlotPending(this.cfg, this.slots, key, slot)
    }
    if (hadUnclosedInFlight && active && options?.errorReason) {
      this.turnFsm.transition(slug, target, {
        kind: 'error',
        active,
        error: options.errorReason,
      })
    } else if (!options?.errorReason) {
      this.turnFsm.clearTarget(slug, target)
    }
    if (
      target.role === 'thread' &&
      active &&
      hadUnclosedInFlight &&
      options?.notifyCoordinatorReason
    ) {
      await this.enqueueWake(slug, F.COORDINATOR_TARGET, {
        reason: 'thread_message',
        timestamp: this.cfg.now(),
        threadId: target.threadId,
        content: `Thread "${target.threadId}" exited mid-turn without closing wake "${active.wakeId}" (${options.notifyCoordinatorReason}).`,
      })
    }
    if (
      options?.drainPending === true &&
      !slot.paused &&
      slot.pending.length > 0 &&
      this.isSlotAlive(slot)
    ) {
      await this.drainSlot(slot)
    }
    if (target.role === 'coordinator' && options?.drainPending === true) {
      await this.holdMgr.rearmIfIdle(slug)
    }
    return { hadUnclosedInFlight, wakeId: active?.wakeId ?? null }
  }

  private clearSlotMap(filterSlug?: string): void {
    const prefix = filterSlug ? `${filterSlug}::` : null
    for (const [key, slot] of [...this.slots.entries()]) {
      if (prefix && !key.startsWith(prefix)) continue
      F.clearUnstartedWakeTimer(this.cfg.timers, slot.inFlight)
      this.slots.delete(key)
    }
  }
  clearProject(slug: string): void {
    this.holdMgr.clearHoldState(slug)
    this.turnFsm.clearProject(slug)
    this.clearSlotMap(slug)
    this.presence.clearProject(slug)
  }
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.holdMgr.dispose()
    this.clearSlotMap()
    this.turnFsm.clearAll()
    this.presence.clearAll()
  }
}
