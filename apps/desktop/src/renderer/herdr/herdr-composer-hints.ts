/**
 * Pure composer hint derivation for Herdr & Project chats:
 * - Item 3: Inline ghost suggestion (`<suggestion>   Tab`) reusing `#1286` ReplyChips
 * - Item 5: Empty-composer `Enter` to continue an errored or interrupted turn
 */

import { useCallback, useEffect, useState } from 'react'
import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrTerminal,
  HerdrTerminalQueueState,
  HerdrTranscriptState,
  HerdrTransportRetryState,
} from '../../shared/herdr.ts'
import { classifyTransportError } from '../../shared/herdr-ops.ts'

const MAX_SHORT_ERROR_MSG_CHARS = 420
const SYSTEM_COMPACTION_RE = /^\[compacted\b/i
const SYSTEM_ERROR_OR_INTERRUPTED_RE =
  /\b(?:error|failed|interrupted|aborted|timed?\s*out|disconnected|stopped\s+unexpectedly|stream\s+(?:closed|error|interrupted|disconnected)|rate\s+limit(?:ed)?|usage\s+limit|quota\s+exceeded)\b/i
const ASSISTANT_INTERRUPTED_OR_ERROR_RE =
  /^(?:\[?\s*(?:request|turn|generation|response)\s+interrupted\b|\[?\s*interrupted\s+by\s+user\b|api\s+error\b|error:\s)/i

export type HerdrComposerHintsInput = {
  terminal: Pick<HerdrTerminal, 'state' | 'turn' | 'status'>
  isLive: boolean
  isGuiChat: boolean
  isWorking: boolean
  isBlocked: boolean
  isSleeping: boolean
  editingResend: boolean
  composerEmpty: boolean
  boundTranscript: Pick<
    HerdrTranscriptState<Message>,
    'error' | 'messages'
  > | null
  queue?: Pick<HerdrTerminalQueueState, 'pausedReason'>
  transportRetry?: Pick<HerdrTransportRetryState, 'exhausted'>
  hasUsageLimit: boolean
  interruptedLocally: boolean
  replyChips: readonly string[]
}

export type HerdrComposerHints = {
  canEnterContinue: boolean
  ghostSuggestion: string | undefined
}

function isTrailingErroredOrInterruptedMessage(
  messages: readonly Message[] | undefined,
): boolean {
  const trailing = messages?.at(-1)
  if (!trailing) return false
  const text = trailing.text.trim()
  if (!text) return false

  if (trailing.role === 'system') {
    if (SYSTEM_COMPACTION_RE.test(text)) return false
    return SYSTEM_ERROR_OR_INTERRUPTED_RE.test(text)
  }

  if (
    trailing.role === 'assistant' &&
    text.length <= MAX_SHORT_ERROR_MSG_CHARS &&
    !text.includes('```') &&
    !(trailing.tools && trailing.tools.length > 0)
  ) {
    if (ASSISTANT_INTERRUPTED_OR_ERROR_RE.test(text)) return true
    return classifyTransportError(text).retryable
  }

  return false
}

/**
 * Reports whether the latest turn in a live, idle Herdr/Project chat ended in an
 * error or interrupted state eligible for bare-Enter `Continue`.
 */
export function isErroredOrInterruptedHerdrTurn(
  input: Omit<HerdrComposerHintsInput, 'composerEmpty' | 'replyChips'>,
): boolean {
  if (
    !input.isLive ||
    !input.isGuiChat ||
    input.terminal.state !== 'live' ||
    input.isWorking ||
    input.isBlocked ||
    input.isSleeping ||
    input.editingResend
  ) {
    return false
  }

  const statusState = input.terminal.status?.state
  if (statusState === 'working' || statusState === 'blocked') return false
  if (statusState === 'error' || statusState === 'interrupted') return true
  if (input.interruptedLocally) return true
  if (input.hasUsageLimit) return true
  if (input.transportRetry?.exhausted) return true
  if (
    input.queue?.pausedReason === 'interrupted' ||
    input.queue?.pausedReason === 'error'
  ) {
    return true
  }
  if (input.boundTranscript?.error?.trim()) return true

  return isTrailingErroredOrInterruptedMessage(input.boundTranscript?.messages)
}

const HERDR_INTERRUPTED_EVENT = 'vela:herdr-interrupted'

export type HerdrInterruptedState = {
  address: string
  turn: number
  settled: boolean
}

/** Notifies the active Herdr chat view that a keyboard stop (`Cmd+.`) interrupted `address`. */
export function dispatchHerdrInterrupted(address: string): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(
    new CustomEvent<{ address: string }>(HERDR_INTERRUPTED_EVENT, {
      detail: { address },
    }),
  )
}

/**
 * Reconciles local Stop tracking across `herdr-core` status transitions.
 * Real `herdr-core` increments `terminal.turn` on `working -> idle`/`done`, so an
 * unsettled interrupt latches the settled turn once `!isWorking` arrives and only
 * clears once a subsequent turn starts (`isWorking`) or advances (`turn` changes).
 */
export function reconcileHerdrInterruptedState(
  current: HerdrInterruptedState | null,
  terminal: Pick<HerdrTerminal, 'address' | 'turn'>,
  isWorking: boolean,
): HerdrInterruptedState | null {
  if (!current || current.address !== terminal.address) return null
  if (!current.settled) {
    if (!isWorking) {
      return { address: terminal.address, turn: terminal.turn, settled: true }
    }
    return current
  }
  if (isWorking || current.turn !== terminal.turn) return null
  return current
}

/** Tracks local Stop button and `Cmd+.` interrupts across `herdr-core` turn increments. */
export function useHerdrInterruptedTurn(
  address: string,
  turn: number,
  isWorking: boolean,
): {
  interruptedLocally: boolean
  markInterrupted: () => void
  clearInterrupted: () => void
} {
  const [state, setState] = useState<HerdrInterruptedState | null>(null)
  const next = reconcileHerdrInterruptedState(
    state,
    { address, turn },
    isWorking,
  )
  if (next !== state) setState(next)

  useEffect(() => {
    const onInterrupted = (event: Event) => {
      const detail = (event as CustomEvent<{ address?: string }>).detail
      if (detail?.address === address) {
        setState({ address, turn, settled: false })
      }
    }
    window.addEventListener(HERDR_INTERRUPTED_EVENT, onInterrupted)
    return () =>
      window.removeEventListener(HERDR_INTERRUPTED_EVENT, onInterrupted)
  }, [address, turn])

  const markInterrupted = useCallback(() => {
    setState({ address, turn, settled: false })
  }, [address, turn])
  const clearInterrupted = useCallback(() => {
    setState(null)
  }, [])
  const interruptedLocally = Boolean(
    state?.settled && state.address === address && state.turn === turn,
  )
  return { interruptedLocally, markInterrupted, clearInterrupted }
}

/** Normalizes a quick-reply chip into a single-line inline ghost suggestion string. */
export function normalizeGhostSuggestion(
  raw: string | null | undefined,
): string | undefined {
  if (!raw) return undefined
  const collapsed = raw.replace(/\s+/g, ' ').trim()
  return collapsed || undefined
}

/**
 * Resolves mutually exclusive empty-composer ergonomic hints:
 * - Error/interrupted turn takes priority (`canEnterContinue`)
 * - Otherwise the first ReplyChip appears as an inline ghost suggestion (`Tab`)
 */
export function resolveHerdrComposerHints(
  input: HerdrComposerHintsInput,
): HerdrComposerHints {
  if (!input.composerEmpty) {
    return { canEnterContinue: false, ghostSuggestion: undefined }
  }
  const canEnterContinue = isErroredOrInterruptedHerdrTurn(input)
  if (canEnterContinue) {
    return { canEnterContinue: true, ghostSuggestion: undefined }
  }
  if (
    !input.isLive ||
    !input.isGuiChat ||
    input.isWorking ||
    input.isBlocked ||
    input.isSleeping ||
    input.editingResend
  ) {
    return { canEnterContinue: false, ghostSuggestion: undefined }
  }
  return {
    canEnterContinue: false,
    ghostSuggestion: normalizeGhostSuggestion(input.replyChips[0]),
  }
}
