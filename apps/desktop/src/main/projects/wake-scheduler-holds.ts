/**
 * Follow-up hold timer management (`holding_updates` → Time Limit / Quiet / Catch-up)
 * extracted from `ProjectWakeScheduler` so every module stays comfortably `< 800`L.
 */

import type { ProjectPresenceSnapshot } from './presence.ts'
import type { ProjectTurnStatusTracker } from './turn-status.ts'
import {
  buildUnclosedTurnNudgePacket,
  buildUnrecoverableTurnFailure,
} from './wake-scheduler-control.ts'
import * as H from './wake-scheduler-helpers.ts'

export function applyWakeDeliveredState(deps: {
  cfg: H.ResolvedWakeSchedulerConfig
  slot: H.SessionWakeSlot
  active: H.ActiveWakeState
  delivered?: H.DeliveredWakeInfo
  armWatchdog: (slot: H.SessionWakeSlot, active: H.ActiveWakeState) => void
}): boolean {
  const { cfg, slot, active, delivered } = deps
  active.delivered = true
  active.deliveredAt = cfg.now()
  if (delivered?.terminalAddress) {
    active.terminalAddress = delivered.terminalAddress
  }
  const inspected = active.terminalAddress
    ? cfg.inspectDeliveredTerminal?.(
        slot.projectSlug,
        slot.target,
        active.terminalAddress,
      )
    : undefined
  if (typeof delivered?.baselineTurn === 'number') {
    active.deliveredTurn = delivered.baselineTurn
  } else if (inspected) {
    active.deliveredTurn = inspected.turn
  }
  if (delivered?.startedWorking || inspected?.statusState === 'working') {
    active.sawWorking = true
  }
  const busyOrBlocked =
    inspected?.statusState === 'working' || inspected?.statusState === 'blocked'
  const replayIdle =
    !busyOrBlocked && active.sawWorking && active.pendingIdleAfterDeliver
  active.pendingIdleAfterDeliver = false
  if (active.sawWorking) {
    H.clearUnstartedWakeTimer(cfg.timers, active)
  } else {
    deps.armWatchdog(slot, active)
  }
  return replayIdle
}

export function scheduleScopedIdleReplay(deps: {
  cfg: H.ResolvedWakeSchedulerConfig
  isDisposed: () => boolean
  isSlotAlive: (slot: H.SessionWakeSlot) => boolean
  onIdle: (slug: string, target: H.ProjectWakeTarget) => Promise<unknown>
  reportError: (cause: unknown, slug?: string) => void
  slot: H.SessionWakeSlot
  expectedActive: H.ActiveWakeState
}): void {
  const { cfg, slot, expectedActive } = deps
  void Promise.resolve().then(() => {
    if (
      deps.isDisposed() ||
      !deps.isSlotAlive(slot) ||
      slot.inFlight !== expectedActive ||
      expectedActive.turnClosed
    ) {
      return
    }
    const cur = expectedActive.terminalAddress
      ? cfg.inspectDeliveredTerminal?.(
          slot.projectSlug,
          slot.target,
          expectedActive.terminalAddress,
        )
      : undefined
    if (cur?.statusState === 'working' || cur?.statusState === 'blocked') {
      return
    }
    void deps
      .onIdle(slot.projectSlug, slot.target)
      .catch((cause) => deps.reportError(cause, slot.projectSlug))
  })
}

type UnstartedWakeBaseDeps = {
  cfg: H.ResolvedWakeSchedulerConfig
  turnTracker: ProjectTurnStatusTracker
  holdMgr: ProjectWakeHoldManager
  isSlotAlive: (slot: H.SessionWakeSlot) => boolean
  enqueueWake: (
    slug: string,
    target: H.ProjectWakeTarget,
    item: H.QueuedWakeItem,
  ) => Promise<void>
  drainSlot: (slot: H.SessionWakeSlot) => Promise<void>
  reportError: (cause: unknown, slug?: string) => void
  slot: H.SessionWakeSlot
  active: H.ActiveWakeState
}

export function armUnstartedWakeTimer(
  deps: UnstartedWakeBaseDeps & { isDisposed: () => boolean },
): void {
  const { cfg, slot, active } = deps
  H.clearUnstartedWakeTimer(cfg.timers, active)
  if (
    deps.isDisposed() ||
    active.turnClosed ||
    active.sawWorking ||
    !active.terminalAddress ||
    !cfg.inspectDeliveredTerminal ||
    cfg.unstartedWakeGraceMs <= 0
  ) {
    return
  }
  active.unstartedTimer = cfg.timers.setTimeout(() => {
    active.unstartedTimer = null
    void runUnstartedWakeTimeout({
      ...deps,
      rearmWatchdog: (s, a) =>
        armUnstartedWakeTimer({ ...deps, slot: s, active: a }),
    }).catch((cause) => deps.reportError(cause, slot.projectSlug))
  }, cfg.unstartedWakeGraceMs)
}

async function runUnstartedWakeTimeout(
  deps: UnstartedWakeBaseDeps & {
    rearmWatchdog: (slot: H.SessionWakeSlot, active: H.ActiveWakeState) => void
  },
): Promise<void> {
  const { cfg, slot, active } = deps
  if (
    !deps.isSlotAlive(slot) ||
    slot.inFlight !== active ||
    !active.delivered ||
    active.turnClosed ||
    active.sawWorking ||
    active.nudging ||
    !active.terminalAddress
  ) {
    return
  }
  if (slot.draining) {
    deps.rearmWatchdog(slot, active)
    return
  }
  const inspected = cfg.inspectDeliveredTerminal?.(
    slot.projectSlug,
    slot.target,
    active.terminalAddress,
  )
  if (inspected === null) {
    deps.rearmWatchdog(slot, active)
    return
  }
  if (inspected?.state !== 'live') return
  if (
    inspected.statusState === 'working' ||
    inspected.statusState === 'blocked' ||
    (active.deliveredTurn !== null && inspected.turn > active.deliveredTurn)
  ) {
    active.sawWorking = true
    return
  }
  const nowMs = cfg.now()
  let completed = false
  slot.draining = true
  try {
    slot.inFlight = null
    try {
      await cfg.onRollbackUnstartedTurnState?.(
        slot.projectSlug,
        slot.target,
        active.wakeId,
        active.terminalAddress,
      )
    } catch (cause) {
      deps.reportError(cause, slot.projectSlug)
    }
    if (!deps.isSlotAlive(slot)) return
    const failure = buildUnrecoverableTurnFailure(
      slot.projectSlug,
      slot.target,
      active,
      nowMs,
      'never_started',
    )
    const msg = H.buildUnstartedWakeErrorMessage(
      slot.projectSlug,
      slot.target,
      active,
    )
    deps.turnTracker.recordError(slot.projectSlug, slot.target, active, msg)
    try {
      await cfg.onUnrecoverableTurnFailure?.(failure)
    } catch (cause) {
      deps.reportError(cause, slot.projectSlug)
    }
    if (!deps.isSlotAlive(slot)) return
    completed = true
  } finally {
    slot.draining = false
  }
  if (!completed || !deps.isSlotAlive(slot)) return
  if (slot.target.role === 'thread') {
    await deps.enqueueWake(
      slot.projectSlug,
      H.COORDINATOR_TARGET,
      H.buildThreadNeverStartedWakeItem(slot.target.threadId, active, nowMs),
    )
  } else {
    deps.reportError(
      new Error(
        H.buildUnstartedWakeErrorMessage(slot.projectSlug, slot.target, active),
      ),
      slot.projectSlug,
    )
  }
  if (
    slot.inFlight === null &&
    !slot.paused &&
    slot.pending.length > 0 &&
    deps.isSlotAlive(slot)
  ) {
    await deps.drainSlot(slot)
  }
  if (slot.target.role === 'coordinator') {
    await deps.holdMgr.rearmIfIdle(slot.projectSlug)
  }
}

export async function runSessionIdleGuard(deps: {
  cfg: H.ResolvedWakeSchedulerConfig
  presence: H.ResolvedWakeSchedulerConfig['presence']
  turnTracker: ProjectTurnStatusTracker
  holdMgr: ProjectWakeHoldManager
  isSlotAlive: (slot: H.SessionWakeSlot) => boolean
  markWakeDelivered: (
    slot: H.SessionWakeSlot,
    active: H.ActiveWakeState,
    delivered?: H.DeliveredWakeInfo,
  ) => boolean
  replayIdle: (slot: H.SessionWakeSlot, active: H.ActiveWakeState) => void
  enqueueWake: (
    slug: string,
    target: H.ProjectWakeTarget,
    item: H.QueuedWakeItem,
  ) => Promise<void>
  drainSlot: (slot: H.SessionWakeSlot) => Promise<void>
  reportError: (cause: unknown, slug?: string) => void
  projectSlug: string
  target: H.ProjectWakeTarget
  slot: H.SessionWakeSlot
  active: H.ActiveWakeState
}): Promise<H.SessionIdleGuardResult> {
  const { cfg, projectSlug, target, slot, active } = deps
  H.clearUnstartedWakeTimer(cfg.timers, active)
  const nowMs = cfg.now()
  let replayAfterNudge = false
  active.nudging = true
  try {
    if (active.nudgeCount < cfg.maxUnclosedTurnNudges) {
      const attempt = ++active.nudgeCount
      const presence = await deps.presence.getPresenceSnapshot(projectSlug, {
        nowMs,
      })
      if (
        !deps.isSlotAlive(slot) ||
        slot.inFlight !== active ||
        active.turnClosed
      ) {
        return { action: 'noop' }
      }
      const hold =
        target.role === 'coordinator'
          ? deps.holdMgr.getHold(projectSlug)
          : undefined
      const packet = buildUnclosedTurnNudgePacket({
        projectSlug,
        target,
        active,
        nowMs,
        presence,
        hold,
        attempt,
        maxNudges: cfg.maxUnclosedTurnNudges,
      })
      packet.isCancelled = () =>
        !deps.isSlotAlive(slot) || slot.inFlight !== active || active.turnClosed
      deps.turnTracker.recordNudging(projectSlug, target, active, attempt)
      try {
        active.sawWorking = false
        active.pendingIdleAfterDeliver = false
        const nudgeDelivered = await cfg.deliverWake(packet)
        if (
          deps.isSlotAlive(slot) &&
          slot.inFlight === active &&
          !active.turnClosed
        ) {
          replayAfterNudge = deps.markWakeDelivered(
            slot,
            active,
            nudgeDelivered ?? undefined,
          )
        }
      } catch (cause) {
        const wasActive =
          deps.isSlotAlive(slot) &&
          slot.inFlight === active &&
          !active.turnClosed
        if (slot.inFlight === active) slot.inFlight = null
        const err = cause instanceof Error ? cause : new Error(String(cause))
        if (wasActive) {
          deps.turnTracker.recordError(projectSlug, target, active, err.message)
          const failure = buildUnrecoverableTurnFailure(
            projectSlug,
            target,
            active,
            nowMs,
          )
          try {
            await cfg.onUnrecoverableTurnFailure?.(failure)
          } catch (failureErr) {
            deps.reportError(failureErr, projectSlug)
          }
        }
        deps.reportError(err, projectSlug)
        if (deps.isSlotAlive(slot)) {
          if (!slot.paused && slot.pending.length > 0)
            await deps.drainSlot(slot)
          else if (target.role === 'coordinator') {
            await deps.holdMgr.rearmIfIdle(projectSlug)
          }
        }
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
    const failureMsg =
      target.role === 'coordinator'
        ? H.buildCoordinatorStalledError(projectSlug, active).message
        : `Thread "${target.threadId}" became idle without closing its turn after ${active.nudgeCount} reminders.`
    deps.turnTracker.recordError(projectSlug, target, active, failureMsg)
    try {
      await cfg.onUnrecoverableTurnFailure?.(failure)
    } catch (cause) {
      deps.reportError(cause, projectSlug)
    }

    if (deps.isSlotAlive(slot)) {
      if (target.role === 'thread') {
        await deps.enqueueWake(
          projectSlug,
          H.COORDINATOR_TARGET,
          H.buildThreadStalledWakeItem(target.threadId, active, nowMs),
        )
      } else {
        deps.reportError(
          H.buildCoordinatorStalledError(projectSlug, active),
          projectSlug,
        )
      }
      if (!slot.paused && slot.pending.length > 0 && deps.isSlotAlive(slot)) {
        await deps.drainSlot(slot)
      }
      if (target.role === 'coordinator') {
        await deps.holdMgr.rearmIfIdle(projectSlug)
      }
    }
    return { action: 'failed', failure }
  } finally {
    active.nudging = false
    if (
      replayAfterNudge &&
      deps.isSlotAlive(slot) &&
      slot.inFlight === active &&
      !active.turnClosed
    ) {
      deps.replayIdle(slot, active)
    }
  }
}

export class ProjectWakeHoldManager {
  private readonly holds = new Map<string, H.ProjectHoldState>()
  private readonly activeTimers = new Set<H.WakeTimerHandle>()

  constructor(
    private readonly deps: {
      cfg: H.ResolvedWakeSchedulerConfig
      isDisposed: () => boolean
      isCoordinatorInFlight: (slug: string) => boolean
      getCoordSlot: (slug: string) => H.SessionWakeSlot | undefined
      enqueueCoordinatorWake: (
        slug: string,
        reason: H.FollowUpWakeReason,
        nowMs: number,
      ) => Promise<void>
      reportError: (cause: unknown, slug?: string) => void
    },
  ) {}

  pendingTimerCount(): number {
    return this.activeTimers.size
  }

  getHold(slug: string): H.ProjectHoldState | undefined {
    return this.holds.get(slug)
  }

  getHoldState(
    slug: string,
  ): { heldSince: number; heldUpdateCount: number } | null {
    const hold = this.holds.get(slug)
    return hold
      ? { heldSince: hold.heldSince, heldUpdateCount: hold.heldUpdateCount }
      : null
  }

  ensureHolding(slug: string): void {
    if (!this.holds.has(slug)) {
      this.holds.set(slug, H.createInitialHoldState(this.deps.cfg.now()))
    }
  }

  incrementHeldUpdates(slug: string): void {
    const hold = this.holds.get(slug)
    if (hold) hold.heldUpdateCount++
  }

  absorbForUserMessage(
    slug: string,
  ): { heldSince: number; heldUpdateCount: number } | undefined {
    const existing = this.holds.get(slug)
    if (!existing) return undefined
    const absorbed = {
      heldSince: existing.heldSince,
      heldUpdateCount: existing.heldUpdateCount,
    }
    this.clearHoldState(slug)
    return absorbed
  }

  cancelHoldTimers(hold: H.ProjectHoldState): void {
    for (const reason of Object.keys(hold.timers) as H.FollowUpWakeReason[]) {
      const handle = hold.timers[reason]
      if (handle !== undefined) {
        this.deps.cfg.timers.clearTimeout(handle)
        this.activeTimers.delete(handle)
      }
      delete hold.timers[reason]
    }
  }

  clearHoldState(slug: string): void {
    const hold = this.holds.get(slug)
    if (hold) {
      this.cancelHoldTimers(hold)
      this.holds.delete(slug)
    }
    const coord = this.deps.getCoordSlot(slug)
    if (coord?.pending.length) {
      coord.pending = coord.pending.filter(
        (item) => !H.isFollowUpWakeReason(item.reason),
      )
    }
  }

  async rearmIfIdle(slug: string): Promise<void> {
    if (
      !this.deps.isDisposed() &&
      this.holds.has(slug) &&
      !this.deps.isCoordinatorInFlight(slug)
    ) {
      await this.armFollowUpWakes(slug)
    }
  }

  async getIdleHoldSnapshot(
    slug: string,
    hold: H.ProjectHoldState,
    nowMs = this.deps.cfg.now(),
  ): Promise<ProjectPresenceSnapshot | null> {
    const isIdleHold = () =>
      !this.deps.isDisposed() &&
      this.holds.get(slug) === hold &&
      !this.deps.isCoordinatorInFlight(slug)
    if (!isIdleHold()) return null
    const snapshot = await this.deps.cfg.presence.getPresenceSnapshot(slug, {
      nowMs,
    })
    return isIdleHold() ? snapshot : null
  }

  private scheduleTimer(
    slug: string,
    hold: H.ProjectHoldState,
    reason: H.FollowUpWakeReason,
    delayMs: number,
  ): void {
    const prev = hold.timers[reason]
    if (prev !== undefined) {
      this.deps.cfg.timers.clearTimeout(prev)
      this.activeTimers.delete(prev)
    }
    let handle!: H.WakeTimerHandle
    handle = this.deps.cfg.timers.setTimeout(
      () => {
        this.activeTimers.delete(handle)
        if (!this.deps.isDisposed()) void this.handleTimerFired(slug, reason)
      },
      Math.max(0, Math.floor(delayMs)),
    )
    this.activeTimers.add(handle)
    hold.timers[reason] = handle
  }

  async armFollowUpWakes(slug: string): Promise<void> {
    const hold = this.holds.get(slug)
    if (!hold) return
    const nowMs = this.deps.cfg.now()
    const snapshot = await this.getIdleHoldSnapshot(slug, hold, nowMs)
    if (!snapshot) return
    hold.retryCount = 0
    this.cancelHoldTimers(hold)
    const plan = H.computeFollowUpTimerPlan({
      snapshot,
      nowMs,
      heldSince: hold.heldSince,
      lastFollowUpWakeAt: hold.lastFollowUpWakeAt,
      timeLimitMs: this.deps.cfg.timeLimitMs,
      quietWindowMs: this.deps.cfg.quietWindowMs,
      quietDraftPollMs: this.deps.cfg.quietDraftPollMs,
      catchUpMs: this.deps.cfg.catchUpMs,
    })
    for (const { reason, delayMs } of plan) {
      this.scheduleTimer(slug, hold, reason, delayMs)
    }
  }

  async fireFollowUpWake(
    slug: string,
    reason: H.FollowUpWakeReason,
  ): Promise<void> {
    const hold = this.holds.get(slug)
    if (!hold || this.deps.isDisposed()) return
    const nowMs = this.deps.cfg.now()
    this.cancelHoldTimers(hold)
    hold.retryCount = 0
    hold.lastFollowUpWakeAt = nowMs
    await this.deps.enqueueCoordinatorWake(slug, reason, nowMs)
  }

  private async handleTimerFired(
    slug: string,
    reason: H.FollowUpWakeReason,
  ): Promise<void> {
    const hold = this.holds.get(slug)
    if (!hold) return
    delete hold.timers[reason]
    try {
      const snap = await this.getIdleHoldSnapshot(slug, hold)
      if (!snap) return
      hold.retryCount = 0
      if (H.shouldFireFollowUpTimer(reason, snap.state))
        await this.fireFollowUpWake(slug, reason)
      else await this.armFollowUpWakes(slug)
    } catch (cause) {
      this.deps.reportError(cause, slug)
      if (
        !this.deps.isDisposed() &&
        this.holds.get(slug) === hold &&
        !this.deps.isCoordinatorInFlight(slug) &&
        Object.keys(hold.timers).length === 0
      ) {
        const delayMs = H.computeHoldRetryDelayMs(
          hold.retryCount,
          this.deps.cfg.quietDraftPollMs,
          this.deps.cfg.timeLimitMs,
        )
        hold.retryCount = Math.min(hold.retryCount + 1, 10)
        this.scheduleTimer(slug, hold, reason, delayMs)
      }
    }
  }

  dispose(): void {
    for (const handle of [...this.activeTimers]) {
      this.deps.cfg.timers.clearTimeout(handle)
    }
    this.activeTimers.clear()
    this.holds.clear()
  }
}
