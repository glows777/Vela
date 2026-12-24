/**
 * Pure terminal typography helpers: font-family stack ordering, font size scaling,
 * Light/Dark font weight resolution, and safe scrollback / line-height clamping.
 *
 * macOS metric parity note:
 * - Native macOS terminals (Kaku/WezTerm at 72/144 DPI, CoreText iTerm2/Terminal.app/Ghostty)
 *   define `fontSize` in macOS logical points (1 pt = 2 physical px on 2x Retina = 1 CSS px).
 * - `@xterm/xterm` v6 `TextMetricsMeasureStrategy` measures `fontBoundingBoxAscent +
 *   fontBoundingBoxDescent` (the font's OpenType `hhea`/`OS/2` natural height, e.g. 21px for
 *   JetBrains Mono 16px) and `DomRenderer` computes `cell.height = floor(ceil(charH * dpr) * lineHeight) / dpr`,
 *   matching WezTerm/Kaku's `ceil(natural_cell_height * line_height)` directly without double-inflation.
 */

import {
  type InheritedTerminalProfile,
  MAX_TERMINAL_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
  MIN_TERMINAL_SHRINK_FONT_SIZE,
  normalizeTerminalFontSize,
} from '../../shared/terminal-profile.ts'

export const MIN_TERMINAL_SCROLLBACK = 1_000
export const MAX_TERMINAL_SCROLLBACK = 50_000
export const DEFAULT_TERMINAL_SCROLLBACK = 5_000
const MIN_TERMINAL_LINE_HEIGHT = 1.0
const MAX_TERMINAL_LINE_HEIGHT = 2.0
export const DEFAULT_TERMINAL_LINE_HEIGHT = 1.35
export const DEFAULT_TERMINAL_FONT_WEIGHT = 400
export const DEFAULT_TERMINAL_FONT_WEIGHT_BOLD = 700
export const NERD_FONT_FALLBACK = 'Symbols Nerd Font Mono'
export const FALLBACK_MONO_FONT =
  '"Geist Mono", ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace'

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
 * from falling into proportional CJK fonts for ASCII cells):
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

function clampFontWeight(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const rounded = Math.round(value)
  if (rounded < 100 || rounded > 900) return fallback
  return rounded
}

/**
 * Resolves normal and bold numeric CSS font weights for xterm.js from an inherited
 * profile and the active surface polarity (`isLight`).
 */
export function resolveTerminalFontWeights(
  profile: InheritedTerminalProfile | null | undefined,
  isLight: boolean,
): { fontWeight: number; fontWeightBold: number } {
  if (!profile) {
    return {
      fontWeight: DEFAULT_TERMINAL_FONT_WEIGHT,
      fontWeightBold: DEFAULT_TERMINAL_FONT_WEIGHT_BOLD,
    }
  }
  const rawNormal = isLight
    ? (profile.lightFontWeight ?? profile.fontWeight)
    : (profile.darkFontWeight ?? profile.fontWeight)
  const rawBold = isLight
    ? (profile.lightFontWeightBold ?? profile.fontWeightBold)
    : (profile.darkFontWeightBold ?? profile.fontWeightBold)
  return {
    fontWeight: clampFontWeight(rawNormal, DEFAULT_TERMINAL_FONT_WEIGHT),
    fontWeightBold: clampFontWeight(rawBold, DEFAULT_TERMINAL_FONT_WEIGHT_BOLD),
  }
}

/** Resolves xterm font size from explicit override, inherited size (scaled by `--vela-chat-text-size` delta), or Vela default. */
export function resolveTerminalFontSizePx(options: {
  explicitFontSize?: number
  inheritedFontSize?: number
  chatTextPx: number
  compact: boolean
}): number {
  const compactOffset = options.compact ? -1 : 0
  const explicit = normalizeTerminalFontSize(options.explicitFontSize)
  if (explicit !== undefined) {
    return Math.max(
      MIN_TERMINAL_FONT_SIZE,
      Math.min(MAX_TERMINAL_FONT_SIZE, explicit + compactOffset),
    )
  }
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
    return Math.max(
      MIN_TERMINAL_FONT_SIZE,
      Math.min(
        MAX_TERMINAL_FONT_SIZE,
        Math.round(options.inheritedFontSize + delta + compactOffset),
      ),
    )
  }
  const offset = options.compact ? 2 : 1
  return Math.max(MIN_TERMINAL_FONT_SIZE, baseChatPx - offset)
}

const DEFAULT_MONO_ADVANCE_RATIO = 0.6
const SHRINK_STEP_DENOM = 4
const SHRINK_SAFETY_PX = 2

let measureCanvasCtx: CanvasRenderingContext2D | null | undefined

/**
 * Measures the continuous advance-width-to-fontSize ratio of the active monospace stack
 * via an offscreen 2D canvas. Independent of xterm's current rendered `fontSize`, giving
 * shrink-to-fit a single-step fixed point with zero feedback oscillation.
 */
export function measureMonoAdvanceRatio(options: {
  fontFamily: string
  fontWeight: number
  sampleFontSize?: number
}): number {
  if (typeof document === 'undefined') return DEFAULT_MONO_ADVANCE_RATIO
  if (measureCanvasCtx === undefined) {
    try {
      measureCanvasCtx = document.createElement('canvas').getContext('2d')
    } catch {
      measureCanvasCtx = null
    }
  }
  if (!measureCanvasCtx) return DEFAULT_MONO_ADVANCE_RATIO
  const sampleSize =
    options.sampleFontSize && options.sampleFontSize > 0
      ? options.sampleFontSize
      : 16
  try {
    measureCanvasCtx.font = `${options.fontWeight} ${sampleSize}px ${options.fontFamily}`
    const sample = 'MMMMMMMMMM'
    const width = measureCanvasCtx.measureText(sample).width / sample.length
    if (Number.isFinite(width) && width > 0) {
      const ratio = width / sampleSize
      if (ratio >= 0.35 && ratio <= 1.2) return ratio
    }
  } catch {
    // Fall back to standard monospace advance ratio.
  }
  return DEFAULT_MONO_ADVANCE_RATIO
}

/**
 * Computes the largest xterm `fontSize` (`<= baseFontSize`, `>= minFontSize`, quantized
 * to `0.25 px`) whose device-pixel-snapped cell width fits `cols` columns inside
 * `availableWidthPx` without horizontal clipping or overflow. Never zooms above `baseFontSize`.
 */
export function computeShrinkToFitFontSize(options: {
  availableWidthPx: number
  cols: number
  baseFontSize: number
  advanceRatio: number
  devicePixelRatio?: number
  minFontSize?: number
}): number {
  const base = options.baseFontSize
  const minSize = options.minFontSize ?? MIN_TERMINAL_SHRINK_FONT_SIZE
  if (
    !Number.isFinite(options.availableWidthPx) ||
    options.availableWidthPx <= 0 ||
    !Number.isFinite(options.cols) ||
    options.cols <= 0 ||
    !Number.isFinite(base) ||
    base <= 0
  ) {
    return base
  }
  const ratio =
    Number.isFinite(options.advanceRatio) && options.advanceRatio > 0
      ? options.advanceRatio
      : DEFAULT_MONO_ADVANCE_RATIO
  const dpr =
    typeof options.devicePixelRatio === 'number' &&
    Number.isFinite(options.devicePixelRatio) &&
    options.devicePixelRatio > 0
      ? options.devicePixelRatio
      : 1
  const usableWidth = Math.max(0, options.availableWidthPx - SHRINK_SAFETY_PX)
  const baseCellW = Math.ceil(base * ratio * dpr) / dpr
  if (baseCellW * options.cols <= usableWidth) {
    return base
  }
  const floorSize = Math.min(base, minSize)
  const maxCellW = Math.floor((usableWidth / options.cols) * dpr) / dpr
  if (maxCellW <= 0) return floorSize
  let candidate =
    Math.floor((maxCellW / ratio) * SHRINK_STEP_DENOM) / SHRINK_STEP_DENOM
  while (
    candidate > floorSize &&
    Math.ceil(candidate * ratio * dpr) / dpr > maxCellW
  ) {
    candidate =
      Math.round((candidate - 1 / SHRINK_STEP_DENOM) * SHRINK_STEP_DENOM) /
      SHRINK_STEP_DENOM
  }
  return Math.max(floorSize, Math.min(base, candidate))
}

/** Formats an integer or fractional px size cleanly for tooltips (e.g. `13` or `12.5`). */
export function formatTerminalFontSize(size: number): string {
  const rounded = Math.round(size * 100) / 100
  return Number.isInteger(rounded) ? String(rounded) : String(rounded)
}
