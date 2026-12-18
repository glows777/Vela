import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { cn } from './cn.ts'
import { velaMotion } from './motion.ts'

/**
 * Quiet status label with a CSS `@property --vela-shimmer-x` light sweep while active
 * and a brief crossfade when the label transitions (e.g. `Waiting` → `Thinking…` → `Thought`).
 */
export function StatusShimmer({
  label,
  active,
  truncate = false,
  className,
}: {
  label: string
  active: boolean
  truncate?: boolean
  className?: string
}) {
  const reduced = useReducedMotion() ?? false
  return (
    <span
      className={cn(
        'relative inline-flex items-center align-baseline',
        truncate && 'min-w-0 max-w-full overflow-hidden',
        className,
      )}
    >
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.span
          key={label}
          className={cn(
            'vela-shimmer pointer-events-none',
            truncate && 'block min-w-0 max-w-full truncate',
          )}
          data-active={active ? 'true' : undefined}
          initial={reduced ? false : { opacity: 0, y: 4, filter: 'blur(2px)' }}
          animate={
            reduced
              ? { opacity: 1 }
              : {
                  opacity: 1,
                  y: 0,
                  filter: 'blur(0px)',
                  transition: {
                    duration: 0.18,
                    ease: [...velaMotion.ease.calm],
                  },
                  transitionEnd: { filter: 'none' },
                }
          }
          exit={
            reduced
              ? { opacity: 0, transition: velaMotion.instant }
              : {
                  opacity: 0,
                  y: -3,
                  filter: 'blur(1.5px)',
                  transition: {
                    duration: 0.11,
                    ease: [...velaMotion.ease.standard],
                  },
                }
          }
          transition={reduced ? velaMotion.instant : undefined}
        >
          {label}
        </motion.span>
      </AnimatePresence>
    </span>
  )
}
