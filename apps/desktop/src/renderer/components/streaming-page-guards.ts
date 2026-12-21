import { type RefObject, useEffect, useRef, useState } from 'react'

/** True when the browser has a non-collapsed text selection anchored inside `container`. */
function hasSelectionInContainer(container?: HTMLElement | null): boolean {
  if (
    typeof window === 'undefined' ||
    typeof window.getSelection !== 'function'
  ) {
    return false
  }
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed || !sel.rangeCount) return false
  if (!container) return true
  return (
    (sel.anchorNode !== null && container.contains(sel.anchorNode)) ||
    (sel.focusNode !== null && container.contains(sel.focusNode))
  )
}

/**
 * Shared page-level guards for streaming reveal pacers (`prefers-reduced-motion`,
 * active text selection inside the transcript container, and tab visibility).
 */
export function useStreamingPageGuards(
  containerRef: RefObject<HTMLElement | null> | undefined,
  onHidden: () => void,
  reducedMotionOverride?: boolean,
): {
  reducedMotion: boolean
  selecting: boolean
  hidden: boolean
} {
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
  const onHiddenRef = useRef(onHidden)
  onHiddenRef.current = onHidden

  useEffect(() => {
    if (
      reducedMotionOverride !== undefined ||
      typeof window === 'undefined' ||
      !window.matchMedia
    ) {
      return
    }
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    const onChange = () => setSysReduced(mq.matches)
    mq.addEventListener?.('change', onChange)
    return () => mq.removeEventListener?.('change', onChange)
  }, [reducedMotionOverride])

  useEffect(() => {
    if (typeof document === 'undefined') return
    const onSelection = () =>
      setSelecting(hasSelectionInContainer(containerRef?.current))
    const onVisibility = () => {
      const nextHidden = document.visibilityState === 'hidden'
      setHidden(nextHidden)
      if (nextHidden) onHiddenRef.current()
    }
    document.addEventListener('selectionchange', onSelection)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      document.removeEventListener('selectionchange', onSelection)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [containerRef])

  return {
    reducedMotion: reducedMotionOverride ?? sysReduced,
    selecting,
    hidden,
  }
}
