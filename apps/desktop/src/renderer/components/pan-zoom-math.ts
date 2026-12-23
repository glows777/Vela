/**
 * Pure geometry and intrinsic SVG dimension helpers for `<PanZoomCanvas />`.
 * Kept DOM-free so every fit, clamp, cursor-anchored zoom, and double-click
 * toggle invariant is directly unit-testable under Bun.
 */

export const PAN_ZOOM_MIN_SCALE = 0.25
export const PAN_ZOOM_MAX_SCALE = 8
export const PAN_ZOOM_STEP_FACTOR = 1.25
const FIT_EPSILON = 0.02

export type Size2D = {
  width: number
  height: number
}

export type Point2D = {
  x: number
  y: number
}

export type PanZoomTransform = {
  scale: number
  tx: number
  ty: number
}

/** Clamps a scale factor into `[0.25, 8]`, falling back to `1` for non-finite inputs. */
export function clampScale(scale: number): number {
  if (!Number.isFinite(scale) || scale <= 0) return 1
  return Math.min(PAN_ZOOM_MAX_SCALE, Math.max(PAN_ZOOM_MIN_SCALE, scale))
}

/**
 * Computes the smart Fit scale for `content` inside `viewport`:
 * - Large diagrams/images scale down smoothly to fit cleanly with padding.
 * - Small diagrams/icons cap at `1` (100%) so they are never blown up blurry.
 */
export function computeFitScale(
  viewport: Size2D,
  content: Size2D,
  padding = 32,
): number {
  if (
    viewport.width <= 0 ||
    viewport.height <= 0 ||
    content.width <= 0 ||
    content.height <= 0
  ) {
    return 1
  }
  const safePad = Math.max(0, padding)
  const availW = Math.max(1, viewport.width - safePad * 2)
  const availH = Math.max(1, viewport.height - safePad * 2)
  const raw = Math.min(availW / content.width, availH / content.height, 1)
  return clampScale(raw)
}

/** Centers `content` inside `viewport` at `scale` using a top-left `(0, 0)` transform origin. */
export function computeCenteredTransform(
  viewport: Size2D,
  content: Size2D,
  scale: number,
): PanZoomTransform {
  const clamped = clampScale(scale)
  if (
    viewport.width <= 0 ||
    viewport.height <= 0 ||
    content.width <= 0 ||
    content.height <= 0
  ) {
    return { scale: clamped, tx: 0, ty: 0 }
  }
  return {
    scale: clamped,
    tx: (viewport.width - content.width * clamped) / 2,
    ty: (viewport.height - content.height * clamped) / 2,
  }
}

/** Zooms from `current` to `targetScale` while keeping viewport-relative `anchor` visually pinned. */
export function zoomAtPoint(
  current: PanZoomTransform,
  targetScale: number,
  anchor: Point2D,
): PanZoomTransform {
  const scale = clampScale(targetScale)
  if (Math.abs(scale - current.scale) < 1e-6) return current
  const ratio = scale / current.scale
  return {
    scale,
    tx: anchor.x - (anchor.x - current.tx) * ratio,
    ty: anchor.y - (anchor.y - current.ty) * ratio,
  }
}

/**
 * Converts a wheel `deltaY` (trackpad pinch or Cmd/Ctrl+wheel) into a smooth
 * exponential next scale clamped to `[0.25, 8]`.
 */
export function wheelScaleFromDelta(
  currentScale: number,
  deltaY: number,
): number {
  if (!Number.isFinite(deltaY) || deltaY === 0) return clampScale(currentScale)
  const clampedDelta = Math.max(-120, Math.min(120, deltaY))
  const sensitivity = Math.abs(deltaY) < 40 ? 0.01 : 0.003
  return clampScale(currentScale * Math.exp(-clampedDelta * sensitivity))
}

/**
 * Toggles `Fit ↔ 100%` on double-click (anchored at click point).
 * When content naturally fits at `100%` (`fitScale >= 0.99`), toggles `100% ↔ 200%`
 * so double-clicking small icons/diagrams still provides a quick inspect zoom.
 */
export function toggleDoubleClickZoom(
  current: PanZoomTransform,
  viewport: Size2D,
  content: Size2D,
  anchor: Point2D,
  padding = 32,
): PanZoomTransform {
  const fitScale = computeFitScale(viewport, content, padding)
  if (fitScale < 1 - FIT_EPSILON) {
    if (Math.abs(current.scale - fitScale) <= FIT_EPSILON) {
      return zoomAtPoint(current, 1, anchor)
    }
    return computeCenteredTransform(viewport, content, fitScale)
  }
  if (Math.abs(current.scale - 1) <= FIT_EPSILON) {
    return zoomAtPoint(current, 2, anchor)
  }
  return computeCenteredTransform(viewport, content, 1)
}

function parseSvgNumericAttr(raw: string | undefined): number | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.endsWith('%')) return null
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+))(?:px)?$/i.exec(trimmed)
  if (!match) return null
  const value = Number.parseFloat(match[1]!)
  return Number.isFinite(value) && value > 0 ? value : null
}

/**
 * Extracts natural pixel dimensions from an SVG root tag using explicit numeric
 * `width`/`height` attributes (ignoring percentage widths like `width="100%"`)
 * and `viewBox` geometry.
 */
export function parseSvgIntrinsicSize(svgMarkup: string): Size2D | null {
  const openTagMatch = /<svg\b[^>]*>/i.exec(svgMarkup)
  if (!openTagMatch) return null
  const tag = openTagMatch[0]

  const attrValue = (name: string): string | undefined => {
    const re = new RegExp(
      `(?:^|[\\s/])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
      'i',
    )
    const m = re.exec(tag)
    return m?.[1] ?? m?.[2] ?? m?.[3]
  }

  let viewBoxW: number | null = null
  let viewBoxH: number | null = null
  const viewBox = attrValue('viewBox')
  if (viewBox) {
    const nums = viewBox
      .trim()
      .split(/[\s,]+/)
      .map((part) => Number.parseFloat(part))
    if (
      nums.length === 4 &&
      nums.every((n) => Number.isFinite(n)) &&
      nums[2]! > 0 &&
      nums[3]! > 0
    ) {
      viewBoxW = nums[2]!
      viewBoxH = nums[3]!
    }
  }

  const explicitW = parseSvgNumericAttr(attrValue('width'))
  const explicitH = parseSvgNumericAttr(attrValue('height'))

  if (explicitW && explicitH) {
    return { width: explicitW, height: explicitH }
  }
  if (explicitW && viewBoxW && viewBoxH) {
    return { width: explicitW, height: (explicitW * viewBoxH) / viewBoxW }
  }
  if (explicitH && viewBoxW && viewBoxH) {
    return { width: (explicitH * viewBoxW) / viewBoxH, height: explicitH }
  }
  if (viewBoxW && viewBoxH) {
    return { width: viewBoxW, height: viewBoxH }
  }
  return null
}
