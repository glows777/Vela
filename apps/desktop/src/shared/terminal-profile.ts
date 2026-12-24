/**
 * Shared serializable types for system default terminal detection, static read-only
 * terminal appearance/keybinding inheritance, and built-in xterm configuration.
 */

const KNOWN_TERMINAL_APP_IDS = [
  'kaku',
  'ghostty',
  'iterm2',
  'wezterm',
  'warp',
  'kitty',
  'alacritty',
  'terminal',
  'gnome-terminal',
  'konsole',
  'xterm',
] as const

export type KnownTerminalAppId = (typeof KNOWN_TERMINAL_APP_IDS)[number]

const TERMINAL_APP_IDS = ['auto', ...KNOWN_TERMINAL_APP_IDS] as const

export type TerminalAppId = (typeof TERMINAL_APP_IDS)[number]

export function isKnownTerminalAppId(
  value: unknown,
): value is KnownTerminalAppId {
  return (
    typeof value === 'string' &&
    (KNOWN_TERMINAL_APP_IDS as readonly string[]).includes(value)
  )
}

export function isTerminalAppId(value: unknown): value is TerminalAppId {
  return value === 'auto' || isKnownTerminalAppId(value)
}

const TERMINAL_APPEARANCE_MODES = ['system', 'vela'] as const

export type TerminalAppearanceMode = (typeof TERMINAL_APPEARANCE_MODES)[number]

export function isTerminalAppearanceMode(
  value: unknown,
): value is TerminalAppearanceMode {
  return (
    typeof value === 'string' &&
    (TERMINAL_APPEARANCE_MODES as readonly string[]).includes(value)
  )
}

const TERMINAL_WIDTH_MODES = ['shrink', 'original', 'wrap'] as const

export type TerminalWidthMode = (typeof TERMINAL_WIDTH_MODES)[number]

export const DEFAULT_TERMINAL_WIDTH_MODE: TerminalWidthMode = 'shrink'

export function isTerminalWidthMode(
  value: unknown,
): value is TerminalWidthMode {
  return (
    typeof value === 'string' &&
    (TERMINAL_WIDTH_MODES as readonly string[]).includes(value)
  )
}

export const MIN_TERMINAL_FONT_SIZE = 10
export const MAX_TERMINAL_FONT_SIZE = 28
export const MIN_TERMINAL_SHRINK_FONT_SIZE = 8

/** Normalizes an explicit terminal font size (`10..28` integer), or returns `undefined` when unset/invalid. */
export function normalizeTerminalFontSize(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  const rounded = Math.round(value)
  if (rounded < MIN_TERMINAL_FONT_SIZE || rounded > MAX_TERMINAL_FONT_SIZE) {
    return undefined
  }
  return rounded
}

export type TerminalOptionAsMeta = 'none' | 'left' | 'right' | 'both'

export type TerminalCursorStyle = 'block' | 'bar' | 'underline'

export type TerminalDetectionSource =
  | 'preference'
  | 'launchservices'
  | 'env'
  | 'xdg'
  | 'fallback'

/** Full 16-color ANSI + chrome palette matching xterm.js `ITheme` color keys. */
export type TerminalPalette = {
  background?: string
  foreground?: string
  cursor?: string
  cursorAccent?: string
  selectionBackground?: string
  selectionForeground?: string
  black?: string
  red?: string
  green?: string
  yellow?: string
  blue?: string
  magenta?: string
  cyan?: string
  white?: string
  brightBlack?: string
  brightRed?: string
  brightGreen?: string
  brightYellow?: string
  brightBlue?: string
  brightMagenta?: string
  brightCyan?: string
  brightWhite?: string
}

export type DetectedTerminalApp = {
  id: KnownTerminalAppId
  name: string
  /** macOS bundle identifier (e.g. `fun.tw93.kaku`), omitted on non-macOS platforms. */
  bundleId?: string
  /** Resolved `.app` bundle path or executable path when installed. */
  path?: string
  installed: boolean
}

export type InheritedTerminalProfile = {
  sourceAppId: KnownTerminalAppId
  sourceAppName: string
  /** Static config files read to produce this profile. */
  configPaths: string[]
  /** Preferred font family stack extracted from the terminal config, in fallback order. */
  fontFamilies: string[]
  /** Installed Nerd Font symbol fallback detected on the host (e.g. `Symbols Nerd Font Mono`). */
  nerdFontFamily?: string
  /** Base font size in px/pt when declared in the terminal config. */
  fontSize?: number
  /** Base normal CSS font weight (`100..900`) when statically declared. */
  fontWeight?: number
  /** Bold CSS font weight (`100..900`) when statically declared. */
  fontWeightBold?: number
  /** Light-mode normal CSS font weight when the terminal adapts weight to theme polarity. */
  lightFontWeight?: number
  /** Light-mode bold CSS font weight when the terminal adapts weight to theme polarity. */
  lightFontWeightBold?: number
  /** Dark-mode normal CSS font weight when the terminal adapts weight to theme polarity. */
  darkFontWeight?: number
  /** Dark-mode bold CSS font weight when the terminal adapts weight to theme polarity. */
  darkFontWeightBold?: number
  /** Explicit ligature toggle (`false` when e.g. `harfbuzz_features` disables `calt`/`liga`). */
  fontLigatures?: boolean
  /** Line height multiplier (e.g. `1.2`, `1.45`) when declared in the terminal config. */
  lineHeight?: number
  cursorStyle?: TerminalCursorStyle
  cursorBlink?: boolean
  /** Declared scrollback line count (positive integer). */
  scrollback?: number
  /** Option/Alt-as-Meta behavior for macOS terminals (`left`, `right`, `both`, or `none`). */
  optionAsMeta?: TerminalOptionAsMeta
  /** Human-readable color scheme label (e.g. `Kaku Light / Kaku Dark`). */
  colorSchemeName?: string
  /** Fixed palette when the terminal config defines a single static color scheme. */
  palette?: TerminalPalette
  /** Light-mode palette when the terminal config adapts to system appearance. */
  lightPalette?: TerminalPalette
  /** Dark-mode palette when the terminal config adapts to system appearance. */
  darkPalette?: TerminalPalette
}

export type TerminalProfileSnapshot = {
  /** Saved user preference (`'auto'` or explicit terminal app ID). */
  configuredApp: TerminalAppId
  /** Saved built-in terminal appearance preference (`'system'` or `'vela'`). */
  appearanceMode: TerminalAppearanceMode
  /** System-detected default terminal app (independent of explicit override). */
  detectedDefaultApp: DetectedTerminalApp
  /** Effective terminal app used for external open and appearance inheritance. */
  resolvedApp: DetectedTerminalApp
  /** Source used to resolve `resolvedApp`. */
  resolutionSource: TerminalDetectionSource
  /** Allowlisted terminal apps currently installed on this host. */
  installedApps: DetectedTerminalApp[]
  /** Statically parsed read-only profile for `resolvedApp`, or `null` when none available. */
  profile: InheritedTerminalProfile | null
}

/** In-memory font face loaded from an allowlisted terminal app bundle for renderer `FontFace` registration. */
export type TerminalBundledFontFace = {
  family: string
  weight: string
  style: 'normal' | 'italic'
  data: Uint8Array
}
