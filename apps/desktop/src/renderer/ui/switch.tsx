import * as SwitchPrimitive from '@radix-ui/react-switch'
import type { ComponentPropsWithoutRef } from 'react'
import { useId } from 'react'
import { cn } from './cn.ts'

export interface SwitchProps
  extends ComponentPropsWithoutRef<typeof SwitchPrimitive.Root> {
  label: string
}

/** Restrained macOS pill switch matching the v0.10.0 warm design spec. */
export function Switch({ label, className, id, ...props }: SwitchProps) {
  const autoId = useId()
  const switchId = id ?? autoId
  return (
    <div className={cn('inline-flex items-center gap-3', className)}>
      <SwitchPrimitive.Root
        id={switchId}
        className="relative inline-flex h-[18px] w-[32px] flex-none items-center rounded-[var(--vela-radius-pill)] border border-line bg-switch-track p-[2px] cursor-default transition-[background-color,border-color] duration-fast ease-vela-out data-[state=checked]:border-live-dot data-[state=checked]:bg-live-dot motion-reduce:transition-none"
        {...props}
      >
        <SwitchPrimitive.Thumb className="block size-[12px] rounded-[var(--vela-radius-round)] bg-canvas shadow-[0_1px_2px_rgba(10,34,36,0.22)] transition-[transform] duration-fast ease-vela-out data-[state=checked]:[transform:translateX(14px)] motion-reduce:transition-none" />
      </SwitchPrimitive.Root>
      <label
        className="text-[length:var(--vela-text-md)] text-ink cursor-default"
        htmlFor={switchId}
      >
        {label}
      </label>
    </div>
  )
}
