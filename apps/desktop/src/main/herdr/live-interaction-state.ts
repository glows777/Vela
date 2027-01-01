/**
 * Pure slot factory, G1 false-`blocked` arbitration, scroll-window merge,
 * watermark keys, semantic state diffing, one-shot evaluation, and timer cleanup
 * helpers for `HerdrLiveInteractionService`. Strictly Electron-free.
 */

import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrApprovalSnapshot,
  HerdrArbitratedState,
  HerdrInteractionState,
  HerdrSnapshot,
  HerdrSubagentDetailState,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import {
  encodeApprovalPromptKey,
  enrichApprovalSnapshot,
  isTranscriptChatBusy,
  mergeScrolledApproval,
} from '../../shared/herdr-approval-scroll.ts'
import { isEqualJson } from '../../shared/structural-reconcile.ts'
import { engineOfTerminal } from './approval-live-screen.ts'
import { normalizeEngine } from './parsers/normalize.ts'

type WatcherConfig = {
  probeUnreported: boolean
}

export type TerminalInteractionSlot = {
  address: string
  watchers: Map<number, WatcherConfig>
  blockedWatermark: string | null
  unreportedWatermark: string | null
  approvalChecked: boolean
  approvalLoading: boolean
  approvalSnapshot: HerdrApprovalSnapshot | null
  approvalError: string | null
  unreportedSnapshot: HerdrApprovalSnapshot | null
  messages: readonly Message[] | undefined
  transcriptHydrating: boolean
  chatBusyTimer: ReturnType<typeof setTimeout> | null
  pollTimer: ReturnType<typeof setTimeout> | null
  pollGen: number
  inFlightBlocked: Promise<void> | null
  inFlightUnreported: Promise<void> | null
  followUpGen: number
  followUpTimer: ReturnType<typeof setTimeout> | null
  followUpActive: boolean
  lastPublished: HerdrInteractionState<Message> | null
}

export function createTerminalInteractionSlot(
  address: string,
): TerminalInteractionSlot {
  return {
    address,
    watchers: new Map(),
    blockedWatermark: null,
    unreportedWatermark: null,
    approvalChecked: false,
    approvalLoading: false,
    approvalSnapshot: null,
    approvalError: null,
    unreportedSnapshot: null,
    messages: undefined,
    transcriptHydrating: false,
    chatBusyTimer: null,
    pollTimer: null,
    pollGen: 0,
    inFlightBlocked: null,
    inFlightUnreported: null,
    followUpGen: 0,
    followUpTimer: null,
    followUpActive: false,
    lastPublished: null,
  }
}

export function blockedWatermarkOf(terminal: HerdrTerminal): string {
  return `${terminal.foreground?.pid ?? ''}:${terminal.turn}:${terminal.status_ms ?? 0}:${terminal.status?.kind ?? ''}`
}

export function unreportedWatermarkOf(terminal: HerdrTerminal): string {
  return `${terminal.status?.state ?? ''}:${terminal.turn}:${terminal.status_ms ?? 0}`
}

export function mergeScrollSnapshot(
  prev: HerdrApprovalSnapshot | null,
  next: HerdrApprovalSnapshot | null,
): HerdrApprovalSnapshot | null {
  if (!next) return null
  if (
    !prev ||
    prev.address !== next.address ||
    prev.turn !== next.turn ||
    prev.foregroundPid !== next.foregroundPid
  ) {
    return next
  }
  const merged = mergeScrolledApproval(prev.parsed, next.parsed)
  if (!merged || merged === next.parsed) return next
  return enrichApprovalSnapshot(
    { ...next, parsed: merged, promptKey: encodeApprovalPromptKey(merged) },
    { scrollable: true },
  )
}

export function computeArbitratedBlockedState(input: {
  snapshot: HerdrSnapshot
  address: string
  rawBlocked: boolean
  approvalChecked: boolean
  approvalSnapshot: HerdrApprovalSnapshot | null
  approvalError: string | null
  messages: readonly Message[] | undefined
  nowMs: number
}): HerdrArbitratedState | null {
  if (!input.rawBlocked) return null
  const queue = input.snapshot.queues?.[input.address]
  const queuePausedBlocked =
    queue?.paused === true && queue.pausedReason === 'blocked'
  if (queuePausedBlocked || input.approvalSnapshot !== null) return 'blocked'
  if (isTranscriptChatBusy(input.messages, input.nowMs)) return 'working'
  const boxShows =
    input.approvalChecked &&
    input.approvalSnapshot === null &&
    input.approvalError === null
  return boxShows ? 'done' : 'blocked'
}

export function buildEmptyInteractionState(
  address: string,
  nowMs: number,
  subagentDetails?: Record<string, HerdrSubagentDetailState<Message>>,
): HerdrInteractionState<Message> {
  return {
    terminal: address,
    arbitratedState: null,
    approvalChecked: false,
    approvalSnapshot: null,
    approvalLoading: false,
    approvalError: null,
    unreportedSnapshot: null,
    ...(subagentDetails ? { subagentDetails } : {}),
    updatedAtMs: nowMs,
  }
}

export function interactionStateSemanticallyEqual(
  a: HerdrInteractionState<Message> | null,
  b: HerdrInteractionState<Message>,
): boolean {
  if (!a) return false
  return (
    a.terminal === b.terminal &&
    a.arbitratedState === b.arbitratedState &&
    a.approvalChecked === b.approvalChecked &&
    a.approvalLoading === b.approvalLoading &&
    a.approvalError === b.approvalError &&
    isEqualJson(a.approvalSnapshot, b.approvalSnapshot) &&
    isEqualJson(a.unreportedSnapshot, b.unreportedSnapshot) &&
    isEqualJson(a.subagentDetails ?? null, b.subagentDetails ?? null)
  )
}

export function clearSlotChatBusyTimer(slot: TerminalInteractionSlot): void {
  if (slot.chatBusyTimer !== null) {
    clearTimeout(slot.chatBusyTimer)
    slot.chatBusyTimer = null
  }
}

export function clearSlotPollTimer(slot: TerminalInteractionSlot): void {
  if (slot.pollTimer !== null) {
    clearTimeout(slot.pollTimer)
    slot.pollTimer = null
  }
}

export function cancelSlotFollowUp(slot: TerminalInteractionSlot): void {
  slot.followUpGen += 1
  slot.followUpActive = false
  if (slot.followUpTimer !== null) {
    clearTimeout(slot.followUpTimer)
    slot.followUpTimer = null
  }
}

export function resetSlotApprovalTimers(slot: TerminalInteractionSlot): void {
  slot.pollGen += 1
  clearSlotPollTimer(slot)
  cancelSlotFollowUp(slot)
}

export async function readOneShotInteractionState(input: {
  address: string
  getSnapshot: () => HerdrSnapshot
  readApproval: (
    address: string,
    opts?: { probeUnreported?: boolean },
  ) => Promise<HerdrApprovalSnapshot | null>
  readMessages?: (address: string) => Promise<readonly Message[] | undefined>
  subagentDetails?: Record<string, HerdrSubagentDetailState<Message>>
  nowMs: number
}): Promise<HerdrInteractionState<Message>> {
  const snapshot = input.getSnapshot()
  const terminal = snapshot.terminals.find((t) => t.address === input.address)
  const isLive = terminal?.state === 'live'
  const rawBlocked = isLive && terminal.status?.state === 'blocked'
  if (!isLive) {
    return buildEmptyInteractionState(
      input.address,
      input.nowMs,
      input.subagentDetails,
    )
  }

  let approvalSnapshot: HerdrApprovalSnapshot | null = null
  let approvalError: string | null = null
  let approvalChecked = false
  let unreportedSnapshot: HerdrApprovalSnapshot | null = null

  if (rawBlocked) {
    try {
      approvalSnapshot = await input.readApproval(input.address, {
        probeUnreported: false,
      })
    } catch (cause) {
      approvalError = cause instanceof Error ? cause.message : String(cause)
    }
    approvalChecked = true
  } else if (normalizeEngine(engineOfTerminal(terminal)) !== 'shell') {
    try {
      unreportedSnapshot = await input.readApproval(input.address, {
        probeUnreported: true,
      })
    } catch {
      // Ignore one-shot unreported probe error.
    }
  }

  let messages: readonly Message[] | undefined
  if (rawBlocked && input.readMessages) {
    try {
      messages = await input.readMessages(input.address)
    } catch {
      // Ignore transcript read errors during one-shot arbitration.
    }
  }

  const arbitratedState = computeArbitratedBlockedState({
    snapshot: input.getSnapshot(),
    address: input.address,
    rawBlocked,
    approvalChecked,
    approvalSnapshot,
    approvalError,
    messages,
    nowMs: input.nowMs,
  })
  return {
    terminal: input.address,
    arbitratedState,
    approvalChecked,
    approvalSnapshot,
    approvalLoading: false,
    approvalError,
    unreportedSnapshot,
    ...(input.subagentDetails
      ? { subagentDetails: input.subagentDetails }
      : {}),
    updatedAtMs: input.nowMs,
  }
}
