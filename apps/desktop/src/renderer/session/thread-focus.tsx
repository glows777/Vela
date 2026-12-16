import * as DialogPrimitive from '@radix-ui/react-dialog'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { type ReactNode, useRef } from 'react'
import { DISMISS_SLASH_EVENT } from '../components/composer.tsx'
import { escapeClosesPopoverFirst } from '../ui/dialog.tsx'
import { velaMotion } from '../ui/motion.ts'
import styles from './thread-focus.module.css'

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
    if (!(target instanceof Node && slashHost.contains(target))) {
      slashHost.dispatchEvent(new CustomEvent(DISMISS_SLASH_EVENT))
    }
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
  const reduced = useReducedMotion() ?? false
  const sheet = useRef<HTMLDivElement>(null)
  return (
    <DialogPrimitive.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
    >
      <AnimatePresence>
        {open ? (
          <DialogPrimitive.Portal key="thread-focus" forceMount>
            <DialogPrimitive.Overlay asChild forceMount>
              <motion.div
                className={styles.overlay}
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{
                  duration: reduced ? 0 : velaMotion.duration.quick,
                  ease: [...velaMotion.ease.out],
                }}
              />
            </DialogPrimitive.Overlay>
            <DialogPrimitive.Content
              asChild
              forceMount
              aria-describedby={undefined}
              onEscapeKeyDown={(event) =>
                handleSheetEscape(event, sheet.current)
              }
              onOpenAutoFocus={(event) => {
                event.preventDefault()
                const input = sheet.current?.querySelector<HTMLElement>(
                  '[data-approval-kind="question"] input:not(:disabled), textarea:not(:disabled)',
                )
                const target = input ?? sheet.current
                target?.focus()
              }}
            >
              <motion.div
                ref={sheet}
                tabIndex={-1}
                className={styles.sheet}
                initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.96 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={
                  reduced
                    ? { opacity: 0 }
                    : {
                        opacity: 0,
                        scale: 0.98,
                        transition: { duration: velaMotion.duration.micro },
                      }
                }
                transition={{
                  duration: reduced ? 0 : velaMotion.duration.dialog,
                  ease: [...velaMotion.ease.out],
                }}
              >
                {/* Names the dialog without a second heading: the header's own title is the heading. */}
                <DialogPrimitive.Title asChild>
                  <span className={styles.srOnly}>{title}</span>
                </DialogPrimitive.Title>
                {children}
              </motion.div>
            </DialogPrimitive.Content>
          </DialogPrimitive.Portal>
        ) : null}
      </AnimatePresence>
    </DialogPrimitive.Root>
  )
}
