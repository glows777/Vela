/**
 * Turn cancellation (`stopInFlightTurn`), visible queued human message state,
 * and mid-turn Steer packet preparation for `ProjectWakeScheduler`.
 * Extracted from `wake-scheduler.ts` / `wake-scheduler-helpers.ts` so every
 * scheduler module stays comfortably under 800 lines.
 */

import type {
  ProjectQueuedMessageSummary,
  ProjectTargetQueuePauseReason,
  ProjectTargetQueueState,
  ProjectTurnStatus,
} from '../../shared/projects.ts'
import type { ProjectPresenceSnapshot, ProjectWakeReason } from './presence.ts'
import type { ProjectTurnStatusTracker } from './turn-status.ts'
import type {
  ActiveWakeState,
  DeliveredWakeInfo,
  EnqueueEventWakeInput,
  ProjectHoldState,
  ProjectWakePacket,
  ProjectWakeTarget,
  QueuedWakeItem,
  ResolvedWakeSchedulerConfig,
  SessionWakeSlot,
  UnrecoverableTurnFailure,
} from './wake-scheduler-helpers.ts'
import {
  buildThreadExitedWakeItem,
  buildWakePacket,
  buildWakeTurnState,
  COORDINATOR_TARGET,
  clearUnstartedWakeTimer,
  isFollowUpWakeReason,
  pickPrimaryWakeReason,
  sessionSlotKey,
  takeNextWakeBatch,
} from './wake-scheduler-helpers.ts'

export function buildUnclosedTurnNudgePacket(params: {
  projectSlug: string
  target: ProjectWakeTarget
  active: ActiveWakeState
  nowMs: number
  presence: ProjectPresenceSnapshot
  hold: ProjectHoldState | undefined
  attempt: number
  maxNudges: number
}): ProjectWakePacket {
  return buildWakePacket({
    wakeId: params.active.wakeId,
    projectSlug: params.projectSlug,
    target: params.target,
    reason: 'turn_unclosed_nudge',
    nowMs: params.nowMs,
    presence: params.presence,
    items: [],
    heldSinceMs: params.hold?.heldSince ?? null,
    heldUpdateCount: params.hold?.heldUpdateCount,
    nudgeAttempt: params.attempt,
    maxNudges: params.maxNudges,
  })
}

export function buildEventWakeItem(
  input: EnqueueEventWakeInput,
  nowMs: number,
): QueuedWakeItem {
  return {
    reason: 'event',
    timestamp: input.timestamp ?? nowMs,
    threadId: input.threadId,
    eventKind: input.eventKind,
    content: input.summary,
    ...(input.details ? { details: input.details } : {}),
  }
}

export function buildUnrecoverableTurnFailure(
  projectSlug: string,
  target: ProjectWakeTarget,
  active: ActiveWakeState,
  failedAt: number,
  failureKind?: 'unclosed_turn' | 'never_started',
): UnrecoverableTurnFailure {
  return {
    projectSlug,
    target,
    wakeId: active.wakeId,
    reason: active.reason,
    nudgeCount: active.nudgeCount,
    failedAt,
    ...(failureKind ? { failureKind } : {}),
  }
}

export function summarizeQueuedHumanItem(
  item: QueuedWakeItem,
): ProjectQueuedMessageSummary | null {
  if (!item.queuedHumanId) return null
  return {
    id: item.queuedHumanId,
    content: item.rawContent ?? item.content ?? '',
    createdAt: item.timestamp,
    ...(item.quotedMessageId ? { quoteMessageId: item.quotedMessageId } : {}),
    attachments: (item.queuedAttachmentsMeta ?? []).map((att) => ({ ...att })),
  }
}

export function projectSlotQueueState(
  slot: SessionWakeSlot | undefined,
): ProjectTargetQueueState {
  if (!slot) return { items: [], paused: false }
  const items: ProjectQueuedMessageSummary[] = []
  for (const entry of slot.pending) {
    const summary = summarizeQueuedHumanItem(entry)
    if (summary) items.push(summary)
  }
  if (items.length === 0) {
    return { items: [], paused: false }
  }
  return {
    items,
    paused: Boolean(slot.paused),
    ...(slot.paused && slot.pausedReason
      ? { pausedReason: slot.pausedReason }
      : {}),
    ...(slot.paused && slot.lastQueueError
      ? { lastError: slot.lastQueueError }
      : {}),
  }
}

export function emitSlotQueueState(
  cfg: ResolvedWakeSchedulerConfig,
  slot: SessionWakeSlot,
): ProjectTargetQueueState {
  const state = projectSlotQueueState(slot)
  cfg.onQueueChanged?.(slot.projectSlug, slot.target, state)
  return state
}

export function stopSlotInFlightTurn(params: {
  cfg: ResolvedWakeSchedulerConfig
  turnTracker: ProjectTurnStatusTracker
  slot: SessionWakeSlot | undefined
  projectSlug: string
  target: ProjectWakeTarget
}): {
  hadInFlightTurn: boolean
  wakeId: string | null
  terminalAddress: string | null
  turnStatus: ProjectTurnStatus
} {
  const { cfg, turnTracker, slot, projectSlug, target } = params
  const active = slot?.inFlight ?? null
  const hadInFlightTurn = Boolean(
    (active && !active.turnClosed) || slot?.draining,
  )
  const wakeId = active?.wakeId ?? null
  const terminalAddress = active?.terminalAddress ?? null

  if (slot) {
    slot.stopEpoch += 1
  }

  if (slot && active) {
    active.turnClosed = true
    active.pendingIdleAfterDeliver = false
    clearUnstartedWakeTimer(cfg.timers, active)
    slot.inFlight = null
  }

  if (slot) {
    // Drop superseded nudges and follow-up wakes so Stop never auto-restarts the agent.
    slot.pending = slot.pending.filter(
      (it) =>
        it.reason !== 'turn_unclosed_nudge' && !isFollowUpWakeReason(it.reason),
    )
    const hasHumanQueued = slot.pending.some((it) => Boolean(it.queuedHumanId))
    if (hasHumanQueued) {
      slot.paused = true
      slot.pausedReason = 'interrupted'
      slot.lastQueueError = undefined
    } else {
      slot.paused = false
      slot.pausedReason = undefined
      slot.lastQueueError = undefined
    }
    emitSlotQueueState(cfg, slot)
  }

  const turnStatus = turnTracker.recordStopped(projectSlug, target, active)
  return { hadInFlightTurn, wakeId, terminalAddress, turnStatus }
}

export function cancelSlotQueuedHumanItems(
  cfg: ResolvedWakeSchedulerConfig,
  slot: SessionWakeSlot | undefined,
  itemId?: string,
): {
  removedCount: number
  cancelledItem?: ProjectQueuedMessageSummary
  queue: ProjectTargetQueueState
} {
  if (!slot) {
    return { removedCount: 0, queue: { items: [], paused: false } }
  }
  let removedCount = 0
  let cancelledItem: ProjectQueuedMessageSummary | undefined
  if (itemId) {
    const idx = slot.pending.findIndex((it) => it.queuedHumanId === itemId)
    if (idx >= 0) {
      const [removed] = slot.pending.splice(idx, 1)
      cancelledItem = removed
        ? (summarizeQueuedHumanItem(removed) ?? undefined)
        : undefined
      removedCount = 1
    }
  } else {
    const kept: QueuedWakeItem[] = []
    for (const it of slot.pending) {
      if (it.queuedHumanId) removedCount++
      else kept.push(it)
    }
    slot.pending = kept
  }
  if (!slot.pending.some((it) => Boolean(it.queuedHumanId))) {
    slot.paused = false
    slot.pausedReason = undefined
    slot.lastQueueError = undefined
  }
  const queue = emitSlotQueueState(cfg, slot)
  return {
    removedCount,
    ...(cancelledItem ? { cancelledItem } : {}),
    queue,
  }
}

export function popSlotQueuedHumanItem(
  cfg: ResolvedWakeSchedulerConfig,
  slot: SessionWakeSlot | undefined,
  itemId?: string,
): QueuedWakeItem | null {
  if (!slot) return null
  const idx = itemId
    ? slot.pending.findIndex((it) => it.queuedHumanId === itemId)
    : slot.pending.findIndex((it) => Boolean(it.queuedHumanId))
  if (idx < 0) return null
  const [item] = slot.pending.splice(idx, 1)
  if (!slot.pending.some((it) => Boolean(it.queuedHumanId))) {
    slot.paused = false
    slot.pausedReason = undefined
    slot.lastQueueError = undefined
  }
  emitSlotQueueState(cfg, slot)
  return item ?? null
}

export function restoreSlotQueuedHumanItem(
  cfg: ResolvedWakeSchedulerConfig,
  slot: SessionWakeSlot,
  item: QueuedWakeItem,
  pause?: { reason: ProjectTargetQueuePauseReason; error?: string },
): ProjectTargetQueueState {
  slot.pending.unshift(item)
  if (pause) {
    slot.paused = true
    slot.pausedReason = pause.reason
    slot.lastQueueError = pause.error
  }
  return emitSlotQueueState(cfg, slot)
}

export function prepareSlotSteerPacket(params: {
  cfg: ResolvedWakeSchedulerConfig
  turnTracker: ProjectTurnStatusTracker
  slot: SessionWakeSlot
  item: QueuedWakeItem
  presence: ProjectPresenceSnapshot
  hold: ProjectHoldState | undefined
  nowMs: number
  terminalAddress: string
}): { active: ActiveWakeState; packet: ProjectWakePacket } {
  const {
    cfg,
    turnTracker,
    slot,
    item,
    presence,
    hold,
    nowMs,
    terminalAddress,
  } = params
  const existing = slot.inFlight
  if (existing) {
    clearUnstartedWakeTimer(cfg.timers, existing)
    existing.turnClosed = false
    existing.nudgeCount = 0
    existing.nudging = false
    existing.pendingIdleAfterDeliver = false
    existing.delivered = true
    existing.terminalAddress = terminalAddress
    existing.items.push(item)
    const packet = buildWakePacket({
      wakeId: existing.wakeId,
      projectSlug: slot.projectSlug,
      target: slot.target,
      reason: 'user_message',
      nowMs,
      presence,
      items: [item],
      heldSinceMs: item.absorbedHeldSinceMs ?? hold?.heldSince ?? null,
      heldUpdateCount: item.absorbedHeldUpdateCount ?? hold?.heldUpdateCount,
    })
    turnTracker.recordWorking(slot.projectSlug, slot.target, existing)
    return { active: existing, packet }
  }

  const built = buildWakeTurnState({
    slot,
    items: [item],
    reason: 'user_message',
    nowMs,
    presence,
    hold,
    wakeId: `wake_${cfg.idGenerator()}`,
  })
  built.active.delivered = true
  built.active.deliveredAt = nowMs
  built.active.terminalAddress = terminalAddress
  built.active.sawWorking = true
  slot.inFlight = built.active
  turnTracker.recordWorking(slot.projectSlug, slot.target, built.active)
  return built
}

export async function resetWakeSlotSession(deps: {
  cfg: ResolvedWakeSchedulerConfig
  turnTracker: ProjectTurnStatusTracker
  slots: Map<string, SessionWakeSlot>
  isSlotAlive: (slot: SessionWakeSlot) => boolean
  enqueueWake: (
    slug: string,
    target: ProjectWakeTarget,
    item: QueuedWakeItem,
  ) => Promise<void>
  drainSlot: (slot: SessionWakeSlot) => Promise<void>
  rearmHoldIfIdle: (slug: string) => Promise<void>
  projectSlug: string
  target: ProjectWakeTarget
  options?: {
    drainPending?: boolean
    clearPending?: boolean
    notifyCoordinatorReason?: string
    errorReason?: string
  }
}): Promise<{ hadUnclosedInFlight: boolean; wakeId: string | null }> {
  const { cfg, turnTracker, slots, projectSlug, target, options } = deps
  const key = sessionSlotKey(projectSlug, target)
  const slot = slots.get(key)
  if (!slot) {
    if (!options?.errorReason) turnTracker.clearTarget(projectSlug, target)
    return { hadUnclosedInFlight: false, wakeId: null }
  }

  const active = slot.inFlight
  slot.stopEpoch += 1
  clearUnstartedWakeTimer(cfg.timers, active)
  const hadUnclosedInFlight = Boolean(active && !active.turnClosed)
  const wakeId = active?.wakeId ?? null
  if (active) active.turnClosed = true
  slot.inFlight = null
  if (options?.clearPending === true) {
    const hadHumanQueued = slot.pending.some((it) => Boolean(it.queuedHumanId))
    slot.pending = []
    slot.paused = false
    slot.pausedReason = undefined
    slot.lastQueueError = undefined
    if (!slot.draining) slots.delete(key)
    if (hadHumanQueued) emitSlotQueueState(cfg, slot)
  }

  if (hadUnclosedInFlight && active && options?.errorReason) {
    turnTracker.recordError(projectSlug, target, active, options.errorReason)
  } else if (!options?.errorReason) {
    turnTracker.clearTarget(projectSlug, target)
  }

  if (
    target.role === 'thread' &&
    active &&
    hadUnclosedInFlight &&
    options?.notifyCoordinatorReason
  ) {
    await deps.enqueueWake(
      projectSlug,
      COORDINATOR_TARGET,
      buildThreadExitedWakeItem(
        target.threadId,
        active,
        options.notifyCoordinatorReason,
        cfg.now(),
      ),
    )
  }

  if (
    options?.drainPending === true &&
    !slot.paused &&
    slot.pending.length > 0 &&
    deps.isSlotAlive(slot)
  ) {
    await deps.drainSlot(slot)
  }
  if (target.role === 'coordinator' && options?.drainPending === true) {
    await deps.rearmHoldIfIdle(projectSlug)
  }
  return { hadUnclosedInFlight, wakeId }
}

type WakeSlotDispatchCallbacks = {
  isSlotAlive: (slot: SessionWakeSlot) => boolean
  buildWakeTurn: (
    slot: SessionWakeSlot,
    items: QueuedWakeItem[],
    reason: ProjectWakeReason,
    nowMs: number,
    presence: ProjectPresenceSnapshot,
  ) => { active: ActiveWakeState; packet: ProjectWakePacket }
  finishWakeDelivery: (
    slot: SessionWakeSlot,
    active: ActiveWakeState,
    delivered?: DeliveredWakeInfo,
  ) => void
  rearmHoldIfIdle: (slug: string) => Promise<void>
}

export async function runSerializedCoordinatorSlotDelivery<T>(
  deps: WakeSlotDispatchCallbacks & {
    cfg: ResolvedWakeSchedulerConfig
    turnTracker: ProjectTurnStatusTracker
    slot: SessionWakeSlot
    projectSlug: string
    item: QueuedWakeItem
    deliver: (packet: ProjectWakePacket) => Promise<T>
    drainSlot: (slot: SessionWakeSlot) => Promise<void>
  },
): Promise<{ mode: 'delivered'; result: T } | { mode: 'queued' }> {
  const { cfg, turnTracker, slot, projectSlug, item } = deps
  if (
    slot.inFlight !== null ||
    slot.draining ||
    slot.paused ||
    slot.pending.length > 0
  ) {
    slot.pending.push(item)
    if (slot.inFlight === null && !slot.draining && !slot.paused) {
      await deps.drainSlot(slot)
    }
    return { mode: 'queued' }
  }
  slot.draining = true
  const epoch = slot.stopEpoch
  let active: ActiveWakeState | null = null
  try {
    const nowMs = cfg.now()
    const presence = await cfg.presence.getPresenceSnapshot(projectSlug, {
      nowMs,
    })
    if (!deps.isSlotAlive(slot) || slot.stopEpoch !== epoch) {
      throw new Error(
        slot.stopEpoch !== epoch
          ? `Project "${projectSlug}" turn was stopped before delivery.`
          : `Project "${projectSlug}" wake slot was cleared.`,
      )
    }
    const turn = deps.buildWakeTurn(slot, [item], item.reason, nowMs, presence)
    const activeWake = turn.active
    active = activeWake
    turn.packet.isCancelled = () =>
      !deps.isSlotAlive(slot) ||
      slot.stopEpoch !== epoch ||
      slot.inFlight !== activeWake ||
      activeWake.turnClosed
    slot.inFlight = activeWake
    turnTracker.recordWaking(projectSlug, COORDINATOR_TARGET, activeWake)
    item.onDispatchStart?.({ wakeId: activeWake.wakeId })
    const result = await deps.deliver(turn.packet)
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
    deps.finishWakeDelivery(
      slot,
      active,
      typeof maybeAddr === 'string' && maybeAddr.trim()
        ? { terminalAddress: maybeAddr.trim() }
        : undefined,
    )
    item.onDispatched?.({ wakeId: active.wakeId })
    return { mode: 'delivered', result }
  } catch (error) {
    clearUnstartedWakeTimer(cfg.timers, active)
    const wasActive =
      Boolean(active) &&
      deps.isSlotAlive(slot) &&
      slot.inFlight === active &&
      !active!.turnClosed
    if (active && slot.inFlight === active) slot.inFlight = null
    if (wasActive && active) {
      turnTracker.recordCaughtError(
        projectSlug,
        COORDINATOR_TARGET,
        active,
        error,
      )
    }
    throw error
  } finally {
    slot.draining = false
    if (slot.inFlight === null && deps.isSlotAlive(slot)) {
      if (!slot.paused && slot.pending.length > 0) void deps.drainSlot(slot)
      else void deps.rearmHoldIfIdle(projectSlug)
    }
  }
}

function restoreUnpersistedHumanItems(
  cfg: ResolvedWakeSchedulerConfig,
  slot: SessionWakeSlot,
  candidates: readonly QueuedWakeItem[],
  pause?: { reason: ProjectTargetQueuePauseReason; error?: string },
): void {
  const unpersisted = candidates.filter(
    (it) => Boolean(it.queuedHumanId) && !it.messageId,
  )
  if (unpersisted.length > 0) {
    slot.pending.unshift(...unpersisted)
  }
  if (pause && slot.pending.some((it) => Boolean(it.queuedHumanId))) {
    slot.paused = true
    slot.pausedReason = pause.reason
    slot.lastQueueError = pause.error
  }
  if (unpersisted.length > 0 || pause) {
    emitSlotQueueState(cfg, slot)
  }
}

async function prepareWakeBatchItems(params: {
  cfg: ResolvedWakeSchedulerConfig
  slot: SessionWakeSlot
  rawItems: readonly QueuedWakeItem[]
  epoch: number
  isSlotAlive: (slot: SessionWakeSlot) => boolean
  reportError: (cause: unknown, slug?: string) => void
}): Promise<
  | { status: 'ready'; items: QueuedWakeItem[] }
  | { status: 'aborted' }
  | { status: 'paused_error' }
> {
  const { cfg, slot, rawItems, epoch, isSlotAlive, reportError } = params
  const ready: QueuedWakeItem[] = []
  for (let i = 0; i < rawItems.length; i++) {
    const candidate = rawItems[i]!
    if (!isSlotAlive(slot)) return { status: 'aborted' }
    if (slot.stopEpoch !== epoch) {
      restoreUnpersistedHumanItems(cfg, slot, rawItems.slice(i), {
        reason: 'interrupted',
      })
      return { status: 'aborted' }
    }
    if (slot.paused) {
      restoreUnpersistedHumanItems(cfg, slot, rawItems.slice(i))
      return { status: 'aborted' }
    }
    if (!candidate.beforeDeliver) {
      ready.push(candidate)
      continue
    }
    try {
      const keep = await candidate.beforeDeliver()
      if (!isSlotAlive(slot)) return { status: 'aborted' }
      if (slot.stopEpoch !== epoch) {
        restoreUnpersistedHumanItems(cfg, slot, rawItems.slice(i), {
          reason: 'interrupted',
        })
        return { status: 'aborted' }
      }
      if (slot.paused) {
        restoreUnpersistedHumanItems(cfg, slot, rawItems.slice(i))
        return { status: 'aborted' }
      }
      if (keep) ready.push(candidate)
    } catch (cause) {
      const err = cause instanceof Error ? cause : new Error(String(cause))
      candidate.onDeliveryError?.(err)
      if (!isSlotAlive(slot)) return { status: 'aborted' }
      if (slot.stopEpoch !== epoch) {
        restoreUnpersistedHumanItems(cfg, slot, rawItems.slice(i), {
          reason: 'interrupted',
        })
        return { status: 'aborted' }
      }
      if (candidate.queuedHumanId) {
        restoreUnpersistedHumanItems(cfg, slot, rawItems.slice(i), {
          reason: 'error',
          error: err.message,
        })
        reportError(err, slot.projectSlug)
        return { status: 'paused_error' }
      }
      reportError(err, slot.projectSlug)
    }
  }
  return { status: 'ready', items: ready }
}

export async function drainWakeSlot(
  deps: WakeSlotDispatchCallbacks & {
    cfg: ResolvedWakeSchedulerConfig
    turnTracker: ProjectTurnStatusTracker
    slot: SessionWakeSlot
    isDisposed: () => boolean
    reportError: (cause: unknown, slug?: string) => void
  },
): Promise<void> {
  const { cfg, turnTracker, slot } = deps
  if (deps.isDisposed() || slot.draining || slot.paused) return
  slot.draining = true
  try {
    while (
      !deps.isDisposed() &&
      !slot.paused &&
      slot.inFlight === null &&
      slot.pending.length > 0
    ) {
      const epoch = slot.stopEpoch
      const rawItems = takeNextWakeBatch(slot.pending)
      if (rawItems.some((it) => Boolean(it.queuedHumanId))) {
        emitSlotQueueState(cfg, slot)
      }
      const nowMs = cfg.now()
      const presence = await cfg.presence.getPresenceSnapshot(
        slot.projectSlug,
        { nowMs },
      )
      if (!deps.isSlotAlive(slot)) return
      if (slot.stopEpoch !== epoch) {
        restoreUnpersistedHumanItems(cfg, slot, rawItems, {
          reason: 'interrupted',
        })
        return
      }
      if (slot.paused) {
        restoreUnpersistedHumanItems(cfg, slot, rawItems)
        return
      }
      const prep = rawItems.some((it) => it.beforeDeliver)
        ? await prepareWakeBatchItems({
            cfg,
            slot,
            rawItems,
            epoch,
            isSlotAlive: deps.isSlotAlive,
            reportError: deps.reportError,
          })
        : { status: 'ready' as const, items: rawItems }
      if (prep.status !== 'ready') return
      const items = prep.items
      if (items.length === 0) continue
      const turn = deps.buildWakeTurn(
        slot,
        items,
        pickPrimaryWakeReason(items),
        nowMs,
        presence,
      )
      turn.packet.isCancelled = () =>
        !deps.isSlotAlive(slot) ||
        slot.stopEpoch !== epoch ||
        slot.inFlight !== turn.active ||
        turn.active.turnClosed
      slot.inFlight = turn.active
      turnTracker.recordWaking(slot.projectSlug, slot.target, turn.active)
      for (const it of items) {
        it.onDispatchStart?.({ wakeId: turn.active.wakeId })
      }
      try {
        const delivered = await cfg.deliverWake(turn.packet)
        deps.finishWakeDelivery(slot, turn.active, delivered ?? undefined)
        const terminalAddress = delivered?.terminalAddress
        for (const it of items) {
          it.onDispatched?.({
            wakeId: turn.active.wakeId,
            ...(terminalAddress ? { terminalAddress } : {}),
          })
        }
      } catch (cause) {
        clearUnstartedWakeTimer(cfg.timers, turn.active)
        const wasActive =
          deps.isSlotAlive(slot) &&
          slot.inFlight === turn.active &&
          !turn.active.turnClosed
        if (slot.inFlight === turn.active) slot.inFlight = null
        const err = cause instanceof Error ? cause : new Error(String(cause))
        if (wasActive) {
          turnTracker.recordCaughtError(
            slot.projectSlug,
            slot.target,
            turn.active,
            err,
          )
        }
        for (const it of items) it.onDeliveryError?.(err)
        deps.reportError(err, slot.projectSlug)
        if (!slot.paused && slot.pending.length > 0 && deps.isSlotAlive(slot)) {
          continue
        }
        if (slot.target.role === 'coordinator') {
          await deps.rearmHoldIfIdle(slot.projectSlug)
        }
        break
      }
    }
  } finally {
    slot.draining = false
  }
}
