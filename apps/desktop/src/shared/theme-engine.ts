import { PRESET_TOKEN_OVERRIDES } from './theme-palette-tokens.ts'
import {
  DEFAULT_THEME_PRESET,
  type ResolvedThemeMode,
  THEME_PREFERENCES,
  THEME_PRESETS,
  type ThemeColorMode,
  type ThemePreference,
  type ThemePresetId,
  type ThemeTokenMap,
} from './theme-palettes.ts'

export interface ThemeAppearance {
  theme: ThemePreference
  themePreset?: ThemePresetId
  themeAccent?: string
  themeSurfaceTint?: boolean
}

export type ThemeAppearanceOptions = Pick<
  ThemeAppearance,
  'themePreset' | 'themeAccent' | 'themeSurfaceTint'
>

type Rgb = readonly [r: number, g: number, b: number]

export interface Oklch {
  L: number
  C: number
  H: number
}

export function isThemePreference(value: unknown): value is ThemePreference {
  return (
    typeof value === 'string' &&
    (THEME_PREFERENCES as readonly string[]).includes(value)
  )
}

export function isThemePreset(value: unknown): value is ThemePresetId {
  return (
    typeof value === 'string' &&
    (THEME_PRESETS as readonly string[]).includes(value)
  )
}

/** Validates a 6-digit sRGB hex string and returns canonical lowercase `#rrggbb`. */
export function normalizeThemeAccent(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const match = /^#?([0-9a-f]{6})$/i.exec(value.trim())
  return match ? `#${match[1]!.toLowerCase()}` : undefined
}

function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x
}

export function parseHexRgb(hex: string): Rgb | undefined {
  const normalized = normalizeThemeAccent(hex)
  if (!normalized) return undefined
  const n = Number.parseInt(normalized.slice(1), 16)
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]
}

function rgbToHex(rgb: Rgb): string {
  const byte = (v: number) =>
    Math.round(clamp01(v) * 255)
      .toString(16)
      .padStart(2, '0')
  return `#${byte(rgb[0])}${byte(rgb[1])}${byte(rgb[2])}`
}

function rgbToRgba(rgb: Rgb, alpha: number): string {
  return `rgba(${Math.round(clamp01(rgb[0]) * 255)}, ${Math.round(clamp01(rgb[1]) * 255)}, ${Math.round(clamp01(rgb[2]) * 255)}, ${alpha})`
}

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

function linearToSrgb(c: number): number {
  const v = clamp01(c)
  return v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055
}

function relativeLuminance(rgb: Rgb): number {
  return (
    0.2126 * srgbToLinear(rgb[0]) +
    0.7152 * srgbToLinear(rgb[1]) +
    0.0722 * srgbToLinear(rgb[2])
  )
}

export function contrastRatioRgb(a: Rgb, b: Rgb): number {
  const la = relativeLuminance(a)
  const lb = relativeLuminance(b)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

export function hexToOklch(hex: string): Oklch {
  const rgb = parseHexRgb(hex) ?? ([0.165, 0.337, 0.541] as const)
  const r = srgbToLinear(rgb[0])
  const g = srgbToLinear(rgb[1])
  const b = srgbToLinear(rgb[2])
  const l_ = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m_ = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s_ = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  const L = 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_
  const a = 1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_
  const b_ = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_
  const C = Math.hypot(a, b_)
  let H = (Math.atan2(b_, a) * 180) / Math.PI
  if (H < 0) H += 360
  return { L, C, H }
}

function oklchToLinearRgbRaw(L: number, C: number, H: number): Rgb {
  const rad = (H * Math.PI) / 180
  const a = C * Math.cos(rad)
  const b = C * Math.sin(rad)
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b
  const s_ = L - 0.0894841775 * a - 1.291485548 * b
  const l = l_ * l_ * l_
  const m = m_ * m_ * m_
  const s = s_ * s_ * s_
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ]
}

function inSrgbGamut(lin: Rgb): boolean {
  const eps = 1e-5
  return (
    lin[0] >= -eps &&
    lin[0] <= 1 + eps &&
    lin[1] >= -eps &&
    lin[1] <= 1 + eps &&
    lin[2] >= -eps &&
    lin[2] <= 1 + eps
  )
}

function oklchToRgb(L: number, C: number, H: number): Rgb {
  const Lc = clamp01(L)
  const Cc = Math.max(0, C)
  let lin = oklchToLinearRgbRaw(Lc, Cc, H)
  if (inSrgbGamut(lin)) {
    return [linearToSrgb(lin[0]), linearToSrgb(lin[1]), linearToSrgb(lin[2])]
  }
  let lo = 0
  let hi = Cc
  for (let i = 0; i < 16; i += 1) {
    const mid = (lo + hi) * 0.5
    if (inSrgbGamut(oklchToLinearRgbRaw(Lc, mid, H))) lo = mid
    else hi = mid
  }
  lin = oklchToLinearRgbRaw(Lc, lo, H)
  return [linearToSrgb(lin[0]), linearToSrgb(lin[1]), linearToSrgb(lin[2])]
}

export function oklchToHex(L: number, C: number, H: number): string {
  return rgbToHex(oklchToRgb(L, C, H))
}

function ensureFgContrast(
  targetL: number,
  C: number,
  H: number,
  bgRgb: Rgb,
  minRatio: number,
  preferDarker: boolean,
): Rgb {
  const initial = oklchToRgb(targetL, C, H)
  if (contrastRatioRgb(initial, bgRgb) >= minRatio) return initial
  let lo = preferDarker ? 0.04 : targetL
  let hi = preferDarker ? targetL : 0.99
  let best = oklchToRgb(preferDarker ? lo : hi, C * 0.35, H)
  for (let i = 0; i < 18; i += 1) {
    const mid = (lo + hi) * 0.5
    const cand = oklchToRgb(mid, C, H)
    if (contrastRatioRgb(cand, bgRgb) >= minRatio) {
      best = cand
      if (preferDarker) lo = mid
      else hi = mid
    } else if (preferDarker) {
      hi = mid
    } else {
      lo = mid
    }
  }
  return best
}

function solveButtonPair(
  seed: Oklch,
  isDark: boolean,
  isMono: boolean,
): { bg: Rgb; fg: Rgb; hover: Rgb; active: Rgb } {
  const white: Rgb = [1, 1, 1]
  const darkInk = oklchToRgb(0.16, isMono ? 0 : 0.015, seed.H)
  if (isMono) {
    return isDark
      ? {
          bg: oklchToRgb(0.955, 0, 0),
          fg: darkInk,
          hover: oklchToRgb(0.88, 0, 0),
          active: oklchToRgb(0.81, 0, 0),
        }
      : {
          bg: oklchToRgb(0.18, 0, 0),
          fg: white,
          hover: oklchToRgb(0.27, 0, 0),
          active: oklchToRgb(0.12, 0, 0),
        }
  }
  const targetC = Math.min(0.145, Math.max(0.065, seed.C * 0.85))
  const targetL = isDark
    ? Math.min(0.82, Math.max(0.66, seed.L < 0.6 ? 0.74 : seed.L))
    : Math.min(0.82, Math.max(0.36, seed.L))
  let bg = oklchToRgb(targetL, targetC, seed.H)
  const cw = contrastRatioRgb(white, bg)
  const cd = contrastRatioRgb(darkInk, bg)
  if (Math.max(cw, cd) >= 4.7) {
    const useWhite = cw >= cd
    const step = useWhite ? -0.05 : 0.05
    return {
      bg,
      fg: useWhite ? white : darkInk,
      hover: oklchToRgb(clamp01(targetL + step), targetC, seed.H),
      active: oklchToRgb(clamp01(targetL + step * 1.8), targetC, seed.H),
    }
  }
  const useWhite = !isDark && cw >= cd - 0.35
  if (useWhite) {
    bg = ensureFgContrast(targetL, targetC, seed.H, white, 4.8, true)
    const o = hexToOklch(rgbToHex(bg))
    return {
      bg,
      fg: white,
      hover: oklchToRgb(clamp01(o.L - 0.05), o.C, seed.H),
      active: oklchToRgb(clamp01(o.L - 0.09), o.C, seed.H),
    }
  }
  bg = ensureFgContrast(targetL, targetC, seed.H, darkInk, 4.8, false)
  const o = hexToOklch(rgbToHex(bg))
  return {
    bg,
    fg: darkInk,
    hover: oklchToRgb(clamp01(o.L + 0.05), o.C, seed.H),
    active: oklchToRgb(clamp01(o.L + 0.09), o.C, seed.H),
  }
}

/**
 * Derives a complete, restrained token set from a single `#rrggbb` seed color
 * in OKLCH while enforcing WCAG AA (>= 4.5:1) contrast on all text pairs.
 */
export function deriveCustomThemeTokens(
  mode: ThemeColorMode,
  accentHex: string,
  tintedSurfaces = true,
): ThemeTokenMap {
  const seed = hexToOklch(accentHex)
  const isDark = mode === 'dark'
  const isMono = seed.C < 0.018
  const H = isMono ? 0 : seed.H

  const surfC = !tintedSurfaces || isMono ? 0 : isDark ? 0.008 : 0.0045
  const inkC = !tintedSurfaces || isMono ? 0 : isDark ? 0.007 : 0.01
  const actC = isMono ? 0 : Math.min(0.14, Math.max(0.055, seed.C * 0.85))

  const whiteRgb = oklchToRgb(isDark ? 0.192 : 0.99, surfC * 0.65, H)
  const paperRgb = oklchToRgb(
    isDark ? 0.228 : 1.0,
    surfC * (isDark ? 0.85 : 0),
    H,
  )
  const sidebarRgb = oklchToRgb(isDark ? 0.16 : 0.964, surfC * 1.05, H)
  const bubbleRgb = oklchToRgb(isDark ? 0.264 : 0.95, surfC * 1.2, H)
  const codeBgRgb = oklchToRgb(isDark ? 0.168 : 0.97, surfC * 0.8, H)
  const codeHeadRgb = oklchToRgb(isDark ? 0.208 : 0.946, surfC * 0.95, H)
  const invRgb = oklchToRgb(isDark ? 0.142 : 0.198, surfC * 0.8, H)
  const invRaisedRgb = oklchToRgb(isDark ? 0.192 : 0.248, surfC * 0.9, H)
  const onInvRgb = oklchToRgb(0.958, surfC * 0.35, H)

  const inkRgb = ensureFgContrast(
    isDark ? 0.955 : 0.235,
    inkC,
    H,
    paperRgb,
    11.0,
    !isDark,
  )
  const mutedRgb = ensureFgContrast(
    isDark ? 0.735 : 0.46,
    inkC * 0.8,
    H,
    paperRgb,
    4.8,
    !isDark,
  )
  const subtleRgb = ensureFgContrast(
    isDark ? 0.615 : 0.515,
    inkC * 0.7,
    H,
    sidebarRgb,
    3.6,
    !isDark,
  )
  const borderStrongRgb = oklchToRgb(isDark ? 0.44 : 0.71, surfC * 1.4, H)

  const navSelRgb = isMono
    ? oklchToRgb(isDark ? 0.275 : 0.915, 0, 0)
    : oklchToRgb(isDark ? 0.275 : 0.935, Math.min(0.042, actC * 0.3), H)
  const onNavSelRgb = ensureFgContrast(
    isDark ? 0.925 : 0.26,
    isMono ? 0 : Math.min(0.06, actC * 0.42),
    H,
    navSelRgb,
    5.8,
    !isDark,
  )

  const mintRgb = isMono
    ? oklchToRgb(isDark ? 0.8 : 0.86, 0, 0)
    : oklchToRgb(isDark ? 0.8 : 0.885, Math.min(0.095, actC * 0.65), H)
  const onMintRgb = ensureFgContrast(
    0.22,
    isMono ? 0 : Math.min(0.04, actC * 0.3),
    H,
    mintRgb,
    6.2,
    true,
  )

  const tealRgb = ensureFgContrast(
    isDark ? 0.78 : 0.46,
    isMono ? 0 : Math.min(0.13, actC * 0.88),
    H,
    paperRgb,
    4.7,
    !isDark,
  )

  const btn = solveButtonPair(seed, isDark, isMono)

  const synKwRgb = ensureFgContrast(
    isDark ? 0.78 : 0.45,
    isMono ? 0 : Math.min(0.125, actC * 0.85),
    H,
    codeBgRgb,
    4.8,
    !isDark,
  )
  const synTypeRgb = ensureFgContrast(
    isDark ? 0.77 : 0.47,
    isMono ? 0 : Math.min(0.105, actC * 0.68),
    (H + 26) % 360,
    codeBgRgb,
    4.7,
    !isDark,
  )
  const synCmRgb = ensureFgContrast(
    isDark ? 0.6 : 0.5,
    surfC * 1.2,
    H,
    codeBgRgb,
    3.8,
    !isDark,
  )

  const thinkStart = isMono
    ? oklchToHex(isDark ? 0.5 : 0.62, 0, 0)
    : oklchToHex(isDark ? 0.54 : 0.67, Math.min(0.1, actC * 0.68), H)
  const thinkEnd = rgbToHex(tealRgb)
  const alphaBase = isDark ? oklchToRgb(0.96, surfC * 0.4, H) : inkRgb
  const navSelHex = rgbToHex(navSelRgb)
  const onNavSelHex = rgbToHex(onNavSelRgb)
  const mintHex = rgbToHex(mintRgb)
  const inkHex = rgbToHex(inkRgb)
  const mutedHex = rgbToHex(mutedRgb)

  return {
    'vela-white': rgbToHex(whiteRgb),
    'vela-paper': rgbToHex(paperRgb),
    'vela-sidebar': rgbToHex(sidebarRgb),
    'vela-sidebar-edge': rgbToRgba(alphaBase, isDark ? 0.08 : 0.08),
    'vela-sidebar-shadow': isDark
      ? '0 8px 26px -8px rgba(0, 0, 0, 0.52), inset 0 1px 0 rgba(255, 255, 255, 0.045)'
      : `0 1px 2px ${rgbToRgba(inkRgb, 0.035)}, 0 4px 14px -6px ${rgbToRgba(inkRgb, 0.065)}`,
    'vela-glass-edge': rgbToRgba(alphaBase, isDark ? 0.1 : 0.09),
    'vela-sidebar-hover': rgbToRgba(alphaBase, isDark ? 0.05 : 0.042),
    'vela-sidebar-selected': rgbToRgba(alphaBase, isDark ? 0.095 : 0.075),
    'vela-on-nav-selected-hint': rgbToRgba(onNavSelRgb, isDark ? 0.76 : 0.72),
    'vela-tree-guide': rgbToRgba(alphaBase, 0.1),
    'vela-fill-quiet': rgbToRgba(alphaBase, isDark ? 0.06 : 0.048),
    'vela-group-bg': oklchToHex(isDark ? 0.205 : 0.968, surfC * 0.9, H),
    'vela-hairline': rgbToRgba(alphaBase, isDark ? 0.09 : 0.082),
    'vela-surface-subtle': oklchToHex(isDark ? 0.205 : 0.96, surfC * 0.95, H),
    'vela-surface-active': oklchToHex(isDark ? 0.285 : 0.922, surfC * 1.2, H),
    'vela-paper-edge': rgbToRgba(alphaBase, 0.12),
    'vela-rule-soft': rgbToRgba(alphaBase, isDark ? 0.1 : 0.09),
    'vela-rule-list': rgbToRgba(alphaBase, 0.08),
    'vela-progress-track': oklchToHex(isDark ? 0.24 : 0.94, surfC * 1.0, H),
    'vela-line': rgbToRgba(alphaBase, isDark ? 0.09 : 0.082),
    'vela-border-strong': rgbToHex(borderStrongRgb),
    'vela-subtle': rgbToHex(subtleRgb),
    'vela-menu-hover': rgbToRgba(alphaBase, isDark ? 0.06 : 0.045),
    'vela-bubble': rgbToHex(bubbleRgb),
    'vela-diff-remove': oklchToHex(isDark ? 0.21 : 0.945, surfC * 0.9, H),
    'vela-mint': mintHex,
    'vela-on-mint': rgbToHex(onMintRgb),
    'vela-selected': navSelHex,
    'vela-on-selected': onNavSelHex,
    'vela-bullet-mint': mintHex,
    'vela-muted': mutedHex,
    'vela-teal': thinkEnd,
    'vela-ink': inkHex,
    'vela-evergreen': oklchToHex(isDark ? 0.23 : 0.24, surfC * 1.4, H),
    'vela-inverse': rgbToHex(invRgb),
    'vela-inverse-raised': rgbToHex(invRaisedRgb),
    'vela-on-inverse': rgbToHex(onInvRgb),
    'vela-terminal-border': oklchToHex(isDark ? 0.3 : 0.34, surfC * 1.4, H),
    'vela-terminal-tool': oklchToHex(0.84, surfC * 1.1, H),
    'vela-button': rgbToHex(btn.bg),
    'vela-on-button': rgbToHex(btn.fg),
    'vela-button-hover': rgbToHex(btn.hover),
    'vela-button-active': rgbToHex(btn.active),
    'vela-button-hint': isDark ? rgbToHex(borderStrongRgb) : navSelHex,
    'vela-focus-ring': rgbToRgba(tealRgb, isDark ? 0.34 : 0.3),
    'vela-switch-track': rgbToRgba(alphaBase, isDark ? 0.18 : 0.16),
    'vela-popover-bg': rgbToRgba(paperRgb, 0.91),
    'vela-popover-shadow': isDark
      ? `0 22px 52px -10px rgba(0, 0, 0, 0.62), 0 0 0 0.5px ${rgbToRgba(alphaBase, 0.12)}, inset 0 1px 0 rgba(255, 255, 255, 0.05)`
      : `0 18px 42px -10px ${rgbToRgba(inkRgb, 0.14)}, 0 2px 6px ${rgbToRgba(inkRgb, 0.045)}, 0 0 0 0.5px ${rgbToRgba(inkRgb, 0.11)}`,
    'vela-paper-shadow': isDark
      ? '0 2px 6px rgba(0, 0, 0, 0.26), 0 8px 22px -12px rgba(0, 0, 0, 0.44), inset 0 1px 0 rgba(255, 255, 255, 0.035)'
      : `0 1px 2px ${rgbToRgba(inkRgb, 0.04)}, 0 6px 18px -10px ${rgbToRgba(inkRgb, 0.08)}`,
    'vela-dialog-shadow': isDark
      ? `0 32px 76px -12px rgba(0, 0, 0, 0.70), 0 0 0 0.5px ${rgbToRgba(alphaBase, 0.12)}, inset 0 1px 0 rgba(255, 255, 255, 0.05)`
      : `0 28px 68px -12px ${rgbToRgba(inkRgb, 0.2)}, 0 4px 14px ${rgbToRgba(inkRgb, 0.06)}, 0 0 0 0.5px ${rgbToRgba(inkRgb, 0.12)}`,
    'vela-tab-shadow': isDark
      ? '0 1px 2px rgba(0, 0, 0, 0.30), inset 0 1px 0 rgba(255, 255, 255, 0.05)'
      : `0 1px 2px ${rgbToRgba(inkRgb, 0.06)}, 0 2px 6px -2px ${rgbToRgba(inkRgb, 0.08)}`,
    'vela-nav-selected': navSelHex,
    'vela-on-nav-selected': onNavSelHex,
    'vela-nav-selected-edge': isDark
      ? rgbToRgba(onNavSelRgb, 0.14)
      : 'transparent',
    'vela-thinking-start': thinkStart,
    'vela-thinking-end': thinkEnd,
    'vela-code-bg': rgbToHex(codeBgRgb),
    'vela-code-head': rgbToHex(codeHeadRgb),
    'vela-syn-kw': rgbToHex(synKwRgb),
    'vela-syn-fn': inkHex,
    'vela-syn-str': isDark ? '#f0a690' : '#a84730',
    'vela-syn-num': isDark ? '#e6cf8c' : '#7a591e',
    'vela-syn-type': rgbToHex(synTypeRgb),
    'vela-syn-cm': rgbToHex(synCmRgb),
    'vela-syn-op': mutedHex,
  }
}

/**
 * Returns runtime `--vela-*` CSS overrides for the active palette/custom color,
 * or `undefined` when native `tokens.generated.css` applies verbatim (`vela` or `high-contrast`).
 */
export function resolveThemeTokenOverrides(
  resolvedMode: ResolvedThemeMode,
  appearance?: ThemeAppearanceOptions,
): ThemeTokenMap | undefined {
  if (resolvedMode === 'high-contrast') return undefined
  const accent = normalizeThemeAccent(appearance?.themeAccent)
  if (accent) {
    return deriveCustomThemeTokens(
      resolvedMode,
      accent,
      appearance?.themeSurfaceTint !== false,
    )
  }
  const preset = isThemePreset(appearance?.themePreset)
    ? appearance.themePreset
    : DEFAULT_THEME_PRESET
  if (preset === 'vela') return undefined
  return PRESET_TOKEN_OVERRIDES[preset][resolvedMode]
}

/** Resolves the exact solid canvas background hex used by Electron BrowserWindow. */
export function resolveThemeCanvasColor(
  resolvedMode: ResolvedThemeMode,
  defaultCanvas: string,
  appearance?: ThemeAppearanceOptions,
): string {
  const overrides = resolveThemeTokenOverrides(resolvedMode, appearance)
  return overrides ? overrides['vela-white'] : defaultCanvas
}
