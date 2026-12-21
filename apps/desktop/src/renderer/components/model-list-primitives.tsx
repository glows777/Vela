import { Check } from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import { velaMotion } from '../ui/motion.ts'

type ModelHoverRect = {
  top: number
  height: number
}

/**
 * Shared scroll-edge, bounded list-height, and active hover-pill geometry
 * for model option lists (`EnginePicker` and `HerdrModelList`).
 */
export function useModelListMetrics({
  open,
  ready = true,
  listRef,
  activeIndex,
  itemCount,
}: {
  open: boolean
  ready?: boolean
  listRef: RefObject<HTMLDivElement | null>
  activeIndex: number
  itemCount?: number
}) {
  const listInnerRef = useRef<HTMLDivElement>(null)
  const [hoverRect, setHoverRect] = useState<ModelHoverRect | null>(null)
  const [listHeight, setListHeight] = useState<number>()
  const [scrollEdge, setScrollEdge] = useState({ top: true, bottom: true })

  const resetMetrics = useCallback(() => {
    setHoverRect(null)
    setListHeight(undefined)
  }, [])

  const syncScrollEdge = useCallback(() => {
    const el = listRef.current
    if (!el) return
    const top = el.scrollTop <= 2
    const bottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 2
    setScrollEdge((prev) =>
      prev.top === top && prev.bottom === bottom ? prev : { top, bottom },
    )
  }, [listRef])

  useEffect(() => {
    if (!open) {
      setListHeight(undefined)
      setHoverRect(null)
      return
    }
    if (!ready) return
    const inner = listInnerRef.current
    if (!inner) return
    const measure = () => {
      const next = Math.min(124, Math.max(37, inner.offsetHeight + 8))
      setListHeight((prev) => (prev === next ? prev : next))
      syncScrollEdge()
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(inner)
    return () => observer.disconnect()
  }, [open, ready, syncScrollEdge])

  useEffect(() => {
    const el = listRef.current
    if (
      !el ||
      activeIndex < 0 ||
      (itemCount !== undefined && activeIndex >= itemCount)
    ) {
      setHoverRect(null)
      return
    }
    const target = el.querySelector<HTMLButtonElement>(
      `[data-model-index="${activeIndex}"]`,
    )
    if (!target || target.getAttribute('aria-pressed') === 'true') {
      setHoverRect(null)
      return
    }
    setHoverRect({ top: target.offsetTop, height: target.offsetHeight })
  }, [activeIndex, itemCount, listRef])

  return {
    listInnerRef,
    hoverRect,
    listHeight,
    scrollEdge,
    syncScrollEdge,
    resetMetrics,
  }
}

export function ModelListHoverPill({
  hoverRect,
  reduced,
  className,
}: {
  hoverRect: ModelHoverRect | null
  reduced: boolean
  className: string
}) {
  return (
    <AnimatePresence>
      {hoverRect ? (
        <motion.span
          key="hover-pill"
          aria-hidden="true"
          className={className}
          initial={
            reduced
              ? { opacity: 1 }
              : {
                  opacity: 0,
                  y: hoverRect.top,
                  height: hoverRect.height,
                }
          }
          animate={{
            opacity: 1,
            y: hoverRect.top,
            height: hoverRect.height,
          }}
          exit={{ opacity: 0, transition: { duration: 0.1 } }}
          transition={reduced ? velaMotion.instant : velaMotion.spring.snappy}
        />
      ) : null}
    </AnimatePresence>
  )
}

export function ModelOptionCheck({
  reduced,
  className,
}: {
  reduced: boolean
  className: string
}) {
  return (
    <motion.span
      className={className}
      initial={reduced ? false : { opacity: 0, scale: 0.55 }}
      animate={{ opacity: 1, scale: 1 }}
      transition={reduced ? velaMotion.instant : velaMotion.spring.snappy}
    >
      <Check size={13} aria-hidden="true" />
    </motion.span>
  )
}
