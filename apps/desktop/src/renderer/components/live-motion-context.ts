/**
 * Strict 0ms history guardrail scope for Direction 1B live step/tool entrance motion.
 * Only genuinely newly arriving tool rows inside an active, hydrated, bottom-following,
 * non-reduced-motion session may animate in (`0fr -> 1fr`, `translateY(10px -> 0)`).
 * Initial load, session switch, `loadEarlier`, `revalidating`, `silentSyncSeq`, `!following`,
 * and `prefers-reduced-motion: reduce` render in 0ms with zero entrance replay.
 */

import { createContext, useContext, useMemo, useRef } from 'react'

export type LiveMotionScopeValue = {
  allowLiveMotion: boolean
  claimToolEnter: (toolId: string) => boolean
  seedToolIds: (toolIds: Iterable<string>) => void
}

const STATIC_SCOPE: LiveMotionScopeValue = {
  allowLiveMotion: false,
  claimToolEnter: () => false,
  seedToolIds: () => {},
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
    entered: Set<string>
  }>({
    sessionKey,
    hydrated: false,
    seen: new Set(),
    entered: new Set(),
  })

  if (stateRef.current.sessionKey !== sessionKey) {
    stateRef.current.sessionKey = sessionKey
    stateRef.current.hydrated = false
    stateRef.current.seen.clear()
    stateRef.current.entered.clear()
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

  return useMemo<LiveMotionScopeValue>(
    () => ({
      allowLiveMotion,
      claimToolEnter(toolId: string) {
        const st = stateRef.current
        if (st.entered.has(toolId)) return true
        if (st.seen.has(toolId)) return false
        st.seen.add(toolId)
        if (!allowRef.current) return false
        st.entered.add(toolId)
        return true
      },
      seedToolIds(ids: Iterable<string>) {
        for (const id of ids) stateRef.current.seen.add(id)
      },
    }),
    [allowLiveMotion],
  )
}
