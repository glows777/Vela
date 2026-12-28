/**
 * Lightweight `1500ms` unreported-dialog screen poll scoped strictly to the active
 * visible Herdr pane when live and not already `blocked`. Pauses immediately when
 * unfocused or hidden, catching trust dialogs, `pi` menus, `agy` quota prompts,
 * and Claude unanswered `AskUserQuestion` where `herdr-core` prematurely reported `done`.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  HerdrApprovalAction,
  HerdrApprovalSnapshot,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { vela } from '../vela.ts'

/** True when `action` submits a resolving approval/question answer (not toggle/scroll/cycle/cancel). */
export function isResolvingApprovalAction(
  action: HerdrApprovalAction,
): boolean {
  return (
    action.kind === 'select' ||
    action.kind === 'inline-text' ||
    action.kind === 'text' ||
    action.kind === 'submit' ||
    action.kind === 'keys'
  )
}

/**
 * Combines unreported-dialog polling with post-answer resolution tracking for
 * `useHerdrApprovalSlot`, firing `onApprovalResolved` once when an answered card closes.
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
  onResolutionAttempt: (resolved: boolean) => void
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
  const pendingJumpRef = useRef<string | null>(null)
  const prevShownRef = useRef({ address, shown: false })

  useEffect(() => {
    const prev = prevShownRef.current
    prevShownRef.current = { address, shown: isCardShown }
    if (prev.address !== address) {
      pendingJumpRef.current = null
      return
    }
    if (prev.shown && !isCardShown && pendingJumpRef.current === address) {
      pendingJumpRef.current = null
      onApprovalResolved?.()
    }
  }, [address, isCardShown, onApprovalResolved])

  const onResolutionAttempt = useCallback(
    (resolved: boolean) => {
      pendingJumpRef.current = resolved ? address : null
    },
    [address],
  )

  return {
    isCardShown,
    unreportedSnapshot: unreported.snapshot,
    refreshUnreported: unreported.refresh,
    onResolutionAttempt,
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
