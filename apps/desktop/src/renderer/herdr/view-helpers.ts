/** Pure view helpers for `HerdrChatView`, `SidebarAgents`, and `TerminalPane`. */

import { type HerdrTerminal, normalizeHerdrEngine } from '../../shared/herdr.ts'
import {
  classifyTerminalKind,
  displayTitleOf,
  isPureShellTerminal,
  pathBasename,
  processCommandLabel,
  processRuntimeTag,
} from '../../shared/herdr-projectors/terminal-classify.ts'
import {
  createTranslator,
  type TranslateFn,
} from '../../shared/i18n/translate.ts'
import { getLocaleState } from '../i18n.tsx'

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
export type HerdrViewMode = 'chat' | 'terminal'
export type HerdrTerminalKind = 'agent' | 'process' | 'shell'

const ENGINE_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  claude: 'claude',
  codex: 'codex',
  pi: 'pi',
  agy: 'agy',
  vela: 'vela',
}

export {
  classifyTerminalKind as classifyHerdrTerminal,
  displayTitleOf as herdrTerminalTitle,
  isPureShellTerminal,
  pathBasename,
  processCommandLabel as herdrProcessCommandLabel,
  processRuntimeTag as herdrProcessRuntimeTag,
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

/** Resolves the normalized engine identifier for a Herdr terminal (or `undefined` if unknown). */
export function detectHerdrTerminalEngine(
  terminal: HerdrTerminal,
): string | undefined {
  return (
    normalizeHerdrEngine(terminal.status?.app) ??
    normalizeHerdrEngine(terminal.engine) ??
    normalizeHerdrEngine(terminal.foreground?.name) ??
    normalizeHerdrEngine(terminal.argv[0]) ??
    undefined
  )
}

/** Formats the read-only bottom-left engine summary shown in the Herdr Composer toolbar. */
export function formatHerdrEngineLabel(
  terminal: HerdrTerminal,
  t: TranslateFn = createTranslator(getLocaleState().locale),
): string {
  const raw =
    normalizeHerdrEngine(terminal.status?.app) ??
    normalizeHerdrEngine(terminal.engine) ??
    normalizeHerdrEngine(terminal.foreground?.name)
  const label = raw ? (ENGINE_DISPLAY_NAMES[raw] ?? raw) : 'agent'
  return t('herdr.engine.viaHerdrCore', { engine: label })
}

/** Sanitizes an attachment filename into a plain filename accepted by `terminal.put`. */
export function sanitizePutFilename(name: string): string {
  const base = pathBasename(name)
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip NUL and C0 controls from filenames
    .replace(/[\x00-\x1f\x7f/\\]/g, '_')
    .trim()
  if (!base || base === '.' || base === '..') return 'attachment'
  return base.slice(0, 200)
}

/** Formats an elapsed duration in seconds/minutes (`0s`, `1s`, …, `1m 5s`). */
export function formatHerdrElapsed(
  ms: number,
  t: TranslateFn = createTranslator(getLocaleState().locale),
): string {
  const secs = Math.max(0, Math.floor(ms / 1000))
  if (secs < 60) return t('herdr.time.elapsedSec', { secs })
  const mins = Math.floor(secs / 60)
  const rem = secs % 60
  return rem > 0
    ? t('herdr.time.elapsedMinSec', { mins, secs: rem })
    : t('herdr.time.elapsedMin', { mins })
}

/** Formats a shortened cwd path for the Herdr topbar subtitle. */
export function formatHerdrCwd(cwd: string): string {
  if (!cwd) return ''
  const parts = cwd.replaceAll('\\', '/').split('/').filter(Boolean)
  if (parts.length <= 2) return cwd
  return `…/${parts.slice(-2).join('/')}`
}
