/**
 * Pure domain types, Wake coalescing, Follow-up Wake scheduling formulas, and
 * Wake message packet builders for `ProjectWakeScheduler`.
 */

import { randomUUID } from 'node:crypto'
import type { HerdrQueueAttachmentInput } from '../../shared/herdr.ts'
import type {
  ProjectAttachedOutput,
  ProjectEngineTarget,
  ProjectMessage,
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
  clearTimeout(handle) {
    clearTimeout(handle)
  },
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
  | {
      kind: 'no_reply_needed'
      reason: ProjectNoReplyReason
    }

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
  /** Set on recovered wakes so startup-blocked auto-recovery executes at most once. */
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
  /** Full Wake user-turn text containing dynamic presence header + event payload(s). */
  text: string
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

export type EnqueueUserMessageWakeInput = {
  projectSlug: string
  target: ProjectWakeTarget
  messageId: string
  timestamp?: number
  content: string
  quotedMessageId?: string
  attachments?: HerdrQueueAttachmentInput[]
}

export type EnqueueThreadMessageWakeInput = {
  projectSlug: string
  threadId: string
  threadTitle?: string
  messageId: string
  timestamp?: number
  content: string
  attachedOutputs?: ProjectAttachedOutput[]
}

export type EnqueueRelayWakeInput = {
  projectSlug: string
  threadId: string
  messageId: string
  timestamp?: number
  content: string
  quotedMessageId?: string
  quotedMessage?: ProjectMessage['quotedMessage']
  attachedOutputs?: ProjectAttachedOutput[]
}

export type EnqueueEventWakeInput = {
  projectSlug: string
  threadId: string
  eventKind: string
  summary: string
  timestamp?: number
  details?: Record<string, unknown>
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
}

export type ProjectHoldState = {
  heldSince: number
  heldUpdateCount: number
  lastFollowUpWakeAt: number | null
  retryCount: number
  returningCheckInFlight: boolean
  timers: Partial<Record<FollowUpWakeReason, WakeTimerHandle>>
}

export function createInitialHoldState(heldSince: number): ProjectHoldState {
  return {
    heldSince,
    heldUpdateCount: 0,
    lastFollowUpWakeAt: null,
    retryCount: 0,
    returningCheckInFlight: false,
    timers: {},
  }
}

function buildActiveWakeState(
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

export function clearUnstartedWakeTimer(
  timers: WakeTimerDriver,
  active: ActiveWakeState | null | undefined,
): void {
  if (!active?.unstartedTimer) return
  timers.clearTimeout(active.unstartedTimer)
  active.unstartedTimer = null
}

export function takeNextWakeBatch(pending: QueuedWakeItem[]): QueuedWakeItem[] {
  const firstRoutineIdx = pending.findIndex((it) => it.reason === 'routine')
  if (firstRoutineIdx < 0 || pending.length <= 1) return pending.splice(0)
  if (firstRoutineIdx === 0) return pending.splice(0, 1)
  return pending.splice(0, firstRoutineIdx)
}

export async function filterDeliverableWakeItems(
  rawItems: readonly QueuedWakeItem[],
): Promise<QueuedWakeItem[]> {
  const items: QueuedWakeItem[] = []
  for (const candidate of rawItems) {
    if (!candidate.beforeDeliver) {
      items.push(candidate)
      continue
    }
    try {
      if (await candidate.beforeDeliver()) items.push(candidate)
    } catch (cause) {
      candidate.onDeliveryError?.(
        cause instanceof Error ? cause : new Error(String(cause)),
      )
    }
  }
  return items
}

export function createSessionSlot(
  projectSlug: string,
  target: ProjectWakeTarget,
): SessionWakeSlot {
  return { projectSlug, target, inFlight: null, pending: [], draining: false }
}

export function hasActiveOrPendingCatchUp(
  coord: SessionWakeSlot | undefined,
): boolean {
  return Boolean(
    coord?.inFlight?.reason === 'catch_up_wake' ||
      coord?.inFlight?.reason === 'user_message' ||
      coord?.pending.some(
        (it) => it.reason === 'catch_up_wake' || it.reason === 'user_message',
      ),
  )
}

export function buildThreadStalledWakeItem(
  threadId: string,
  active: ActiveWakeState,
  nowMs: number,
): QueuedWakeItem {
  return {
    reason: 'thread_message',
    timestamp: nowMs,
    threadId,
    content: `Thread "${threadId}" became idle without closing wake "${active.wakeId}" after ${active.nudgeCount} unclosed-turn reminders and appears failed/stalled.`,
  }
}

export function buildThreadExitedWakeItem(
  threadId: string,
  active: ActiveWakeState,
  exitDetail: string,
  nowMs: number,
): QueuedWakeItem {
  return {
    reason: 'thread_message',
    timestamp: nowMs,
    threadId,
    content: `Thread "${threadId}" exited mid-turn without closing wake "${active.wakeId}" (${exitDetail}).`,
  }
}

export function buildCoordinatorStalledError(
  projectSlug: string,
  active: ActiveWakeState,
): Error {
  return new Error(
    `Coordinator for project "${projectSlug}" failed to close wake "${active.wakeId}" after ${active.nudgeCount} reminders.`,
  )
}

export function buildUnstartedWakeErrorMessage(
  projectSlug: string,
  target: ProjectWakeTarget,
  active: ActiveWakeState,
): string {
  return target.role === 'coordinator'
    ? `Coordinator for project "${projectSlug}" remained idle after wake "${active.wakeId}" was delivered without starting a turn.`
    : `Thread "${target.threadId}" remained idle after wake "${active.wakeId}" was delivered without starting a turn.`
}

export function buildThreadNeverStartedWakeItem(
  threadId: string,
  active: ActiveWakeState,
  nowMs: number,
): QueuedWakeItem {
  return {
    reason: 'thread_message',
    timestamp: nowMs,
    threadId,
    content: `Thread "${threadId}" remained idle after wake "${active.wakeId}" was delivered without starting a turn. Inspect the session or retry.`,
  }
}

export function buildUserMessageWakeItem(
  input: EnqueueUserMessageWakeInput,
  timestamp: number,
  absorbed?: { heldSince: number; heldUpdateCount: number },
): QueuedWakeItem {
  return {
    reason: 'user_message',
    timestamp,
    messageId: input.messageId,
    content: input.content,
    ...(input.quotedMessageId
      ? { quotedMessageId: input.quotedMessageId }
      : {}),
    ...(input.attachments?.length ? { attachments: input.attachments } : {}),
    ...(absorbed
      ? {
          absorbedHeldSinceMs: absorbed.heldSince,
          absorbedHeldUpdateCount: absorbed.heldUpdateCount,
        }
      : {}),
  }
}

export function buildRelayWakeItem(input: EnqueueRelayWakeInput): Omit<
  QueuedWakeItem,
  'timestamp' | 'messageId' | 'threadId'
> & {
  timestamp?: number
} {
  return {
    reason: 'relay',
    timestamp: input.timestamp,
    content: input.content,
    ...(input.quotedMessageId
      ? { quotedMessageId: input.quotedMessageId }
      : {}),
    ...(input.quotedMessage ? { quotedMessage: input.quotedMessage } : {}),
    ...(input.attachedOutputs?.length
      ? { attachedOutputs: input.attachedOutputs }
      : {}),
  }
}

export function computeHoldRetryDelayMs(
  retryCount: number,
  quietDraftPollMs: number,
  timeLimitMs: number,
): number {
  const backoff = quietDraftPollMs * 2 ** Math.min(retryCount, 10)
  return Math.max(1, Math.min(timeLimitMs, backoff))
}

export type ResolvedWakeSchedulerConfig = {
  presence: ProjectPresenceTracker
  deliverWake: ProjectWakeSchedulerOptions['deliverWake']
  onUnrecoverableTurnFailure?: ProjectWakeSchedulerOptions['onUnrecoverableTurnFailure']
  onRollbackUnstartedTurnState?: ProjectWakeSchedulerOptions['onRollbackUnstartedTurnState']
  inspectDeliveredTerminal?: ProjectWakeSchedulerOptions['inspectDeliveredTerminal']
  onTurnStatus?: ProjectWakeSchedulerOptions['onTurnStatus']
  onError?: ProjectWakeSchedulerOptions['onError']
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

export function resolveWakeSchedulerConfig(
  options: ProjectWakeSchedulerOptions,
): ResolvedWakeSchedulerConfig {
  return {
    presence: options.presenceTracker ?? new ProjectPresenceTracker(),
    deliverWake: options.deliverWake,
    onUnrecoverableTurnFailure: options.onUnrecoverableTurnFailure,
    onRollbackUnstartedTurnState: options.onRollbackUnstartedTurnState,
    inspectDeliveredTerminal: options.inspectDeliveredTerminal,
    onTurnStatus: options.onTurnStatus,
    onError: options.onError,
    timeLimitMs: Math.max(1, options.timeLimitMs ?? DEFAULT_TIME_LIMIT_WAKE_MS),
    quietWindowMs: Math.max(1, options.quietWindowMs ?? DEFAULT_QUIET_WAKE_MS),
    quietDraftPollMs: Math.max(
      1,
      options.quietDraftPollMs ?? DEFAULT_QUIET_DRAFT_POLL_MS,
    ),
    catchUpMs: Math.max(1, options.catchUpMs ?? DEFAULT_CATCH_UP_WAKE_MS),
    maxUnclosedTurnNudges: Math.max(
      0,
      options.maxUnclosedTurnNudges ?? DEFAULT_MAX_UNCLOSED_TURN_NUDGES,
    ),
    unstartedWakeGraceMs: Math.max(
      0,
      options.unstartedWakeGraceMs ?? DEFAULT_UNSTARTED_WAKE_GRACE_MS,
    ),
    now: options.now ?? Date.now,
    timers: options.timers ?? DEFAULT_WAKE_TIMER_DRIVER,
    idGenerator:
      options.idGenerator ??
      (() => randomUUID().replaceAll('-', '').slice(0, 12)),
  }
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

export function isFollowUpWakeReason(reason: ProjectWakeReason): boolean {
  return (
    reason === 'time_limit_wake' ||
    reason === 'quiet_wake' ||
    reason === 'catch_up_wake'
  )
}

export function sessionSlotKey(
  projectSlug: string,
  target: ProjectWakeTarget,
): string {
  return target.role === 'coordinator'
    ? `${projectSlug}::coordinator`
    : `${projectSlug}::thread:${target.threadId}`
}

export function pickPrimaryWakeReason(
  items: readonly QueuedWakeItem[],
): ProjectWakeReason {
  let best = items[0]!.reason
  let bestScore = WAKE_REASON_PRIORITY[best]
  for (let i = 1; i < items.length; i++) {
    const candidate = items[i]!.reason
    const score = WAKE_REASON_PRIORITY[candidate]
    if (score > bestScore) {
      best = candidate
      bestScore = score
    }
  }
  return best
}

/** Decides whether a fired follow-up timer should wake Coordinator or re-arm under current presence. */
export function shouldFireFollowUpTimer(
  reason: FollowUpWakeReason,
  presenceState: ProjectUserPresenceState,
): boolean {
  if (reason === 'catch_up_wake') return presenceState === 'away'
  return presenceState === 'present'
}

/** Computes which Follow-up Wake timers and delays to arm for a held project under current presence. */
export function computeFollowUpTimerPlan(input: {
  snapshot: ProjectPresenceSnapshot
  nowMs: number
  heldSince: number
  lastFollowUpWakeAt: number | null
  timeLimitMs: number
  quietWindowMs: number
  quietDraftPollMs: number
  catchUpMs: number
}): Array<{ reason: FollowUpWakeReason; delayMs: number }> {
  const { snapshot, nowMs } = input
  const baseAt = input.lastFollowUpWakeAt ?? input.heldSince
  if (snapshot.state === 'active_conversation') {
    const quietDelay = snapshot.hasMainDraft
      ? input.quietDraftPollMs
      : snapshot.lastHumanChannelMessageAt === null
        ? 1
        : Math.max(
            1,
            input.quietWindowMs - (nowMs - snapshot.lastHumanChannelMessageAt),
          )
    // Quiet Wake already fires as soon as active_conversation ends; arming
    // time_limit_wake concurrently would busy-spin once >= timeLimitMs elapses.
    return [{ reason: 'quiet_wake', delayMs: quietDelay }]
  }
  if (snapshot.state === 'present') {
    const timeLimitDelay = Math.max(1, baseAt + input.timeLimitMs - nowMs)
    return [{ reason: 'time_limit_wake', delayMs: timeLimitDelay }]
  }
  const catchUpDelay = Math.max(1, baseAt + input.catchUpMs - nowMs)
  return [{ reason: 'catch_up_wake', delayMs: catchUpDelay }]
}

function formatWakeItemBlock(item: QueuedWakeItem): string {
  const meta: string[] = [
    `type=${item.reason}`,
    `time=${new Date(item.timestamp).toISOString()}`,
  ]
  if (item.messageId) meta.push(`message_id=${item.messageId}`)
  if (item.threadId) meta.push(`thread_id=${item.threadId}`)
  if (item.threadTitle) {
    meta.push(`thread_title=${JSON.stringify(item.threadTitle)}`)
  }
  if (item.eventKind) meta.push(`event=${item.eventKind}`)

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
        (out) =>
          `  - [${out.kind}] ${out.label}: ${out.pathOrUrl}${out.description ? ` (${out.description})` : ''}`,
      ),
    )
  }
  if (item.details && Object.keys(item.details).length > 0) {
    lines.push(`details: ${JSON.stringify(item.details)}`)
  }
  return lines.join('\n')
}

function followUpPromptLine(reason: ProjectWakeReason): string | null {
  switch (reason) {
    case 'time_limit_wake':
      return 'Follow-up wake (Time Limit): updates have been held for at least 10 minutes. Review held updates and either post_message(target="channel") or call no_reply_needed.'
    case 'quiet_wake':
      return 'Follow-up wake (Quiet): the main conversation has been quiet for at least 60 seconds with no active draft. Review held updates and either post_message(target="channel") or call no_reply_needed.'
    case 'catch_up_wake':
      return 'Follow-up wake (Catch-up): deliver a concise catch-up summary of accumulated held updates via post_message(target="channel"), or call no_reply_needed if nothing warrants reporting.'
    default:
      return null
  }
}

function buildWakePacket(input: {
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
    const followUp = followUpPromptLine(input.reason)
    if (followUp) sections.push(followUp)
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

export function buildWakeTurnState(params: {
  slot: SessionWakeSlot
  items: QueuedWakeItem[]
  reason: ProjectWakeReason
  nowMs: number
  presence: ProjectPresenceSnapshot
  hold: ProjectHoldState | undefined
  wakeId: string
}): { active: ActiveWakeState; packet: ProjectWakePacket } {
  const absorbed = params.items.find((it) => it.absorbedHeldSinceMs != null)
  const active = buildActiveWakeState(
    params.wakeId,
    params.reason,
    params.nowMs,
    params.items,
  )
  const packet = buildWakePacket({
    wakeId: params.wakeId,
    projectSlug: params.slot.projectSlug,
    target: params.slot.target,
    reason: params.reason,
    nowMs: params.nowMs,
    presence: params.presence,
    items: params.items,
    heldSinceMs:
      absorbed?.absorbedHeldSinceMs ?? params.hold?.heldSince ?? null,
    heldUpdateCount:
      absorbed?.absorbedHeldUpdateCount ?? params.hold?.heldUpdateCount,
  })
  return { active, packet }
}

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
