import * as SwitchPrimitive from '@radix-ui/react-switch'
import { motion, useReducedMotion } from 'motion/react'
import {
  type ComponentPropsWithoutRef,
  useCallback,
  useId,
  useState,
} from 'react'
import { cn } from './cn.ts'
import { velaMotion } from './motion.ts'

const THUMB_REST = 12
const THUMB_STRETCH = 15
const THUMB_TRAVEL = 14

export interface SwitchProps
  extends ComponentPropsWithoutRef<typeof SwitchPrimitive.Root> {
  label?: string
}

/** Restrained macOS pill switch with far-edge-anchored thumb press-stretch. */
export function Switch({
  label,
  className,
  id,
  checked,
  defaultChecked = false,
  disabled,
  onCheckedChange,
  onPointerDown,
  onPointerUp,
  onPointerCancel,
  onPointerLeave,
  onBlur,
  ...props
}: SwitchProps) {
  const autoId = useId()
  const switchId = id ?? autoId
  const reduced = useReducedMotion() ?? false
  const [uncontrolled, setUncontrolled] = useState(defaultChecked)
  const [pressed, setPressed] = useState(false)
  const isChecked = checked ?? uncontrolled
  const stretch = pressed && !disabled && !reduced

  const handleCheckedChange = useCallback(
    (next: boolean) => {
      if (checked === undefined) setUncontrolled(next)
      onCheckedChange?.(next)
    },
    [checked, onCheckedChange],
  )

  return (
    <div
      className={cn('inline-flex items-center', label && 'gap-3', className)}
    >
      <SwitchPrimitive.Root
        id={switchId}
        checked={checked}
        defaultChecked={checked === undefined ? defaultChecked : undefined}
        disabled={disabled}
        onCheckedChange={handleCheckedChange}
        onPointerDown={(event) => {
          if (!disabled && event.button === 0) setPressed(true)
          onPointerDown?.(event)
        }}
        onPointerUp={(event) => {
          setPressed(false)
          onPointerUp?.(event)
        }}
        onPointerCancel={(event) => {
          setPressed(false)
          onPointerCancel?.(event)
        }}
        onPointerLeave={(event) => {
          setPressed(false)
          onPointerLeave?.(event)
        }}
        onBlur={(event) => {
          setPressed(false)
          onBlur?.(event)
        }}
        className="relative inline-flex h-[18px] w-[32px] flex-none items-center rounded-[var(--vela-radius-pill)] border border-line bg-switch-track p-[2px] cursor-default transition-[background-color,border-color] duration-fast ease-vela-out data-[state=checked]:border-live-dot data-[state=checked]:bg-live-dot motion-reduce:transition-none"
        {...props}
      >
        <SwitchPrimitive.Thumb asChild>
          <motion.span
            className="block h-[12px] rounded-[var(--vela-radius-round)] bg-canvas shadow-[0_1px_2px_rgba(0,0,0,0.22)]"
            initial={false}
            animate={{
              width: stretch ? THUMB_STRETCH : THUMB_REST,
              x: isChecked
                ? THUMB_TRAVEL - (stretch ? THUMB_STRETCH - THUMB_REST : 0)
                : 0,
            }}
            transition={reduced ? velaMotion.instant : velaMotion.spring.snappy}
          />
        </SwitchPrimitive.Thumb>
      </SwitchPrimitive.Root>
      {label ? (
        <label
          className="text-[length:var(--vela-text-md)] text-ink cursor-default"
          htmlFor={switchId}
        >
          {label}
        </label>
      ) : null}
    </div>
  )
}
