/**
 * Pure Stop -> Send coyote-time pointer guard and `Stopping…` patience timer.
 * - Keeps the morphing Send button pointer-click-inert for `350ms` after natural turn
 *   completion and `500ms` after clicking Stop (keyboard `Enter` is never blocked).
 * - Re-arms the Stop button after `6s` (Herdr) / `10s` (Project) so a dropped
 *   interrupt never traps the button permanently in `Stopping…`.
 */

import { useCallback, useEffect, useRef, useState } from 'react'

export const STOP_CLICK_COYOTE_MS = 500
export const NATURAL_END_COYOTE_MS = 350
export const HERDR_STOP_PATIENCE_MS = 6_000
export const PROJECT_STOP_PATIENCE_MS = 10_000

const defaultNow = (): number => Date.now()

export type ComposerStopGuardState = {
  wasRunning: boolean
  stoppingAt: number | null
  guardUntil: number | null
}

export function createComposerStopGuardState(
  running: boolean,
): ComposerStopGuardState {
  return {
    wasRunning: running,
    stoppingAt: null,
    guardUntil: null,
  }
}

export function markComposerStopClicked(
  state: ComposerStopGuardState,
  now: number,
): ComposerStopGuardState {
  return {
    ...state,
    stoppingAt: now,
  }
}

export function syncComposerRunning(
  state: ComposerStopGuardState,
  running: boolean,
  now: number,
  patienceMs: number,
): ComposerStopGuardState {
  if (running) {
    const expiredStopping =
      state.stoppingAt !== null && now - state.stoppingAt >= patienceMs
    const stoppingAt = expiredStopping ? null : state.stoppingAt
    if (
      state.wasRunning &&
      state.guardUntil === null &&
      stoppingAt === state.stoppingAt
    ) {
      return state
    }
    return {
      wasRunning: true,
      stoppingAt,
      guardUntil: null,
    }
  }

  // Natural completion vs post-Stop transition (`true -> false`).
  if (state.wasRunning) {
    const hadStopClick = state.stoppingAt !== null
    const windowMs = hadStopClick ? STOP_CLICK_COYOTE_MS : NATURAL_END_COYOTE_MS
    return {
      wasRunning: false,
      stoppingAt: null,
      guardUntil: now + windowMs,
    }
  }

  // Already idle: clear expired coyote guard.
  const activeGuard =
    state.guardUntil !== null && now < state.guardUntil
      ? state.guardUntil
      : null
  if (state.stoppingAt === null && activeGuard === state.guardUntil) {
    return state
  }
  return {
    wasRunning: false,
    stoppingAt: null,
    guardUntil: activeGuard,
  }
}

export function isComposerStopping(
  state: ComposerStopGuardState,
  running: boolean,
  now: number,
  patienceMs: number,
): boolean {
  return (
    running && state.stoppingAt !== null && now - state.stoppingAt < patienceMs
  )
}

export function isComposerSendPointerGuarded(
  state: ComposerStopGuardState,
  running: boolean,
  now: number,
): boolean {
  return !running && state.guardUntil !== null && now < state.guardUntil
}

export function nextComposerStopGuardDelayMs(
  state: ComposerStopGuardState,
  running: boolean,
  now: number,
  patienceMs: number,
): number | null {
  if (running && state.stoppingAt !== null) {
    const rem = state.stoppingAt + patienceMs - now
    return rem > 0 ? rem : 0
  }
  if (!running && state.guardUntil !== null) {
    const rem = state.guardUntil - now
    return rem > 0 ? rem : 0
  }
  return null
}

/**
 * React hook managing per-`draftKey` Stop patience (`Stopping…`) and Stop->Send
 * pointer coyote-time protection without affecting keyboard `Enter`.
 */
export function useComposerStopGuard({
  draftKey,
  running,
  patienceMs = PROJECT_STOP_PATIENCE_MS,
  onStop,
  now = defaultNow,
}: {
  draftKey: string
  running: boolean
  patienceMs?: number
  onStop?: () => void
  now?: () => number
}): {
  stopping: boolean
  sendPointerGuarded: boolean
  triggerStop: () => void
} {
  const nowRef = useRef(now)
  nowRef.current = now

  const [trackedKey, setTrackedKey] = useState(draftKey)
  const [state, setState] = useState<ComposerStopGuardState>(() =>
    createComposerStopGuardState(running),
  )

  const currentNow = now()
  let effective = state
  if (trackedKey !== draftKey) {
    setTrackedKey(draftKey)
    effective = createComposerStopGuardState(running)
    setState(effective)
  } else {
    const synced = syncComposerRunning(state, running, currentNow, patienceMs)
    if (synced !== state) {
      effective = synced
      setState(synced)
    }
  }

  const stoppingAt = effective.stoppingAt
  const guardUntil = effective.guardUntil

  useEffect(() => {
    const delayMs = nextComposerStopGuardDelayMs(
      { wasRunning: running, stoppingAt, guardUntil },
      running,
      nowRef.current(),
      patienceMs,
    )
    if (delayMs === null) return
    const timer = setTimeout(() => {
      setState((prev) =>
        syncComposerRunning(prev, running, nowRef.current(), patienceMs),
      )
    }, delayMs + 5)
    return () => clearTimeout(timer)
  }, [stoppingAt, guardUntil, running, patienceMs])

  const stopping = isComposerStopping(
    effective,
    running,
    currentNow,
    patienceMs,
  )
  const sendPointerGuarded = isComposerSendPointerGuarded(
    effective,
    running,
    currentNow,
  )

  const triggerStop = useCallback(() => {
    if (!onStop || stopping) return
    setState((prev) => markComposerStopClicked(prev, nowRef.current()))
    onStop()
  }, [onStop, stopping])

  return { stopping, sendPointerGuarded, triggerStop }
}
