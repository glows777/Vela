import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  computeCollisionFreeStopLayout,
  computeIntrinsicTrackWidth,
  measureUnscaledElementWidths,
  type StopLayout,
  syncIntrinsicPopoverSize,
} from './intrinsic-popover.ts'

const useIsomorphicLayoutEffect =
  typeof window === 'undefined' ? useEffect : useLayoutEffect

type MeasuredStops = {
  key: string
  widths: number[]
  availableWidth: number
}

function sameMeasurements(a: MeasuredStops | null, b: MeasuredStops): boolean {
  if (!a || a.key !== b.key) return false
  if (Math.abs(a.availableWidth - b.availableWidth) >= 0.5) return false
  if (a.widths.length !== b.widths.length) return false
  for (let i = 0; i < a.widths.length; i++) {
    if (Math.abs(a.widths[i]! - b.widths[i]!) >= 0.25) return false
  }
  return true
}

export interface UseIntrinsicStopLayoutOptions {
  containerRef: RefObject<HTMLElement | null>
  /** Selector matching each rendered stop label element inside `containerRef`. */
  itemSelector: string
  itemCount: number
  activeIndex: number
  /** Stable key capturing label text + locale so font/text updates invalidate cached geometry. */
  measureKey: string
  /** Optional callback receiving the exact collision-free intrinsic track width (`px`). */
  onIdealWidthChange?: (idealWidth: number) => void
  /**
   * Optional closest ancestor selector (e.g. `.vela-intrinsic-popover`) to auto-size via
   * `syncIntrinsicPopoverSize` when no explicit `onIdealWidthChange` callback is supplied.
   */
  autoSizePopoverSelector?: string
}

/**
 * Observes rendered stop-label widths (`ResizeObserver` + `document.fonts`) to drive
 * intrinsic popover sizing and collision-free stop visibility inside constrained widths.
 */
export function useIntrinsicStopLayout({
  containerRef,
  itemSelector,
  itemCount,
  activeIndex,
  measureKey,
  onIdealWidthChange,
  autoSizePopoverSelector,
}: UseIntrinsicStopLayoutOptions): StopLayout | null {
  const onIdealWidthChangeRef = useRef(onIdealWidthChange)
  onIdealWidthChangeRef.current = onIdealWidthChange
  const [measured, setMeasured] = useState<MeasuredStops | null>(null)

  const measureStops = useCallback(() => {
    const containerEl = containerRef.current
    if (!containerEl || itemCount < 2) return
    const stopEls = containerEl.querySelectorAll<HTMLElement>(itemSelector)
    if (stopEls.length !== itemCount) return

    const widths = measureUnscaledElementWidths(containerEl, stopEls)
    if (widths.every((w) => w <= 0)) return

    const idealWidth = computeIntrinsicTrackWidth(widths)
    if (onIdealWidthChangeRef.current) {
      onIdealWidthChangeRef.current(idealWidth)
    } else if (autoSizePopoverSelector) {
      const popover = containerEl.closest<HTMLElement>(autoSizePopoverSelector)
      if (popover) syncIntrinsicPopoverSize(popover, idealWidth)
    }

    // Re-read available track width after intrinsic popover sizing has applied.
    const availableWidth = containerEl.clientWidth || containerEl.offsetWidth
    if (availableWidth <= 0) return

    const next: MeasuredStops = { key: measureKey, widths, availableWidth }
    setMeasured((prev) => (sameMeasurements(prev, next) ? prev : next))
  }, [
    containerRef,
    itemSelector,
    itemCount,
    measureKey,
    autoSizePopoverSelector,
  ])

  useIsomorphicLayoutEffect(() => {
    measureStops()
    const containerEl = containerRef.current
    if (!containerEl || itemCount < 2) return
    let cancelled = false
    const ro =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => measureStops())
        : null
    ro?.observe(containerEl)

    const fonts = typeof document !== 'undefined' ? document.fonts : undefined
    const onFonts = () => {
      if (!cancelled) measureStops()
    }
    fonts?.ready?.then(onFonts, () => {})
    fonts?.addEventListener?.('loadingdone', onFonts)

    return () => {
      cancelled = true
      ro?.disconnect()
      fonts?.removeEventListener?.('loadingdone', onFonts)
    }
  }, [containerRef, measureStops, itemCount])

  return useMemo(() => {
    if (
      !measured ||
      measured.key !== measureKey ||
      measured.widths.length !== itemCount
    ) {
      return null
    }
    return computeCollisionFreeStopLayout(
      measured.widths,
      measured.availableWidth,
      activeIndex,
    )
  }, [measured, measureKey, itemCount, activeIndex])
}
