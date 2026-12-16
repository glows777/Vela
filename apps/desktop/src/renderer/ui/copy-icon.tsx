import { Copy } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { velaMotion } from './motion.ts'

/** Copy glyph that crossfades into a self-drawing checkmark without shifting button width. */
export function CopyIcon({
  copied,
  size = 12,
}: {
  copied: boolean
  size?: number
}) {
  const reduced = useReducedMotion() ?? false
  return (
    <span
      className="relative inline-grid flex-none place-items-center"
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <AnimatePresence mode="wait" initial={false}>
        {copied ? (
          <motion.svg
            key="check"
            viewBox="0 0 24 24"
            width={size}
            height={size}
            fill="none"
            stroke="currentColor"
            strokeWidth={2.4}
            strokeLinecap="round"
            strokeLinejoin="round"
            initial={reduced ? false : { opacity: 0, scale: 0.85 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={
              reduced
                ? { opacity: 0, transition: velaMotion.instant }
                : { opacity: 0, scale: 0.85, transition: { duration: 0.08 } }
            }
            transition={reduced ? velaMotion.instant : { duration: 0.12 }}
          >
            <motion.path
              d="M5 13l4 4L19 7"
              initial={reduced ? { pathLength: 1 } : { pathLength: 0 }}
              animate={{ pathLength: 1 }}
              transition={
                reduced
                  ? velaMotion.instant
                  : { duration: 0.18, ease: [...velaMotion.ease.calm] }
              }
            />
          </motion.svg>
        ) : (
          <motion.span
            key="copy"
            className="inline-flex"
            initial={reduced ? false : { opacity: 0, scale: 0.85 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={
              reduced
                ? { opacity: 0, transition: velaMotion.instant }
                : { opacity: 0, scale: 0.85, transition: { duration: 0.08 } }
            }
            transition={reduced ? velaMotion.instant : { duration: 0.12 }}
          >
            <Copy size={size} aria-hidden="true" />
          </motion.span>
        )}
      </AnimatePresence>
    </span>
  )
}
