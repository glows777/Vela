import { motion, useReducedMotion } from 'motion/react'
import { cn } from './cn.ts'
import { velaMotion } from './motion.ts'

/**
 * Shared-element active indicator (`layoutId`). Always mount as the FIRST child
 * of a `relative` button/label (with sibling text/icons at `relative z-[1]`) so
 * `:last-child` shortcut hints stay intact.
 */
export function NavPill({
  layoutId,
  dependency,
  className,
}: {
  layoutId: string
  dependency?: unknown
  className?: string
}) {
  const reduced = useReducedMotion() ?? false
  return (
    <motion.span
      layoutId={layoutId}
      layoutDependency={dependency}
      transition={reduced ? velaMotion.instant : velaMotion.spring.morph}
      aria-hidden="true"
      data-nav-pill="true"
      className={cn(
        'pointer-events-none absolute inset-0 z-0 rounded-[inherit]',
        className,
      )}
    />
  )
}
