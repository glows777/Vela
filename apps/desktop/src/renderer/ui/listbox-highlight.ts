import { animate, useMotionValue } from 'motion/react'
import { type RefObject, useEffect, useLayoutEffect, useRef } from 'react'
import { velaMotion } from './motion.ts'

const SCROLL_HOVER_GUARD_MS = 120

/** Computes an element's vertical offset relative to an ancestor scroll container. */
function offsetTopWithin(el: HTMLElement, ancestor: HTMLElement): number {
  let top = 0
  let cur: HTMLElement | null = el
  while (cur && cur !== ancestor) {
    top += cur.offsetTop
    const parent = cur.offsetParent as HTMLElement | null
    cur = parent && typeof parent.offsetTop === 'number' ? parent : null
  }
  return top
}

/**
 * Spring-animated floating row highlight and scroll-guarded pointer hover state
 * shared across floating listboxes (`SlashMenu` and `CommandPalette`).
 */
export function useListboxHighlight({
  open,
  reduced,
  containerRef,
  activeKey,
  resolveActiveElement,
}: {
  open: boolean
  reduced: boolean
  containerRef: RefObject<HTMLElement | null>
  activeKey: string | null
  resolveActiveElement: (container: HTMLElement) => HTMLElement | null
}) {
  const hasHighlightRef = useRef(false)
  const scrollingUntilRef = useRef(0)
  const lastPointerRef = useRef({ x: -1, y: -1 })
  const resolveRef = useRef(resolveActiveElement)
  resolveRef.current = resolveActiveElement

  const highlightY = useMotionValue(0)
  const highlightH = useMotionValue(0)
  const highlightOpacity = useMotionValue(0)

  useEffect(() => {
    if (!open) {
      hasHighlightRef.current = false
    }
  }, [open])

  useLayoutEffect(() => {
    if (!open) return
    const container = containerRef.current
    const activeEl =
      container && activeKey !== null ? resolveRef.current(container) : null
    if (!container || !activeEl) {
      highlightOpacity.set(0)
      hasHighlightRef.current = false
      return
    }
    const y = offsetTopWithin(activeEl, container)
    const h = activeEl.offsetHeight
    if (reduced || !hasHighlightRef.current) {
      highlightY.set(y)
      highlightH.set(h)
      highlightOpacity.set(1)
      hasHighlightRef.current = true
      return
    }
    const controls = [
      animate(highlightY, y, velaMotion.spring.snappy),
      animate(highlightH, h, velaMotion.spring.snappy),
      animate(highlightOpacity, 1, { duration: 0.08 }),
    ]
    return () => {
      for (const control of controls) control.stop()
    }
  }, [
    open,
    activeKey,
    reduced,
    containerRef,
    highlightY,
    highlightH,
    highlightOpacity,
  ])

  const markScrolling = () => {
    scrollingUntilRef.current = performance.now() + SCROLL_HOVER_GUARD_MS
  }

  const shouldHoverPointer = (clientX: number, clientY: number): boolean => {
    const prev = lastPointerRef.current
    if (clientX === prev.x && clientY === prev.y) return false
    lastPointerRef.current = { x: clientX, y: clientY }
    return performance.now() >= scrollingUntilRef.current
  }

  return {
    highlightY,
    highlightH,
    highlightOpacity,
    markScrolling,
    shouldHoverPointer,
  }
}
