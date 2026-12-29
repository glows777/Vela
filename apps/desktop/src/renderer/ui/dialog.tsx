import * as DialogPrimitive from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import { useReducedMotion } from 'motion/react'
import type { ComponentPropsWithoutRef, ReactNode, RefObject } from 'react'
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react'
import { useI18n } from '../i18n.tsx'
import { cn } from './cn.ts'
import {
  escapeClosesPopoverFirst,
  hasUnmanagedOpenDialog,
  useOverlayLayer,
} from './overlay-stack.ts'

const DialogContext = createContext<{
  open: boolean
  setOpen: (next: boolean) => void
} | null>(null)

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
    <DialogContext.Provider value={{ open, setOpen }}>
      <DialogPrimitive.Root {...props} open={open} onOpenChange={setOpen} />
    </DialogContext.Provider>
  )
}

export const DialogTrigger = DialogPrimitive.Trigger
export const DialogClose = DialogPrimitive.Close

export interface DialogContentProps
  extends ComponentPropsWithoutRef<typeof DialogPrimitive.Content> {
  title: string
  description?: string
  bodyClassName?: string
  children: ReactNode
}

const DIALOG_OVERLAY_CLASS = 'vela-dialog-overlay fixed inset-0 z-50 bg-scrim'
const DIALOG_CONTENT_CLASS =
  'vela-dialog-content fixed top-1/2 left-1/2 z-51 flex max-h-[calc(100dvh-48px)] w-[min(480px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 flex-col gap-4 overflow-y-auto rounded-dialog border-0 bg-paper p-5 text-ink shadow-dialog focus:outline-none'

function isReducedMotionActive(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  )
}

/**
 * Keeps a Radix Portal mounted briefly while `[data-state="closed"]` CSS transitions run,
 * then guarantees unmount via `transitionend` + a hard deadline timer so a closed dialog
 * can never stall in the DOM (fixes #983).
 */
export function useDialogPresence(open: boolean, exitMs = 125) {
  const reduced = useReducedMotion() ?? false
  const [present, setPresent] = useState(open)
  const [trackedOpen, setTrackedOpen] = useState(open)
  const contentElRef = useRef<HTMLElement | null>(null)

  if (trackedOpen !== open) {
    setTrackedOpen(open)
    if (open) {
      setPresent(true)
    } else if (reduced || isReducedMotionActive()) {
      setPresent(false)
    }
  }

  useEffect(() => {
    if (open) {
      setPresent(true)
      return
    }
    if (!present) return
    if (reduced || isReducedMotionActive()) {
      setPresent(false)
      return
    }
    let finished = false
    const finish = () => {
      if (finished) return
      finished = true
      setPresent(false)
    }
    const el = contentElRef.current
    const onEnd = (event: TransitionEvent) => {
      if (event.target === el && event.propertyName === 'opacity') {
        finish()
      }
    }
    el?.addEventListener('transitionend', onEnd)
    const timer = setTimeout(finish, exitMs + 35)
    return () => {
      finished = true
      el?.removeEventListener('transitionend', onEnd)
      clearTimeout(timer)
    }
  }, [open, present, reduced, exitMs])

  const contentRef = useCallback((node: HTMLElement | null) => {
    contentElRef.current = node
  }, [])

  return { present: open || present, contentRef }
}

/**
 * Retains the last non-null modal payload while `useDialogPresence` runs the
 * `125ms` `[data-state="closed"]` CSS exit transition, clearing the snapshot
 * immediately once unmounted.
 */
export function useRetainedDialogPresence<T>(value: T | null, exitMs = 125) {
  const [retained, setRetained] = useState<T | null>(value)
  if (value !== null && value !== retained) {
    setRetained(value)
  }
  const open = value !== null
  const { present, contentRef } = useDialogPresence(open, exitMs)
  if (!open && !present && retained !== null) {
    setRetained(null)
  }
  return {
    open,
    present,
    activeValue: value ?? (present ? retained : null),
    contentRef,
  }
}

/** Dismisses an anchored non-modal popover on outside `mousedown` or `Escape` via OverlayLayerStack. */
export function usePopoverDismiss(
  open: boolean,
  wrapRef: RefObject<HTMLElement | null>,
  onClose: () => void,
  _options?: { stopEscapePropagation?: boolean },
): void {
  const popoverId = useId()
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useOverlayLayer({
    id: `popover-${popoverId}`,
    kind: 'popover',
    active: open,
    blocksAppShortcuts: false,
    canDismiss: () => !hasUnmanagedOpenDialog(),
    onDismiss: () => onCloseRef.current(),
  })

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent) => {
      if (
        wrapRef.current &&
        event.target instanceof Node &&
        !wrapRef.current.contains(event.target)
      ) {
        onCloseRef.current()
      }
    }
    window.addEventListener('mousedown', onPointerDown)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
    }
  }, [open, wrapRef])
}

/** Convenience state + presence + outside/Escape dismissal hook for anchored non-modal popovers. */
export function useAnchoredPopover(exitMs = 105) {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const { present, contentRef } = useDialogPresence(open, exitMs)
  usePopoverDismiss(open, wrapRef, () => setOpen(false))
  return { open, setOpen, wrapRef, present, contentRef }
}

/** Prevents a pointerdown from the gesture that reopened an exiting dialog from dismissing it. */
function isStaleOutsidePointer(
  event: { detail: { originalEvent: { timeStamp: number } } },
  openedAt: number,
): boolean {
  const ts = event.detail.originalEvent.timeStamp
  return ts > 0 && ts <= openedAt
}

/**
 * Returns true while a CJK/IME composition is active (`compositionstart`..`compositionend`,
 * `isComposing`, `key === 'Process'`, or macOS Chromium `keyCode === 229`) so Enter/Escape
 * never prematurely confirm actions or dismiss dialogs.
 */
export function isImeComposingKeyEvent(
  event: {
    isComposing?: boolean
    key?: string
    keyCode?: number
    nativeEvent?: { isComposing?: boolean; keyCode?: number }
  },
  composing = false,
): boolean {
  return (
    composing ||
    Boolean(event.isComposing) ||
    Boolean(event.nativeEvent?.isComposing) ||
    event.key === 'Process' ||
    event.keyCode === 229 ||
    event.nativeEvent?.keyCode === 229
  )
}

/** Shared Radix Content focus, stale-pointer, and IME-safe Escape handlers for search dialogs. */
export function buildSearchDialogContentHandlers(opts: {
  inputRef: RefObject<HTMLInputElement | null>
  openedAtRef: RefObject<number>
  composingRef: RefObject<boolean>
  onEscape?: (event: KeyboardEvent) => void
  onCloseAutoFocus?: () => void
}): Pick<
  ComponentPropsWithoutRef<typeof DialogPrimitive.Content>,
  | 'onOpenAutoFocus'
  | 'onCloseAutoFocus'
  | 'onPointerDownOutside'
  | 'onEscapeKeyDown'
> {
  return {
    onOpenAutoFocus: (event) => {
      event.preventDefault()
      opts.inputRef.current?.focus()
    },
    ...(opts.onCloseAutoFocus
      ? {
          onCloseAutoFocus: (event) => {
            event.preventDefault()
            opts.onCloseAutoFocus?.()
          },
        }
      : {}),
    onPointerDownOutside: (event) => {
      if (isStaleOutsidePointer(event, opts.openedAtRef.current)) {
        event.preventDefault()
      }
    },
    onEscapeKeyDown: (event) => {
      if (isImeComposingKeyEvent(event, opts.composingRef.current)) {
        event.preventDefault()
        return
      }
      opts.onEscape?.(event)
    },
  }
}

/** Native Vela dialog on Radix primitives: unblurred scrim fades, surface rises with critically damped settle. */
export function DialogContent({
  title,
  description,
  bodyClassName,
  children,
  className,
  onEscapeKeyDown,
  onPointerDownOutside,
  ...props
}: DialogContentProps) {
  const { t } = useI18n()
  const overlayId = useId()
  const dialog = useContext(DialogContext)
  const open = dialog ? dialog.open : null
  const { present, contentRef } = useDialogPresence(Boolean(open), 125)
  const wasOpenRef = useRef(false)
  const openedAtRef = useRef(0)
  if (open && !wasOpenRef.current) openedAtRef.current = performance.now()
  wasOpenRef.current = Boolean(open)
  useOverlayLayer({
    id: `dialog-${overlayId}`,
    kind: 'dialog',
    active: open === null ? true : open,
    blocksAppShortcuts: true,
    passthroughEscape: open === null,
    canDismiss: (event) => {
      if (onEscapeKeyDown) {
        onEscapeKeyDown(event)
        return !event.defaultPrevented
      }
      return true
    },
    onDismiss: () => {
      dialog?.setOpen(false)
    },
  })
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
          aria-label={t('common.dialog.close')}
        >
          <X size={16} aria-hidden="true" />
        </DialogPrimitive.Close>
      </header>
      <div className={cn('flex flex-col gap-4', bodyClassName)}>{children}</div>
    </>
  )

  if (open === null) {
    return (
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className={DIALOG_OVERLAY_CLASS} />
        <DialogPrimitive.Content
          {...props}
          data-overlay-layer="dialog"
          className={classes}
          onEscapeKeyDown={handleEscape}
        >
          {inner}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    )
  }

  if (!present) return null

  return (
    <DialogPrimitive.Portal forceMount>
      <DialogPrimitive.Overlay className={DIALOG_OVERLAY_CLASS} forceMount />
      <DialogPrimitive.Content
        {...props}
        ref={contentRef}
        data-overlay-layer="dialog"
        className={classes}
        onEscapeKeyDown={handleEscape}
        onPointerDownOutside={handlePointerDownOutside}
        forceMount
      >
        {inner}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  )
}
