/**
 * Strict 0ms history guardrail scope for Direction 1B live step/tool entrance motion.
 * Only genuinely newly arriving tool rows inside an active, hydrated, bottom-following,
 * non-reduced-motion session may animate in (`0fr -> 1fr`, `translateY(10px -> 0)`).
 * Initial load, session switch, `loadEarlier`, `revalidating`, `silentSyncSeq`, `!following`,
 * remounting expanded history, and `prefers-reduced-motion: reduce` render in 0ms.
 */

import { createContext, useContext, useEffect, useMemo, useRef } from 'react'

export type LiveMotionScopeValue = {
  allowLiveMotion: boolean
  claimToolEnter: (toolId: string) => boolean
}

const STATIC_SCOPE: LiveMotionScopeValue = {
  allowLiveMotion: false,
  claimToolEnter: () => false,
}

export const LiveMotionContext =
  createContext<LiveMotionScopeValue>(STATIC_SCOPE)

export function useLiveMotionScope(): LiveMotionScopeValue {
  return useContext(LiveMotionContext)
}

function prefersReducedMotion(): boolean {
  return (
    typeof window === 'undefined' ||
    Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  )
}

export type LiveMotionControllerInput = {
  sessionKey: string
  hydrated: boolean
  suppress: boolean
  following: boolean
  reducedMotion?: boolean
  currentToolIds: Iterable<string>
}

/**
 * Tracks seen tool IDs per session so only genuinely live-arriving tool rows animate in once,
 * and transitions (`live -> settled`) glide smoothly only when bottom-following and un-suppressed.
 * Pending claims clear right after commit so remounting historical rows never replays entrance.
 */
export function useLiveMotionScopeValue(
  input: LiveMotionControllerInput,
): LiveMotionScopeValue {
  const {
    sessionKey,
    hydrated,
    suppress,
    following,
    reducedMotion,
    currentToolIds,
  } = input
  const stateRef = useRef<{
    sessionKey: string
    hydrated: boolean
    seen: Set<string>
    pendingEntered: Set<string>
  }>({
    sessionKey,
    hydrated: false,
    seen: new Set(),
    pendingEntered: new Set(),
  })

  if (stateRef.current.sessionKey !== sessionKey) {
    stateRef.current.sessionKey = sessionKey
    stateRef.current.hydrated = false
    stateRef.current.seen.clear()
    stateRef.current.pendingEntered.clear()
  }

  const reduced = reducedMotion ?? prefersReducedMotion()
  const wasHydrated = stateRef.current.hydrated
  if (!wasHydrated || suppress || !following || reduced) {
    for (const id of currentToolIds) {
      stateRef.current.seen.add(id)
    }
    if (hydrated && !suppress) {
      stateRef.current.hydrated = true
    }
  } else if (hydrated) {
    stateRef.current.hydrated = true
  }

  const allowLiveMotion =
    wasHydrated && hydrated && !suppress && following && !reduced
  const allowRef = useRef(allowLiveMotion)
  allowRef.current = allowLiveMotion

  // Expire per-commit entrance claims after paint so collapsing & re-expanding never replays.
  useEffect(() => {
    stateRef.current.pendingEntered.clear()
  })

  return useMemo<LiveMotionScopeValue>(
    () => ({
      allowLiveMotion,
      claimToolEnter(toolId: string) {
        const st = stateRef.current
        if (!allowRef.current) {
          st.seen.add(toolId)
          return false
        }
        // Allows React StrictMode's synchronous double render of the initial mount,
        // while clearing after commit so future unmount/remount never replays.
        if (st.pendingEntered.has(toolId)) return true
        if (st.seen.has(toolId)) return false
        st.seen.add(toolId)
        st.pendingEntered.add(toolId)
        return true
      },
    }),
    [allowLiveMotion],
  )
}
