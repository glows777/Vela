/**
 * Follow-up hold timer management (`holding_updates` → Time Limit / Quiet / Catch-up)
 * extracted from `ProjectWakeScheduler` so every module stays comfortably `< 800`L.
 */

import type { ProjectPresenceSnapshot } from './presence.ts'
import * as H from './wake-scheduler-helpers.ts'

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
