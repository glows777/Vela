/**
 * Thin approval slot subscription, resolution-jump tracking, and empty-Composer
 * keyboard shortcuts for `HerdrApprovalCard`.
 *
 * Live screen polling, scroll-window merging, G1 `boxShows + ChatBusy` arbitration,
 * and `[150, 350, 700, 1500]ms` follow-up scheduling run exclusively on Host
 * (`HerdrLiveInteractionService`).
 */

import {
  type MutableRefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
} from 'react'
import type {
  HerdrApprovalAction,
  HerdrApprovalOption,
  HerdrApprovalSnapshot,
  HerdrArbitratedState,
  HerdrParsedApproval,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { APPROVAL_FOLLOW_UP_DELAYS_MS } from '../../shared/herdr-approval-scroll.ts'
import {
  APPROVAL_TYPING_GUARD_MS,
  getComposerLastTypedAt,
  hasOpenApprovalModal,
  inspectComposerKeyTarget,
  isApprovalShortcutGuarded,
  matchApprovalKeyAction,
} from '../components/approval-keyboard.ts'
import {
  useHerdrInteractionState,
  useHerdrSubagentDetail,
} from './herdr-interaction-store.ts'
import { useDelayedFlag } from './use-herdr-presence.ts'

export {
  APPROVAL_FOLLOW_UP_DELAYS_MS,
  useHerdrInteractionState,
  useHerdrSubagentDetail,
}

const BLOCKED_LOADING_DELAY_MS = 350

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

export type HerdrArbitratedBlockedState = HerdrArbitratedState | null

/**
 * Consumes Host-pushed `HerdrInteractionState` (`G1` arbitration, scroll-merged
 * approval/unreported snapshots, Host post-resolve follow-ups) and coordinates
 * resolution-jump tracking for `useHerdrApprovalSlot`.
 */
export function useHerdrApprovalSlotState(input: {
  terminal: HerdrTerminal
  enabled: boolean
  isLive: boolean
  isAgent: boolean
  isTerminalMode: boolean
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
  updatedAtMs: number
  refresh: () => void
  approvalAttempt: ApprovalResolutionTracker
} {
  const {
    terminal,
    enabled,
    isLive,
    isAgent,
    isTerminalMode,
    sendRefusedBlocked = false,
    queuePausedBlocked = false,
    onApprovalResolved,
  } = input
  const address = terminal.address
  const rawBlocked = terminal.status?.state === 'blocked'

  const { state: interaction, refresh } = useHerdrInteractionState(address, {
    enabled: enabled && isLive,
    probeUnreported: enabled && isLive && isAgent && !isTerminalMode,
  })

  const blockedSnapshot =
    rawBlocked && interaction?.approvalSnapshot?.address === address
      ? interaction.approvalSnapshot
      : null
  const unreportedSnapshot =
    !rawBlocked && interaction?.unreportedSnapshot?.address === address
      ? interaction.unreportedSnapshot
      : null
  const blockedError = rawBlocked ? (interaction?.approvalError ?? null) : null
  const blockedLoading = rawBlocked
    ? Boolean(interaction?.approvalLoading)
    : false
  const slowLoading = useDelayedFlag(
    Boolean(
      enabled &&
        isLive &&
        rawBlocked &&
        blockedLoading &&
        blockedSnapshot === null &&
        blockedError === null,
    ),
    BLOCKED_LOADING_DELAY_MS,
    address,
  )

  const arbitratedState: HerdrArbitratedBlockedState = !rawBlocked
    ? null
    : sendRefusedBlocked || queuePausedBlocked || blockedSnapshot !== null
      ? 'blocked'
      : (interaction?.arbitratedState ?? 'blocked')

  const isCardShown =
    enabled &&
    isLive &&
    (unreportedSnapshot !== null ||
      (arbitratedState === 'blocked' &&
        Boolean(
          sendRefusedBlocked ||
            blockedSnapshot !== null ||
            blockedError !== null ||
            slowLoading,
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
    blockedSnapshot,
    blockedLoading,
    blockedError,
    unreportedSnapshot,
    updatedAtMs: interaction?.updatedAtMs ?? 0,
    refresh,
    approvalAttempt,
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
