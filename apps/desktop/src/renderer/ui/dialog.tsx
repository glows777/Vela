import * as DialogPrimitive from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import {
  AnimatePresence,
  motion,
  type Transition,
  useReducedMotion,
} from 'motion/react'
import type { ComponentPropsWithoutRef, ReactNode } from 'react'
import { createContext, useCallback, useContext, useState } from 'react'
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

/** Native Vela dialog on Radix primitives: scrim fades, surface scales from 0.98 at quick ease-out. */
export function DialogContent({
  title,
  description,
  children,
  className,
  onEscapeKeyDown,
  ...props
}: DialogContentProps) {
  const open = useContext(OpenContext)
  const reduced = useReducedMotion() ?? false
  const handleEscape: NonNullable<DialogContentProps['onEscapeKeyDown']> = (
    event,
  ) => {
    escapeClosesPopoverFirst(event)
    onEscapeKeyDown?.(event)
  }
  const classes = cn(DIALOG_CONTENT_CLASS, className)
  const inner = (
    <>
      <header className="flex items-start justify-between gap-4">
        <div className="flex min-w-0 flex-col gap-1">
          <DialogPrimitive.Title className="m-0 text-[15px] leading-[1.3] font-semibold tracking-[-0.01em] text-ink">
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

  const transition: Transition = reduced
    ? { duration: 0 }
    : {
        duration: velaMotion.duration.dialog,
        ease: [...velaMotion.ease.out],
      }

  return (
    <AnimatePresence>
      {open ? (
        <DialogPrimitive.Portal key="dialog" forceMount>
          <DialogPrimitive.Overlay asChild forceMount>
            <motion.div
              className={DIALOG_OVERLAY_CLASS}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={
                reduced
                  ? { duration: 0 }
                  : {
                      duration: velaMotion.duration.micro,
                      ease: [...velaMotion.ease.out],
                    }
              }
            />
          </DialogPrimitive.Overlay>
          <DialogPrimitive.Content
            {...props}
            onEscapeKeyDown={handleEscape}
            asChild
            forceMount
          >
            <motion.div
              className={classes}
              initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.965 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0 }}
              transition={transition}
            >
              {inner}
            </motion.div>
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      ) : null}
    </AnimatePresence>
  )
}
