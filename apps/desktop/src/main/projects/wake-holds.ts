/**
 * Follow-up Hold Timer Manager (`holding_updates` → Time Limit / Quiet / Catch-up)
 * and wake-slot batch preparation (`leaks=0`).
 */

import type { ProjectPresenceSnapshot, ProjectWakeReason } from './presence.ts'
import {
  type ActiveWakeState,
  applySlotSteerMutation,
  buildWakePacket,
  createActiveWake,
  emitSlotQueue,
  FOLLOW_UP_WAKE_POLICY,
  type FollowUpWakeReason,
  isFollowUpWakeReason,
  type ProjectHoldState,
  type ProjectWakePacket,
  type ProjectWakeTarget,
  type QueuedWakeItem,
  type ResolvedWakeConfig,
  resetSlotPause,
  restoreUnpersistedHumanItems,
  type SessionWakeSlot,
  shouldFireFollowUpTimer,
  type WakeTimerHandle,
} from './wake-fsm.ts'

export class ProjectWakeHoldManager {
  private readonly holds = new Map<string, ProjectHoldState>()
  private readonly activeTimers = new Set<WakeTimerHandle>()

  constructor(
    private readonly deps: {
      cfg: ResolvedWakeConfig
      isDisposed: () => boolean
      getCoordSlot: (slug: string) => SessionWakeSlot | undefined
      enqueueFollowUp: (
        slug: string,
        reason: FollowUpWakeReason,
        nowMs: number,
      ) => Promise<void>
      reportError: (cause: unknown, slug?: string) => void
    },
  ) {}

  pendingTimerCount(): number {
    return this.activeTimers.size
  }

  getHold(slug: string): ProjectHoldState | undefined {
    return this.holds.get(slug)
  }

  getHoldState(slug: string) {
    const hold = this.holds.get(slug)
    return hold
      ? { heldSince: hold.heldSince, heldUpdateCount: hold.heldUpdateCount }
      : null
  }

  ensureHolding(slug: string): void {
    if (!this.holds.has(slug)) {
      this.holds.set(slug, {
        heldSince: this.deps.cfg.now(),
        heldUpdateCount: 0,
        lastFollowUpWakeAt: null,
        retryCount: 0,
        returningCheckInFlight: false,
        timers: {},
      })
    }
  }

  incrementHeldUpdates(slug: string): void {
    const hold = this.holds.get(slug)
    if (hold) hold.heldUpdateCount++
  }

  absorbForUserMessage(slug: string) {
    const existing = this.holds.get(slug)
    if (!existing) return undefined
    const absorbed = {
      heldSince: existing.heldSince,
      heldUpdateCount: existing.heldUpdateCount,
    }
    this.clearHoldState(slug)
    return absorbed
  }

  cancelHoldTimers(hold: ProjectHoldState): void {
    for (const reason of Object.keys(hold.timers) as FollowUpWakeReason[]) {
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
        (item) => !isFollowUpWakeReason(item.reason),
      )
    }
  }

  private isIdleHold(slug: string, hold?: ProjectHoldState): boolean {
    const cur = this.holds.get(slug)
    return (
      !this.deps.isDisposed() &&
      cur !== undefined &&
      (hold === undefined || cur === hold) &&
      !this.deps.getCoordSlot(slug)?.inFlight
    )
  }

  async rearmIfIdle(slug: string): Promise<void> {
    if (this.isIdleHold(slug)) await this.armFollowUpWakes(slug)
  }

  async getIdleHoldSnapshot(
    slug: string,
    hold: ProjectHoldState,
    nowMs = this.deps.cfg.now(),
  ): Promise<ProjectPresenceSnapshot | null> {
    if (!this.isIdleHold(slug, hold)) return null
    const snapshot = await this.deps.cfg.presence.getPresenceSnapshot(slug, {
      nowMs,
    })
    return this.isIdleHold(slug, hold) ? snapshot : null
  }

  private scheduleTimer(
    slug: string,
    hold: ProjectHoldState,
    reason: FollowUpWakeReason,
    delayMs: number,
  ): void {
    const prev = hold.timers[reason]
    if (prev !== undefined) {
      this.deps.cfg.timers.clearTimeout(prev)
      this.activeTimers.delete(prev)
    }
    let handle!: WakeTimerHandle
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
    const policy = FOLLOW_UP_WAKE_POLICY[snapshot.state]
    const delayMs = policy.delayMs(
      snapshot,
      nowMs,
      hold.lastFollowUpWakeAt ?? hold.heldSince,
      this.deps.cfg,
    )
    this.scheduleTimer(slug, hold, policy.reason, delayMs)
  }

  async fireFollowUpWake(
    slug: string,
    reason: FollowUpWakeReason,
  ): Promise<void> {
    const hold = this.holds.get(slug)
    if (!hold || this.deps.isDisposed()) return
    const nowMs = this.deps.cfg.now()
    this.cancelHoldTimers(hold)
    hold.retryCount = 0
    hold.lastFollowUpWakeAt = nowMs
    await this.deps.enqueueFollowUp(slug, reason, nowMs)
  }

  private async handleTimerFired(
    slug: string,
    reason: FollowUpWakeReason,
  ): Promise<void> {
    const hold = this.holds.get(slug)
    if (!hold) return
    delete hold.timers[reason]
    try {
      const snap = await this.getIdleHoldSnapshot(slug, hold)
      if (!snap) return
      hold.retryCount = 0
      if (shouldFireFollowUpTimer(reason, snap.state)) {
        await this.fireFollowUpWake(slug, reason)
      } else {
        await this.armFollowUpWakes(slug)
      }
    } catch (cause) {
      this.deps.reportError(cause, slug)
      if (
        this.isIdleHold(slug, hold) &&
        Object.keys(hold.timers).length === 0
      ) {
        const delayMs = Math.max(
          1,
          Math.min(
            this.deps.cfg.timeLimitMs,
            this.deps.cfg.quietDraftPollMs * 2 ** Math.min(hold.retryCount, 10),
          ),
        )
        hold.retryCount = Math.min(hold.retryCount + 1, 10)
        this.scheduleTimer(slug, hold, reason, delayMs)
      }
    }
  }

  async onUserReturned(
    slug: string,
    hasActiveOrPendingCatchUp: () => boolean,
  ): Promise<boolean> {
    const hold = this.holds.get(slug)
    if (!hold || hold.returningCheckInFlight || hasActiveOrPendingCatchUp()) {
      return false
    }
    hold.returningCheckInFlight = true
    try {
      const snap = await this.deps.cfg.presence.getPresenceSnapshot(slug, {
        nowMs: this.deps.cfg.now(),
      })
      if (
        this.deps.isDisposed() ||
        this.holds.get(slug) !== hold ||
        hasActiveOrPendingCatchUp()
      ) {
        return false
      }
      if (snap.state !== 'away') {
        await this.rearmIfIdle(slug)
        return false
      }
      await this.fireFollowUpWake(slug, 'catch_up_wake')
      return true
    } finally {
      hold.returningCheckInFlight = false
    }
  }

  async onMainDraftChanged(slug: string, hasDraft: boolean): Promise<void> {
    this.deps.cfg.presence.setMainDraft(slug, hasDraft)
    const hold = this.holds.get(slug)
    if (!hold) return
    const snap = await this.getIdleHoldSnapshot(slug, hold)
    if (!snap) return
    if (
      !hasDraft &&
      snap.state === 'present' &&
      hold.timers.quiet_wake !== undefined
    ) {
      await this.fireFollowUpWake(slug, 'quiet_wake')
      return
    }
    await this.armFollowUpWakes(slug)
  }

  dispose(): void {
    for (const handle of [...this.activeTimers]) {
      this.deps.cfg.timers.clearTimeout(handle)
    }
    this.activeTimers.clear()
    this.holds.clear()
  }
}

export type EnqueueUserWakeInput = Pick<
  QueuedWakeItem,
  'quotedMessageId' | 'attachments'
> & {
  projectSlug: string
  target: ProjectWakeTarget
  messageId: string
  timestamp?: number
  content: string
  /** Push into `slot.pending` without draining immediately (e.g. Coordinator terminal is busy with `inFlight === null`). */
  deferDrain?: boolean
}

export type EnqueueThreadMsgWakeInput = Pick<
  QueuedWakeItem,
  'threadTitle' | 'attachedOutputs'
> & {
  projectSlug: string
  threadId: string
  messageId: string
  timestamp?: number
  content: string
}

export type EnqueueRelayWakeInput = Pick<
  QueuedWakeItem,
  'quotedMessageId' | 'quotedMessage' | 'attachedOutputs'
> & {
  projectSlug: string
  threadId: string
  messageId: string
  timestamp?: number
  content: string
}

export type EnqueueEventWakeInput = {
  projectSlug: string
  threadId: string
  eventKind: string
  summary: string
  timestamp?: number
  details?: Record<string, unknown>
}

export function buildTurnInSlot(params: {
  cfg: ResolvedWakeConfig
  slot: SessionWakeSlot
  items: QueuedWakeItem[]
  reason: ProjectWakeReason
  nowMs: number
  presence: ProjectPresenceSnapshot
  hold: ProjectHoldState | undefined
  epoch: number
  isActive: (slot: SessionWakeSlot, active: ActiveWakeState) => boolean
}): { active: ActiveWakeState; packet: ProjectWakePacket } {
  const { cfg, slot, items, reason, nowMs, presence, hold, epoch, isActive } =
    params
  const absorbed = items.find((it) => it.absorbedHeldSinceMs != null)
  const wakeId = `wake_${cfg.idGenerator()}`
  const active = createActiveWake(wakeId, reason, nowMs, items)
  const packet = buildWakePacket({
    wakeId,
    projectSlug: slot.projectSlug,
    target: slot.target,
    reason,
    nowMs,
    presence,
    items,
    heldSinceMs: absorbed?.absorbedHeldSinceMs ?? hold?.heldSince ?? null,
    heldUpdateCount: absorbed?.absorbedHeldUpdateCount ?? hold?.heldUpdateCount,
  })
  packet.isCancelled = () => slot.stopEpoch !== epoch || !isActive(slot, active)
  return { active, packet }
}

export async function prepareSlotSteer(params: {
  cfg: ResolvedWakeConfig
  slot: SessionWakeSlot
  item: QueuedWakeItem
  terminalAddress: string
  getHold: (slug: string) => ProjectHoldState | undefined
  cancelHoldTimers: (hold: ProjectHoldState) => void
  isSlotAlive: (slot: SessionWakeSlot) => boolean
}): Promise<{ active: ActiveWakeState; packet: ProjectWakePacket }> {
  const { cfg, slot, item, terminalAddress } = params
  const epoch = slot.stopEpoch
  const nowMs = cfg.now()
  const presence = await cfg.presence.getPresenceSnapshot(slot.projectSlug, {
    nowMs,
  })
  if (!params.isSlotAlive(slot) || slot.stopEpoch !== epoch) {
    throw new Error('Turn was stopped before steer could be delivered.')
  }
  const hold =
    slot.target.role === 'coordinator'
      ? params.getHold(slot.projectSlug)
      : undefined
  if (hold) params.cancelHoldTimers(hold)
  return applySlotSteerMutation(
    cfg,
    slot,
    item,
    presence,
    hold,
    nowMs,
    terminalAddress,
  )
}

export function stopSlotPending(
  cfg: ResolvedWakeConfig,
  slot: SessionWakeSlot,
): void {
  slot.pending = slot.pending.filter(
    (it) =>
      it.reason !== 'turn_unclosed_nudge' &&
      !isFollowUpWakeReason(it.reason) &&
      it.eventKind !== 'memory_flush_compact',
  )
  resetSlotPause(
    slot,
    slot.pending.some((it) => Boolean(it.queuedHumanId))
      ? { reason: 'interrupted' }
      : undefined,
  )
  emitSlotQueue(cfg, slot)
}

export function clearSlotPending(
  cfg: ResolvedWakeConfig,
  slots: Map<string, SessionWakeSlot>,
  key: string,
  slot: SessionWakeSlot,
): void {
  const hadHuman = slot.pending.some((it) => Boolean(it.queuedHumanId))
  slot.pending = []
  resetSlotPause(slot)
  if (!slot.draining) slots.delete(key)
  if (hadHuman) emitSlotQueue(cfg, slot)
}

function extractDeliveredAddress(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') return undefined
  const r = result as {
    targetMainTerminalAddress?: unknown
    terminalAddress?: unknown
  }
  const raw = r.targetMainTerminalAddress ?? r.terminalAddress
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined
}

export async function runSerializedSlotDelivery<T>(params: {
  cfg: ResolvedWakeConfig
  slot: SessionWakeSlot
  item: QueuedWakeItem
  deliver: (packet: ProjectWakePacket) => Promise<T>
  isSlotAlive: (slot: SessionWakeSlot) => boolean
  beginTurn: (
    slot: SessionWakeSlot,
    items: QueuedWakeItem[],
    reason: ProjectWakeReason,
    nowMs: number,
    presence: ProjectPresenceSnapshot,
    epoch: number,
  ) => { active: ActiveWakeState; packet: ProjectWakePacket }
  finishDelivery: (
    slot: SessionWakeSlot,
    active: ActiveWakeState,
    delivered?: { terminalAddress?: string },
  ) => void
  failTurn: (
    slot: SessionWakeSlot,
    active: ActiveWakeState | null,
    cause: unknown,
  ) => void
  drainSlot: (slot: SessionWakeSlot) => Promise<void>
  rearmHoldIfIdle: (slug: string) => Promise<void>
}): Promise<{ mode: 'delivered'; result: T } | { mode: 'queued' }> {
  const { cfg, slot, item } = params
  const slug = slot.projectSlug
  if (
    slot.inFlight !== null ||
    slot.draining ||
    slot.paused ||
    slot.pending.length > 0
  ) {
    slot.pending.push(item)
    if (slot.inFlight === null && !slot.draining && !slot.paused) {
      await params.drainSlot(slot)
    }
    return { mode: 'queued' }
  }
  slot.draining = true
  const epoch = slot.stopEpoch
  let active: ActiveWakeState | null = null
  try {
    const nowMs = cfg.now()
    const presence = await cfg.presence.getPresenceSnapshot(slug, { nowMs })
    if (!params.isSlotAlive(slot) || slot.stopEpoch !== epoch) {
      throw new Error(
        slot.stopEpoch !== epoch
          ? `Project "${slug}" turn was stopped before delivery.`
          : `Project "${slug}" wake slot was cleared.`,
      )
    }
    const turn = params.beginTurn(
      slot,
      [item],
      item.reason,
      nowMs,
      presence,
      epoch,
    )
    active = turn.active
    const result = await params.deliver(turn.packet)
    const addr = extractDeliveredAddress(result)
    params.finishDelivery(
      slot,
      active,
      addr ? { terminalAddress: addr } : undefined,
    )
    item.onDispatched?.({ wakeId: active.wakeId })
    return { mode: 'delivered', result }
  } catch (error) {
    params.failTurn(slot, active, error)
    throw error
  } finally {
    slot.draining = false
    if (slot.inFlight === null && params.isSlotAlive(slot)) {
      if (!slot.paused && slot.pending.length > 0) void params.drainSlot(slot)
      else void params.rearmHoldIfIdle(slug)
    }
  }
}

export async function prepareSlotWakeBatch(params: {
  cfg: ResolvedWakeConfig
  slot: SessionWakeSlot
  rawItems: readonly QueuedWakeItem[]
  epoch: number
  isSlotAlive: (slot: SessionWakeSlot) => boolean
  reportError: (cause: unknown, slug?: string) => void
}): Promise<QueuedWakeItem[] | null> {
  const { cfg, slot, rawItems, epoch, isSlotAlive, reportError } = params
  const ready: QueuedWakeItem[] = []
  const abortedAt = (idx: number, checkPaused = true): boolean => {
    if (!isSlotAlive(slot)) return true
    if (slot.stopEpoch !== epoch || (checkPaused && slot.paused)) {
      restoreUnpersistedHumanItems(
        cfg,
        slot,
        rawItems.slice(idx),
        slot.stopEpoch !== epoch ? { reason: 'interrupted' } : undefined,
      )
      return true
    }
    return false
  }
  for (let i = 0; i < rawItems.length; i++) {
    const item = rawItems[i]!
    if (abortedAt(i)) return null
    if (!item.beforeDeliver) {
      ready.push(item)
      continue
    }
    try {
      const keep = await item.beforeDeliver()
      if (abortedAt(i)) return null
      if (keep) ready.push(item)
    } catch (cause) {
      const err = cause instanceof Error ? cause : new Error(String(cause))
      item.onDeliveryError?.(err)
      if (abortedAt(i, false)) return null
      if (item.queuedHumanId) {
        restoreUnpersistedHumanItems(cfg, slot, rawItems.slice(i), {
          reason: 'error',
          error: err.message,
        })
        reportError(err, slot.projectSlug)
        return null
      }
      reportError(err, slot.projectSlug)
    }
  }
  return ready
}
