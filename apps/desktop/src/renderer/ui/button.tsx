import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import type { ButtonHTMLAttributes } from 'react'
import { forwardRef } from 'react'
import { cn } from './cn.ts'
import { velaMotion } from './motion.ts'

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger'
type ButtonSize = 'sm' | 'md' | 'lg'

const BUTTON_BASE =
  'vela-tactile relative inline-flex items-center justify-center gap-2 rounded-[var(--vela-radius-pill)] border font-medium leading-none whitespace-nowrap cursor-default select-none disabled:cursor-default disabled:opacity-45 aria-busy:cursor-progress motion-reduce:transition-none'

/* Push buttons follow AppKit on macOS 26: capsules, no hover change, a darker face while pressed. */
const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary:
    'border-button bg-button text-on-button shadow-[0_1px_2px_rgba(0,0,0,0.12)] disabled:border-transparent disabled:bg-fill-quiet disabled:text-subtle disabled:shadow-none disabled:opacity-100 active:not-disabled:border-button-active active:not-disabled:bg-button-active',
  secondary:
    'border-transparent bg-fill-quiet text-ink active:not-disabled:bg-surface-active',
  ghost:
    'border-transparent bg-transparent text-muted hover:not-disabled:bg-fill-quiet hover:not-disabled:text-ink active:not-disabled:bg-sidebar-selected',
  danger:
    'border-transparent bg-fill-quiet text-accent-ink active:not-disabled:bg-accent-soft',
}

const SIZE_CLASSES: Record<ButtonSize, string> = {
  sm: 'min-h-[24px] px-[11px] py-0 text-[length:var(--vela-text-xs)]',
  md: 'min-h-[var(--vela-control-xs)] px-[14px] py-0 text-[length:var(--vela-text-sm)]',
  lg: 'min-h-[var(--vela-control-sm)] px-[18px] py-0 text-[length:var(--vela-text-sm)]',
}

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
  size?: ButtonSize
  loading?: boolean
}

/** Native Vela button matching design/vela-app.html (.btn, .btn-primary, .btn-secondary). */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(
  function Button(
    {
      className,
      variant = 'primary',
      size,
      loading = false,
      disabled,
      type = 'button',
      children,
      onClick,
      ...props
    },
    ref,
  ) {
    const reduced = useReducedMotion() ?? false
    const resolvedSize = size ?? (variant === 'primary' ? 'lg' : 'md')
    const classes = cn(
      BUTTON_BASE,
      VARIANT_CLASSES[variant],
      SIZE_CLASSES[resolvedSize],
      className,
    )

    return (
      <button
        ref={ref}
        type={type}
        className={classes}
        disabled={disabled}
        aria-busy={loading || undefined}
        aria-disabled={loading || props['aria-disabled'] || undefined}
        onClick={loading ? (event) => event.preventDefault() : onClick}
        {...props}
      >
        <AnimatePresence initial={false}>
          {loading ? (
            <motion.span
              key="spinner"
              className="pointer-events-none absolute top-1/2 left-1/2 -m-2 grid size-4"
              aria-hidden="true"
              initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.78 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={
                reduced
                  ? { opacity: 0, transition: velaMotion.instant }
                  : {
                      opacity: 0,
                      scale: 0.78,
                      transition: { duration: velaMotion.duration.micro },
                    }
              }
              transition={
                reduced
                  ? velaMotion.instant
                  : { duration: velaMotion.duration.micro }
              }
            >
              <span className="animate-[vela-busy-spin_0.7s_linear_infinite] rounded-[var(--vela-radius-round)] border-2 border-current border-r-transparent motion-reduce:[animation-duration:0.01ms] motion-reduce:[animation-iteration-count:1]" />
            </motion.span>
          ) : null}
        </AnimatePresence>
        <span
          className={cn(
            'inline-flex items-center justify-center gap-2 transition-opacity duration-micro ease-standard motion-reduce:transition-none',
            loading && 'opacity-0',
          )}
        >
          {children}
        </span>
      </button>
    )
  },
)
