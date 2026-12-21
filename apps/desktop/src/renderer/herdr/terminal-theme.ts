/**
 * Pure terminal theme, curated 16-color Vela Paper & Ink ANSI palettes,
 * typography/Nerd Font fallback, surface derivation, and inherited profile resolver
 * for the embedded `@xterm/xterm` surface.
 */

import type { ITheme } from '@xterm/xterm'
import type {
  InheritedTerminalProfile,
  TerminalAppearanceMode,
  TerminalCursorStyle,
  TerminalOptionAsMeta,
  TerminalPalette,
  TerminalProfileSnapshot,
} from '../../shared/terminal-profile.ts'
import { parseHexRgb } from '../../shared/theme-engine.ts'
import type { ResolvedThemeMode } from '../../shared/theme-palettes.ts'

export type VelaTerminalTokens = {
  inverse: string
  inverseRaised: string
  onInverse: string
  mint: string
  terminalBorder: string
  terminalTool: string
  monoFont: string
  chatTextPx: number
}

export type TerminalSearchDecorations = {
  matchBackground: string
  matchBorder: string
  matchOverviewRuler: string
  activeMatchBackground: string
  activeMatchBorder: string
  activeMatchColorOverviewRuler: string
}

export type ResolvedTerminalSurface = {
  background: string
  foreground: string
  raisedBackground: string
  borderColor: string
  mutedForeground: string
  isLight: boolean
  searchDecorations: TerminalSearchDecorations
}

export type ResolvedTerminalAppearance = {
  theme: ITheme
  fontFamily: string
  fontSize: number
  lineHeight: number
  cursorStyle: TerminalCursorStyle
  cursorBlink: boolean
  scrollback: number
  optionAsMeta: TerminalOptionAsMeta
  surface: ResolvedTerminalSurface
}

export const MIN_TERMINAL_SCROLLBACK = 1_000
export const MAX_TERMINAL_SCROLLBACK = 50_000
export const DEFAULT_TERMINAL_SCROLLBACK = 5_000
const MIN_TERMINAL_LINE_HEIGHT = 1.0
const MAX_TERMINAL_LINE_HEIGHT = 2.0
export const DEFAULT_TERMINAL_LINE_HEIGHT = 1.35
const DEFAULT_TERMINAL_CURSOR_STYLE: TerminalCursorStyle = 'block'
export const NERD_FONT_FALLBACK = 'Symbols Nerd Font Mono'
export const FALLBACK_MONO_FONT =
  '"Geist Mono", ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace'

type Ansi16Palette = Required<
  Pick<
    ITheme,
    | 'black'
    | 'red'
    | 'green'
    | 'yellow'
    | 'blue'
    | 'magenta'
    | 'cyan'
    | 'white'
    | 'brightBlack'
    | 'brightRed'
    | 'brightGreen'
    | 'brightYellow'
    | 'brightBlue'
    | 'brightMagenta'
    | 'brightCyan'
    | 'brightWhite'
  >
>

const VELA_MODE_DEFAULTS: Readonly<
  Record<
    ResolvedThemeMode,
    {
      background: string
      raisedBackground: string
      foreground: string
      cursor: string
      border: string
      tool: string
      selectionBackground: string
      ansi: Ansi16Palette
    }
  >
> = {
  light: {
    background: '#141918',
    raisedBackground: '#1d2422',
    foreground: '#f5f5f0',
    cursor: '#b8e8c8',
    border: '#2e3b38',
    tool: '#c3d4cd',
    selectionBackground: '#2e3b38',
    ansi: {
      black: '#1f2826',
      red: '#f0715b',
      green: '#7fdca4',
      yellow: '#e8c474',
      blue: '#7bb4e3',
      magenta: '#c89de8',
      cyan: '#74d4ce',
      white: '#dce4e0',
      brightBlack: '#788d88',
      brightRed: '#ff8e78',
      brightGreen: '#a6ecc0',
      brightYellow: '#f5da94',
      brightBlue: '#9ccbf0',
      brightMagenta: '#dcbbf5',
      brightCyan: '#9be6e0',
      brightWhite: '#fafbf8',
    },
  },
  dark: {
    background: '#0a0f0e',
    raisedBackground: '#121b19',
    foreground: '#f2f1eb',
    cursor: '#7fdca4',
    border: '#263532',
    tool: '#b9ccc5',
    selectionBackground: '#263532',
    ansi: {
      black: '#1a2422',
      red: '#f47c5b',
      green: '#7fdca4',
      yellow: '#eac778',
      blue: '#7eb8e8',
      magenta: '#cca4eb',
      cyan: '#8fd0ca',
      white: '#d8e0dc',
      brightBlack: '#738882',
      brightRed: '#ff9a7e',
      brightGreen: '#a9efc2',
      brightYellow: '#f7df9c',
      brightBlue: '#a2d0f5',
      brightMagenta: '#e0c2f7',
      brightCyan: '#b0e8e3',
      brightWhite: '#fbfcf9',
    },
  },
  'high-contrast': {
    background: '#0a2224',
    raisedBackground: '#285d57',
    foreground: '#ffffff',
    cursor: '#c2efcf',
    border: '#9bbab3',
    tool: '#e6f2ec',
    selectionBackground: '#285d57',
    ansi: {
      black: '#17383b',
      red: '#ff947a',
      green: '#8ef0b4',
      yellow: '#ffe082',
      blue: '#8ecbff',
      magenta: '#e0b3ff',
      cyan: '#8cf0e8',
      white: '#eef5f2',
      brightBlack: '#9bbab3',
      brightRed: '#ffb4a0',
      brightGreen: '#c2efcf',
      brightYellow: '#fff0b3',
      brightBlue: '#bae0ff',
      brightMagenta: '#efd4ff',
      brightCyan: '#c2faf5',
      brightWhite: '#ffffff',
    },
  },
}

/** Curated light-surface 16-color fallback used when an inherited light theme omits some ANSI slots. */
const LIGHT_SURFACE_BASE_THEME: Required<
  Pick<
    ITheme,
    | 'background'
    | 'foreground'
    | 'cursor'
    | 'cursorAccent'
    | 'selectionBackground'
  >
> &
  Ansi16Palette = {
  background: '#f7f8f7',
  foreground: '#142526',
  cursor: '#2b6369',
  cursorAccent: '#f7f8f7',
  selectionBackground: '#cfe3da',
  black: '#1f2e2d',
  red: '#c23a22',
  green: '#1e744c',
  yellow: '#9a6814',
  blue: '#255e91',
  magenta: '#7a419e',
  cyan: '#1b6d73',
  white: '#d7dfdc',
  brightBlack: '#5a6e6a',
  brightRed: '#db4d34',
  brightGreen: '#288f60',
  brightYellow: '#b57b18',
  brightBlue: '#3375b0',
  brightMagenta: '#9453bc',
  brightCyan: '#23868d',
  brightWhite: '#ffffff',
}

const DARK_SEARCH_DECORATIONS: TerminalSearchDecorations = {
  matchBackground: '#3c4a3e',
  matchBorder: '#6e8c78',
  matchOverviewRuler: '#6e8c78',
  activeMatchBackground: '#2e6b56',
  activeMatchBorder: '#7fdca4',
  activeMatchColorOverviewRuler: '#7fdca4',
}

const LIGHT_SEARCH_DECORATIONS: TerminalSearchDecorations = {
  matchBackground: '#f2ead0',
  matchBorder: '#c8b468',
  matchOverviewRuler: '#c8b468',
  activeMatchBackground: '#9bdab4',
  activeMatchBorder: '#2b6369',
  activeMatchColorOverviewRuler: '#2b6369',
}

const GENERIC_FONT_FAMILIES = new Set([
  'serif',
  'sans-serif',
  'monospace',
  'cursive',
  'fantasy',
  'system-ui',
  'ui-serif',
  'ui-sans-serif',
  'ui-monospace',
  'ui-rounded',
  'math',
  'emoji',
  'fangsong',
])

const PALETTE_KEYS = [
  'background',
  'foreground',
  'cursor',
  'cursorAccent',
  'selectionBackground',
  'selectionForeground',
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'brightBlack',
  'brightRed',
  'brightGreen',
  'brightYellow',
  'brightBlue',
  'brightMagenta',
  'brightCyan',
  'brightWhite',
] as const

type Rgb = readonly [number, number, number]

function parseColorRgb(color: string | undefined): Rgb | undefined {
  if (!color) return undefined
  const trimmed = color.trim()
  if (!trimmed) return undefined
  const direct = parseHexRgb(trimmed)
  if (direct) return direct

  const shortHex = /^#([0-9a-f]{3})$/i.exec(trimmed)
  if (shortHex) {
    const [r, g, b] = shortHex[1]!
    return parseHexRgb(`#${r}${r}${g}${g}${b}${b}`)
  }

  const hexAlpha = /^#([0-9a-f]{6})[0-9a-f]{2}$/i.exec(trimmed)
  if (hexAlpha) {
    return parseHexRgb(`#${hexAlpha[1]!}`)
  }

  const rgbMatch =
    /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*[\d.]+)?\s*\)$/i.exec(
      trimmed,
    )
  if (rgbMatch) {
    return [
      Math.min(255, Number(rgbMatch[1])) / 255,
      Math.min(255, Number(rgbMatch[2])) / 255,
      Math.min(255, Number(rgbMatch[3])) / 255,
    ]
  }
  return undefined
}

function relativeLuminance(rgb: Rgb): number {
  const lin = (c: number) =>
    c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2])
}

function mixHexColors(base: string, target: string, ratio: number): string {
  const a = parseColorRgb(base)
  const b = parseColorRgb(target)
  if (!a || !b) return base
  const t = Math.max(0, Math.min(1, ratio))
  const byte = (v: number) =>
    Math.round(Math.max(0, Math.min(1, v)) * 255)
      .toString(16)
      .padStart(2, '0')
  return `#${byte(a[0] + (b[0] - a[0]) * t)}${byte(a[1] + (b[1] - a[1]) * t)}${byte(a[2] + (b[2] - a[2]) * t)}`
}

/** Returns true when a CSS hex/rgb color is perceptually light (luminance > 0.35). */
export function isLightColor(color: string | undefined): boolean {
  const rgb = parseColorRgb(color)
  if (!rgb) return false
  return relativeLuminance(rgb) > 0.35
}

/** Reads the currently rendered Vela theme mode (`light` | `dark` | `high-contrast`). */
export function readDocumentThemeMode(): ResolvedThemeMode {
  if (typeof document !== 'undefined') {
    const attr = document.documentElement.dataset.theme
    if (attr === 'light' || attr === 'dark' || attr === 'high-contrast') {
      return attr
    }
  }
  if (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function'
  ) {
    if (
      window.matchMedia('(prefers-contrast: more)').matches ||
      window.matchMedia('(forced-colors: active)').matches
    ) {
      return 'high-contrast'
    }
    if (window.matchMedia('(prefers-color-scheme: dark)').matches) {
      return 'dark'
    }
  }
  return 'light'
}

/** Reads whether the OS color scheme currently prefers dark mode. */
export function readSystemPrefersDark(): boolean {
  if (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function'
  ) {
    return window.matchMedia('(prefers-color-scheme: dark)').matches
  }
  return false
}

function readTokenValue(token: string, fallback: string): string {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return fallback
  }
  const value = getComputedStyle(document.documentElement)
    .getPropertyValue(token)
    .trim()
  return value || fallback
}

/** Reads the active Vela CSS variables needed for built-in terminal theming and typography. */
export function readVelaTerminalTokens(
  mode: ResolvedThemeMode,
): VelaTerminalTokens {
  const defaults = VELA_MODE_DEFAULTS[mode]
  const rawMono = readTokenValue('--vela-family-mono', FALLBACK_MONO_FONT)
  const monoFont =
    rawMono && !rawMono.includes('var(') ? rawMono : FALLBACK_MONO_FONT
  const rawChatPx = readTokenValue('--vela-chat-text-size', '14')
  const parsedPx = Number.parseFloat(rawChatPx)
  const chatTextPx = Number.isFinite(parsedPx) && parsedPx > 0 ? parsedPx : 14

  return {
    inverse: readTokenValue('--vela-inverse', defaults.background),
    inverseRaised: readTokenValue(
      '--vela-inverse-raised',
      defaults.raisedBackground,
    ),
    onInverse: readTokenValue('--vela-on-inverse', defaults.foreground),
    mint: readTokenValue('--vela-mint', defaults.cursor),
    terminalBorder: readTokenValue('--vela-terminal-border', defaults.border),
    terminalTool: readTokenValue('--vela-terminal-tool', defaults.tool),
    monoFont,
    chatTextPx,
  }
}

/** Builds Vela's curated, high-contrast 16-color Paper & Ink `ITheme` for the active theme mode. */
export function buildVelaTerminalTheme(
  mode: ResolvedThemeMode,
  tokens?: Partial<VelaTerminalTokens>,
): ITheme {
  const defaults = VELA_MODE_DEFAULTS[mode]
  const background = tokens?.inverse || defaults.background
  const foreground = tokens?.onInverse || defaults.foreground
  const cursor = tokens?.mint || defaults.cursor
  const selectionBackground =
    mode === 'high-contrast'
      ? tokens?.inverseRaised || defaults.selectionBackground
      : tokens?.terminalBorder || defaults.selectionBackground

  return {
    background,
    foreground,
    cursor,
    cursorAccent: background,
    selectionBackground,
    ...defaults.ansi,
  }
}

function splitFontList(raw: string): string[] {
  const out: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (const ch of raw) {
    if (quote) {
      if (ch === quote) quote = null
      else current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === ',') {
      if (current.trim()) out.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  if (current.trim()) out.push(current.trim())
  return out
}

function sanitizeFontName(raw: string): string | null {
  const cleaned = raw
    .replaceAll(/[;{}\r\n\0"']/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned || null
}

function formatCssFontFamily(name: string): string {
  const lower = name.toLowerCase()
  if (GENERIC_FONT_FAMILIES.has(lower)) return lower
  if (/^[a-z0-9-]+$/i.test(name)) return name
  return `"${name}"`
}

const SYMBOL_NERD_FONT_RE =
  /^(?:symbols\s+nerd\s+font|nerd\s+fonts?\s+symbols)\b/i

const NON_MONO_FALLBACK_FONT_RE =
  /^(?:pingfang|hiragino|heiti|stheiti|songti|stsong|kaiti|stkaiti|yuanti|yu\s*gothic|yu\s*mincho|meiryo|ms\s+gothic|malgun\s+gothic|apple\s+sd\s+gothic\s+neo|noto\s+(?:sans|serif)(?:\s+cjk|\s+(?:sc|tc|jp|kr|hk))?\b|source\s+han\s+(?:sans|serif)|microsoft\s+yahei|simsun|simhei|wenquanyi|apple\s+symbols|apple\s+color\s+emoji|segoe\s+ui\s+(?:emoji|symbol)|noto\s+(?:color\s+)?emoji|twemoji|joypixels|symbola|last\s+resort)\b/i

const NON_MONO_GENERIC_FAMILIES = new Set([
  'serif',
  'sans-serif',
  'cursive',
  'fantasy',
  'system-ui',
  'ui-serif',
  'ui-sans-serif',
  'ui-rounded',
  'math',
  'emoji',
  'fangsong',
])

function isSymbolNerdFont(name: string): boolean {
  return SYMBOL_NERD_FONT_RE.test(name)
}

function isSecondaryFallbackFont(name: string): boolean {
  const lower = name.toLowerCase()
  if (NON_MONO_GENERIC_FAMILIES.has(lower)) return true
  if (/\b(?:mono|term|code)\b/i.test(name)) return false
  return NON_MONO_FALLBACK_FONT_RE.test(name)
}

/**
 * Builds a deduplicated CSS `font-family` stack that keeps guaranteed monospace fonts
 * ahead of proportional CJK/Symbol/Emoji fallbacks (preventing missing app-bundled fonts
 * like Kaku's JetBrains Mono from falling into proportional PingFang SC for ASCII cells):
 * 1. Inherited primary monospace fonts
 * 2. Vela guaranteed monospace fallbacks before generic `monospace`
 * 3. Nerd Font symbol fallback (`nerdFontFamily`, `"Symbols Nerd Font Mono"`)
 * 4. Inherited CJK / Symbol / Emoji fallbacks
 * 5. Generic `monospace`
 */
export function buildTerminalFontFamily(options: {
  inheritedFamilies?: readonly string[]
  nerdFontFamily?: string
  velaMonoFont?: string
}): string {
  const velaParts = splitFontList(options.velaMonoFont || FALLBACK_MONO_FONT)
  const inheritedParts = (options.inheritedFamilies ?? []).flatMap(
    splitFontList,
  )

  const primaryMono: string[] = []
  const inheritedNerd: string[] = []
  const secondaryFallback: string[] = []
  for (const raw of inheritedParts) {
    const name = sanitizeFontName(raw)
    if (!name) continue
    if (name.toLowerCase() === 'monospace') continue
    if (isSymbolNerdFont(name)) {
      inheritedNerd.push(name)
    } else if (isSecondaryFallbackFont(name)) {
      secondaryFallback.push(name)
    } else {
      primaryMono.push(name)
    }
  }

  const velaMonoNonGeneric: string[] = []
  for (const raw of velaParts) {
    const name = sanitizeFontName(raw)
    if (!name || name.toLowerCase() === 'monospace') continue
    velaMonoNonGeneric.push(name)
  }

  const nerdParts = [
    ...inheritedNerd,
    ...(options.nerdFontFamily ? splitFontList(options.nerdFontFamily) : []),
    NERD_FONT_FALLBACK,
  ]

  const combined = [
    ...primaryMono,
    ...velaMonoNonGeneric,
    ...nerdParts,
    ...secondaryFallback,
    'monospace',
  ]

  const seen = new Set<string>()
  const formatted: string[] = []
  for (const candidate of combined) {
    const name = sanitizeFontName(candidate)
    if (!name) continue
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    formatted.push(formatCssFontFamily(name))
  }
  return formatted.join(', ') || FALLBACK_MONO_FONT
}

/** Clamps terminal scrollback to a safe memory range (`1,000..50,000`). */
export function clampTerminalScrollback(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_TERMINAL_SCROLLBACK
  }
  return Math.max(
    MIN_TERMINAL_SCROLLBACK,
    Math.min(MAX_TERMINAL_SCROLLBACK, Math.round(value)),
  )
}

/** Clamps terminal line-height to a readable range (`1.0..2.0`). */
export function clampTerminalLineHeight(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_TERMINAL_LINE_HEIGHT
  }
  const clamped = Math.max(
    MIN_TERMINAL_LINE_HEIGHT,
    Math.min(MAX_TERMINAL_LINE_HEIGHT, value),
  )
  return Math.round(clamped * 100) / 100
}

/** Resolves xterm font size from inherited size (scaled by `--vela-chat-text-size` delta) or Vela default. */
export function resolveTerminalFontSizePx(options: {
  inheritedFontSize?: number
  chatTextPx: number
  compact: boolean
}): number {
  const baseChatPx =
    Number.isFinite(options.chatTextPx) && options.chatTextPx > 0
      ? Math.round(options.chatTextPx)
      : 14
  if (
    typeof options.inheritedFontSize === 'number' &&
    Number.isFinite(options.inheritedFontSize) &&
    options.inheritedFontSize > 0
  ) {
    const delta = baseChatPx - 14
    const compactOffset = options.compact ? -1 : 0
    return Math.max(
      10,
      Math.min(
        28,
        Math.round(options.inheritedFontSize + delta + compactOffset),
      ),
    )
  }
  const offset = options.compact ? 2 : 1
  return Math.max(10, baseChatPx - offset)
}

/** Selects the Light, Dark, or static inherited palette matching the active theme mode. */
function selectInheritedPalette(
  profile: InheritedTerminalProfile | null | undefined,
  themeMode: ResolvedThemeMode,
  prefersDark = false,
): TerminalPalette | undefined {
  if (!profile) return undefined
  if (themeMode === 'dark') {
    return profile.darkPalette ?? profile.palette
  }
  if (themeMode === 'light') {
    return profile.lightPalette ?? profile.palette
  }
  return (
    (prefersDark ? profile.darkPalette : profile.lightPalette) ??
    profile.palette
  )
}

function hasAnyPaletteColor(palette: TerminalPalette | undefined): boolean {
  if (!palette) return false
  return PALETTE_KEYS.some(
    (key) =>
      typeof palette[key] === 'string' && palette[key]!.trim().length > 0,
  )
}

function isValidCursorStyle(value: unknown): value is TerminalCursorStyle {
  return value === 'block' || value === 'bar' || value === 'underline'
}

/**
 * Resolves the complete xterm.js appearance, typography, surface chrome colors,
 * search highlight decorations, and Option-as-Meta policy for `TerminalPane`.
 */
export function resolveTerminalAppearance(options: {
  snapshot?: TerminalProfileSnapshot | null
  appearanceMode?: TerminalAppearanceMode
  themeMode: ResolvedThemeMode
  prefersDark?: boolean
  compact?: boolean
  tokens?: Partial<VelaTerminalTokens>
}): ResolvedTerminalAppearance {
  const defaults = VELA_MODE_DEFAULTS[options.themeMode]
  const resolvedTokens: VelaTerminalTokens = {
    inverse: options.tokens?.inverse || defaults.background,
    inverseRaised: options.tokens?.inverseRaised || defaults.raisedBackground,
    onInverse: options.tokens?.onInverse || defaults.foreground,
    mint: options.tokens?.mint || defaults.cursor,
    terminalBorder: options.tokens?.terminalBorder || defaults.border,
    terminalTool: options.tokens?.terminalTool || defaults.tool,
    monoFont: options.tokens?.monoFont || FALLBACK_MONO_FONT,
    chatTextPx: options.tokens?.chatTextPx ?? 14,
  }

  const effectiveMode: TerminalAppearanceMode =
    options.appearanceMode ?? options.snapshot?.appearanceMode ?? 'system'
  const rawProfile = options.snapshot?.profile ?? null
  const activeProfile = effectiveMode === 'system' ? rawProfile : null
  const compact = Boolean(options.compact)

  const inheritedPalette = selectInheritedPalette(
    activeProfile,
    options.themeMode,
    options.prefersDark,
  )
  const useInheritedPalette = hasAnyPaletteColor(inheritedPalette)

  let theme: ITheme
  let surface: ResolvedTerminalSurface

  if (useInheritedPalette && inheritedPalette) {
    const paletteIsLight = inheritedPalette.background
      ? isLightColor(inheritedPalette.background)
      : inheritedPalette.foreground
        ? !isLightColor(inheritedPalette.foreground)
        : options.themeMode === 'light'

    const baseTheme: ITheme = paletteIsLight
      ? { ...LIGHT_SURFACE_BASE_THEME }
      : buildVelaTerminalTheme(options.themeMode, resolvedTokens)

    const merged: ITheme = { ...baseTheme }
    for (const key of PALETTE_KEYS) {
      const value = inheritedPalette[key]?.trim()
      if (value) merged[key] = value
    }
    const background = merged.background ?? baseTheme.background ?? '#141918'
    const foreground = merged.foreground ?? baseTheme.foreground ?? '#f5f5f0'
    if (!inheritedPalette.cursorAccent) {
      merged.cursorAccent = background
    }
    if (!inheritedPalette.selectionBackground) {
      merged.selectionBackground = paletteIsLight
        ? LIGHT_SURFACE_BASE_THEME.selectionBackground
        : baseTheme.selectionBackground
    }
    theme = merged

    const isLight = isLightColor(background)
    surface = {
      background,
      foreground,
      raisedBackground: mixHexColors(
        background,
        foreground,
        isLight ? 0.05 : 0.07,
      ),
      borderColor: mixHexColors(background, foreground, isLight ? 0.14 : 0.16),
      mutedForeground: mixHexColors(
        background,
        foreground,
        isLight ? 0.62 : 0.72,
      ),
      isLight,
      searchDecorations: isLight
        ? LIGHT_SEARCH_DECORATIONS
        : DARK_SEARCH_DECORATIONS,
    }
  } else {
    theme = buildVelaTerminalTheme(options.themeMode, resolvedTokens)
    const background = theme.background ?? defaults.background
    const foreground = theme.foreground ?? defaults.foreground
    const isLight = isLightColor(background)
    surface = {
      background,
      foreground,
      raisedBackground: resolvedTokens.inverseRaised,
      borderColor: resolvedTokens.terminalBorder,
      mutedForeground: resolvedTokens.terminalTool,
      isLight,
      searchDecorations: isLight
        ? LIGHT_SEARCH_DECORATIONS
        : DARK_SEARCH_DECORATIONS,
    }
  }

  return {
    theme,
    fontFamily: buildTerminalFontFamily({
      inheritedFamilies: activeProfile?.fontFamilies,
      nerdFontFamily: activeProfile?.nerdFontFamily,
      velaMonoFont: resolvedTokens.monoFont,
    }),
    fontSize: resolveTerminalFontSizePx({
      inheritedFontSize: activeProfile?.fontSize,
      chatTextPx: resolvedTokens.chatTextPx,
      compact,
    }),
    lineHeight: clampTerminalLineHeight(activeProfile?.lineHeight),
    cursorStyle: isValidCursorStyle(activeProfile?.cursorStyle)
      ? activeProfile.cursorStyle
      : DEFAULT_TERMINAL_CURSOR_STYLE,
    cursorBlink:
      typeof activeProfile?.cursorBlink === 'boolean'
        ? activeProfile.cursorBlink
        : true,
    scrollback: clampTerminalScrollback(activeProfile?.scrollback),
    optionAsMeta: rawProfile?.optionAsMeta ?? 'none',
    surface,
  }
}
