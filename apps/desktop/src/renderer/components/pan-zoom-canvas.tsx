/**
 * Shared interactive `<PanZoomCanvas />` for Mermaid diagrams, SVG/Image
 * artifacts, file previews, and the chat image lightbox.
 *
 * Features:
 * - Natural-size content rendering + smart Fit (`<= 1`) on mount & content change
 * - Trackpad pinch / Cmd+Ctrl wheel cursor-anchored zoom `[25%, 800%]`
 * - Pointer drag pan + two-finger wheel pan + double-click `Fit ↔ 100%`
 * - Focused keyboard shortcuts (`+`/`=`, `-`, `0` Fit, `1` 100%)
 * - Calm translucent bottom-right HUD pill with optional checkerboard, copy & export
 */

import { Download, Grid2x2, Minus, PenLine, Plus } from 'lucide-react'
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { CopyIcon } from '../ui/copy-icon.tsx'
import { useTimedFeedback } from './image-annotate-context.ts'
import {
  computeCenteredTransform,
  computeFitScale,
  PAN_ZOOM_MAX_SCALE,
  PAN_ZOOM_MIN_SCALE,
  PAN_ZOOM_STEP_FACTOR,
  type PanZoomTransform,
  type Size2D,
  toggleDoubleClickZoom,
  wheelScaleFromDelta,
  zoomAtPoint,
} from './pan-zoom-math.ts'

const useIsomorphicLayoutEffect =
  typeof window === 'undefined' ? useEffect : useLayoutEffect

function useObservedSize(
  ref: RefObject<HTMLElement | null>,
  measure: (el: HTMLElement) => Size2D,
): Size2D {
  const [size, setSize] = useState<Size2D>({ width: 0, height: 0 })
  const measureRef = useRef(measure)
  measureRef.current = measure

  useIsomorphicLayoutEffect(() => {
    const node = ref.current
    if (!node) return
    const sync = () => {
      const next = measureRef.current(node)
      setSize((prev) =>
        prev.width === next.width && prev.height === next.height ? prev : next,
      )
    }
    sync()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(sync)
    observer.observe(node)
    return () => observer.disconnect()
  }, [ref])

  return size
}

/** Tracks an `<img>`'s natural pixel dimensions keyed by `src` for `<PanZoomCanvas />`. */
export function useNaturalImageSize(src: string | null | undefined) {
  const [loaded, setLoaded] = useState<{
    src: string
    width: number
    height: number
  } | null>(null)
  const naturalSize: Size2D | null =
    src && loaded && loaded.src === src
      ? { width: loaded.width, height: loaded.height }
      : null
  const onImageLoad = useCallback(
    (event: { currentTarget: HTMLImageElement }) => {
      if (!src) return
      const { naturalWidth, naturalHeight } = event.currentTarget
      if (naturalWidth > 0 && naturalHeight > 0) {
        setLoaded({ src, width: naturalWidth, height: naturalHeight })
      }
    },
    [src],
  )
  return { naturalSize, onImageLoad }
}

export type PanZoomCanvasProps = {
  /** Content rendered at its natural intrinsic size inside the transform layer. */
  children: ReactNode
  /** Optional explicit intrinsic content dimensions (SVG viewBox or img natural size). */
  contentSize?: Size2D | null
  /** Changing this key resets the viewport back to smart Fit when content is ready. */
  resetKey?: string
  /** Surface background class when checkerboard is disabled (defaults to `'bg-canvas'`). */
  surfaceClassName?: string
  /** Shows the theme-aware transparency checkerboard toggle in the HUD pill. */
  allowCheckerboard?: boolean
  /** Initial checkerboard state when `allowCheckerboard` is enabled. */
  defaultCheckerboard?: boolean
  /** Optional Copy Image handler (shows checkmark feedback on success). */
  onCopyImage?: () => Promise<void> | void
  /** Optional custom label/tooltip for Copy Image (defaults to Copy image). */
  copyLabel?: string
  /** Optional Save SVG handler (renders compact SVG export action in HUD). */
  onExportSvg?: () => Promise<boolean | undefined> | boolean | undefined
  /** Optional Save PNG handler (renders compact PNG export action in HUD). */
  onExportPng?: () => Promise<boolean | undefined> | boolean | undefined
  /** Optional Save As handler (renders Save as action in HUD). */
  onSaveAs?: () => Promise<boolean | undefined> | boolean | undefined
  /** Optional Annotate handler (renders Annotate action in HUD). */
  onAnnotate?: () => void
  /** Optional custom label for Annotate button. */
  annotateLabel?: string
  /** Optional accessible label for the interactive viewport. */
  ariaLabel?: string
  /** Optional extra classes on the outer container. */
  className?: string
  /** Optional `data-*` attributes spread on the outer container. */
  dataAttributes?: Readonly<Record<string, string | undefined>>
  /** Viewport padding in px used for smart Fit computation (defaults to 32). */
  fitPadding?: number
}

type DragState = {
  pointerId: number
  startX: number
  startY: number
  startTx: number
  startTy: number
}

const HUD_BTN_BASE =
  'inline-flex items-center justify-center h-[24px] rounded-[var(--vela-radius-sm)] border-0 bg-transparent text-[11px] font-medium leading-none text-muted cursor-default transition-colors duration-micro ease-standard hover:bg-menu-hover hover:text-ink disabled:opacity-35'

export function PanZoomCanvas({
  children,
  contentSize = null,
  resetKey,
  surfaceClassName = 'bg-canvas',
  allowCheckerboard = false,
  defaultCheckerboard = false,
  onCopyImage,
  copyLabel,
  onExportSvg,
  onExportPng,
  onSaveAs,
  onAnnotate,
  annotateLabel,
  ariaLabel,
  className,
  dataAttributes,
  fitPadding = 32,
}: PanZoomCanvasProps) {
  const { t } = useI18n()
  const viewportRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)

  const viewportSize = useObservedSize(viewportRef, (el) => ({
    width: el.clientWidth,
    height: el.clientHeight,
  }))
  const measuredContent = useObservedSize(contentRef, (el) => ({
    width: el.offsetWidth,
    height: el.offsetHeight,
  }))
  const [transform, setTransform] = useState<PanZoomTransform>({
    scale: 1,
    tx: 0,
    ty: 0,
  })
  const [dragging, setDragging] = useState(false)
  const [checkerboard, setCheckerboard] = useState(defaultCheckerboard)
  const [copied, setCopied] = useState(false)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const { feedback, showFeedback, clearFeedback } = useTimedFeedback()

  const transformRef = useRef(transform)
  transformRef.current = transform
  const dragRef = useRef<DragState | null>(null)
  const userInteractedRef = useRef(false)
  const prevResetKeyRef = useRef(resetKey)
  const actionGenRef = useRef(0)
  const mountedRef = useRef(true)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )

  const effectiveContent: Size2D =
    contentSize && contentSize.width > 0 && contentSize.height > 0
      ? contentSize
      : measuredContent

  const viewportSizeRef = useRef(viewportSize)
  viewportSizeRef.current = viewportSize
  const contentSizeRef = useRef(effectiveContent)
  contentSizeRef.current = effectiveContent

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [])

  // Reset transient interaction/feedback state synchronously whenever `resetKey` changes.
  useIsomorphicLayoutEffect(() => {
    if (prevResetKeyRef.current === resetKey) return
    prevResetKeyRef.current = resetKey
    userInteractedRef.current = false
    actionGenRef.current += 1
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current)
      copyTimerRef.current = undefined
    }
    clearFeedback()
    setCopied(false)
    setBusyAction(null)
  }, [resetKey, clearFeedback])

  // Auto-Fit synchronously on mount, resetKey change, or viewport/content resize before manual pan/zoom.
  useIsomorphicLayoutEffect(() => {
    if (userInteractedRef.current) return
    if (
      viewportSize.width <= 0 ||
      viewportSize.height <= 0 ||
      effectiveContent.width <= 0 ||
      effectiveContent.height <= 0
    ) {
      return
    }
    const fit = computeFitScale(viewportSize, effectiveContent, fitPadding)
    const next = computeCenteredTransform(viewportSize, effectiveContent, fit)
    setTransform((prev) =>
      Math.abs(prev.scale - next.scale) < 1e-4 &&
      Math.abs(prev.tx - next.tx) < 0.5 &&
      Math.abs(prev.ty - next.ty) < 0.5
        ? prev
        : next,
    )
  }, [
    resetKey,
    viewportSize.width,
    viewportSize.height,
    effectiveContent.width,
    effectiveContent.height,
    fitPadding,
  ])

  const applyFit = useCallback(() => {
    userInteractedRef.current = false
    const vp = viewportSizeRef.current
    const cs = contentSizeRef.current
    const fit = computeFitScale(vp, cs, fitPadding)
    setTransform(computeCenteredTransform(vp, cs, fit))
  }, [fitPadding])

  const applyActualSize = useCallback(() => {
    userInteractedRef.current = true
    const vp = viewportSizeRef.current
    const cs = contentSizeRef.current
    setTransform(computeCenteredTransform(vp, cs, 1))
  }, [])

  const stepZoom = useCallback((factor: number) => {
    userInteractedRef.current = true
    const vp = viewportSizeRef.current
    const anchor = { x: vp.width / 2, y: vp.height / 2 }
    setTransform((prev) => zoomAtPoint(prev, prev.scale * factor, anchor))
  }, [])

  // Non-passive wheel listener for smooth trackpad pinch zoom and two-finger pan.
  useEffect(() => {
    const node = viewportRef.current
    if (!node) return
    const handleWheel = (event: WheelEvent) => {
      event.preventDefault()
      event.stopPropagation()
      userInteractedRef.current = true
      if (event.ctrlKey || event.metaKey) {
        const rect = node.getBoundingClientRect()
        const anchor = {
          x: event.clientX - rect.left,
          y: event.clientY - rect.top,
        }
        setTransform((prev) =>
          zoomAtPoint(
            prev,
            wheelScaleFromDelta(prev.scale, event.deltaY),
            anchor,
          ),
        )
      } else {
        setTransform((prev) => ({
          scale: prev.scale,
          tx: prev.tx - event.deltaX,
          ty: prev.ty - event.deltaY,
        }))
      }
    }
    node.addEventListener('wheel', handleWheel, { passive: false })
    return () => node.removeEventListener('wheel', handleWheel)
  }, [])

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return
      if (
        event.target instanceof Element &&
        event.target.closest('[data-pan-zoom-hud="true"]')
      ) {
        return
      }
      event.currentTarget.focus({ preventScroll: true })
      try {
        event.currentTarget.setPointerCapture(event.pointerId)
      } catch {
        // Synthetic pointer events in tests may not have an active pointerId.
      }
      dragRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startTx: transformRef.current.tx,
        startTy: transformRef.current.ty,
      }
      setDragging(true)
    },
    [],
  )

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const active = dragRef.current
      if (!active || active.pointerId !== event.pointerId) return
      const dx = event.clientX - active.startX
      const dy = event.clientY - active.startY
      if (Math.hypot(dx, dy) > 2) {
        userInteractedRef.current = true
      }
      setTransform((prev) => ({
        scale: prev.scale,
        tx: active.startTx + dx,
        ty: active.startTy + dy,
      }))
    },
    [],
  )

  const endDrag = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const active = dragRef.current
    if (!active || active.pointerId !== event.pointerId) return
    dragRef.current = null
    setDragging(false)
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      try {
        event.currentTarget.releasePointerCapture(event.pointerId)
      } catch {
        // Ignore if capture was already released.
      }
    }
  }, [])

  const handleDoubleClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if (
        event.target instanceof Element &&
        event.target.closest('[data-pan-zoom-hud="true"]')
      ) {
        return
      }
      const rect = event.currentTarget.getBoundingClientRect()
      const anchor = {
        x: event.clientX - rect.left,
        y: event.clientY - rect.top,
      }
      userInteractedRef.current = true
      setTransform((prev) =>
        toggleDoubleClickZoom(
          prev,
          viewportSizeRef.current,
          contentSizeRef.current,
          anchor,
          fitPadding,
        ),
      )
    },
    [fitPadding],
  )

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return
      const target = event.target
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement
      ) {
        return
      }
      if (event.key === '+' || event.key === '=') {
        event.preventDefault()
        stepZoom(PAN_ZOOM_STEP_FACTOR)
      } else if (event.key === '-' || event.key === '_') {
        event.preventDefault()
        stepZoom(1 / PAN_ZOOM_STEP_FACTOR)
      } else if (event.key === '0') {
        event.preventDefault()
        applyFit()
      } else if (event.key === '1') {
        event.preventDefault()
        applyActualSize()
      }
    },
    [applyActualSize, applyFit, stepZoom],
  )

  const runGuardedAction = useCallback(
    <T,>(
      actionId: string,
      task: () => Promise<T> | T,
      onSuccess: (result: T, gen: number) => void,
    ) => {
      if (busyAction) return
      const gen = actionGenRef.current
      setBusyAction(actionId)
      void Promise.resolve(task())
        .then(
          (result) => {
            if (!mountedRef.current || actionGenRef.current !== gen) return
            onSuccess(result, gen)
          },
          (cause) => {
            if (!mountedRef.current || actionGenRef.current !== gen) return
            showFeedback('error', errorMessage(cause))
          },
        )
        .finally(() => {
          if (mountedRef.current && actionGenRef.current === gen) {
            setBusyAction(null)
          }
        })
    },
    [busyAction, showFeedback],
  )

  const runCopy = useCallback(() => {
    if (!onCopyImage) return
    runGuardedAction('copy', onCopyImage, (_result, gen) => {
      setCopied(true)
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => {
        if (mountedRef.current && actionGenRef.current === gen) {
          setCopied(false)
        }
      }, 1600)
    })
  }, [onCopyImage, runGuardedAction])

  const runSave = useCallback(
    (
      actionId: string,
      fn:
        | (() => Promise<boolean | undefined> | boolean | undefined)
        | undefined,
    ) => {
      if (!fn) return
      runGuardedAction(actionId, fn, (saved) => {
        if (saved !== false) {
          showFeedback('ok', t('artifacts.canvas.saved'))
        }
      })
    },
    [runGuardedAction, showFeedback, t],
  )

  const fitScale = computeFitScale(viewportSize, effectiveContent, fitPadding)
  const percent = Math.round(transform.scale * 100)
  const isAtFit = Math.abs(transform.scale - fitScale) <= 0.02
  const isAtActual = Math.abs(transform.scale - 1) <= 0.02
  const hasExtras = Boolean(
    allowCheckerboard ||
      onCopyImage ||
      onExportSvg ||
      onExportPng ||
      onSaveAs ||
      onAnnotate,
  )
  const resolvedCopyLabel = copyLabel ?? t('artifacts.canvas.copyImage')

  return (
    <div
      ref={viewportRef}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: interactive pan/zoom canvas accepts +, -, 0, 1 keyboard shortcuts
      tabIndex={0}
      role="application"
      aria-label={ariaLabel ?? t('artifacts.canvas.viewportAria')}
      data-pan-zoom-canvas="true"
      data-pan-zoom-scale={transform.scale.toFixed(4)}
      data-pan-zoom-checkerboard-active={checkerboard ? 'true' : undefined}
      {...dataAttributes}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
      onDoubleClick={handleDoubleClick}
      onKeyDown={handleKeyDown}
      className={cn(
        'relative flex-1 min-h-0 size-full overflow-hidden select-none touch-none focus-visible:outline-none',
        dragging ? 'cursor-grabbing' : 'cursor-grab',
        checkerboard ? 'vela-checkerboard' : surfaceClassName,
        className,
      )}
    >
      <div
        ref={contentRef}
        data-pan-zoom-content="true"
        className="absolute top-0 left-0 w-max h-max origin-top-left will-change-transform"
        style={{
          transform: `translate3d(${transform.tx}px, ${transform.ty}px, 0) scale(${transform.scale})`,
        }}
      >
        {children}
      </div>

      {feedback ? (
        <div
          role={feedback.kind === 'error' ? 'alert' : 'status'}
          data-pan-zoom-feedback={feedback.kind}
          className={cn(
            'absolute bottom-11 right-3 z-20 max-w-[280px] truncate rounded-[var(--vela-radius-md)] border border-paper-edge bg-paper/95 px-2.5 py-1 text-[11px] font-medium shadow-tab select-none',
            feedback.kind === 'error' ? 'text-accent-ink' : 'text-teal',
          )}
        >
          {feedback.text}
        </div>
      ) : null}

      <div
        data-pan-zoom-hud="true"
        role="toolbar"
        aria-label={t('artifacts.canvas.controlsAria')}
        onPointerDown={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
        className="absolute bottom-3 right-3 z-20 inline-flex items-center gap-0.5 rounded-[var(--vela-radius-md)] border border-paper-edge bg-paper/92 p-0.5 shadow-tab backdrop-blur-sm select-none"
      >
        <button
          type="button"
          data-pan-zoom-out="true"
          aria-label={t('artifacts.canvas.zoomOut')}
          title={t('artifacts.canvas.zoomOut')}
          disabled={transform.scale <= PAN_ZOOM_MIN_SCALE + 1e-4}
          onClick={() => stepZoom(1 / PAN_ZOOM_STEP_FACTOR)}
          className={cn(HUD_BTN_BASE, 'w-[24px] px-0')}
        >
          <Minus size={12} aria-hidden="true" />
        </button>

        <button
          type="button"
          data-pan-zoom-percent="true"
          aria-label={t('artifacts.canvas.resetZoomAria', { percent })}
          title={t('artifacts.canvas.fitAria')}
          onClick={() => {
            if (isAtFit && fitScale < 0.99) applyActualSize()
            else applyFit()
          }}
          className={cn(
            HUD_BTN_BASE,
            'min-w-[42px] px-1.5 font-mono text-ink tabular-nums',
          )}
        >
          {percent}%
        </button>

        <button
          type="button"
          data-pan-zoom-in="true"
          aria-label={t('artifacts.canvas.zoomIn')}
          title={t('artifacts.canvas.zoomIn')}
          disabled={transform.scale >= PAN_ZOOM_MAX_SCALE - 1e-4}
          onClick={() => stepZoom(PAN_ZOOM_STEP_FACTOR)}
          className={cn(HUD_BTN_BASE, 'w-[24px] px-0')}
        >
          <Plus size={12} aria-hidden="true" />
        </button>

        <button
          type="button"
          data-pan-zoom-fit="true"
          aria-label={t('artifacts.canvas.fitAria')}
          aria-pressed={isAtFit}
          title={t('artifacts.canvas.fitAria')}
          onClick={applyFit}
          className={cn(
            HUD_BTN_BASE,
            'px-2',
            isAtFit &&
              'bg-nav-selected text-on-nav-selected hover:bg-nav-selected hover:text-on-nav-selected',
          )}
        >
          {t('artifacts.canvas.fit')}
        </button>

        <button
          type="button"
          data-pan-zoom-actual="true"
          aria-label={t('artifacts.canvas.actualSizeAria')}
          aria-pressed={isAtActual && !isAtFit}
          title={t('artifacts.canvas.actualSizeAria')}
          onClick={applyActualSize}
          className={cn(
            HUD_BTN_BASE,
            'px-1.5 font-mono tabular-nums',
            isAtActual &&
              !isAtFit &&
              'bg-nav-selected text-on-nav-selected hover:bg-nav-selected hover:text-on-nav-selected',
          )}
        >
          {t('artifacts.canvas.actualSize')}
        </button>

        {hasExtras ? (
          <span
            className="mx-0.5 h-3.5 w-px flex-none bg-hairline"
            aria-hidden="true"
          />
        ) : null}

        {allowCheckerboard ? (
          <button
            type="button"
            data-pan-zoom-checkerboard="true"
            aria-label={t('artifacts.canvas.checkerboard')}
            aria-pressed={checkerboard}
            title={t('artifacts.canvas.checkerboard')}
            onClick={() => setCheckerboard((prev) => !prev)}
            className={cn(
              HUD_BTN_BASE,
              'w-[24px] px-0',
              checkerboard &&
                'bg-nav-selected text-on-nav-selected hover:bg-nav-selected hover:text-on-nav-selected',
            )}
          >
            <Grid2x2 size={12} aria-hidden="true" />
          </button>
        ) : null}

        {onCopyImage ? (
          <button
            type="button"
            data-pan-zoom-copy="true"
            aria-label={
              copied ? t('artifacts.canvas.copiedImage') : resolvedCopyLabel
            }
            title={
              copied ? t('artifacts.canvas.copiedImage') : resolvedCopyLabel
            }
            disabled={busyAction !== null}
            onClick={runCopy}
            className={cn(HUD_BTN_BASE, 'w-[24px] px-0')}
          >
            <CopyIcon copied={copied} size={12} />
          </button>
        ) : null}

        {onExportSvg ? (
          <button
            type="button"
            data-pan-zoom-export-svg="true"
            aria-label={t('artifacts.canvas.exportSvg')}
            title={t('artifacts.canvas.exportSvg')}
            disabled={busyAction !== null}
            onClick={() => runSave('svg', onExportSvg)}
            className={cn(HUD_BTN_BASE, 'gap-1 px-1.5')}
          >
            <Download size={11} aria-hidden="true" />
            <span>SVG</span>
          </button>
        ) : null}

        {onExportPng ? (
          <button
            type="button"
            data-pan-zoom-export-png="true"
            aria-label={t('artifacts.canvas.exportPng')}
            title={t('artifacts.canvas.exportPng')}
            disabled={busyAction !== null}
            onClick={() => runSave('png', onExportPng)}
            className={cn(HUD_BTN_BASE, 'gap-1 px-1.5')}
          >
            <Download size={11} aria-hidden="true" />
            <span>PNG</span>
          </button>
        ) : null}

        {onSaveAs ? (
          <button
            type="button"
            data-pan-zoom-save="true"
            aria-label={t('artifacts.canvas.saveAs')}
            title={t('artifacts.canvas.saveAs')}
            disabled={busyAction !== null}
            onClick={() => runSave('save', onSaveAs)}
            className={cn(HUD_BTN_BASE, 'w-[24px] px-0')}
          >
            <Download size={12} aria-hidden="true" />
          </button>
        ) : null}

        {onAnnotate ? (
          <button
            type="button"
            data-pan-zoom-annotate="true"
            aria-label={annotateLabel ?? t('chat.image.annotate')}
            title={annotateLabel ?? t('chat.image.annotate')}
            disabled={busyAction !== null}
            onClick={onAnnotate}
            className={cn(HUD_BTN_BASE, 'gap-1 px-2 text-ink')}
          >
            <PenLine size={11.5} aria-hidden="true" />
            <span>{annotateLabel ?? t('chat.image.annotate')}</span>
          </button>
        ) : null}
      </div>
    </div>
  )
}
