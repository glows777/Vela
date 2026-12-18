import * as DialogPrimitive from '@radix-ui/react-dialog'
import { type ReactNode, useCallback, useRef } from 'react'
import { DISMISS_SLASH_EVENT } from '../components/composer.tsx'
import { cn } from '../ui/cn.ts'
import {
  escapeClosesPopoverFirst,
  isStaleOutsidePointer,
  useDialogPresence,
} from '../ui/dialog.tsx'
import { styles } from './thread-focus-styles.ts'

/** Escape in the sheet: popovers and open slash menu first, never while composing or inside inline rename. */
function handleSheetEscape(event: KeyboardEvent, sheet: HTMLDivElement | null) {
  if (event.isComposing || event.key === 'Process') {
    event.preventDefault()
    return
  }
  const target = event.target
  if (
    target instanceof Element &&
    target.closest('[data-inline-rename="true"]')
  ) {
    event.preventDefault()
    return
  }
  escapeClosesPopoverFirst(event)
  if (event.defaultPrevented) return
  const slashHost = sheet?.querySelector<HTMLElement>(
    '[data-slash-open="true"]',
  )
  if (slashHost) {
    event.preventDefault()
    slashHost.dispatchEvent(new CustomEvent(DISMISS_SLASH_EVENT))
  }
}

/**
 * A Thread enlarged in place: the drawer's expand button lifts the same conversation into a
 * large sheet over the project, and closing it puts the Thread back in the drawer.
 */
export function ThreadFocus({
  open,
  title,
  onClose,
  children,
}: {
  open: boolean
  title: string
  onClose: () => void
  children: ReactNode
}) {
  const { present, contentRef } = useDialogPresence(open, 120)
  const sheet = useRef<HTMLDivElement | null>(null)
  const lastTitleRef = useRef(title)
  const lastChildrenRef = useRef<ReactNode>(children)
  if (open) {
    lastTitleRef.current = title
    lastChildrenRef.current = children
  }
  const wasOpenRef = useRef(false)
  const openedAtRef = useRef(0)
  if (open && !wasOpenRef.current) openedAtRef.current = performance.now()
  wasOpenRef.current = open

  const setSheetRef = useCallback(
    (node: HTMLDivElement | null) => {
      sheet.current = node
      contentRef(node)
    },
    [contentRef],
  )

  return (
    <DialogPrimitive.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
    >
      {present ? (
        <DialogPrimitive.Portal forceMount>
          <DialogPrimitive.Overlay
            className={cn('vela-dialog-overlay', styles.overlay)}
            forceMount
          />
          <DialogPrimitive.Content
            ref={setSheetRef}
            tabIndex={-1}
            className={cn('vela-sheet-content', styles.sheet)}
            forceMount
            aria-describedby={undefined}
            onEscapeKeyDown={(event) => handleSheetEscape(event, sheet.current)}
            onPointerDownOutside={(event) => {
              if (isStaleOutsidePointer(event, openedAtRef.current)) {
                event.preventDefault()
              }
            }}
            onOpenAutoFocus={(event) => {
              event.preventDefault()
              const input = sheet.current?.querySelector<HTMLElement>(
                '[data-approval-kind="question"] input:not(:disabled), textarea:not(:disabled)',
              )
              const target = input ?? sheet.current
              target?.focus()
            }}
          >
            {/* Names the dialog without a second heading: the header's own title is the heading. */}
            <DialogPrimitive.Title asChild>
              <span className={styles.srOnly}>
                {open ? title : lastTitleRef.current}
              </span>
            </DialogPrimitive.Title>
            {open ? children : lastChildrenRef.current}
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      ) : null}
    </DialogPrimitive.Root>
  )
}
