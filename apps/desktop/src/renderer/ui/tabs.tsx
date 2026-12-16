import * as TabsPrimitive from '@radix-ui/react-tabs'
import type { ComponentPropsWithoutRef } from 'react'
import { cn } from './cn.ts'

export const Tabs = TabsPrimitive.Root

export function TabsList({
  className,
  ...props
}: ComponentPropsWithoutRef<typeof TabsPrimitive.List>) {
  return (
    <TabsPrimitive.List
      className={cn(
        'inline-flex gap-[2px] rounded-control border border-line bg-surface-subtle p-[2px]',
        className,
      )}
      {...props}
    />
  )
}

export function TabsTrigger({
  className,
  ...props
}: ComponentPropsWithoutRef<typeof TabsPrimitive.Trigger>) {
  return (
    <TabsPrimitive.Trigger
      className={cn(
        'inline-flex h-[24px] items-center gap-[6px] rounded-[5px] border-0 bg-transparent px-[11px] py-0 text-[length:var(--vela-text-xs)] font-medium text-muted cursor-default transition-[background-color,color] duration-[110ms] ease-vela-out data-[state=active]:bg-canvas data-[state=active]:font-semibold data-[state=active]:text-ink data-[state=active]:shadow-[0_1px_2px_rgba(10,34,36,0.07)]',
        className,
      )}
      {...props}
    />
  )
}

export function TabsContent({
  className,
  ...props
}: ComponentPropsWithoutRef<typeof TabsPrimitive.Content>) {
  return (
    <TabsPrimitive.Content
      className={cn(
        'mt-4 animate-[vela-tab-fade-in_130ms_var(--vela-ease-out)] text-[length:var(--vela-text-md)] leading-[var(--vela-leading-body)] text-ink',
        className,
      )}
      {...props}
    />
  )
}
