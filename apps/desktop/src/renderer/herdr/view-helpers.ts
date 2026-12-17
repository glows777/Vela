/** Pure view helpers for `HerdrChatView` and `TerminalPane`. */

import { type HerdrTerminal, normalizeHerdrEngine } from '../../shared/herdr.ts'

export const HERDR_DRAWER_MIN_WIDTH = 416
export const HERDR_DRAWER_NARROW_MIN_WIDTH = 280
export const HERDR_DRAWER_MAX_WIDTH = 480
export const HERDR_DRAWER_DEFAULT_WIDTH = 448
const HERDR_MAIN_MIN_WIDTH = 300

const SHELL_NAMES = new Set([
  'zsh',
  'bash',
  'sh',
  'fish',
  'nu',
  'nushell',
  'pwsh',
  'tcsh',
  'csh',
  'ksh',
  'dash',
  'login',
])

const ENGINE_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  claude: 'claude',
  codex: 'codex',
  pi: 'pi',
  agy: 'agy',
  vela: 'vela',
}

/**
 * Clamps the right drawer width to the 416-480px spec band on wide viewports,
 * shrinking down to `HERDR_DRAWER_NARROW_MIN_WIDTH` on narrow containers (e.g. 800x600)
 * so the main chat column keeps at least `HERDR_MAIN_MIN_WIDTH` without clipping topbar controls.
 */
export function clampHerdrDrawerWidth(
  width: number,
  containerWidth?: number,
): number {
  const finite = Number.isFinite(width)
    ? Math.round(width)
    : HERDR_DRAWER_DEFAULT_WIDTH
  if (typeof containerWidth !== 'number' || !Number.isFinite(containerWidth)) {
    return Math.max(
      HERDR_DRAWER_MIN_WIDTH,
      Math.min(finite, HERDR_DRAWER_MAX_WIDTH),
    )
  }
  const roomForDrawer = Math.floor(containerWidth - HERDR_MAIN_MIN_WIDTH)
  const pctCap = Math.floor(containerWidth * 0.55)
  const max = Math.min(
    HERDR_DRAWER_MAX_WIDTH,
    Math.max(0, roomForDrawer),
    pctCap,
  )
  if (max <= 0) return HERDR_DRAWER_NARROW_MIN_WIDTH
  const min =
    max >= HERDR_DRAWER_MIN_WIDTH
      ? HERDR_DRAWER_MIN_WIDTH
      : Math.min(HERDR_DRAWER_NARROW_MIN_WIDTH, max)
  return Math.max(min, Math.min(finite, max))
}

/** Returns the basename of a POSIX/Windows path without throwing on root or empty strings. */
export function pathBasename(rawPath: string): string {
  const trimmed = rawPath.replace(/[\\/]+$/, '')
  if (!trimmed) return rawPath || ''
  const normalized = trimmed.replaceAll('\\', '/')
  const idx = normalized.lastIndexOf('/')
  return idx >= 0 ? normalized.slice(idx + 1) : normalized
}

/** Returns the display title for a Herdr terminal following spec §3.2 (`title || name || basename(cwd)`). */
export function herdrTerminalTitle(terminal: HerdrTerminal): string {
  const title = terminal.title.trim()
  if (title) return title
  const name = terminal.name?.trim()
  if (name) return name
  const cwdBase = pathBasename(terminal.foreground?.cwd || terminal.cwd)
  return cwdBase || terminal.address
}

/** Returns true when the terminal is a plain interactive shell with no detected agent engine. */
export function isPureShellTerminal(terminal: HerdrTerminal): boolean {
  const engine = normalizeHerdrEngine(terminal.engine)
  const fg = normalizeHerdrEngine(terminal.foreground?.name)
  const statusApp = normalizeHerdrEngine(terminal.status?.app)
  if (statusApp && !SHELL_NAMES.has(statusApp)) return false
  if (engine && !SHELL_NAMES.has(engine)) return false
  if (fg && !SHELL_NAMES.has(fg)) return false
  const argv0 = normalizeHerdrEngine(terminal.argv[0])
  if (argv0 && !SHELL_NAMES.has(argv0) && !fg) return false
  return true
}

/** Formats the read-only bottom-left engine summary shown in the Herdr Composer toolbar. */
export function formatHerdrEngineLabel(terminal: HerdrTerminal): string {
  const raw =
    normalizeHerdrEngine(terminal.status?.app) ??
    normalizeHerdrEngine(terminal.engine) ??
    normalizeHerdrEngine(terminal.foreground?.name)
  const label = raw ? (ENGINE_DISPLAY_NAMES[raw] ?? raw) : 'agent'
  return `${label} · via herdr-core`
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

/** Formats a shortened cwd path for the Herdr topbar subtitle. */
export function formatHerdrCwd(cwd: string): string {
  if (!cwd) return ''
  const parts = cwd.replaceAll('\\', '/').split('/').filter(Boolean)
  if (parts.length <= 2) return cwd
  return `…/${parts.slice(-2).join('/')}`
}
