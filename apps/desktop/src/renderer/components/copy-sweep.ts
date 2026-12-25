/**
 * Restrained `mcCopySweep` top-to-bottom monochrome paper-mint copy wash hook
 * for code blocks, strictly honoring `prefers-reduced-motion: reduce`.
 */

import { useCallback, useEffect, useRef, useState } from 'react'

export const COPY_SWEEP_DURATION_MS = 320
const COPY_SWEEP_CLEANUP_BUFFER_MS = 40

export function prefersReducedMotion(): boolean {
  if (
    typeof window === 'undefined' ||
    typeof window.matchMedia !== 'function'
  ) {
    return false
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

export type CopySweepState = {
  sweeping: boolean
  sweepNonce: number
  reducedMotion: boolean
  triggerSweep: () => void
}

/**
 * Manages a 320ms one-shot copy confirmation wash over a code block surface.
 * Re-triggering restarts the sweep cleanly and unmounting clears pending timers.
 */
export function useCopySweep(): CopySweepState {
  const [state, setState] = useState<{
    sweeping: boolean
    sweepNonce: number
    reducedMotion: boolean
  }>({
    sweeping: false,
    sweepNonce: 0,
    reducedMotion: false,
  })
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => {
    return () => {
      if (timerRef.current !== undefined) clearTimeout(timerRef.current)
    }
  }, [])

  const triggerSweep = useCallback(() => {
    if (timerRef.current !== undefined) clearTimeout(timerRef.current)
    const reducedMotion = prefersReducedMotion()
    setState((prev) => ({
      sweeping: true,
      sweepNonce: prev.sweepNonce + 1,
      reducedMotion,
    }))
    timerRef.current = setTimeout(() => {
      timerRef.current = undefined
      setState((prev) => (prev.sweeping ? { ...prev, sweeping: false } : prev))
    }, COPY_SWEEP_DURATION_MS + COPY_SWEEP_CLEANUP_BUFFER_MS)
  }, [])

  return {
    sweeping: state.sweeping,
    sweepNonce: state.sweepNonce,
    reducedMotion: state.reducedMotion,
    triggerSweep,
  }
}
