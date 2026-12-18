/** Pure zoom-level bounds, persistence normalization, and secondary shortcut matching. */

const ZOOM_STEP = 0.5
export const MIN_ZOOM_LEVEL = -3
export const MAX_ZOOM_LEVEL = 4

export type ZoomDirection = 'in' | 'out' | 'reset'

type ZoomKeyInput = {
  type: string
  key: string
  code: string
  meta: boolean
  control: boolean
  shift: boolean
  alt: boolean
}

/** Clamps and snaps a raw zoom level to 0.5 steps; returns `undefined` for 0 or invalid values. */
export function normalizeZoomLevel(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  const clamped = Math.min(MAX_ZOOM_LEVEL, Math.max(MIN_ZOOM_LEVEL, value))
  const snapped = Math.round(clamped / ZOOM_STEP) * ZOOM_STEP
  return Object.is(snapped, -0) || snapped === 0 ? undefined : snapped
}

/** Computes the next clamped zoom level for an in/out/reset command. */
export function stepZoomLevel(
  current: number,
  direction: ZoomDirection,
): number {
  if (direction === 'reset') return 0
  const base = Number.isFinite(current) ? current : 0
  const delta = direction === 'in' ? ZOOM_STEP : -ZOOM_STEP
  return normalizeZoomLevel(base + delta) ?? 0
}

/** Converts Chromium zoom level (`0` = 100%, `±1` = `1.2^±1`) to a `webPreferences.zoomFactor`. */
export function zoomLevelToFactor(level: number): number {
  const safe = Number.isFinite(level)
    ? Math.min(MAX_ZOOM_LEVEL, Math.max(MIN_ZOOM_LEVEL, level))
    : 0
  return 1.2 ** safe
}

/**
 * Matches secondary zoom shortcuts not covered by the primary menu accelerators
 * (`CommandOrControl+=`, `CommandOrControl+-`, `CommandOrControl+0`):
 * `Cmd/Ctrl+Shift+=` (`+`), non-US unshifted `+`, and Numpad `+` / `-` / `0`.
 */
export function resolveSecondaryZoomShortcut(
  input: ZoomKeyInput,
  platform: NodeJS.Platform,
): ZoomDirection | null {
  if (input.type !== 'keyDown') return null
  const primary =
    platform === 'darwin'
      ? input.meta && !input.control && !input.alt
      : input.control && !input.meta && !input.alt
  if (!primary) return null
  if (
    input.key === '+' ||
    (input.code === 'Equal' && input.shift) ||
    input.code === 'NumpadAdd'
  ) {
    return 'in'
  }
  if (input.code === 'NumpadSubtract') return 'out'
  if (input.code === 'Numpad0') return 'reset'
  return null
}
