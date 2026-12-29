import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useState,
} from 'react'
import { useDialogPresence } from '../ui/dialog.tsx'
import { hasUnmanagedOpenDialog, useOverlayLayer } from '../ui/overlay-stack.ts'

const EDGE_MARGIN = 12

export interface AnchoredPopoverPosition {
  readonly left: number
  readonly top: number
  readonly origin: string
}

/**
 * Shared viewport-clamped anchored popover positioning, overlay-layer Escape
 * dismissal, outside pointer dismissal, and CSS exit presence for Usage popovers.
 */
export function useUsageAnchoredPopover({
  id,
  open,
  onOpenChange,
  triggerRef,
  panelRef,
  width,
  estHeight,
  align = 'right',
  extraOpenerSelector,
}: {
  id: string
  open: boolean
  onOpenChange: (open: boolean) => void
  triggerRef: RefObject<HTMLButtonElement | null>
  panelRef: RefObject<HTMLDivElement | null>
  width: number
  estHeight: number
  align?: 'left' | 'right'
  extraOpenerSelector?: string
}) {
  const { present, contentRef } = useDialogPresence(open, 105)
  const [pos, setPos] = useState<AnchoredPopoverPosition>({
    left: EDGE_MARGIN,
    top: 72,
    origin: align === 'right' ? 'top right' : 'top left',
  })

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current
    if (!trigger || typeof window === 'undefined') return
    const rect = trigger.getBoundingClientRect()
    const panelW = Math.min(width, window.innerWidth - EDGE_MARGIN * 2)
    const panelH = panelRef.current?.offsetHeight || estHeight
    const preferredLeft = align === 'right' ? rect.right - panelW : rect.left
    const left = Math.max(
      EDGE_MARGIN,
      Math.min(preferredLeft, window.innerWidth - panelW - EDGE_MARGIN),
    )
    const originX =
      align === 'right'
        ? preferredLeft < EDGE_MARGIN
          ? 'left'
          : 'right'
        : preferredLeft + panelW > window.innerWidth - EDGE_MARGIN
          ? 'right'
          : 'left'
    const belowTop = rect.bottom + 6
    const fitsBelow = belowTop + panelH <= window.innerHeight - EDGE_MARGIN
    const top = fitsBelow
      ? belowTop
      : Math.max(
          EDGE_MARGIN,
          Math.min(
            rect.top - panelH - 6,
            window.innerHeight - panelH - EDGE_MARGIN,
          ),
        )
    const originY = fitsBelow ? 'top' : 'bottom'
    setPos({ left, top, origin: `${originY} ${originX}` })
  }, [triggerRef, panelRef, width, estHeight, align])

  useLayoutEffect(() => {
    if (!open) return
    updatePosition()
    panelRef.current?.focus({ preventScroll: true })
  }, [open, updatePosition, panelRef])

  useOverlayLayer({
    id,
    kind: 'popover',
    active: open,
    blocksAppShortcuts: false,
    canDismiss: () => !hasUnmanagedOpenDialog(),
    onDismiss: () => {
      onOpenChange(false)
      triggerRef.current?.focus()
    },
  })

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Element | null
      if (!target) return
      if (
        panelRef.current?.contains(target) ||
        triggerRef.current?.contains(target) ||
        (extraOpenerSelector && target.closest(extraOpenerSelector))
      ) {
        return
      }
      onOpenChange(false)
    }
    const onReposition = () => updatePosition()
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('resize', onReposition)
    window.addEventListener('scroll', onReposition, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('resize', onReposition)
      window.removeEventListener('scroll', onReposition, true)
    }
  }, [
    open,
    onOpenChange,
    updatePosition,
    triggerRef,
    panelRef,
    extraOpenerSelector,
  ])

  const setMergedPanelRef = useCallback(
    (node: HTMLDivElement | null) => {
      panelRef.current = node
      contentRef(node)
    },
    [panelRef, contentRef],
  )

  return { present, pos, setMergedPanelRef }
}
