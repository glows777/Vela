/**
 * Layer 2 React hook: 60fps adaptive frontend reveal pacer + seamless Layer 1 -> Layer 2 handoff.
 * Wraps `HerdrStreamingRevealState` with `rAF`, `matchMedia(prefers-reduced-motion)`,
 * `selectionchange`, and `visibilitychange` listeners.
 */

import { type RefObject, useEffect, useRef, useState } from 'react'
import {
  computeMarkdownPrefixHandoff,
  HerdrStreamingRevealState,
  reconcileLivePreview,
  type StreamingRevealOutput,
  StreamingRevealPacer,
  safeRevealBoundary,
} from './streaming-reveal-pacer.ts'

export {
  computeMarkdownPrefixHandoff,
  HerdrStreamingRevealState,
  reconcileLivePreview,
  type StreamingRevealOutput,
  StreamingRevealPacer,
  safeRevealBoundary,
}

const COMMIT_INTERVAL_MS = 32

export type StreamingRevealInput = {
  sessionKey: string
  loading?: boolean
  loadingEarlier?: boolean
  committedMessageId: string | null
  committedText: string
  livePreviewText: string | null
  following: boolean
  reducedMotion?: boolean
  containerRef?: RefObject<HTMLElement | null>
}

function hasActiveSelection(container?: HTMLElement | null): boolean {
  if (
    typeof window === 'undefined' ||
    typeof window.getSelection !== 'function'
  )
    return false
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed || !sel.rangeCount) return false
  if (!container) return true
  return (
    (sel.anchorNode !== null && container.contains(sel.anchorNode)) ||
    (sel.focusNode !== null && container.contains(sel.focusNode))
  )
}

/** Smoothly reveals newly arrived Layer 1 preview & Layer 2 committed assistant text. */
export function useHerdrStreamingReveal(
  input: StreamingRevealInput,
): StreamingRevealOutput {
  const { reducedMotion, containerRef } = input
  const [, setTick] = useState(0)
  const [sysReduced, setSysReduced] = useState(
    () =>
      typeof window !== 'undefined' &&
      Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches),
  )
  const [selecting, setSelecting] = useState(false)
  const [hidden, setHidden] = useState(
    () =>
      typeof document !== 'undefined' && document.visibilityState === 'hidden',
  )
  const machineRef = useRef<HerdrStreamingRevealState | null>(null)
  if (!machineRef.current) machineRef.current = new HerdrStreamingRevealState()

  useEffect(() => {
    if (
      reducedMotion !== undefined ||
      typeof window === 'undefined' ||
      !window.matchMedia
    )
      return
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    const onChange = () => setSysReduced(mq.matches)
    mq.addEventListener?.('change', onChange)
    return () => mq.removeEventListener?.('change', onChange)
  }, [reducedMotion])

  useEffect(() => {
    if (typeof document === 'undefined') return
    const onSelection = () =>
      setSelecting(hasActiveSelection(containerRef?.current))
    const onVisibility = () => {
      const isHidden = document.visibilityState === 'hidden'
      setHidden(isHidden)
      if (isHidden) machineRef.current?.markHidden()
    }
    document.addEventListener('selectionchange', onSelection)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      document.removeEventListener('selectionchange', onSelection)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [containerRef])

  const output = machineRef.current.sync({
    ...input,
    reducedMotion: reducedMotion ?? sysReduced,
    selecting,
    hidden,
  })

  useEffect(() => {
    if (!output.isAnimating || typeof requestAnimationFrame !== 'function')
      return
    const machine = machineRef.current!
    let rafId = 0
    let lastTs = performance.now()
    let lastCommit = lastTs
    const frame = (now: number) => {
      const dt = now - lastTs
      lastTs = now
      const { done } = machine.step(dt)
      if (done || now - lastCommit >= COMMIT_INTERVAL_MS) {
        lastCommit = now
        setTick((t) => (t + 1) & 0x3fffffff)
      }
      if (!done) rafId = requestAnimationFrame(frame)
    }
    rafId = requestAnimationFrame(frame)
    return () => cancelAnimationFrame(rafId)
  }, [output.isAnimating])

  return output
}
