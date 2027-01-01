/**
 * Blocked/unreported screen-poll runners and sequential post-`resolveApproval`
 * follow-up burst (`[150, 350, 700, 1500]ms` resolving / `[150, 350]ms` in-place)
 * for `HerdrLiveInteractionService`. Strictly Electron-free.
 */

import type {
  HerdrApprovalSnapshot,
  HerdrParsedApproval,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { isSameApprovalPromptIdentity } from '../../shared/herdr-approval-scroll.ts'
import {
  blockedWatermarkOf,
  mergeScrollSnapshot,
  type TerminalInteractionSlot,
} from './live-interaction-state.ts'

type ApprovalPollBaseInput = {
  slot: TerminalInteractionSlot
  force: boolean
  isDisposed: () => boolean
  isPaused: () => boolean
  readApproval: (
    address: string,
    opts?: { probeUnreported?: boolean },
  ) => Promise<HerdrApprovalSnapshot | null>
  onEmit: () => void
  onScheduleNext: () => void
}

export async function runBlockedApprovalPoll(
  input: ApprovalPollBaseInput & { isInitialTransition: boolean },
): Promise<void> {
  const { slot, isInitialTransition, force } = input
  if (input.isDisposed() || slot.watchers.size === 0) return
  if (slot.inFlightBlocked && !force) {
    await slot.inFlightBlocked
    return
  }
  const expectedWm = slot.blockedWatermark
  const gen = ++slot.pollGen
  if (isInitialTransition || !slot.approvalChecked) {
    slot.approvalLoading = true
    input.onEmit()
  }

  const work = (async () => {
    try {
      const next = await input.readApproval(slot.address, {
        probeUnreported: false,
      })
      if (
        input.isDisposed() ||
        slot.pollGen !== gen ||
        slot.blockedWatermark !== expectedWm ||
        slot.watchers.size === 0
      ) {
        return
      }
      slot.approvalSnapshot = mergeScrollSnapshot(slot.approvalSnapshot, next)
      slot.approvalError = null
      slot.approvalChecked = true
    } catch (cause) {
      if (
        input.isDisposed() ||
        slot.pollGen !== gen ||
        slot.blockedWatermark !== expectedWm ||
        slot.watchers.size === 0
      ) {
        return
      }
      if (isInitialTransition || !slot.approvalChecked || force) {
        slot.approvalError =
          cause instanceof Error ? cause.message : String(cause)
      }
      slot.approvalChecked = true
    } finally {
      if (
        !input.isDisposed() &&
        slot.pollGen === gen &&
        slot.blockedWatermark === expectedWm
      ) {
        slot.approvalLoading = false
        input.onEmit()
        if (
          !input.isPaused() &&
          !slot.followUpActive &&
          slot.watchers.size > 0
        ) {
          input.onScheduleNext()
        }
      }
    }
  })().finally(() => {
    if (slot.inFlightBlocked === work) slot.inFlightBlocked = null
  })

  slot.inFlightBlocked = work
  await work
}

export async function runUnreportedApprovalPoll(
  input: ApprovalPollBaseInput,
): Promise<void> {
  const { slot, force } = input
  if (input.isDisposed() || slot.watchers.size === 0) return
  if (slot.inFlightUnreported && !force) {
    await slot.inFlightUnreported
    return
  }
  const expectedUnreportedWm = slot.unreportedWatermark
  const gen = ++slot.pollGen
  const work = (async () => {
    try {
      const next = await input.readApproval(slot.address, {
        probeUnreported: true,
      })
      if (
        input.isDisposed() ||
        slot.pollGen !== gen ||
        slot.blockedWatermark !== null ||
        slot.unreportedWatermark !== expectedUnreportedWm ||
        slot.watchers.size === 0
      ) {
        return
      }
      slot.unreportedSnapshot = next
        ? mergeScrollSnapshot(slot.unreportedSnapshot, next)
        : null
      input.onEmit()
    } catch {
      // Transient probe failure retries on next scheduled tick.
    } finally {
      if (
        !input.isDisposed() &&
        slot.pollGen === gen &&
        slot.blockedWatermark === null &&
        slot.unreportedWatermark === expectedUnreportedWm &&
        !input.isPaused() &&
        !slot.followUpActive &&
        slot.watchers.size > 0
      ) {
        input.onScheduleNext()
      }
    }
  })().finally(() => {
    if (slot.inFlightUnreported === work) slot.inFlightUnreported = null
  })

  slot.inFlightUnreported = work
  await work
}

export async function runApprovalFollowUpBurst(input: {
  slot: TerminalInteractionSlot
  gen: number
  delays: readonly number[]
  resolving: boolean
  wasUnreported: boolean
  answeredParsed: HerdrParsedApproval | null
  isActive: () => boolean
  findTerminal: (address: string) => HerdrTerminal | undefined
  readApproval: (
    address: string,
    opts?: { probeUnreported?: boolean },
  ) => Promise<HerdrApprovalSnapshot | null>
  onTerminalNotLive: () => void
  onEmit: () => void
  onComplete: () => void
}): Promise<void> {
  const { slot, gen, delays, resolving, wasUnreported, answeredParsed } = input
  let nullReads = 0
  try {
    for (const delayMs of delays) {
      const waited = await new Promise<boolean>((resolve) => {
        slot.followUpTimer = setTimeout(
          () => {
            slot.followUpTimer = null
            resolve(slot.followUpGen === gen && input.isActive())
          },
          Math.max(0, delayMs),
        )
        slot.followUpTimer.unref?.()
      })
      if (!waited || slot.watchers.size === 0) return

      const terminal = input.findTerminal(slot.address)
      if (terminal?.state !== 'live') {
        input.onTerminalNotLive()
        return
      }
      const rawBlocked = terminal.status?.state === 'blocked'
      const probeUnreported = !rawBlocked || wasUnreported

      let next: HerdrApprovalSnapshot | null
      try {
        next = await input.readApproval(slot.address, { probeUnreported })
      } catch {
        continue
      }
      if (
        !input.isActive() ||
        slot.followUpGen !== gen ||
        slot.watchers.size === 0
      ) {
        return
      }

      const latest = input.findTerminal(slot.address)
      const latestBlocked =
        latest?.state === 'live' && latest.status?.state === 'blocked'
      if (latestBlocked) {
        slot.blockedWatermark = blockedWatermarkOf(latest)
        slot.approvalChecked = true
        slot.approvalLoading = false
        slot.approvalError = null
        slot.approvalSnapshot = resolving
          ? next
          : mergeScrollSnapshot(slot.approvalSnapshot, next)
        slot.unreportedSnapshot = null
      } else {
        slot.blockedWatermark = null
        slot.approvalChecked = false
        slot.approvalLoading = false
        slot.approvalError = null
        slot.approvalSnapshot = null
        slot.unreportedSnapshot = resolving
          ? next
          : mergeScrollSnapshot(slot.unreportedSnapshot, next)
      }
      input.onEmit()

      if (!resolving) continue
      if (
        next !== null &&
        !isSameApprovalPromptIdentity(next.parsed, answeredParsed)
      ) {
        return
      }
      if (next === null) {
        nullReads += 1
        if (nullReads >= 2) return
      } else {
        nullReads = 0
      }
    }
  } finally {
    if (slot.followUpGen === gen) {
      slot.followUpActive = false
      input.onComplete()
    }
  }
}
