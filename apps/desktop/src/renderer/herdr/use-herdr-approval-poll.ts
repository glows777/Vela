/**
 * Truth-driven approval polling, `boxShows` + `ChatBusy` false-`blocked` arbitration,
 * `[150, 350, 700, 1500]ms` multi-question follow-up schedule constants, and
 * empty-Composer keyboard shortcuts for `HerdrApprovalCard`.
 */

import {
  type MutableRefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrApprovalAction,
  HerdrApprovalOption,
  HerdrApprovalSnapshot,
  HerdrParsedApproval,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import {
  chatBusyForMs,
  encodeApprovalPromptKey,
  isSameApprovalPromptIdentity,
  isTranscriptChatBusy,
  mergeScrolledApproval,
} from '../../shared/herdr-approval-scroll.ts'
import {
  APPROVAL_TYPING_GUARD_MS,
  getComposerLastTypedAt,
  hasOpenApprovalModal,
  inspectComposerKeyTarget,
  isApprovalShortcutGuarded,
  matchApprovalKeyAction,
} from '../components/approval-keyboard.ts'
import { errorMessage } from '../errors.ts'
import { vela } from '../vela.ts'

/** Multi-question (`Question 1/2 -> 2/2`) sequential post-answer poll intervals (`G10`). */
export const APPROVAL_FOLLOW_UP_DELAYS_MS = [150, 350, 700, 1_500] as const

/** Shorter in-place reread intervals after checkbox `toggle`, `cycle`, or `scroll`. */
const APPROVAL_IN_PLACE_FOLLOW_UP_DELAYS_MS = [150, 350] as const

const BLOCKED_LOADING_DELAY_MS = 350
const SCREEN_DIALOG_POLL_MS = 1_500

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

export type ApprovalResolutionTracker = {
  /** Call before dispatching `resolveApproval`; returns an attempt token for resolving actions. */
  begin: (action: HerdrApprovalAction) => number | null
  /** Call after `resolveApproval` completes (`ok === false` disarms the pending jump). */
  finish: (token: number | null, ok: boolean) => void
}

export type HerdrArbitratedBlockedState = 'blocked' | 'working' | 'done' | null

function isWindowActiveAndVisible(): boolean {
  return (
    typeof document !== 'undefined' &&
    document.visibilityState === 'visible' &&
    document.hasFocus()
  )
}

function useWindowActiveAndVisible(): boolean {
  const [focused, setFocused] = useState<boolean>(() =>
    isWindowActiveAndVisible(),
  )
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
  return focused
}

function mergeApprovalSnapshots(
  prev: HerdrApprovalSnapshot | null,
  next: HerdrApprovalSnapshot | null,
): HerdrApprovalSnapshot | null {
  if (!next) return null
  if (!prev || prev.address !== next.address) return next
  const merged = mergeScrolledApproval(prev.parsed, next.parsed)
  return merged && merged !== next.parsed
    ? {
        ...next,
        parsed: merged,
        promptKey: encodeApprovalPromptKey(merged),
      }
    : next
}

function useChatBusyClock(messages: readonly Message[] | undefined): boolean {
  const [, setClockTick] = useState(0)
  const nowMs = Date.now()
  const busy = isTranscriptChatBusy(messages, nowMs)
  const waitMs = busy ? chatBusyForMs(messages, nowMs) : 0

  useEffect(() => {
    if (waitMs <= 0) return
    const delay = Math.min(waitMs, 2_147_483_647)
    const timer = setTimeout(() => setClockTick((n) => n + 1), delay)
    return () => clearTimeout(timer)
  }, [waitMs])

  return busy
}

/**
 * Combines blocked-screen & unreported-dialog polling with `boxShows` + `ChatBusy`
 * status arbitration (`G1`) and post-answer resolution tracking for `useHerdrApprovalSlot`.
 */
export function useHerdrApprovalSlotState(input: {
  terminal: HerdrTerminal
  enabled: boolean
  isLive: boolean
  isAgent: boolean
  isTerminalMode: boolean
  messages?: readonly Message[]
  sendRefusedBlocked?: boolean
  queuePausedBlocked?: boolean
  onApprovalResolved?: () => void
}): {
  isCardShown: boolean
  arbitratedState: HerdrArbitratedBlockedState
  blockedSnapshot: HerdrApprovalSnapshot | null
  blockedLoading: boolean
  blockedError: string | null
  unreportedSnapshot: HerdrApprovalSnapshot | null
  refreshBlocked: () => void
  applyBlockedSnapshot: (next: HerdrApprovalSnapshot | null) => void
  refreshUnreported: () => void
  applyUnreportedSnapshot: (next: HerdrApprovalSnapshot | null) => void
  approvalAttempt: ApprovalResolutionTracker
} {
  const {
    terminal,
    enabled,
    isLive,
    isAgent,
    isTerminalMode,
    messages,
    sendRefusedBlocked = false,
    queuePausedBlocked = false,
    onApprovalResolved,
  } = input
  const address = terminal.address
  const rawBlocked = terminal.status?.state === 'blocked'
  const focused = useWindowActiveAndVisible()
  const chatBusy = useChatBusyClock(messages)

  const blocked = useHerdrBlockedApprovalPoll({
    terminal,
    active: enabled && isLive && rawBlocked,
    focused,
  })
  const unreported = useHerdrUnreportedApprovalPoll({
    terminal,
    active: enabled && isLive && isAgent && !isTerminalMode && !rawBlocked,
    focused,
  })

  const activeSnapshot = rawBlocked ? blocked.snapshot : unreported.snapshot
  // Any live screen prompt (including interactive-terminal fallbacks) keeps `blocked`.
  const hasRecognizedScreenAsk = activeSnapshot !== null
  const boxShows =
    rawBlocked &&
    blocked.checked &&
    blocked.snapshot === null &&
    blocked.error === null

  const arbitratedState: HerdrArbitratedBlockedState = !rawBlocked
    ? null
    : sendRefusedBlocked || queuePausedBlocked || hasRecognizedScreenAsk
      ? 'blocked'
      : chatBusy
        ? 'working'
        : boxShows
          ? 'done'
          : 'blocked'

  const isCardShown =
    enabled &&
    isLive &&
    (unreported.snapshot !== null ||
      (arbitratedState === 'blocked' &&
        Boolean(
          sendRefusedBlocked ||
            blocked.snapshot !== null ||
            blocked.error !== null ||
            blocked.slowLoading,
        )))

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
    arbitratedState,
    blockedSnapshot: blocked.snapshot,
    blockedLoading: blocked.loading,
    blockedError: blocked.error,
    unreportedSnapshot: unreported.snapshot,
    refreshBlocked: blocked.refresh,
    applyBlockedSnapshot: blocked.applySnapshot,
    refreshUnreported: unreported.refresh,
    applyUnreportedSnapshot: unreported.applySnapshot,
    approvalAttempt,
  }
}

function useHerdrBlockedApprovalPoll({
  terminal,
  active,
  focused,
  pollIntervalMs = SCREEN_DIALOG_POLL_MS,
}: {
  terminal: HerdrTerminal
  active: boolean
  focused: boolean
  pollIntervalMs?: number
}): {
  snapshot: HerdrApprovalSnapshot | null
  loading: boolean
  slowLoading: boolean
  checked: boolean
  error: string | null
  refresh: () => void
  applySnapshot: (next: HerdrApprovalSnapshot | null) => void
} {
  const address = terminal.address
  const fgPid = terminal.foreground?.pid ?? null
  const turn = terminal.turn
  const statusMs = terminal.status_ms ?? 0
  const statusKind = terminal.status?.kind ?? null
  const [refreshSeq, setRefreshSeq] = useState(0)
  const stateKey = `${address}:${active ? 1 : 0}`
  const [trackedStateKey, setTrackedStateKey] = useState(stateKey)
  const [snapshot, setSnapshot] = useState<HerdrApprovalSnapshot | null>(null)
  const [loading, setLoading] = useState(active)
  const [slowLoading, setSlowLoading] = useState(false)
  const [checked, setChecked] = useState(false)
  const [error, setError] = useState<string | null>(null)

  if (trackedStateKey !== stateKey) {
    setTrackedStateKey(stateKey)
    setSnapshot(null)
    setLoading(active)
    setSlowLoading(false)
    setChecked(false)
    setError(null)
  }

  const refresh = useCallback(() => {
    setRefreshSeq((n) => n + 1)
  }, [])

  const applySnapshot = useCallback((next: HerdrApprovalSnapshot | null) => {
    setChecked(true)
    setError(null)
    setSnapshot((prev) => mergeApprovalSnapshots(prev, next))
  }, [])

  const fetchKey = `${address}:${fgPid ?? ''}:${turn}:${statusMs}:${statusKind ?? ''}:${refreshSeq}`
  const fetchKeyRef = useRef(fetchKey)
  fetchKeyRef.current = fetchKey

  useEffect(() => {
    const activeKey = fetchKey
    if (!active) {
      setSnapshot(null)
      setLoading(false)
      setSlowLoading(false)
      setChecked(false)
      setError(null)
      return
    }

    let cancelled = false
    let pollTimer: ReturnType<typeof setTimeout> | null = null
    let slowTimer: ReturnType<typeof setTimeout> | null = null

    setLoading(true)
    setError(null)
    slowTimer = setTimeout(() => {
      if (!cancelled && fetchKeyRef.current === activeKey) setSlowLoading(true)
    }, BLOCKED_LOADING_DELAY_MS)

    const runFetch = async (initial: boolean) => {
      try {
        const next = await vela.herdr.getApproval(address)
        if (cancelled || fetchKeyRef.current !== activeKey) return
        setSnapshot((prev) => mergeApprovalSnapshots(prev, next))
        setError(null)
        setChecked(true)
      } catch (cause) {
        if (cancelled || fetchKeyRef.current !== activeKey) return
        if (initial) setError(errorMessage(cause))
        setChecked(true)
      } finally {
        if (!cancelled && initial && fetchKeyRef.current === activeKey) {
          if (slowTimer !== null) {
            clearTimeout(slowTimer)
            slowTimer = null
          }
          setLoading(false)
          setSlowLoading(false)
        }
      }
      if (!cancelled && focused && fetchKeyRef.current === activeKey) {
        pollTimer = setTimeout(() => void runFetch(false), pollIntervalMs)
      }
    }

    void runFetch(true)

    return () => {
      cancelled = true
      if (slowTimer !== null) clearTimeout(slowTimer)
      if (pollTimer !== null) clearTimeout(pollTimer)
    }
  }, [active, address, fetchKey, focused, pollIntervalMs])

  return {
    snapshot: active && snapshot?.address === address ? snapshot : null,
    loading: active ? loading : false,
    slowLoading: active ? slowLoading : false,
    checked: active ? checked : false,
    error: active ? error : null,
    refresh,
    applySnapshot,
  }
}

function useHerdrUnreportedApprovalPoll({
  terminal,
  active,
  focused,
  pollIntervalMs = SCREEN_DIALOG_POLL_MS,
}: {
  terminal: HerdrTerminal
  active: boolean
  focused: boolean
  pollIntervalMs?: number
}): {
  snapshot: HerdrApprovalSnapshot | null
  refresh: () => void
  applySnapshot: (next: HerdrApprovalSnapshot | null) => void
} {
  const address = terminal.address
  const blocked = terminal.status?.state === 'blocked'
  const statusKey = `${terminal.status?.state ?? ''}:${terminal.turn}:${terminal.status_ms ?? 0}`

  const [trackedAddress, setTrackedAddress] = useState(address)
  const [snapshot, setSnapshot] = useState<HerdrApprovalSnapshot | null>(null)
  const [refreshSeq, setRefreshSeq] = useState(0)

  if (trackedAddress !== address) {
    setTrackedAddress(address)
    setSnapshot(null)
  }

  const shouldPoll = active && !blocked && focused
  const genRef = useRef(0)
  const triggerRef = useRef('')
  const pollTrigger = `${address}:${statusKey}:${refreshSeq}`

  const refresh = useCallback(() => {
    setRefreshSeq((n) => n + 1)
  }, [])

  const applySnapshot = useCallback((next: HerdrApprovalSnapshot | null) => {
    setSnapshot((prev) => mergeApprovalSnapshots(prev, next))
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
          return mergeApprovalSnapshots(prev, next)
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
    applySnapshot,
  }
}

/**
 * Empty-Composer keyboard shortcuts (`1-9`, `↑/↓`, `Enter` only after arrows,
 * `Space` toggle, `Esc` cancel) protected by a `1500ms` typing/mount guard.
 */
export function useHerdrApprovalKeyboardShortcuts(input: {
  active: boolean
  parsed: HerdrParsedApproval | null
  address: string
  highlightedIndex: number
  editingOptionKey: string | null
  submitting: boolean
  kbMoved: boolean
  shownAtRef: MutableRefObject<number>
  onMove: (nextIdx: number) => void
  onChooseOption: (index: number, option: HerdrApprovalOption) => void
  onCancelPrompt: () => void
}): void {
  const {
    active,
    parsed,
    address,
    highlightedIndex,
    editingOptionKey,
    submitting,
    kbMoved,
    shownAtRef,
    onMove,
    onChooseOption,
    onCancelPrompt,
  } = input

  useEffect(() => {
    if (
      !active ||
      !parsed ||
      (parsed.mode !== 'numbered' && parsed.mode !== 'confirm') ||
      !parsed.options?.length
    ) {
      return
    }
    const draftKey = `herdr:${address}`
    const options = parsed.options
    const onKeyDown = (event: KeyboardEvent) => {
      const targetInfo = inspectComposerKeyTarget(event.target, draftKey)
      if (!targetInfo.inEmptyComposer) return
      const guarded = isApprovalShortcutGuarded({
        now: Date.now(),
        lastTypedAt: getComposerLastTypedAt(draftKey),
        shownAt: shownAtRef.current,
        guardMs: APPROVAL_TYPING_GUARD_MS,
      })
      const activeOpt =
        highlightedIndex >= 0 && highlightedIndex < options.length
          ? options[highlightedIndex]
          : undefined
      const action = matchApprovalKeyAction(event, {
        inEmptyComposer: targetInfo.inEmptyComposer,
        slashMenuOpen: targetInfo.slashMenuOpen,
        hasReplyQuote: targetInfo.hasReplyQuote,
        hasOpenModal: hasOpenApprovalModal(),
        inlineEditing: editingOptionKey !== null,
        guarded,
        busy: submitting,
        kbMoved,
        activeOptionIsCheckbox: activeOpt?.checked !== undefined,
        canCancel: Boolean(parsed.cancel),
      })
      if (!action) return

      if (action.type === 'move') {
        event.preventDefault()
        event.stopPropagation()
        const base =
          highlightedIndex >= 0
            ? highlightedIndex
            : action.step > 0
              ? -1
              : options.length
        const nextIdx = Math.max(
          0,
          Math.min(options.length - 1, base + action.step),
        )
        onMove(nextIdx)
        return
      }
      if (action.type === 'confirm' || action.type === 'toggle') {
        if (highlightedIndex < 0 || highlightedIndex >= options.length) return
        event.preventDefault()
        event.stopPropagation()
        onChooseOption(highlightedIndex, options[highlightedIndex]!)
        return
      }
      if (action.type === 'cancel') {
        event.preventDefault()
        event.stopPropagation()
        onCancelPrompt()
        return
      }
      if (action.type === 'digit') {
        const num = String(action.digit)
        const idx = options.findIndex(
          (o, i) => (o.number ?? String(i + 1)) === num,
        )
        if (idx < 0) return
        event.preventDefault()
        event.stopPropagation()
        onChooseOption(idx, options[idx]!)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [
    active,
    parsed,
    address,
    highlightedIndex,
    editingOptionKey,
    submitting,
    kbMoved,
    shownAtRef,
    onMove,
    onChooseOption,
    onCancelPrompt,
  ])
}

/**
 * Sequential post-answer follow-up screen poll (`[150, 350, 700, 1500]ms` for resolving
 * answers; `[150, 350]ms` for in-place toggles/cycles/scrolls), stopping early when
 * `Question 1/2 -> 2/2` arrives or after `2` consecutive `null` reads (`G10`).
 */
export function useHerdrApprovalFollowUpPoll(input: {
  address: string
  blockedRef: MutableRefObject<boolean>
  onApplyBlockedSnapshot?: (next: HerdrApprovalSnapshot | null) => void
  onApplyUnreportedSnapshot?: (next: HerdrApprovalSnapshot | null) => void
}): {
  cancelFollowUpPoll: () => void
  scheduleFollowUpRefresh: (
    answeredParsed: HerdrParsedApproval | null,
    resolving: boolean,
    wasUnreported: boolean,
  ) => void
} {
  const {
    address,
    blockedRef,
    onApplyBlockedSnapshot,
    onApplyUnreportedSnapshot,
  } = input
  const followUpGenRef = useRef(0)
  const followUpTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const cancelFollowUpPoll = useCallback(() => {
    followUpGenRef.current += 1
    if (followUpTimerRef.current !== null) {
      clearTimeout(followUpTimerRef.current)
      followUpTimerRef.current = null
    }
  }, [])

  const lastTimerAddressRef = useRef(address)
  useEffect(() => {
    if (lastTimerAddressRef.current !== address) {
      lastTimerAddressRef.current = address
      cancelFollowUpPoll()
    }
    return cancelFollowUpPoll
  }, [cancelFollowUpPoll, address])

  const scheduleFollowUpRefresh = useCallback(
    (
      answeredParsed: HerdrParsedApproval | null,
      resolving: boolean,
      wasUnreported: boolean,
    ) => {
      cancelFollowUpPoll()
      const gen = followUpGenRef.current
      const delays = resolving
        ? APPROVAL_FOLLOW_UP_DELAYS_MS
        : APPROVAL_IN_PLACE_FOLLOW_UP_DELAYS_MS

      void (async () => {
        let nullReads = 0
        for (const delayMs of delays) {
          await new Promise<void>((resolve) => {
            followUpTimerRef.current = setTimeout(() => {
              followUpTimerRef.current = null
              resolve()
            }, delayMs)
          })
          if (followUpGenRef.current !== gen) return

          const probeUnreported = !blockedRef.current || wasUnreported
          let next: HerdrApprovalSnapshot | null
          try {
            next = await vela.herdr.getApproval(
              address,
              probeUnreported ? { probeUnreported: true } : undefined,
            )
          } catch {
            continue
          }
          if (followUpGenRef.current !== gen) return

          if (blockedRef.current) onApplyBlockedSnapshot?.(next)
          else onApplyUnreportedSnapshot?.(next)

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
      })()
    },
    [
      address,
      blockedRef,
      cancelFollowUpPoll,
      onApplyBlockedSnapshot,
      onApplyUnreportedSnapshot,
    ],
  )

  return { cancelFollowUpPoll, scheduleFollowUpRefresh }
}
