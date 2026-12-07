import type { WindowBounds } from '../shared/bridge.ts'

export const DEFAULT_WINDOW_BOUNDS = {
  width: 1280,
  height: 820,
} as const

export const MIN_WINDOW_WIDTH = 800
export const MIN_WINDOW_HEIGHT = 600

export type DisplayWorkArea = {
  x: number
  y: number
  width: number
  height: number
}

export type ResolvedWindowBounds = {
  width: number
  height: number
  x?: number
  y?: number
}

const MIN_VISIBLE_OVERLAP_X = 80
const MIN_VISIBLE_OVERLAP_Y = 60

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

/** Validates persisted window bounds as a plain finite rectangle. */
export function isValidWindowBounds(value: unknown): value is WindowBounds {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    isFiniteNumber(record.x) &&
    isFiniteNumber(record.y) &&
    isFiniteNumber(record.width) &&
    isFiniteNumber(record.height) &&
    record.width >= 200 &&
    record.height >= 200
  )
}

function overlapArea(
  bounds: WindowBounds,
  area: DisplayWorkArea,
): { overlapX: number; overlapY: number } {
  const overlapX = Math.max(
    0,
    Math.min(bounds.x + bounds.width, area.x + area.width) -
      Math.max(bounds.x, area.x),
  )
  const overlapY = Math.max(
    0,
    Math.min(bounds.y + bounds.height, area.y + area.height) -
      Math.max(bounds.y, area.y),
  )
  return { overlapX, overlapY }
}

function clampSizeToWorkArea(
  width: number,
  height: number,
  area: DisplayWorkArea | undefined,
): { width: number; height: number } {
  const roundedW = Math.round(width)
  const roundedH = Math.round(height)
  if (!area) {
    return {
      width: Math.max(MIN_WINDOW_WIDTH, roundedW),
      height: Math.max(MIN_WINDOW_HEIGHT, roundedH),
    }
  }
  const maxW = Math.max(MIN_WINDOW_WIDTH, area.width)
  const maxH = Math.max(MIN_WINDOW_HEIGHT, area.height)
  return {
    width: Math.min(Math.max(MIN_WINDOW_WIDTH, roundedW), maxW),
    height: Math.min(Math.max(MIN_WINDOW_HEIGHT, roundedH), maxH),
  }
}

/**
 * Restores persisted window bounds when they intersect a currently connected display,
 * clamping dimensions and origin so an unplugged monitor never strands the window off-screen.
 */
export function resolveWindowBounds(
  saved: WindowBounds | undefined,
  workAreas: readonly DisplayWorkArea[],
): ResolvedWindowBounds {
  const primary = workAreas[0]
  if (!saved || workAreas.length === 0) {
    return clampSizeToWorkArea(
      DEFAULT_WINDOW_BOUNDS.width,
      DEFAULT_WINDOW_BOUNDS.height,
      primary,
    )
  }

  let matched: DisplayWorkArea | undefined
  let bestOverlapArea = 0
  for (const area of workAreas) {
    const { overlapX, overlapY } = overlapArea(saved, area)
    if (
      overlapX >= MIN_VISIBLE_OVERLAP_X &&
      overlapY >= MIN_VISIBLE_OVERLAP_Y
    ) {
      const intersection = overlapX * overlapY
      if (intersection > bestOverlapArea) {
        bestOverlapArea = intersection
        matched = area
      }
    }
  }

  if (!matched) {
    return clampSizeToWorkArea(
      DEFAULT_WINDOW_BOUNDS.width,
      DEFAULT_WINDOW_BOUNDS.height,
      primary,
    )
  }

  const { width, height } = clampSizeToWorkArea(
    saved.width,
    saved.height,
    matched,
  )
  const maxX = Math.max(matched.x, matched.x + matched.width - width)
  const maxY = Math.max(matched.y, matched.y + matched.height - height)
  return {
    width,
    height,
    x: Math.min(Math.max(Math.round(saved.x), matched.x), maxX),
    y: Math.min(Math.max(Math.round(saved.y), matched.y), maxY),
  }
}
