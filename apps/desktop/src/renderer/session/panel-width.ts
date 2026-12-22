import { createTranslator } from '../../shared/i18n/index.ts'
import {
  readLayoutWidthWithStatus,
  setLayoutPanelWidth,
} from '../frame/layout-store.ts'
import { getLocaleState } from '../i18n.tsx'

export const RAIL_MIN_WIDTH = 340
export const RAIL_MAX_WIDTH = 620
export const RAIL_WIDE_DEFAULT = 464
export const RAIL_NARROW_DEFAULT = 380
const RAIL_WIDE_BREAKPOINT = 1280
export const RAIL_OVERLAY_BREAKPOINT = 980
export const INSPECTOR_MIN_WIDTH = 320
export const INSPECTOR_MAX_WIDTH = 1200
export const INSPECTOR_DEFAULT_WIDTH = 480
export const INSPECTOR_WIDE_BREAKPOINT = 580
const DEFAULT_SIDEBAR_WIDTH = 240
const MIN_CENTER_WIDTH = 420
const INSPECTOR_MIN_CENTER_WIDTH = 320
const INSPECTOR_MAX_RATIO = 0.75

function defaultRailWidth(viewportWidth: number): number {
  return viewportWidth >= RAIL_WIDE_BREAKPOINT
    ? RAIL_WIDE_DEFAULT
    : RAIL_NARROW_DEFAULT
}

function maxPanelWidth(
  minWidth: number,
  maxWidth: number,
  viewportWidth: number,
  sidebarWidth: number,
): number {
  return Math.max(
    minWidth,
    Math.min(maxWidth, viewportWidth - sidebarWidth - MIN_CENTER_WIDTH),
  )
}

export function maxRailWidth(
  viewportWidth: number,
  sidebarWidth = DEFAULT_SIDEBAR_WIDTH,
): number {
  return maxPanelWidth(
    RAIL_MIN_WIDTH,
    RAIL_MAX_WIDTH,
    viewportWidth,
    sidebarWidth,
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

function defaultInspectorWidth(
  viewportWidth: number,
  sidebarWidth: number,
): number {
  const comfortable = Math.max(
    INSPECTOR_MIN_WIDTH,
    viewportWidth - sidebarWidth - MIN_CENTER_WIDTH,
  )
  return Math.min(INSPECTOR_DEFAULT_WIDTH, comfortable)
}

/**
 * Computes the maximum Inspector panel width: allows wide dragging up to 75% of the
 * viewport (capped at 1200px) while preserving at least 320px for the main chat pane.
 */
export function maxInspectorWidth(
  viewportWidth: number,
  sidebarWidth = DEFAULT_SIDEBAR_WIDTH,
): number {
  const roomForInspector =
    viewportWidth - sidebarWidth - INSPECTOR_MIN_CENTER_WIDTH
  const pctCap = Math.round(viewportWidth * INSPECTOR_MAX_RATIO)
  return Math.max(
    INSPECTOR_MIN_WIDTH,
    Math.min(INSPECTOR_MAX_WIDTH, roomForInspector, pctCap),
  )
}

/**
 * Resolves the Inspector panel width: user drag override when present, otherwise up to 480px
 * (shrinking gracefully below 480px on narrower windows), clamped to `[320, maxInspectorWidth]`.
 */
export function resolveInspectorWidth(
  savedWidth: number | null,
  viewportWidth: number,
  sidebarWidth = DEFAULT_SIDEBAR_WIDTH,
): number {
  const base =
    typeof savedWidth === 'number' && Number.isFinite(savedWidth)
      ? Math.round(savedWidth)
      : defaultInspectorWidth(viewportWidth, sidebarWidth)
  const upper = maxInspectorWidth(viewportWidth, sidebarWidth)
  return Math.max(INSPECTOR_MIN_WIDTH, Math.min(base, upper))
}

function formatStorageError(
  kind: 'rail' | 'inspector',
  action: 'load' | 'save',
  cause: unknown,
): string {
  const t = createTranslator(getLocaleState().locale)
  const label = t(
    kind === 'rail'
      ? 'common.drawer.labelRail'
      : 'common.drawer.labelInspector',
  )
  const actionLabel = t(
    action === 'load' ? 'common.drawer.actionLoad' : 'common.drawer.actionSave',
  )
  const detail = cause instanceof Error ? cause.message : String(cause)
  return detail
    ? t('common.drawer.widthErrorDetail', {
        action: actionLabel,
        label,
        detail,
      })
    : t('common.drawer.widthError', { action: actionLabel, label })
}

function loadSavedWidth(kind: 'rail' | 'inspector'): {
  width: number | null
  error: string | null
} {
  const { width, error } = readLayoutWidthWithStatus(kind)
  if (error !== null) {
    return {
      width: null,
      error: formatStorageError(kind, 'load', error),
    }
  }
  return { width, error: null }
}

function saveWidth(
  kind: 'rail' | 'inspector',
  width: number | null,
): string | null {
  const cause = setLayoutPanelWidth(kind, width)
  return cause !== null ? formatStorageError(kind, 'save', cause) : null
}

export function loadSavedRailWidth() {
  return loadSavedWidth('rail')
}

export function saveRailWidth(width: number | null): string | null {
  return saveWidth('rail', width)
}

export function loadSavedInspectorWidth() {
  return loadSavedWidth('inspector')
}

export function saveInspectorWidth(width: number | null): string | null {
  return saveWidth('inspector', width)
}
