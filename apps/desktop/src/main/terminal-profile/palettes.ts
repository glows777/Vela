/**
 * Color normalization helpers and built-in named terminal palettes (Kaku Light/Dark
 * plus popular Ghostty/WezTerm themes) for strictly static profile resolution.
 */

import type { TerminalPalette } from '../../shared/terminal-profile.ts'

export const ANSI_COLOR_KEYS = [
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
] as const satisfies readonly (keyof TerminalPalette)[]

function clampByte(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(255, Math.round(value)))
}

function byteToHex(value: number): string {
  return clampByte(value).toString(16).padStart(2, '0')
}

/** Converts sRGB unit floats (`0..1`) into lowercase `#rrggbb`. */
export function srgbFloatsToHex(r: number, g: number, b: number): string {
  return `#${byteToHex(r * 255)}${byteToHex(g * 255)}${byteToHex(b * 255)}`
}

/** Normalizes `#rgb`, `#rrggbb`, `#rrggbbaa`, `0xrrggbb`, `rgb(...)`, or `rgba(...)` strings. */
export function normalizeColorString(
  raw: string | undefined,
): string | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  const hexMatch =
    /^(?:#|0x)([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.exec(trimmed)
  if (hexMatch) {
    const digits = hexMatch[1]!
    if (digits.length === 3) {
      const [r, g, b] = digits
      return `#${r}${r}${g}${g}${b}${b}`.toLowerCase()
    }
    return `#${digits.toLowerCase()}`
  }
  const rgbaMatch =
    /^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.]+))?\s*\)$/i.exec(
      trimmed,
    )
  if (rgbaMatch) {
    const r = clampByte(Number(rgbaMatch[1]))
    const g = clampByte(Number(rgbaMatch[2]))
    const b = clampByte(Number(rgbaMatch[3]))
    if (rgbaMatch[4] !== undefined) {
      const alpha = Number(rgbaMatch[4])
      if (!Number.isFinite(alpha)) return undefined
      const clampedAlpha = Math.max(0, Math.min(1, alpha))
      return `rgba(${r}, ${g}, ${b}, ${clampedAlpha})`
    }
    return `#${byteToHex(r)}${byteToHex(g)}${byteToHex(b)}`
  }
  return undefined
}

export function hasAnyPaletteColors(
  palette: TerminalPalette | undefined,
): boolean {
  if (!palette) return false
  return Object.values(palette).some(
    (value) => typeof value === 'string' && value.length > 0,
  )
}

export function mergePalettes(
  base: TerminalPalette | undefined,
  override: TerminalPalette | undefined,
): TerminalPalette | undefined {
  const merged: TerminalPalette = {}
  if (base) {
    for (const [k, v] of Object.entries(base)) {
      if (v) merged[k as keyof TerminalPalette] = v
    }
  }
  if (override) {
    for (const [k, v] of Object.entries(override)) {
      if (v) merged[k as keyof TerminalPalette] = v
    }
  }
  return hasAnyPaletteColors(merged) ? merged : undefined
}

/**
 * Bundled `Kaku Dark` palette matching `/Applications/Kaku.app/Contents/Resources/kaku.lua`
 * (using Kaku's `#29263c` dark surface for ANSI 0 so xterm backgrounds stay readable without
 * WezTerm's `color_overrides`).
 */
export const KAKU_DARK_PALETTE: TerminalPalette = {
  background: '#15141b',
  foreground: '#d5d4d6',
  cursor: '#8e6ad9',
  cursorAccent: '#15141b',
  selectionBackground: 'rgba(142, 106, 217, 0.55)',
  selectionForeground: '#d5d4d6',
  black: '#29263c',
  red: '#d85d5d',
  green: '#58d8ad',
  yellow: '#daae76',
  blue: '#68afda',
  magenta: '#8e6ad9',
  cyan: '#58d8ad',
  white: '#d5d4d6',
  brightBlack: '#6d6d6d',
  brightRed: '#d85d5d',
  brightGreen: '#58d8ad',
  brightYellow: '#daae76',
  brightBlue: '#90c9e6',
  brightMagenta: '#8e6ad9',
  brightCyan: '#58d8ad',
  brightWhite: '#d5d4d6',
}

/** Bundled `Kaku Light` palette matching `/Applications/Kaku.app/Contents/Resources/kaku.lua`. */
export const KAKU_LIGHT_PALETTE: TerminalPalette = {
  background: '#fffcf0',
  foreground: '#100f0f',
  cursor: '#343331',
  cursorAccent: '#fffcf0',
  selectionBackground: '#e8e6db',
  selectionForeground: '#100f0f',
  black: '#100f0f',
  red: '#af3029',
  green: '#536907',
  yellow: '#8e6b02',
  blue: '#205ea6',
  magenta: '#a02f6f',
  cyan: '#1c6c66',
  white: '#575653',
  brightBlack: '#6f6e69',
  brightRed: '#c03e35',
  brightGreen: '#66790d',
  brightYellow: '#8e6b02',
  brightBlue: '#3171b2',
  brightMagenta: '#b74583',
  brightCyan: '#2f968d',
  brightWhite: '#403e3c',
}

const BUILTIN_NAMED_PALETTES: Readonly<Record<string, TerminalPalette>> = {
  'kaku dark': KAKU_DARK_PALETTE,
  'kaku theme': KAKU_DARK_PALETTE,
  'kaku light': KAKU_LIGHT_PALETTE,
  'catppuccin mocha': {
    background: '#1e1e2e',
    foreground: '#cdd6f4',
    cursor: '#f5e0dc',
    cursorAccent: '#1e1e2e',
    selectionBackground: '#585b70',
    selectionForeground: '#cdd6f4',
    black: '#45475a',
    red: '#f38ba8',
    green: '#a6e3a1',
    yellow: '#f9e2af',
    blue: '#89b4fa',
    magenta: '#f5c2e7',
    cyan: '#94e2d5',
    white: '#bac2de',
    brightBlack: '#585b70',
    brightRed: '#f38ba8',
    brightGreen: '#a6e3a1',
    brightYellow: '#f9e2af',
    brightBlue: '#89b4fa',
    brightMagenta: '#f5c2e7',
    brightCyan: '#94e2d5',
    brightWhite: '#a6adc8',
  },
  'catppuccin latte': {
    background: '#eff1f5',
    foreground: '#4c4f69',
    cursor: '#dc8a78',
    cursorAccent: '#eff1f5',
    selectionBackground: '#acb0be',
    selectionForeground: '#4c4f69',
    black: '#5c5f77',
    red: '#d20f39',
    green: '#40a02b',
    yellow: '#df8e1d',
    blue: '#1e66f5',
    magenta: '#ea76cb',
    cyan: '#179299',
    white: '#acb0be',
    brightBlack: '#6c6f85',
    brightRed: '#d20f39',
    brightGreen: '#40a02b',
    brightYellow: '#df8e1d',
    brightBlue: '#1e66f5',
    brightMagenta: '#ea76cb',
    brightCyan: '#179299',
    brightWhite: '#bcc0cc',
  },
  'tokyo night': {
    background: '#1a1b26',
    foreground: '#c0caf5',
    cursor: '#c0caf5',
    cursorAccent: '#1a1b26',
    selectionBackground: '#33467c',
    selectionForeground: '#c0caf5',
    black: '#15161e',
    red: '#f7768e',
    green: '#9ece6a',
    yellow: '#e0af68',
    blue: '#7aa2f7',
    magenta: '#bb9af7',
    cyan: '#7dcfff',
    white: '#a9b1d6',
    brightBlack: '#414868',
    brightRed: '#f7768e',
    brightGreen: '#9ece6a',
    brightYellow: '#e0af68',
    brightBlue: '#7aa2f7',
    brightMagenta: '#bb9af7',
    brightCyan: '#7dcfff',
    brightWhite: '#c0caf5',
  },
  'tokyo night day': {
    background: '#e1e2e7',
    foreground: '#3760bf',
    cursor: '#3760bf',
    cursorAccent: '#e1e2e7',
    selectionBackground: '#b7c1e3',
    selectionForeground: '#3760bf',
    black: '#b4b5b9',
    red: '#f52a65',
    green: '#587539',
    yellow: '#8c6c3e',
    blue: '#2e7de9',
    magenta: '#9854f1',
    cyan: '#007197',
    white: '#6172b0',
    brightBlack: '#a1a6c5',
    brightRed: '#f52a65',
    brightGreen: '#587539',
    brightYellow: '#8c6c3e',
    brightBlue: '#2e7de9',
    brightMagenta: '#9854f1',
    brightCyan: '#007197',
    brightWhite: '#3760bf',
  },
  dracula: {
    background: '#282a36',
    foreground: '#f8f8f2',
    cursor: '#f8f8f2',
    cursorAccent: '#282a36',
    selectionBackground: '#44475a',
    selectionForeground: '#f8f8f2',
    black: '#21222c',
    red: '#ff5555',
    green: '#50fa7b',
    yellow: '#f1fa8c',
    blue: '#bd93f9',
    magenta: '#ff79c6',
    cyan: '#8be9fd',
    white: '#f8f8f2',
    brightBlack: '#6272a4',
    brightRed: '#ff6e6e',
    brightGreen: '#69ff94',
    brightYellow: '#ffffa5',
    brightBlue: '#d6acff',
    brightMagenta: '#ff92df',
    brightCyan: '#a4ffff',
    brightWhite: '#ffffff',
  },
  nord: {
    background: '#2e3440',
    foreground: '#d8dee9',
    cursor: '#d8dee9',
    cursorAccent: '#2e3440',
    selectionBackground: '#4c566a',
    selectionForeground: '#eceff4',
    black: '#3b4252',
    red: '#bf616a',
    green: '#a3be8c',
    yellow: '#ebcb8b',
    blue: '#81a1c1',
    magenta: '#b48ead',
    cyan: '#88c0d0',
    white: '#e5e9f0',
    brightBlack: '#4c566a',
    brightRed: '#bf616a',
    brightGreen: '#a3be8c',
    brightYellow: '#ebcb8b',
    brightBlue: '#81a1c1',
    brightMagenta: '#b48ead',
    brightCyan: '#8fbcbb',
    brightWhite: '#eceff4',
  },
  'solarized dark': {
    background: '#002b36',
    foreground: '#839496',
    cursor: '#93a1a1',
    cursorAccent: '#002b36',
    selectionBackground: '#073642',
    selectionForeground: '#93a1a1',
    black: '#073642',
    red: '#dc322f',
    green: '#859900',
    yellow: '#b58900',
    blue: '#268bd2',
    magenta: '#d33682',
    cyan: '#2aa198',
    white: '#eee8d5',
    brightBlack: '#002b36',
    brightRed: '#cb4b16',
    brightGreen: '#586e75',
    brightYellow: '#657b83',
    brightBlue: '#839496',
    brightMagenta: '#6c71c4',
    brightCyan: '#93a1a1',
    brightWhite: '#fdf6e3',
  },
  'solarized light': {
    background: '#fdf6e3',
    foreground: '#657b83',
    cursor: '#586e75',
    cursorAccent: '#fdf6e3',
    selectionBackground: '#eee8d5',
    selectionForeground: '#586e75',
    black: '#073642',
    red: '#dc322f',
    green: '#859900',
    yellow: '#b58900',
    blue: '#268bd2',
    magenta: '#d33682',
    cyan: '#2aa198',
    white: '#eee8d5',
    brightBlack: '#002b36',
    brightRed: '#cb4b16',
    brightGreen: '#586e75',
    brightYellow: '#657b83',
    brightBlue: '#839496',
    brightMagenta: '#6c71c4',
    brightCyan: '#93a1a1',
    brightWhite: '#fdf6e3',
  },
}

export function lookupBuiltinNamedPalette(
  name: string | undefined,
): TerminalPalette | undefined {
  const key = name?.trim().toLowerCase()
  if (!key) return undefined
  const direct = BUILTIN_NAMED_PALETTES[key]
  if (direct) return { ...direct }
  const normalized = key.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ')
  const fallback = BUILTIN_NAMED_PALETTES[normalized]
  return fallback ? { ...fallback } : undefined
}
