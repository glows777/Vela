/**
 * Shared shell and width-persistence hook for resizable right-hand drawers
 * (`SessionInspector`, `ThreadsDrawer`, and `HerdrChatDrawer`).
 */

import { type HTMLMotionProps, motion, useReducedMotion } from 'motion/react'
import {
  forwardRef,
  type HTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from 'react'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { velaMotion } from '../ui/motion.ts'

type RightDrawerResizerProps = {
  tabIndex: number
  'aria-orientation': 'vertical'
  'aria-valuemin': number
  'aria-valuemax': number
  'aria-valuenow': number
  title: string
  onPointerDown: (event: ReactPointerEvent<HTMLHRElement>) => void
  onDoubleClick: () => void
  onKeyDown: (event: ReactKeyboardEvent<HTMLHRElement>) => void
}

type SavedWidthLoad = {
  width: number | null
  error: string | null
}

type UseResizableRightDrawerOptions = {
  /** Observe a container element via `ResizeObserver`; omits to track `window.innerWidth`. */
  containerRef?: RefObject<HTMLElement | null>
  /** Breakpoint below which the drawer switches to overlay mode and hides the resize handle. */
  overlayBreakpoint?: number
  /** Whether the drawer is currently open/mounted for drag lifecycle cleanup. */
  active?: boolean
  /** Whether the drawer is expanded to full width (disables resizing and forces `isWide`). */
  maximized?: boolean
  /** Width threshold (`px`) at or above which `isWide` becomes true. */
  wideBreakpoint?: number
  /** Keyboard resize increment in pixels (`ArrowLeft` / `ArrowRight`). */
  keyStep?: number
  /** Only persist width on `pointerup` when the pointer actually moved horizontally. */
  saveOnlyOnMove?: boolean
  loadWidth: () => SavedWidthLoad
  saveWidth: (width: number | null) => string | null
  resolveWidth: (
    savedWidth: number | null,
    containerWidth: number | undefined,
  ) => number
  maxWidth: (containerWidth: number | undefined) => number
  minWidth: number | ((maxWidth: number) => number)
}

export function useResizableRightDrawer({
  containerRef,
  overlayBreakpoint,
  active = true,
  maximized = false,
  wideBreakpoint,
  keyStep = 24,
  saveOnlyOnMove = false,
  loadWidth,
  saveWidth,
  resolveWidth,
  maxWidth,
  minWidth,
}: UseResizableRightDrawerOptions) {
  const { t } = useI18n()
  const [viewportWidth, setViewportWidth] = useState<number | undefined>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1280,
  )
  const [containerWidth, setContainerWidth] = useState<number | undefined>(
    () =>
      containerRef
        ? undefined
        : typeof window !== 'undefined'
          ? window.innerWidth
          : 1280,
  )
  const [initialSaved] = useState(() => loadWidth())
  const [savedWidth, setSavedWidth] = useState<number | null>(
    initialSaved.width,
  )
  const [storageError, setStorageError] = useState<string | null>(
    initialSaved.error,
  )
  const [dragging, setDragging] = useState(false)
  const dragCleanupRef = useRef<(() => void) | undefined>(undefined)

  useEffect(() => {
    if (containerRef) {
      const node = containerRef.current
      if (!node) return
      const update = () => {
        const width = Math.round(node.getBoundingClientRect().width)
        if (width > 0) setContainerWidth(width)
      }
      update()
      if (typeof ResizeObserver === 'undefined') return
      const observer = new ResizeObserver(update)
      observer.observe(node)
      return () => observer.disconnect()
    }
    const onResize = () => {
      setContainerWidth(window.innerWidth)
      setViewportWidth(window.innerWidth)
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [containerRef])

  useEffect(() => {
    if (!containerRef || overlayBreakpoint === undefined) return
    const onResize = () => setViewportWidth(window.innerWidth)
    onResize()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [containerRef, overlayBreakpoint])

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.()
    }
  }, [])

  const overlayMeasure = containerRef ? viewportWidth : containerWidth
  const isOverlay =
    overlayBreakpoint !== undefined &&
    overlayMeasure !== undefined &&
    overlayMeasure <= overlayBreakpoint
  const resizeDisabled = !active || maximized || isOverlay

  useEffect(() => {
    if (resizeDisabled) {
      dragCleanupRef.current?.()
      setDragging(false)
    }
  }, [resizeDisabled])

  const upperWidth = maxWidth(containerWidth)
  const lowerWidth =
    typeof minWidth === 'function' ? minWidth(upperWidth) : minWidth
  const width = resolveWidth(savedWidth, containerWidth)
  const isWide =
    maximized ||
    (!isOverlay && wideBreakpoint !== undefined && width >= wideBreakpoint)

  const getLiveContainerWidth = () =>
    containerRef
      ? containerRef.current?.getBoundingClientRect().width || containerWidth
      : typeof window !== 'undefined'
        ? window.innerWidth
        : containerWidth

  const resetWidth = () => {
    setSavedWidth(null)
    setStorageError(saveWidth(null))
  }

  const beginDrag = (event: ReactPointerEvent<HTMLHRElement>) => {
    if (resizeDisabled || event.button !== 0) return
    event.preventDefault()
    dragCleanupRef.current?.()
    const startX = event.clientX
    const startWidth = width
    let latestWidth = startWidth
    let moved = false
    setDragging(true)

    const onMove = (moveEvent: PointerEvent) => {
      if (saveOnlyOnMove && moveEvent.clientX === startX && !moved) return
      moved = true
      latestWidth = resolveWidth(
        startWidth + (startX - moveEvent.clientX),
        getLiveContainerWidth(),
      )
      setSavedWidth(latestWidth)
    }

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      dragCleanupRef.current = undefined
    }

    const onUp = () => {
      cleanup()
      setDragging(false)
      if (!saveOnlyOnMove || moved) {
        setStorageError(saveWidth(latestWidth))
      }
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    dragCleanupRef.current = cleanup
  }

  const handleResizerKeyDown = (event: ReactKeyboardEvent<HTMLHRElement>) => {
    if (resizeDisabled) return
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      const delta = event.key === 'ArrowLeft' ? keyStep : -keyStep
      const next = resolveWidth(width + delta, getLiveContainerWidth())
      setSavedWidth(next)
      setStorageError(saveWidth(next))
    } else if (event.key === 'Home') {
      event.preventDefault()
      resetWidth()
    }
  }

  const resizerProps: RightDrawerResizerProps = {
    tabIndex: 0,
    'aria-orientation': 'vertical',
    'aria-valuemin': lowerWidth,
    'aria-valuemax': upperWidth,
    'aria-valuenow': width,
    title: t('common.drawer.resizeTitle'),
    onPointerDown: beginDrag,
    onDoubleClick: resetWidth,
    onKeyDown: handleResizerKeyDown,
  }

  return {
    width,
    isOverlay,
    isWide,
    dragging,
    storageError,
    dismissStorageError: () => setStorageError(null),
    resizerHidden: resizeDisabled,
    resizerProps,
  }
}

type ResizableRightDrawerProps = Omit<
  HTMLAttributes<HTMLElement>,
  'children' | 'onAnimationStart' | 'onDrag' | 'onDragStart' | 'onDragEnd'
> & {
  [key: `data-${string}`]: string | undefined
  animated?: boolean
  width?: number
  resizerHidden: boolean
  resizerLabel: string
  resizerClassName: string
  resizerDraggingClassName: string
  dragging: boolean
  resizerProps: RightDrawerResizerProps
  children: ReactNode
}

export const ResizableRightDrawer = forwardRef<
  HTMLElement,
  ResizableRightDrawerProps
>(function ResizableRightDrawer(
  {
    animated = false,
    width,
    style,
    resizerHidden,
    resizerLabel,
    resizerClassName,
    resizerDraggingClassName,
    dragging,
    resizerProps,
    children,
    ...rest
  },
  ref,
) {
  const reduced = useReducedMotion() ?? false
  const mergedStyle =
    width !== undefined
      ? { width, ...style }
      : style !== undefined
        ? style
        : undefined
  const resizer = !resizerHidden ? (
    <hr
      {...resizerProps}
      aria-label={resizerLabel}
      className={cn(resizerClassName, dragging && resizerDraggingClassName)}
    />
  ) : null

  if (animated) {
    const motionProps: Pick<
      HTMLMotionProps<'aside'>,
      'initial' | 'animate' | 'exit' | 'transition'
    > = {
      initial: reduced ? { opacity: 0 } : { opacity: 0, x: 20 },
      animate: { opacity: 1, x: 0, pointerEvents: 'unset' },
      exit: reduced
        ? {
            opacity: 0,
            pointerEvents: 'none',
            transition: velaMotion.instant,
          }
        : {
            opacity: 0,
            x: 14,
            pointerEvents: 'none',
            transition: {
              duration: velaMotion.duration.exit,
              ease: [...velaMotion.ease.standard],
            },
          },
      transition: reduced
        ? velaMotion.instant
        : {
            opacity: { duration: 0.15, ease: [...velaMotion.ease.calm] },
            x: velaMotion.spring.smooth,
          },
    }
    return (
      <motion.aside
        ref={ref}
        data-vela-right-drawer="true"
        style={mergedStyle}
        {...motionProps}
        {...rest}
      >
        {resizer}
        {children}
      </motion.aside>
    )
  }

  return (
    <aside
      ref={ref}
      data-vela-right-drawer="true"
      style={mergedStyle}
      {...rest}
    >
      {resizer}
      {children}
    </aside>
  )
})
