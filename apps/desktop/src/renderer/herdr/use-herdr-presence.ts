/**
 * Focus/visibility-gated Herdr presence hooks (`setActiveTerminal` + `markSeen`)
 * and delayed cold-loading flag for `HerdrChatView`.
 */

import { useEffect, useRef, useState } from 'react'
import { vela } from '../vela.ts'

function isWindowFocused(): boolean {
  return (
    typeof document !== 'undefined' &&
    document.visibilityState === 'visible' &&
    document.hasFocus()
  )
}

/** Tracks active Herdr terminal focus for notification suppression and marks turns seen when visible. */
export function useHerdrTerminalPresence(address: string, turn: number): void {
  const seenTurnRef = useRef('')

  useEffect(() => {
    const syncActive = () => {
      void vela.herdr
        ?.setActiveTerminal(isWindowFocused() ? address : null)
        .catch(() => {})
    }
    const clearActive = () => {
      void vela.herdr?.setActiveTerminal(null).catch(() => {})
    }
    syncActive()
    window.addEventListener('focus', syncActive)
    window.addEventListener('blur', clearActive)
    document.addEventListener('visibilitychange', syncActive)
    return () => {
      window.removeEventListener('focus', syncActive)
      window.removeEventListener('blur', clearActive)
      document.removeEventListener('visibilitychange', syncActive)
      clearActive()
    }
  }, [address])

  useEffect(() => {
    const maybeMarkSeen = () => {
      if (!isWindowFocused() || turn <= 0) return
      const key = `${address}:${turn}`
      if (seenTurnRef.current === key) return
      seenTurnRef.current = key
      void vela.herdr?.markSeen(address).catch(() => {
        if (seenTurnRef.current === key) seenTurnRef.current = ''
      })
    }
    maybeMarkSeen()
    window.addEventListener('focus', maybeMarkSeen)
    document.addEventListener('visibilitychange', maybeMarkSeen)
    return () => {
      window.removeEventListener('focus', maybeMarkSeen)
      document.removeEventListener('visibilitychange', maybeMarkSeen)
    }
  }, [address, turn])
}

/** Delays surfacing a cold-load spinner so fast local/warm-daemon switches paint silently without flash. */
export function useDelayedFlag(
  active: boolean,
  delayMs: number,
  resetKey: string,
): boolean {
  const [shown, setShown] = useState(false)
  const [trackedKey, setTrackedKey] = useState(resetKey)

  if (trackedKey !== resetKey) {
    setTrackedKey(resetKey)
    if (shown) setShown(false)
  }

  useEffect(() => {
    void resetKey
    if (!active) {
      setShown(false)
      return
    }
    setShown(false)
    const timer = setTimeout(() => setShown(true), delayMs)
    return () => clearTimeout(timer)
  }, [active, delayMs, resetKey])

  return active && shown
}

/** Triggers a transcript refresh whenever the same terminal leaves interactive Terminal mode back to Chat. */
export function useHerdrRefreshOnExitTerminalMode(
  address: string,
  isTerminalMode: boolean,
  refresh: () => void | Promise<void>,
): void {
  const prevModeRef = useRef({ address, terminalMode: isTerminalMode })
  useEffect(() => {
    const prev = prevModeRef.current
    prevModeRef.current = { address, terminalMode: isTerminalMode }
    if (prev.address === address && prev.terminalMode && !isTerminalMode) {
      void refresh()
    }
  }, [address, isTerminalMode, refresh])
}
