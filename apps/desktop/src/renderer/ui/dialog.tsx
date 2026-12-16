import * as DialogPrimitive from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import type { ComponentPropsWithoutRef, ReactNode } from 'react'
import { createContext, useCallback, useContext, useRef, useState } from 'react'
import { cn } from './cn.ts'
import { velaMotion } from './motion.ts'

const OpenContext = createContext<boolean | null>(null)

export function Dialog({
  open: openProp,
  defaultOpen = false,
  onOpenChange,
  ...props
}: ComponentPropsWithoutRef<typeof DialogPrimitive.Root>) {
  const [uncontrolled, setUncontrolled] = useState(defaultOpen)
  const open = openProp ?? uncontrolled
  const setOpen = useCallback(
    (next: boolean) => {
      if (openProp === undefined) setUncontrolled(next)
      onOpenChange?.(next)
    },
    [openProp, onOpenChange],
  )
  return (
    <OpenContext.Provider value={open}>
      <DialogPrimitive.Root {...props} open={open} onOpenChange={setOpen} />
    </OpenContext.Provider>
  )
}

export const DialogTrigger = DialogPrimitive.Trigger
export const DialogClose = DialogPrimitive.Close

export interface DialogContentProps
  extends ComponentPropsWithoutRef<typeof DialogPrimitive.Content> {
  title: string
  description?: string
  children: ReactNode
}

/** Escape inside a dialog closes an open list or popover first and keeps the dialog open. */
export function escapeClosesPopoverFirst(event: KeyboardEvent) {
  const trigger = document.activeElement
  const listId = trigger?.matches('[role="combobox"]')
    ? trigger.getAttribute('aria-controls')
    : null
  if (listId && document.getElementById(listId)?.matches(':popover-open')) {
    event.preventDefault()
    return
  }
  const popover = document.querySelector<HTMLElement>('[popover]:popover-open')
  if (popover) {
    event.preventDefault()
    popover.hidePopover()
  }
}

const DIALOG_OVERLAY_CLASS = 'fixed inset-0 z-50 bg-scrim'
const DIALOG_CONTENT_CLASS =
  'fixed top-1/2 left-1/2 z-51 flex max-h-[calc(100dvh-48px)] w-[min(480px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 flex-col gap-4 overflow-y-auto rounded-dialog border-0 bg-paper p-5 text-ink shadow-dialog focus:outline-none'

/** Shared asymmetric enter/exit presets for modal dialogs (unblurred scrim, zero overshoot). */
export function dialogMotion(reduced: boolean) {
  const easeStandard = [...velaMotion.ease.standard] as [
    number,
    number,
    number,
    number,
  ]
  const easeCalm = [...velaMotion.ease.calm] as [number, number, number, number]
  return {
    overlay: {
      initial: { opacity: 0 },
      animate: { opacity: 1, pointerEvents: 'auto' as const },
      exit: {
        opacity: 0,
        pointerEvents: 'none' as const,
        transition: reduced
          ? velaMotion.instant
          : { duration: 0.125, ease: easeStandard },
      },
      transition: reduced
        ? velaMotion.instant
        : {
            duration: velaMotion.duration.micro,
            ease: easeCalm,
          },
    },
    content: {
      initial: reduced ? { opacity: 0 } : { opacity: 0, y: 8, scale: 0.965 },
      animate: { opacity: 1, y: 0, scale: 1, pointerEvents: 'auto' as const },
      exit: reduced
        ? {
            opacity: 0,
            pointerEvents: 'none' as const,
            transition: velaMotion.instant,
          }
        : {
            opacity: 0,
            y: 4,
            scale: 0.985,
            pointerEvents: 'none' as const,
            transition: {
              duration: 0.125,
              ease: easeStandard,
            },
          },
      transition: reduced
        ? velaMotion.instant
        : {
            opacity: { duration: 0.15, ease: easeCalm },
            y: velaMotion.spring.smooth,
            scale: velaMotion.spring.smooth,
          },
    },
  }
}

/** Prevents a pointerdown from the gesture that reopened an exiting dialog from dismissing it. */
export function isStaleOutsidePointer(
  event: { detail: { originalEvent: { timeStamp: number } } },
  openedAt: number,
): boolean {
  const ts = event.detail.originalEvent.timeStamp
  return ts > 0 && ts <= openedAt
}

/** Native Vela dialog on Radix primitives: unblurred scrim fades, surface rises with critically damped settle. */
export function DialogContent({
  title,
  description,
  children,
  className,
  onEscapeKeyDown,
  onPointerDownOutside,
  ...props
}: DialogContentProps) {
  const open = useContext(OpenContext)
  const reduced = useReducedMotion() ?? false
  const wasOpenRef = useRef(false)
  const openedAtRef = useRef(0)
  if (open && !wasOpenRef.current) openedAtRef.current = performance.now()
  wasOpenRef.current = Boolean(open)
  const handleEscape: NonNullable<DialogContentProps['onEscapeKeyDown']> = (
    event,
  ) => {
    escapeClosesPopoverFirst(event)
    onEscapeKeyDown?.(event)
  }
  const handlePointerDownOutside: NonNullable<
    DialogContentProps['onPointerDownOutside']
  > = (event) => {
    if (isStaleOutsidePointer(event, openedAtRef.current)) {
      event.preventDefault()
      return
    }
    onPointerDownOutside?.(event)
  }
  const classes = cn(DIALOG_CONTENT_CLASS, className)
  const inner = (
    <>
      <header className="flex items-start justify-between gap-4">
        <div className="flex min-w-0 flex-col gap-1">
          <DialogPrimitive.Title className="m-0 text-[15px] leading-[1.3] font-semibold tracking-[-0.015em] text-balance text-ink">
            {title}
          </DialogPrimitive.Title>
          {description ? (
            <DialogPrimitive.Description className="m-0 text-[length:var(--vela-text-sm)] leading-[1.45] text-muted">
              {description}
            </DialogPrimitive.Description>
          ) : null}
        </div>
        <DialogPrimitive.Close
          className="-mt-0.5 -mr-1 grid size-6 flex-none place-items-center rounded-[var(--vela-radius-round)] border-0 bg-transparent p-0 text-muted cursor-default hover:bg-fill-quiet hover:text-ink active:bg-surface-active"
          aria-label="Close dialog"
        >
          <X size={16} aria-hidden="true" />
        </DialogPrimitive.Close>
      </header>
      <div className="flex flex-col gap-4">{children}</div>
    </>
  )

  if (open === null) {
    return (
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className={DIALOG_OVERLAY_CLASS} />
        <DialogPrimitive.Content
          {...props}
          className={classes}
          onEscapeKeyDown={handleEscape}
        >
          {inner}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    )
  }

  const preset = dialogMotion(reduced)

  return (
    <AnimatePresence>
      {open ? (
        <DialogPrimitive.Portal key="dialog" forceMount>
          <DialogPrimitive.Overlay asChild forceMount>
            <motion.div className={DIALOG_OVERLAY_CLASS} {...preset.overlay} />
          </DialogPrimitive.Overlay>
          <DialogPrimitive.Content
            {...props}
            onEscapeKeyDown={handleEscape}
            onPointerDownOutside={handlePointerDownOutside}
            asChild
            forceMount
          >
            <motion.div className={classes} {...preset.content}>
              {inner}
            </motion.div>
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      ) : null}
    </AnimatePresence>
  )
}
