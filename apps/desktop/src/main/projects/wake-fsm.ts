/**
 * Pure domain types, declarative Follow-up Wake policy table, Wake packet
 * builders, and synchronous slot-queue/stop/steer transitions.
 */

import { randomUUID } from 'node:crypto'
import type {
  HerdrQueueAttachmentInput,
  HerdrQueueAttachmentMeta,
} from '../../shared/herdr.ts'
import type {
  ProjectAttachedOutput,
  ProjectEngineTarget,
  ProjectMessage,
  ProjectQueuedMessageSummary,
  ProjectTargetQueuePauseReason,
  ProjectTargetQueueState,
  ProjectTurnStatus,
} from '../../shared/projects.ts'
import {
  formatWakeContextHeader,
  PROJECT_PRESENCE_ACTIVE_WINDOW_MS,
  type ProjectPresenceSnapshot,
  ProjectPresenceTracker,
  type ProjectUserPresenceState,
  type ProjectWakeReason,
} from './presence.ts'

export const UNCLOSED_TURN_NUDGE_TEXT =
  'Your previous wake turn ended without calling post_message(last_message=true) or no_reply_needed. Conclude this turn explicitly.'

export const DEFAULT_TIME_LIMIT_WAKE_MS = 10 * 60_000
export const DEFAULT_QUIET_WAKE_MS = PROJECT_PRESENCE_ACTIVE_WINDOW_MS
export const DEFAULT_QUIET_DRAFT_POLL_MS = 5_000
export const DEFAULT_CATCH_UP_WAKE_MS = 30 * 60_000
export const DEFAULT_MAX_UNCLOSED_TURN_NUDGES = 2
const DEFAULT_UNSTARTED_WAKE_GRACE_MS = 15_000

export const COORDINATOR_TARGET: ProjectWakeTarget = { role: 'coordinator' }

export type WakeTimerHandle = ReturnType<typeof setTimeout>
export type WakeTimerDriver = {
  setTimeout(fn: () => void, delayMs: number): WakeTimerHandle
  clearTimeout(handle: WakeTimerHandle): void
}

const DEFAULT_WAKE_TIMER_DRIVER: WakeTimerDriver = {
  setTimeout(fn, delayMs) {
    const handle = setTimeout(fn, delayMs)
    handle.unref?.()
    return handle
  },
  clearTimeout: (handle) => clearTimeout(handle),
}

export type ProjectWakeTarget =
  | { role: 'coordinator' }
  | { role: 'thread'; threadId: string }

export type ProjectNoReplyReason =
  | 'nothing_to_add'
  | 'not_for_me'
  | 'asked_to_be_quiet'
  | 'holding_updates'

export type FollowUpWakeReason =
  | 'time_limit_wake'
  | 'quiet_wake'
  | 'catch_up_wake'

export type ProjectTurnCloseEvent =
  | {
      kind: 'post_message'
      target: 'channel' | string
      lastMessage?: boolean
      notify?: boolean
      messageId?: string
    }
  | { kind: 'no_reply_needed'; reason: ProjectNoReplyReason }

export type QueuedWakeItem = {
  reason: ProjectWakeReason
  timestamp: number
  messageId?: string
  threadId?: string
  threadTitle?: string
  content?: string
  quotedMessageId?: string
  quotedMessage?: ProjectMessage['quotedMessage']
  attachedOutputs?: ProjectAttachedOutput[]
  attachments?: HerdrQueueAttachmentInput[]
  eventKind?: string
  details?: Record<string, unknown>
  absorbedHeldSinceMs?: number | null
  absorbedHeldUpdateCount?: number
  routineRunId?: string
  engineOverride?: Partial<ProjectEngineTarget>
  queuedHumanId?: string
  rawContent?: string
  queuedAttachmentsMeta?: HerdrQueueAttachmentMeta[]
  skipBlockedRecovery?: boolean
  beforeDeliver?: () => Promise<boolean>
  onDispatchStart?: (info: { wakeId: string }) => void
  onBeforeSend?: (terminalAddress: string) => void
  onSendFailed?: () => void
  onDispatched?: (info: { wakeId: string; terminalAddress?: string }) => void
  onDeliveryError?: (error: Error) => void
}

export type ProjectWakePacket = {
  wakeId: string
  projectSlug: string
  target: ProjectWakeTarget
  reason: ProjectWakeReason
  sentAt: number
  presence: ProjectPresenceSnapshot
  items: readonly QueuedWakeItem[]
  text: string
  isCancelled?: () => boolean
  nudgeAttempt?: number
  heldSinceMs?: number | null
  heldUpdateCount?: number
}

export type DeliveredWakeInfo = {
  terminalAddress?: string
  baselineTurn?: number
  startedWorking?: boolean
}

export type InspectedWakeTerminal = {
  state: 'live' | 'finished' | 'missing'
  statusState: string | null
  turn: number
}

export type UnrecoverableTurnFailure = {
  projectSlug: string
  target: ProjectWakeTarget
  wakeId: string
  reason: ProjectWakeReason
  nudgeCount: number
  failedAt: number
  failureKind?: 'unclosed_turn' | 'never_started'
}

export type SessionIdleGuardResult =
  | { action: 'noop' }
  | { action: 'nudged'; wakeId: string; attempt: number }
  | { action: 'failed'; failure: UnrecoverableTurnFailure }

export type ProjectWakeSchedulerOptions = {
  presenceTracker?: ProjectPresenceTracker
  deliverWake: (
    packet: ProjectWakePacket,
  ) => Promise<DeliveredWakeInfo | undefined> | Promise<void> | void
  onUnrecoverableTurnFailure?: (
    failure: UnrecoverableTurnFailure,
  ) => Promise<void> | void
  onRollbackUnstartedTurnState?: (
    projectSlug: string,
    target: ProjectWakeTarget,
    wakeId: string,
    terminalAddress: string,
  ) => Promise<void> | void
  inspectDeliveredTerminal?: (
    projectSlug: string,
    target: ProjectWakeTarget,
    terminalAddress: string,
  ) => InspectedWakeTerminal | null
  onTurnStatus?: (status: ProjectTurnStatus) => void
  onQueueChanged?: (
    projectSlug: string,
    target: ProjectWakeTarget,
    queue: ProjectTargetQueueState,
  ) => void
  onError?: (error: Error, context?: { projectSlug?: string }) => void
  timeLimitMs?: number
  quietWindowMs?: number
  quietDraftPollMs?: number
  catchUpMs?: number
  maxUnclosedTurnNudges?: number
  unstartedWakeGraceMs?: number
  now?: () => number
  timers?: WakeTimerDriver
  idGenerator?: () => string
}

export type ResolvedWakeConfig = Omit<
  ProjectWakeSchedulerOptions,
  'presenceTracker'
> & {
  presence: ProjectPresenceTracker
  timeLimitMs: number
  quietWindowMs: number
  quietDraftPollMs: number
  catchUpMs: number
  maxUnclosedTurnNudges: number
  unstartedWakeGraceMs: number
  now: () => number
  timers: WakeTimerDriver
  idGenerator: () => string
}

export type ActiveWakeState = {
  wakeId: string
  reason: ProjectWakeReason
  sentAt: number
  delivered: boolean
  deliveredAt: number | null
  terminalAddress: string | null
  deliveredTurn: number | null
  sawWorking: boolean
  pendingIdleAfterDeliver: boolean
  turnClosed: boolean
  nudgeCount: number
  nudging: boolean
  unstartedTimer: WakeTimerHandle | null
  items: QueuedWakeItem[]
}

export type SessionWakeSlot = {
  projectSlug: string
  target: ProjectWakeTarget
  inFlight: ActiveWakeState | null
  pending: QueuedWakeItem[]
  draining: boolean
  paused: boolean
  pausedReason?: ProjectTargetQueuePauseReason
  lastQueueError?: string
  stopEpoch: number
}

export type ProjectHoldState = {
  heldSince: number
  heldUpdateCount: number
  lastFollowUpWakeAt: number | null
  retryCount: number
  returningCheckInFlight: boolean
  timers: Partial<Record<FollowUpWakeReason, WakeTimerHandle>>
}

const WAKE_REASON_PRIORITY: Readonly<Record<ProjectWakeReason, number>> = {
  turn_unclosed_nudge: 100,
  user_message: 90,
  p2p_message: 85,
  relay: 80,
  event: 75,
  routine: 72,
  thread_message: 70,
  catch_up_wake: 40,
  quiet_wake: 30,
  time_limit_wake: 20,
}

/** Declarative Follow-up Wake policy table keyed by presence state. */
export const FOLLOW_UP_WAKE_POLICY: Readonly<
  Record<
    ProjectUserPresenceState,
    {
      reason: FollowUpWakeReason
      delayMs: (
        snap: ProjectPresenceSnapshot,
        nowMs: number,
        baseAt: number,
        cfg: ResolvedWakeConfig,
      ) => number
    }
  >
> = {
  active_conversation: {
    reason: 'quiet_wake',
    delayMs: (snap, nowMs, _baseAt, cfg) =>
      snap.hasMainDraft
        ? cfg.quietDraftPollMs
        : snap.lastHumanChannelMessageAt === null
          ? 1
          : Math.max(
              1,
              cfg.quietWindowMs - (nowMs - snap.lastHumanChannelMessageAt),
            ),
  },
  present: {
    reason: 'time_limit_wake',
    delayMs: (_snap, nowMs, baseAt, cfg) =>
      Math.max(1, baseAt + cfg.timeLimitMs - nowMs),
  },
  away: {
    reason: 'catch_up_wake',
    delayMs: (_snap, nowMs, baseAt, cfg) =>
      Math.max(1, baseAt + cfg.catchUpMs - nowMs),
  },
}

const FOLLOW_UP_PROMPTS: Readonly<Record<FollowUpWakeReason, string>> = {
  time_limit_wake:
    'Follow-up wake (Time Limit): updates have been held for at least 10 minutes. Review held updates and either post_message(target="channel") or call no_reply_needed.',
  quiet_wake:
    'Follow-up wake (Quiet): the main conversation has been quiet for at least 60 seconds with no active draft. Review held updates and either post_message(target="channel") or call no_reply_needed.',
  catch_up_wake:
    'Follow-up wake (Catch-up): deliver a concise catch-up summary of accumulated held updates via post_message(target="channel"), or call no_reply_needed if nothing warrants reporting.',
}

export const isFollowUpWakeReason = (
  r: ProjectWakeReason,
): r is FollowUpWakeReason => Object.hasOwn(FOLLOW_UP_PROMPTS, r)

export const shouldFireFollowUpTimer = (
  r: FollowUpWakeReason,
  state: ProjectUserPresenceState,
): boolean => (r === 'catch_up_wake' ? state === 'away' : state === 'present')

export const sessionSlotKey = (
  slug: string,
  target: ProjectWakeTarget,
): string =>
  target.role === 'coordinator'
    ? `${slug}::coordinator`
    : `${slug}::thread:${target.threadId}`

export const wakeTargetId = (target: ProjectWakeTarget): string =>
  target.role === 'coordinator' ? 'channel' : target.threadId

export function resolveWakeConfig(
  opts: ProjectWakeSchedulerOptions,
): ResolvedWakeConfig {
  return {
    ...opts,
    presence: opts.presenceTracker ?? new ProjectPresenceTracker(),
    timeLimitMs: Math.max(1, opts.timeLimitMs ?? DEFAULT_TIME_LIMIT_WAKE_MS),
    quietWindowMs: Math.max(1, opts.quietWindowMs ?? DEFAULT_QUIET_WAKE_MS),
    quietDraftPollMs: Math.max(
      1,
      opts.quietDraftPollMs ?? DEFAULT_QUIET_DRAFT_POLL_MS,
    ),
    catchUpMs: Math.max(1, opts.catchUpMs ?? DEFAULT_CATCH_UP_WAKE_MS),
    maxUnclosedTurnNudges: Math.max(
      0,
      opts.maxUnclosedTurnNudges ?? DEFAULT_MAX_UNCLOSED_TURN_NUDGES,
    ),
    unstartedWakeGraceMs: Math.max(
      0,
      opts.unstartedWakeGraceMs ?? DEFAULT_UNSTARTED_WAKE_GRACE_MS,
    ),
    now: opts.now ?? Date.now,
    timers: opts.timers ?? DEFAULT_WAKE_TIMER_DRIVER,
    idGenerator:
      opts.idGenerator ?? (() => randomUUID().replaceAll('-', '').slice(0, 12)),
  }
}

export function pickPrimaryWakeReason(
  items: readonly QueuedWakeItem[],
): ProjectWakeReason {
  let best = items[0]!.reason
  let bestScore = WAKE_REASON_PRIORITY[best]
  for (let i = 1; i < items.length; i++) {
    const c = items[i]!.reason
    if (WAKE_REASON_PRIORITY[c] > bestScore) {
      best = c
      bestScore = WAKE_REASON_PRIORITY[c]
    }
  }
  return best
}

export function takeNextWakeBatch(pending: QueuedWakeItem[]): QueuedWakeItem[] {
  const idx = pending.findIndex(
    (it) => it.reason === 'routine' || Boolean(it.queuedHumanId),
  )
  if (idx < 0 || pending.length <= 1) return pending.splice(0)
  return idx === 0 ? pending.splice(0, 1) : pending.splice(0, idx)
}

export function clearUnstartedWakeTimer(
  timers: WakeTimerDriver,
  active: ActiveWakeState | null | undefined,
): void {
  if (!active?.unstartedTimer) return
  timers.clearTimeout(active.unstartedTimer)
  active.unstartedTimer = null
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
  const items = slot.pending
    .map(summarizeQueuedHumanItem)
    .filter((s): s is ProjectQueuedMessageSummary => s !== null)
  if (items.length === 0) return { items: [], paused: false }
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

export function emitSlotQueue(
  cfg: ResolvedWakeConfig,
  slot: SessionWakeSlot,
): ProjectTargetQueueState {
  const state = projectSlotQueueState(slot)
  cfg.onQueueChanged?.(slot.projectSlug, slot.target, state)
  return state
}

export function resetSlotPause(
  slot: SessionWakeSlot,
  pause?: { reason: ProjectTargetQueuePauseReason; error?: string },
): void {
  const hasHuman = slot.pending.some((it) => Boolean(it.queuedHumanId))
  if (pause && hasHuman) {
    slot.paused = true
    slot.pausedReason = pause.reason
    slot.lastQueueError = pause.error
  } else if (!pause || !hasHuman) {
    slot.paused = false
    slot.pausedReason = undefined
    slot.lastQueueError = undefined
  }
}

export function removeSlotHumanItems(
  cfg: ResolvedWakeConfig,
  slot: SessionWakeSlot | undefined,
  mode: 'cancel' | 'pop',
  itemId?: string,
) {
  if (!slot) {
    return {
      removedCount: 0,
      popped: null as QueuedWakeItem | null,
      queue: { items: [], paused: false } as ProjectTargetQueueState,
    }
  }
  let removedCount = 0
  let popped: QueuedWakeItem | null = null
  let cancelledItem: ProjectQueuedMessageSummary | undefined
  if (mode === 'pop' || itemId) {
    const idx = itemId
      ? slot.pending.findIndex((it) => it.queuedHumanId === itemId)
      : slot.pending.findIndex((it) => Boolean(it.queuedHumanId))
    if (idx >= 0) {
      popped = slot.pending.splice(idx, 1)[0] ?? null
      cancelledItem = popped
        ? (summarizeQueuedHumanItem(popped) ?? undefined)
        : undefined
      removedCount = popped ? 1 : 0
    }
  } else {
    slot.pending = slot.pending.filter((it) => {
      if (!it.queuedHumanId) return true
      removedCount++
      return false
    })
  }
  if (!slot.pending.some((it) => Boolean(it.queuedHumanId)))
    resetSlotPause(slot)
  const queue =
    mode === 'pop' && !popped
      ? projectSlotQueueState(slot)
      : emitSlotQueue(cfg, slot)
  return {
    removedCount,
    popped,
    ...(cancelledItem ? { cancelledItem } : {}),
    queue,
  }
}

export function restoreUnpersistedHumanItems(
  cfg: ResolvedWakeConfig,
  slot: SessionWakeSlot,
  candidates: readonly QueuedWakeItem[],
  pause?: { reason: ProjectTargetQueuePauseReason; error?: string },
): void {
  const unpersisted = candidates.filter(
    (it) => Boolean(it.queuedHumanId) && !it.messageId,
  )
  if (unpersisted.length > 0) slot.pending.unshift(...unpersisted)
  if (pause) resetSlotPause(slot, pause)
  if (unpersisted.length > 0 || pause) emitSlotQueue(cfg, slot)
}

export function applySlotSteerMutation(
  cfg: ResolvedWakeConfig,
  slot: SessionWakeSlot,
  item: QueuedWakeItem,
  presence: ProjectPresenceSnapshot,
  hold: ProjectHoldState | undefined,
  nowMs: number,
  terminalAddress: string,
): { active: ActiveWakeState; packet: ProjectWakePacket } {
  let active = slot.inFlight
  if (active) {
    clearUnstartedWakeTimer(cfg.timers, active)
    Object.assign(active, {
      turnClosed: false,
      nudgeCount: 0,
      nudging: false,
      pendingIdleAfterDeliver: false,
      delivered: true,
      terminalAddress,
    })
    active.items.push(item)
  } else {
    active = createActiveWake(
      `wake_${cfg.idGenerator()}`,
      'user_message',
      nowMs,
      [item],
    )
    Object.assign(active, {
      delivered: true,
      deliveredAt: nowMs,
      terminalAddress,
      sawWorking: true,
    })
    slot.inFlight = active
  }
  const packet = buildWakePacket({
    wakeId: active.wakeId,
    projectSlug: slot.projectSlug,
    target: slot.target,
    reason: 'user_message',
    nowMs,
    presence,
    items: [item],
    heldSinceMs: item.absorbedHeldSinceMs ?? hold?.heldSince ?? null,
    heldUpdateCount: item.absorbedHeldUpdateCount ?? hold?.heldUpdateCount,
  })
  return { active, packet }
}

function formatWakeItemBlock(item: QueuedWakeItem): string {
  const meta = [
    `type=${item.reason}`,
    `time=${new Date(item.timestamp).toISOString()}`,
    ...(item.messageId ? [`message_id=${item.messageId}`] : []),
    ...(item.threadId ? [`thread_id=${item.threadId}`] : []),
    ...(item.threadTitle
      ? [`thread_title=${JSON.stringify(item.threadTitle)}`]
      : []),
    ...(item.eventKind ? [`event=${item.eventKind}`] : []),
  ]
  const lines = [`--- Event (${meta.join(', ')}) ---`]
  if (item.quotedMessage) {
    lines.push(
      `quoted_message (id=${item.quotedMessage.id}, author=${item.quotedMessage.authorKind}, timestamp=${new Date(item.quotedMessage.timestamp).toISOString()}):`,
      item.quotedMessage.content,
    )
  } else if (item.quotedMessageId) {
    lines.push(`quoted_message_id: ${item.quotedMessageId}`)
  }
  if (item.content?.trim()) lines.push(item.content.trim())
  if (item.attachedOutputs?.length) {
    lines.push(
      'attached_outputs:',
      ...item.attachedOutputs.map(
        (o) =>
          `  - [${o.kind}] ${o.label}: ${o.pathOrUrl}${o.description ? ` (${o.description})` : ''}`,
      ),
    )
  }
  if (item.details && Object.keys(item.details).length > 0) {
    lines.push(`details: ${JSON.stringify(item.details)}`)
  }
  return lines.join('\n')
}

export function buildWakePacket(input: {
  wakeId: string
  projectSlug: string
  target: ProjectWakeTarget
  reason: ProjectWakeReason
  nowMs: number
  presence: ProjectPresenceSnapshot
  items: readonly QueuedWakeItem[]
  heldSinceMs?: number | null
  heldUpdateCount?: number
  nudgeAttempt?: number
  maxNudges?: number
}): ProjectWakePacket {
  const header = formatWakeContextHeader(input.presence, input.reason, {
    nowMs: input.nowMs,
    heldSinceMs: input.heldSinceMs,
    heldUpdateCount: input.heldUpdateCount,
  })
  let text: string
  if (input.reason === 'turn_unclosed_nudge') {
    const suffix =
      input.nudgeAttempt !== undefined && input.maxNudges !== undefined
        ? ` (reminder ${input.nudgeAttempt}/${input.maxNudges})`
        : ''
    text = `${header}\n\n${UNCLOSED_TURN_NUDGE_TEXT}${suffix}`
  } else {
    const sections = [header]
    if (isFollowUpWakeReason(input.reason)) {
      sections.push(FOLLOW_UP_PROMPTS[input.reason])
    }
    const blocks = input.items
      .filter(
        (it) =>
          Boolean(it.content?.trim()) ||
          Boolean(it.messageId) ||
          Boolean(it.eventKind) ||
          Boolean(it.attachedOutputs?.length),
      )
      .map(formatWakeItemBlock)
    if (blocks.length > 0) sections.push(blocks.join('\n\n'))
    text = sections.join('\n\n')
  }
  return {
    wakeId: input.wakeId,
    projectSlug: input.projectSlug,
    target: input.target,
    reason: input.reason,
    sentAt: input.nowMs,
    presence: input.presence,
    items: input.items,
    text,
    ...(input.nudgeAttempt !== undefined
      ? { nudgeAttempt: input.nudgeAttempt }
      : {}),
    ...(input.heldSinceMs != null ? { heldSinceMs: input.heldSinceMs } : {}),
    ...(input.heldUpdateCount !== undefined
      ? { heldUpdateCount: input.heldUpdateCount }
      : {}),
  }
}

export function createActiveWake(
  wakeId: string,
  reason: ProjectWakeReason,
  sentAt: number,
  items: QueuedWakeItem[],
): ActiveWakeState {
  return {
    wakeId,
    reason,
    sentAt,
    delivered: false,
    deliveredAt: null,
    terminalAddress: null,
    deliveredTurn: null,
    sawWorking: false,
    pendingIdleAfterDeliver: false,
    turnClosed: false,
    nudgeCount: 0,
    nudging: false,
    unstartedTimer: null,
    items,
  }
}
