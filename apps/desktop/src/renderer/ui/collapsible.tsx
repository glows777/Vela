import { useReducedMotion } from 'motion/react'
import {
  type ReactNode,
  type TransitionEvent,
  useEffect,
  useState,
} from 'react'
import { cn } from './cn.ts'
import { velaMotion } from './motion.ts'

const CLOSE_SECONDS = 0.14

/**
 * Lazy-mounted CSS grid-row disclosure (`0fr` ↔ `1fr`) with zero `ResizeObserver`
 * and zero per-frame inline `style` writes (safe inside `Conversation`).
 */
export function Collapsible({
  open,
  children,
  className,
  innerClassName,
  animateOnMount = false,
  instant = false,
}: {
  open: boolean
  children: ReactNode
  className?: string
  innerClassName?: string
  animateOnMount?: boolean
  /** Forces 0ms open/close with immediate detach on close (e.g. `!following` / silent sync). */
  instant?: boolean
}) {
  const motionReduced = useReducedMotion()
  const reduced =
    typeof window === 'undefined'
      ? true
      : (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ??
        motionReduced ??
        false)
  const immediate = reduced || instant
  const [rendered, setRendered] = useState(open)
  const [skipInitial, setSkipInitial] = useState(
    () => open && !animateOnMount && !immediate,
  )
  const [settled, setSettled] = useState(
    () => open && (!animateOnMount || immediate),
  )

  if (open && !rendered) {
    setRendered(true)
    if (immediate) setSettled(true)
  }
  if (!open && rendered && immediate) {
    setRendered(false)
    if (settled) setSettled(false)
  } else if (!open && settled) {
    setSettled(false)
  }

  useEffect(() => {
    if (!skipInitial) return
    const id = requestAnimationFrame(() => setSkipInitial(false))
    return () => cancelAnimationFrame(id)
  }, [skipInitial])

  useEffect(() => {
    if (!rendered || immediate) return
    if (open) {
      if (settled) return
      const timer = setTimeout(
        () => setSettled(true),
        velaMotion.exitFallbackMs(0.2),
      )
      return () => clearTimeout(timer)
    }
    const timer = setTimeout(
      () => setRendered(false),
      velaMotion.exitFallbackMs(CLOSE_SECONDS),
    )
    return () => clearTimeout(timer)
  }, [open, rendered, immediate, settled])

  if (!rendered || (!open && immediate)) return null

  const handleTransitionEnd = (event: TransitionEvent<HTMLDivElement>) => {
    if (
      event.target !== event.currentTarget ||
      event.propertyName !== 'grid-template-rows'
    ) {
      return
    }
    if (open) setSettled(true)
    else setRendered(false)
  }

  return (
    <div
      className={cn('vela-collapsible', className)}
      data-open={open ? 'true' : 'false'}
      data-instant={skipInitial || immediate || undefined}
      data-settled={open && settled ? 'true' : undefined}
      onTransitionEnd={handleTransitionEnd}
    >
      <div className={cn('vela-collapsible-inner', innerClassName)}>
        {children}
      </div>
    </div>
  )
}
