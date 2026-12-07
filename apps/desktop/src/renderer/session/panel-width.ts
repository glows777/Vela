export const RAIL_MIN_WIDTH = 340
export const RAIL_MAX_WIDTH = 620
export const RAIL_WIDE_DEFAULT = 464
export const RAIL_NARROW_DEFAULT = 380
const RAIL_WIDE_BREAKPOINT = 1280
export const RAIL_OVERLAY_BREAKPOINT = 980
const DEFAULT_SIDEBAR_WIDTH = 232
const MIN_CENTER_WIDTH = 420
const RAIL_WIDTH_STORAGE_KEY = 'vela:rail-width'

function defaultRailWidth(viewportWidth: number): number {
  return viewportWidth >= RAIL_WIDE_BREAKPOINT
    ? RAIL_WIDE_DEFAULT
    : RAIL_NARROW_DEFAULT
}

export function maxRailWidth(
  viewportWidth: number,
  sidebarWidth = DEFAULT_SIDEBAR_WIDTH,
): number {
  return Math.max(
    RAIL_MIN_WIDTH,
    Math.min(RAIL_MAX_WIDTH, viewportWidth - sidebarWidth - MIN_CENTER_WIDTH),
  )
}

/**
 * Resolves the right drawer width: user drag override when present, otherwise 464px on
 * >=1280px viewports and 380px below 1280px, clamped so the center column keeps >=420px.
 */
export function resolveRailWidth(
  savedWidth: number | null,
  viewportWidth: number,
  sidebarWidth = DEFAULT_SIDEBAR_WIDTH,
): number {
  const base =
    typeof savedWidth === 'number' && Number.isFinite(savedWidth)
      ? Math.round(savedWidth)
      : defaultRailWidth(viewportWidth)
  const upper = maxRailWidth(viewportWidth, sidebarWidth)
  return Math.max(RAIL_MIN_WIDTH, Math.min(base, upper))
}

function formatStorageError(action: string, cause: unknown): string {
  const detail = cause instanceof Error ? cause.message : String(cause)
  return detail
    ? `Could not ${action} drawer width: ${detail}`
    : `Could not ${action} drawer width.`
}

export function loadSavedRailWidth(): {
  width: number | null
  error: string | null
} {
  if (typeof localStorage === 'undefined') return { width: null, error: null }
  try {
    const raw = localStorage.getItem(RAIL_WIDTH_STORAGE_KEY)
    if (!raw) return { width: null, error: null }
    const parsed = Number.parseInt(raw, 10)
    return {
      width:
        Number.isFinite(parsed) && parsed >= RAIL_MIN_WIDTH ? parsed : null,
      error: null,
    }
  } catch (cause) {
    return { width: null, error: formatStorageError('read saved', cause) }
  }
}

export function saveRailWidth(width: number | null): string | null {
  if (typeof localStorage === 'undefined') return null
  try {
    if (width === null) {
      localStorage.removeItem(RAIL_WIDTH_STORAGE_KEY)
    } else {
      localStorage.setItem(RAIL_WIDTH_STORAGE_KEY, String(Math.round(width)))
    }
    return null
  } catch (cause) {
    return formatStorageError('save', cause)
  }
}
