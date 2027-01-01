/** Pure view helpers for `HerdrChatView`, `SidebarAgents`, and `TerminalPane`. */

import {
  classifyTerminalKind,
  displayTitleOf,
  isPureShellTerminal,
  pathBasename,
} from '../../shared/herdr-projectors/terminal-classify.ts'
import {
  detectHerdrTerminalEngine,
  formatHerdrCwd,
  formatHerdrElapsed,
  formatHerdrEngineLabel,
  type HerdrViewMode,
  sanitizePutFilename,
} from '../conversation-chrome/helpers.ts'

export const HERDR_DRAWER_MIN_WIDTH = 280
export const HERDR_DRAWER_DEFAULT_WIDTH = 448
export const HERDR_DRAWER_WIDE_BREAKPOINT = 580
export const HERDR_DRAWER_WIDTH_STORAGE_KEY = 'vela.herdr.drawerWidth'
const HERDR_MAIN_MIN_WIDTH = 300
const HERDR_DRAWER_MAX_RATIO = 0.8
const HERDR_DRAWER_FALLBACK_MAX_WIDTH = 1200
const HERDR_DRAWER_PERSIST_MAX_WIDTH = 4000
const STRICT_INT_RE = /^\d+$/

export type HerdrDrawerTab = 'artifacts' | 'change' | 'commit' | 'files'
export type { HerdrViewMode }
export type HerdrTerminalKind = 'agent' | 'process' | 'shell'

export {
  classifyTerminalKind as classifyHerdrTerminal,
  detectHerdrTerminalEngine,
  displayTitleOf as herdrTerminalTitle,
  formatHerdrCwd,
  formatHerdrElapsed,
  formatHerdrEngineLabel,
  isPureShellTerminal,
  pathBasename,
  sanitizePutFilename,
}

/**
 * Computes the maximum right drawer width for the current chat shell width:
 * allows wide dragging up to ~80% of wide viewports while always preserving at
 * least `HERDR_MAIN_MIN_WIDTH` so the main chat topbar never clips.
 */
export function maxHerdrDrawerWidth(containerWidth?: number): number {
  if (
    typeof containerWidth !== 'number' ||
    !Number.isFinite(containerWidth) ||
    containerWidth <= 0
  ) {
    return HERDR_DRAWER_FALLBACK_MAX_WIDTH
  }
  const roomForDrawer = Math.round(containerWidth - HERDR_MAIN_MIN_WIDTH)
  const pctCap = Math.round(containerWidth * HERDR_DRAWER_MAX_RATIO)
  const max = Math.min(Math.max(0, roomForDrawer), pctCap)
  return max > 0 ? max : HERDR_DRAWER_MIN_WIDTH
}

/**
 * Clamps the right drawer width between `HERDR_DRAWER_MIN_WIDTH` (280px) and the
 * dynamic viewport maximum so wide viewports can drag freely while narrow windows
 * (e.g. 800x600) still keep at least `HERDR_MAIN_MIN_WIDTH` for the main chat pane.
 */
export function clampHerdrDrawerWidth(
  width: number,
  containerWidth?: number,
): number {
  const finite = Number.isFinite(width)
    ? Math.round(width)
    : HERDR_DRAWER_DEFAULT_WIDTH
  const max = maxHerdrDrawerWidth(containerWidth)
  const min = Math.min(HERDR_DRAWER_MIN_WIDTH, max)
  return Math.max(min, Math.min(finite, max))
}

/** Reads the user-dragged right drawer width from `localStorage`, defaulting to `448px`. */
export function loadHerdrDrawerWidth(): number {
  if (typeof localStorage === 'undefined') return HERDR_DRAWER_DEFAULT_WIDTH
  try {
    const raw = localStorage.getItem(HERDR_DRAWER_WIDTH_STORAGE_KEY)
    if (!raw) return HERDR_DRAWER_DEFAULT_WIDTH
    const trimmed = raw.trim()
    if (!STRICT_INT_RE.test(trimmed)) {
      localStorage.removeItem(HERDR_DRAWER_WIDTH_STORAGE_KEY)
      return HERDR_DRAWER_DEFAULT_WIDTH
    }
    const parsed = Number.parseInt(trimmed, 10)
    if (
      !Number.isFinite(parsed) ||
      parsed < HERDR_DRAWER_MIN_WIDTH ||
      parsed > HERDR_DRAWER_PERSIST_MAX_WIDTH
    ) {
      localStorage.removeItem(HERDR_DRAWER_WIDTH_STORAGE_KEY)
      return HERDR_DRAWER_DEFAULT_WIDTH
    }
    return parsed
  } catch {
    return HERDR_DRAWER_DEFAULT_WIDTH
  }
}

/** Persists the user-dragged right drawer width (or clears it back to default when `null`). */
export function saveHerdrDrawerWidth(width: number | null): void {
  if (typeof localStorage === 'undefined') return
  try {
    if (width === null) {
      localStorage.removeItem(HERDR_DRAWER_WIDTH_STORAGE_KEY)
    } else if (Number.isFinite(width)) {
      localStorage.setItem(
        HERDR_DRAWER_WIDTH_STORAGE_KEY,
        String(Math.max(HERDR_DRAWER_MIN_WIDTH, Math.round(width))),
      )
    }
  } catch {
    // Ignore storage quota or security errors safely.
  }
}
