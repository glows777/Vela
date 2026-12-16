import * as TabsPrimitive from '@radix-ui/react-tabs'
import { LayoutGroup, motion, useReducedMotion } from 'motion/react'
import {
  type ComponentPropsWithoutRef,
  createContext,
  useCallback,
  useContext,
  useId,
  useState,
} from 'react'
import { cn } from './cn.ts'
import { velaMotion } from './motion.ts'
import { NavPill } from './nav-pill.tsx'

const TabsContext = createContext<{ value: string | undefined; id: string }>({
  value: undefined,
  id: '',
})

export function Tabs({
  value: valueProp,
  defaultValue,
  onValueChange,
  ...props
}: ComponentPropsWithoutRef<typeof TabsPrimitive.Root>) {
  const id = useId()
  const [uncontrolled, setUncontrolled] = useState(defaultValue)
  const value = valueProp ?? uncontrolled
  const handleChange = useCallback(
    (next: string) => {
      if (valueProp === undefined) setUncontrolled(next)
      onValueChange?.(next)
    },
    [valueProp, onValueChange],
  )
  return (
    <TabsContext.Provider value={{ value, id }}>
      <TabsPrimitive.Root
        {...props}
        value={value}
        onValueChange={handleChange}
      />
    </TabsContext.Provider>
  )
}

export function TabsList({
  className,
  ...props
}: ComponentPropsWithoutRef<typeof TabsPrimitive.List>) {
  const { id } = useContext(TabsContext)
  return (
    <LayoutGroup id={id || undefined}>
      <TabsPrimitive.List
        className={cn(
          'inline-flex gap-[2px] rounded-control border border-line bg-surface-subtle p-[2px]',
          className,
        )}
        {...props}
      />
    </LayoutGroup>
  )
}

export function TabsTrigger({
  className,
  value,
  children,
  ...props
}: ComponentPropsWithoutRef<typeof TabsPrimitive.Trigger>) {
  const ctx = useContext(TabsContext)
  const active = ctx.value === value
  return (
    <TabsPrimitive.Trigger
      value={value}
      className={cn(
        'relative inline-flex h-[24px] items-center gap-[6px] rounded-[5px] border-0 bg-transparent px-[11px] py-0 text-[length:var(--vela-text-xs)] font-medium text-muted cursor-default transition-[color] duration-[110ms] ease-vela-out data-[state=active]:bg-transparent data-[state=active]:font-semibold data-[state=active]:text-ink',
        className,
      )}
      {...props}
    >
      {active ? (
        <NavPill
          layoutId="tabs-pill"
          dependency={value}
          className="bg-paper shadow-tab dark:bg-surface-active"
        />
      ) : null}
      <span className="relative z-[1] inline-flex items-center gap-[6px]">
        {children}
      </span>
    </TabsPrimitive.Trigger>
  )
}

export function TabsContent({
  className,
  children,
  ...props
}: ComponentPropsWithoutRef<typeof TabsPrimitive.Content>) {
  const reduced = useReducedMotion() ?? false
  return (
    <TabsPrimitive.Content asChild {...props}>
      <motion.div
        className={cn(
          'mt-4 text-[length:var(--vela-text-md)] leading-[var(--vela-leading-body)] text-ink',
          className,
        )}
        initial={reduced ? false : { opacity: 0, y: 3 }}
        animate={{ opacity: 1, y: 0 }}
        transition={
          reduced
            ? velaMotion.instant
            : { duration: 0.13, ease: [...velaMotion.ease.out] }
        }
      >
        {children}
      </motion.div>
    </TabsPrimitive.Content>
  )
}
