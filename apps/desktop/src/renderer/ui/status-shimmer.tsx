import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { useState } from 'react'
import { cn } from './cn.ts'
import { velaMotion } from './motion.ts'

const DIGIT_RE = /\d/g
const TIME_UNIT_RE = /\d+\s*(?:ms|s|m|h|秒|分)(?=$|[\s.,;:!?)\]）】…·])|\d+:\d+/

/**
 * Reports whether `prev` and `cur` are the same status label stepping only in
 * numeric timer/countdown digits (e.g. `Thinking · 12s` → `Thinking · 13s`,
 * `Resend in 29s` → `Resend in 28s`, `01:02` → `01:03`, `5秒` → `6秒`), so
 * periodic elapsed tickers update cleanly in place without blur crossfades.
 */
export function isCountdownTick(prev: string, cur: string): boolean {
  if (!prev || !cur || prev === cur) return false
  const strippedPrev = prev.replace(DIGIT_RE, '')
  if (strippedPrev === prev) return false
  if (strippedPrev !== cur.replace(DIGIT_RE, '')) return false
  return TIME_UNIT_RE.test(prev) && TIME_UNIT_RE.test(cur)
}

/**
 * Quiet status label with a CSS `@property --vela-shimmer-x` light sweep while active
 * and a brief crossfade when the label transitions (e.g. `Waiting` → `Thinking…` → `Thought`),
 * suppressing blur crossfades across numeric-only countdown/elapsed ticks.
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
  const [transition, setTransition] = useState({ label, key: 0 })
  const animKey =
    transition.label === label
      ? transition.key
      : isCountdownTick(transition.label, label)
        ? transition.key
        : transition.key + 1
  if (transition.label !== label) {
    setTransition({ label, key: animKey })
  }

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
          key={animKey}
          className={cn(
            'vela-shimmer pointer-events-none',
            truncate && 'block min-w-0 max-w-full truncate',
          )}
          data-active={active ? 'true' : undefined}
          data-transition-key={animKey}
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
