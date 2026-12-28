/**
 * Lightweight `1500ms` unreported-dialog screen poll scoped strictly to the active
 * visible Herdr pane when live and not already `blocked`. Pauses immediately when
 * unfocused or hidden, catching trust dialogs, `pi` menus, `agy` quota prompts,
 * and Claude unanswered `AskUserQuestion` where `herdr-core` prematurely reported `done`.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  HerdrApprovalAction,
  HerdrApprovalSnapshot,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { vela } from '../vela.ts'

/** True when `action` submits a resolving approval/question answer (not toggle/scroll/cycle/cancel). */
function isResolvingApprovalAction(action: HerdrApprovalAction): boolean {
  return (
    action.kind === 'select' ||
    action.kind === 'inline-text' ||
    action.kind === 'text' ||
    action.kind === 'submit' ||
    action.kind === 'keys'
  )
}

export type ApprovalResolutionTracker = {
  /** Call before dispatching `resolveApproval`; returns an attempt token for resolving actions. */
  begin: (action: HerdrApprovalAction) => number | null
  /** Call after `resolveApproval` completes (`ok === false` disarms the pending jump). */
  finish: (token: number | null, ok: boolean) => void
}

/**
 * Combines unreported-dialog polling with post-answer resolution tracking for
 * `useHerdrApprovalSlot`, firing `onApprovalResolved` once when an answered card closes
 * (including when the terminal unblocks before the `resolveApproval` IPC promise resolves).
 */
export function useHerdrApprovalSlotState(input: {
  terminal: HerdrTerminal
  enabled: boolean
  isLive: boolean
  isAgent: boolean
  isTerminalMode: boolean
  onApprovalResolved?: () => void
}): {
  isCardShown: boolean
  unreportedSnapshot: HerdrApprovalSnapshot | null
  refreshUnreported: () => void
  approvalAttempt: ApprovalResolutionTracker
} {
  const {
    terminal,
    enabled,
    isLive,
    isAgent,
    isTerminalMode,
    onApprovalResolved,
  } = input
  const address = terminal.address
  const unreported = useHerdrUnreportedApprovalPoll({
    terminal,
    active: enabled && isLive && isAgent && !isTerminalMode,
  })
  const isCardShown =
    enabled &&
    isLive &&
    (terminal.status?.state === 'blocked' || unreported.snapshot !== null)

  const liveRef = useRef({
    address,
    shown: isCardShown,
    isLive,
    isTerminalMode,
    onApprovalResolved,
  })
  liveRef.current = {
    address,
    shown: isCardShown,
    isLive,
    isTerminalMode,
    onApprovalResolved,
  }
  const cardEpochRef = useRef(isCardShown ? 1 : 0)
  const prevCardRef = useRef({ address, shown: isCardShown })
  const nextTokenRef = useRef(0)
  const pendingRef = useRef<{
    address: string
    epoch: number
    token: number
    confirmed: boolean
    closedDuringFlight: boolean
  } | null>(null)

  useEffect(() => {
    const prev = prevCardRef.current
    prevCardRef.current = { address, shown: isCardShown }
    if (prev.address !== address || (!prev.shown && isCardShown)) {
      cardEpochRef.current += 1
      pendingRef.current = null
      return
    }
    if (prev.shown && !isCardShown) {
      const pending = pendingRef.current
      if (
        !pending ||
        pending.address !== address ||
        pending.epoch !== cardEpochRef.current ||
        !isLive ||
        isTerminalMode
      ) {
        pendingRef.current = null
        return
      }
      if (pending.confirmed) {
        pendingRef.current = null
        onApprovalResolved?.()
      } else {
        pending.closedDuringFlight = true
      }
    }
  }, [address, isCardShown, isLive, isTerminalMode, onApprovalResolved])

  const begin = useCallback((action: HerdrApprovalAction): number | null => {
    if (action.kind === 'cancel') {
      pendingRef.current = null
      return null
    }
    if (!isResolvingApprovalAction(action)) return null
    const token = ++nextTokenRef.current
    pendingRef.current = {
      address: liveRef.current.address,
      epoch: cardEpochRef.current,
      token,
      confirmed: false,
      closedDuringFlight: false,
    }
    return token
  }, [])

  const finish = useCallback((token: number | null, ok: boolean) => {
    if (token === null) return
    const pending = pendingRef.current
    if (!pending || pending.token !== token) return
    if (!ok) {
      pendingRef.current = null
      return
    }
    const live = liveRef.current
    if (
      live.address !== pending.address ||
      cardEpochRef.current !== pending.epoch ||
      !live.isLive ||
      live.isTerminalMode
    ) {
      pendingRef.current = null
      return
    }
    if (pending.closedDuringFlight || !live.shown) {
      pendingRef.current = null
      live.onApprovalResolved?.()
      return
    }
    pending.confirmed = true
  }, [])

  const approvalAttempt = useMemo<ApprovalResolutionTracker>(
    () => ({ begin, finish }),
    [begin, finish],
  )

  return {
    isCardShown,
    unreportedSnapshot: unreported.snapshot,
    refreshUnreported: unreported.refresh,
    approvalAttempt,
  }
}

const UNREPORTED_DIALOG_POLL_MS = 1_500

function isWindowActiveAndVisible(): boolean {
  return (
    typeof document !== 'undefined' &&
    document.visibilityState === 'visible' &&
    document.hasFocus()
  )
}

function useHerdrUnreportedApprovalPoll({
  terminal,
  active,
  pollIntervalMs = UNREPORTED_DIALOG_POLL_MS,
}: {
  terminal: HerdrTerminal
  /** True only when this Herdr pane is live, in Chat mode, and is an AI agent. */
  active: boolean
  pollIntervalMs?: number
}): {
  snapshot: HerdrApprovalSnapshot | null
  refresh: () => void
} {
  const address = terminal.address
  const blocked = terminal.status?.state === 'blocked'
  const statusKey = `${terminal.status?.state ?? ''}:${terminal.turn}:${terminal.status_ms ?? 0}`

  const [trackedAddress, setTrackedAddress] = useState(address)
  const [snapshot, setSnapshot] = useState<HerdrApprovalSnapshot | null>(null)
  const [focused, setFocused] = useState<boolean>(() =>
    isWindowActiveAndVisible(),
  )
  const [refreshSeq, setRefreshSeq] = useState(0)

  if (trackedAddress !== address) {
    setTrackedAddress(address)
    setSnapshot(null)
  }

  useEffect(() => {
    const syncFocus = () => setFocused(isWindowActiveAndVisible())
    const onBlur = () => setFocused(false)
    syncFocus()
    window.addEventListener('focus', syncFocus)
    window.addEventListener('blur', onBlur)
    document.addEventListener('visibilitychange', syncFocus)
    return () => {
      window.removeEventListener('focus', syncFocus)
      window.removeEventListener('blur', onBlur)
      document.removeEventListener('visibilitychange', syncFocus)
    }
  }, [])

  const shouldPoll = active && !blocked && focused
  const genRef = useRef(0)
  const triggerRef = useRef('')
  const pollTrigger = `${address}:${statusKey}:${refreshSeq}`

  const refresh = useCallback(() => {
    setRefreshSeq((n) => n + 1)
  }, [])

  useEffect(() => {
    triggerRef.current = pollTrigger
    if (!active || blocked) {
      setSnapshot(null)
      return
    }
    if (!shouldPoll) return

    let cancelled = false
    const gen = ++genRef.current
    const activeTrigger = triggerRef.current
    let timer: ReturnType<typeof setTimeout> | null = null

    const runProbe = async () => {
      if (
        cancelled ||
        genRef.current !== gen ||
        triggerRef.current !== activeTrigger
      ) {
        return
      }
      try {
        const next = await vela.herdr.getApproval(address, {
          probeUnreported: true,
        })
        if (cancelled || genRef.current !== gen) return
        setSnapshot((prev) => {
          if (!next) return prev === null ? prev : null
          if (
            prev &&
            prev.address === next.address &&
            prev.promptKey === next.promptKey &&
            prev.turn === next.turn &&
            prev.parsed.cursor === next.parsed.cursor &&
            prev.parsed.screen === next.parsed.screen
          ) {
            return prev
          }
          return next
        })
      } catch {
        // Ignore transient probe errors; next scheduled tick will retry.
      }
      if (!cancelled && genRef.current === gen) {
        timer = setTimeout(() => void runProbe(), pollIntervalMs)
      }
    }

    void runProbe()

    return () => {
      cancelled = true
      if (timer !== null) clearTimeout(timer)
    }
  }, [active, blocked, shouldPoll, address, pollTrigger, pollIntervalMs])

  return {
    snapshot: snapshot?.address === address && !blocked ? snapshot : null,
    refresh,
  }
}
