/**
 * Pure geometry and lightweight DOM measurement helpers for intrinsic-width
 * popovers and discrete stop-label controls (zero Electron / host dependencies).
 *
 * Prevents hardcoded pixel buckets from colliding across variable item counts
 * or localized `en` / `zh-Hans` labels, and degrades cleanly inside constrained
 * containers without clipping or sibling overlap.
 */

export const IDEAL_STOP_GAP = 8
export const MIN_VISIBLE_GAP = 6
export const MIN_TRACK_WIDTH = 148
const TRACK_BASELINE_BASE = 116
const TRACK_BASELINE_PER_STEP = 32
const MAX_BASELINE_TRACK_WIDTH = 248
const POPOVER_CARET_MARGIN = 18

type StopClamp = 'none' | 'start' | 'end'

export type StopLayout = {
  /** True when the container cannot fit every stop label side-by-side without crowding. */
  crowded: boolean
  /** Visibility mask per stop index (`length === stopWidths.length`). */
  visible: boolean[]
  /** Edge alignment override when an active interior label would clip outside `[0, availableWidth]`. */
  clamp: StopClamp[]
}

type Span = { left: number; right: number }

function sanitizeWidths(stopWidths: readonly number[]): number[] {
  return stopWidths.map((w) => (Number.isFinite(w) && w > 0 ? w : 0))
}

function stopSpan(
  index: number,
  last: number,
  width: number,
  availableWidth: number,
  clampMode: StopClamp = 'none',
): Span {
  if (index === 0 || clampMode === 'start') {
    return { left: 0, right: width }
  }
  if (index === last || clampMode === 'end') {
    return { left: availableWidth - width, right: availableWidth }
  }
  const center = (availableWidth * index) / last
  return { left: center - width / 2, right: center + width / 2 }
}

function spansConflict(a: Span, b: Span, minGap: number): boolean {
  return a.right + minGap > b.left && b.right + minGap > a.left
}

/**
 * Computes the exact minimum content width (`px`) needed so every adjacent
 * stop pair `(i, i + 1)` keeps at least `gap` pixels of clear separation while
 * honoring left-aligned stop 0 (`translate: 0`), centered interior stops
 * (`translate: -50%`), and right-aligned stop `N - 1` (`translate: -100%`),
 * without any interior stop bleeding past `[0, W]`.
 */
export function computeIntrinsicTrackWidth(
  stopWidths: readonly number[],
  {
    gap = IDEAL_STOP_GAP,
    minWidth = MIN_TRACK_WIDTH,
    baselineBase = TRACK_BASELINE_BASE,
    baselinePerStep = TRACK_BASELINE_PER_STEP,
    maxBaselineWidth = MAX_BASELINE_TRACK_WIDTH,
  }: {
    gap?: number
    minWidth?: number
    baselineBase?: number
    baselinePerStep?: number
    maxBaselineWidth?: number
  } = {},
): number {
  const n = stopWidths.length
  if (n < 2) return Math.ceil(minWidth)
  const widths = sanitizeWidths(stopWidths)
  const last = n - 1

  let required = Math.max(
    minWidth,
    Math.min(maxBaselineWidth, baselineBase + last * baselinePerStep),
  )

  // Endpoints must never collide even on 2-level controls with very long labels.
  required = Math.max(required, widths[0]! + widths[last]! + gap)

  // Every adjacent pair (i, i + 1) requires step W / last >= rightExtent(i) + leftExtent(i + 1) + gap.
  for (let i = 0; i < last; i++) {
    const rightExtent = i === 0 ? widths[0]! : widths[i]! / 2
    const leftExtent = i + 1 === last ? widths[last]! : widths[i + 1]! / 2
    required = Math.max(required, last * (rightExtent + leftExtent + gap))
  }

  // Every centered interior stop must stay strictly inside [0, W].
  for (let i = 1; i < last; i++) {
    const w = widths[i]!
    if (w <= 0) continue
    required = Math.max(
      required,
      (last * w) / (2 * i),
      (last * w) / (2 * (last - i)),
    )
  }

  return Math.ceil(required)
}

/**
 * Computes which stop labels remain visible (and any edge clamp override) inside
 * `availableWidth`. When all stops fit with `minGap` and stay within `[0, availableWidth]`,
 * every stop is shown. When constrained, keeps the active stop first (clamping it inside
 * `[0, availableWidth]` if needed), followed by non-colliding boundary endpoints (`0`, `last`).
 */
export function computeCollisionFreeStopLayout(
  stopWidths: readonly number[],
  availableWidth: number,
  activeIndex: number,
  { minGap = MIN_VISIBLE_GAP }: { minGap?: number } = {},
): StopLayout {
  const n = stopWidths.length
  if (n < 2 || !Number.isFinite(availableWidth) || availableWidth <= 0) {
    return {
      crowded: false,
      visible: Array.from({ length: n }, () => true),
      clamp: Array.from({ length: n }, () => 'none'),
    }
  }

  const widths = sanitizeWidths(stopWidths)
  const last = n - 1
  const naturalSpans = widths.map((w, i) =>
    stopSpan(i, last, w, availableWidth),
  )

  let fitsAll = true
  for (let i = 0; i < n; i++) {
    const span = naturalSpans[i]!
    if (span.left < -0.5 || span.right > availableWidth + 0.5) {
      fitsAll = false
      break
    }
    if (i < last) {
      const next = naturalSpans[i + 1]!
      if (span.right + minGap > next.left + 0.25) {
        fitsAll = false
        break
      }
    }
  }

  if (fitsAll) {
    return {
      crowded: false,
      visible: Array.from({ length: n }, () => true),
      clamp: Array.from({ length: n }, () => 'none'),
    }
  }

  const visible = Array.from({ length: n }, () => false)
  const clamp: StopClamp[] = Array.from({ length: n }, (): StopClamp => 'none')
  const placed: Span[] = []

  const tryPlace = (idx: number, allowEdgeClamp: boolean): boolean => {
    const w = widths[idx]!
    let mode: StopClamp = 'none'
    let span = stopSpan(idx, last, w, availableWidth)
    if (idx > 0 && idx < last) {
      if (span.left < -0.5) {
        if (!allowEdgeClamp) return false
        mode = 'start'
        span = stopSpan(idx, last, w, availableWidth, 'start')
      } else if (span.right > availableWidth + 0.5) {
        if (!allowEdgeClamp) return false
        mode = 'end'
        span = stopSpan(idx, last, w, availableWidth, 'end')
      }
    }
    if (
      !allowEdgeClamp &&
      (span.left < -0.5 || span.right > availableWidth + 0.5)
    ) {
      return false
    }
    if (placed.some((existing) => spansConflict(existing, span, minGap))) {
      return false
    }
    visible[idx] = true
    clamp[idx] = mode
    placed.push(span)
    return true
  }

  if (activeIndex >= 0 && activeIndex < n) {
    tryPlace(activeIndex, true)
  }
  if (!visible[0]) {
    tryPlace(0, false)
  }
  if (!visible[last]) {
    tryPlace(last, false)
  }

  return { crowded: true, visible, clamp }
}

/**
 * Computes the horizontal pixel offset for an anchored popover caret so it
 * tracks the trigger center while staying cleanly inside the popover's
 * straight edge when viewport-clamped.
 */
export function computeAnchoredPopoverCaretX(
  triggerCenter: number,
  popoverLeft: number,
  popoverWidth: number,
  margin = POPOVER_CARET_MARGIN,
): number | null {
  if (
    !Number.isFinite(triggerCenter) ||
    !Number.isFinite(popoverLeft) ||
    !Number.isFinite(popoverWidth) ||
    popoverWidth <= 0
  ) {
    return null
  }
  const safeMargin = Math.min(margin, popoverWidth / 2)
  const raw = triggerCenter - popoverLeft
  const clamped = Math.max(safeMargin, Math.min(popoverWidth - safeMargin, raw))
  return Math.round(clamped * 10) / 10
}

/** Sums horizontal padding and border widths of an element in CSS pixels. */
function measureHorizontalChrome(el: HTMLElement): number {
  const cs = getComputedStyle(el)
  return (
    (Number.parseFloat(cs.paddingLeft) || 0) +
    (Number.parseFloat(cs.paddingRight) || 0) +
    (Number.parseFloat(cs.borderLeftWidth) || 0) +
    (Number.parseFloat(cs.borderRightWidth) || 0)
  )
}

/**
 * Measures element widths in untransformed CSS pixels by compensating for
 * enter-scale transforms (such as CSS `@starting-style` popover entrance).
 */
export function measureUnscaledElementWidths(
  container: HTMLElement,
  elements: Iterable<HTMLElement>,
): number[] {
  const containerRectW = container.getBoundingClientRect().width
  const containerLayoutW = container.offsetWidth
  const scaleX =
    containerLayoutW > 0 && containerRectW > 0
      ? containerRectW / containerLayoutW
      : 1

  return Array.from(elements, (el) => {
    const rectW = el.getBoundingClientRect().width
    const unscaledW = scaleX > 0 ? rectW / scaleX : rectW
    return Math.max(el.offsetWidth, unscaledW)
  })
}

/**
 * Writes the intrinsic outer width (`contentWidth + horizontalChrome`) to an
 * intrinsic popover's CSS sizing custom property only when changed.
 */
export function syncIntrinsicPopoverSize(
  popover: HTMLElement,
  contentWidth: number,
  {
    minWidth = 0,
    cssVar = '--vela-picker-size',
  }: {
    minWidth?: number
    cssVar?: string
  } = {},
): number {
  const outerWidth = Math.ceil(
    Math.max(contentWidth + measureHorizontalChrome(popover), minWidth),
  )
  const nextVal = `${outerWidth}px`
  if (popover.style.getPropertyValue(cssVar) !== nextVal) {
    popover.style.setProperty(cssVar, nextVal)
  }
  return outerWidth
}

/**
 * Synchronizes an anchored popover's caret offset CSS custom property against
 * its trigger center, compensating for CSS entrance scale transforms.
 */
export function syncAnchoredPopoverCaret(
  popover: HTMLElement,
  trigger: HTMLElement,
  {
    margin = POPOVER_CARET_MARGIN,
    viewportEdgeInset = 10,
    cssVar = '--vela-picker-caret-x',
  }: {
    margin?: number
    viewportEdgeInset?: number
    cssVar?: string
  } = {},
): number | null {
  const trigRect = trigger.getBoundingClientRect()
  const trigCenter = trigRect.left + trigRect.width / 2
  const popWidth = popover.offsetWidth
  const popRect = popover.getBoundingClientRect()
  const isScaled = popWidth > 0 && Math.abs(popRect.width - popWidth) >= 0.5
  let popLeft = popRect.left
  if (isScaled && popWidth > 0) {
    const viewportW = document.documentElement.clientWidth || window.innerWidth
    popLeft =
      popover.offsetParent === null && popover.offsetLeft > 0
        ? popover.offsetLeft
        : Math.max(
            viewportEdgeInset,
            Math.min(
              viewportW - popWidth - viewportEdgeInset,
              trigCenter - popWidth / 2,
            ),
          )
  }
  const caretX = computeAnchoredPopoverCaretX(
    trigCenter,
    popLeft,
    popWidth || popRect.width,
    margin,
  )
  if (caretX !== null) {
    const caretVal = `${caretX}px`
    if (popover.style.getPropertyValue(cssVar) !== caretVal) {
      popover.style.setProperty(cssVar, caretVal)
    }
  }
  return caretX
}
