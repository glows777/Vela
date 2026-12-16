import * as DialogPrimitive from '@radix-ui/react-dialog'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { type ReactNode, useRef } from 'react'
import { DISMISS_SLASH_EVENT } from '../components/composer.tsx'
import {
  escapeClosesPopoverFirst,
  isStaleOutsidePointer,
} from '../ui/dialog.tsx'
import { velaMotion } from '../ui/motion.ts'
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
  const reduced = useReducedMotion() ?? false
  const sheet = useRef<HTMLDivElement>(null)
  const wasOpenRef = useRef(false)
  const openedAtRef = useRef(0)
  if (open && !wasOpenRef.current) openedAtRef.current = performance.now()
  wasOpenRef.current = open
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
                animate={{ opacity: 1, pointerEvents: 'auto' }}
                exit={{
                  opacity: 0,
                  pointerEvents: 'none',
                  transition: reduced
                    ? velaMotion.instant
                    : { duration: 0.12, ease: [...velaMotion.ease.standard] },
                }}
                transition={
                  reduced
                    ? velaMotion.instant
                    : { duration: 0.15, ease: [...velaMotion.ease.calm] }
                }
              />
            </DialogPrimitive.Overlay>
            <DialogPrimitive.Content
              asChild
              forceMount
              aria-describedby={undefined}
              onEscapeKeyDown={(event) =>
                handleSheetEscape(event, sheet.current)
              }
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
              <motion.div
                ref={sheet}
                tabIndex={-1}
                className={styles.sheet}
                initial={
                  reduced ? { opacity: 0 } : { opacity: 0, y: 10, scale: 0.965 }
                }
                animate={{ opacity: 1, y: 0, scale: 1, pointerEvents: 'auto' }}
                exit={
                  reduced
                    ? {
                        opacity: 0,
                        pointerEvents: 'none',
                        transition: velaMotion.instant,
                      }
                    : {
                        opacity: 0,
                        y: 5,
                        scale: 0.985,
                        pointerEvents: 'none',
                        transition: {
                          duration: 0.12,
                          ease: [...velaMotion.ease.standard],
                        },
                      }
                }
                transition={
                  reduced
                    ? velaMotion.instant
                    : {
                        opacity: {
                          duration: 0.15,
                          ease: [...velaMotion.ease.calm],
                        },
                        y: velaMotion.spring.smooth,
                        scale: velaMotion.spring.smooth,
                      }
                }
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
