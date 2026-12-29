import { animate, useMotionValue } from 'motion/react'
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react'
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
 * shared across floating listboxes (`SlashMenu`, `MentionMenu`, and `CommandPalette`).
 */
export function useListboxHighlight({
  open,
  reduced,
  container,
  scrollContainer,
  activeKey,
  resolveActiveElement,
}: {
  open: boolean
  reduced: boolean
  /** Offset container hosting the highlight element (pass state from a callback ref so Portals trigger initial placement). */
  container: HTMLElement | null
  /** Scrollable ancestor of `container` (defaults to `container` when it is itself the scroll container). */
  scrollContainer?: HTMLElement | null
  activeKey: string | null
  resolveActiveElement: (container: HTMLElement) => HTMLElement | null
}) {
  const hasHighlightRef = useRef(false)
  const scrollingUntilRef = useRef(0)
  const lastPointerRef = useRef({ x: -1, y: -1 })
  const lastScrollTopRef = useRef(0)
  const yControlRef = useRef<ReturnType<typeof animate> | null>(null)
  const hControlRef = useRef<ReturnType<typeof animate> | null>(null)
  const oControlRef = useRef<ReturnType<typeof animate> | null>(null)
  const resolveRef = useRef(resolveActiveElement)
  resolveRef.current = resolveActiveElement

  const highlightY = useMotionValue(0)
  const highlightH = useMotionValue(0)
  const highlightOpacity = useMotionValue(0)

  const scroller = scrollContainer ?? container

  const stopAll = useCallback(() => {
    yControlRef.current?.stop()
    yControlRef.current = null
    hControlRef.current?.stop()
    hControlRef.current = null
    oControlRef.current?.stop()
    oControlRef.current = null
  }, [])

  useEffect(() => {
    if (!open) {
      stopAll()
      hasHighlightRef.current = false
      lastPointerRef.current = { x: -1, y: -1 }
    }
  }, [open, stopAll])

  useEffect(() => () => stopAll(), [stopAll])

  useLayoutEffect(() => {
    if (!open) return
    const activeEl =
      container && activeKey !== null ? resolveRef.current(container) : null
    if (!container || !activeEl) {
      stopAll()
      highlightOpacity.jump(0)
      hasHighlightRef.current = false
      return
    }
    const y = offsetTopWithin(activeEl, container)
    const h = activeEl.offsetHeight
    const scrollTop = scroller ? scroller.scrollTop : 0
    const viewportH = scroller ? scroller.clientHeight : 0

    if (reduced || !hasHighlightRef.current) {
      stopAll()
      highlightY.jump(y)
      highlightH.jump(h)
      highlightOpacity.jump(1)
      hasHighlightRef.current = true
      lastScrollTopRef.current = scrollTop
      return
    }

    const deltaScroll = scroller ? scrollTop - lastScrollTopRef.current : 0
    lastScrollTopRef.current = scrollTop

    let currentY = highlightY.get()
    const currentH = highlightH.get()

    if (deltaScroll !== 0) {
      // Shift by the synchronous scroll delta so the highlight stays visually continuous
      // in viewport coordinates instead of snapping backward when scrollIntoView runs.
      scrollingUntilRef.current = performance.now() + SCROLL_HOVER_GUARD_MS
      currentY += deltaScroll
    }

    const contentOffset =
      scroller && container !== scroller
        ? offsetTopWithin(container, scroller)
        : 0
    const inScrollerY = currentY + contentOffset
    const offscreen =
      viewportH > 0 &&
      (inScrollerY + currentH <= scrollTop ||
        inScrollerY >= scrollTop + viewportH)

    if (offscreen) {
      stopAll()
      highlightY.jump(y)
      highlightH.jump(h)
      highlightOpacity.jump(1)
      return
    }

    if (deltaScroll !== 0) {
      yControlRef.current?.stop()
      yControlRef.current = null
      highlightY.jump(currentY)
    }

    if (Math.abs(currentY - y) < 0.5) {
      yControlRef.current?.stop()
      yControlRef.current = null
      highlightY.jump(y)
    } else {
      // Do not stop the active spring before retargeting when deltaScroll === 0 so Motion
      // inherits live velocity smoothly across rapid steps.
      yControlRef.current = animate(highlightY, y, velaMotion.spring.snappy)
    }

    if (Math.abs(currentH - h) < 0.5) {
      hControlRef.current?.stop()
      hControlRef.current = null
      highlightH.jump(h)
    } else {
      hControlRef.current = animate(highlightH, h, velaMotion.spring.snappy)
    }

    if (highlightOpacity.get() < 1) {
      oControlRef.current = animate(highlightOpacity, 1, { duration: 0.08 })
    }
  }, [
    open,
    activeKey,
    reduced,
    container,
    scroller,
    highlightY,
    highlightH,
    highlightOpacity,
    stopAll,
  ])

  const markScrolling = () => {
    scrollingUntilRef.current = performance.now() + SCROLL_HOVER_GUARD_MS
    if (scroller) lastScrollTopRef.current = scroller.scrollTop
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
