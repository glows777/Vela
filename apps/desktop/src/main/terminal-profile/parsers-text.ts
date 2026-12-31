/**
 * Strictly static, read-only text configuration parsers for Ghostty, Kitty, and Alacritty.
 * NEVER executes shell commands or scripts.
 */

import { join, resolve, sep } from 'node:path'
import type {
  InheritedTerminalProfile,
  TerminalCursorStyle,
  TerminalOptionAsMeta,
  TerminalPalette,
} from '../../shared/terminal-profile.ts'
import {
  ANSI_COLOR_KEYS,
  hasAnyPaletteColors,
  lookupBuiltinNamedPalette,
  mergePalettes,
  normalizeColorString,
} from './palettes.ts'

function unquoteValue(raw: string): string {
  const trimmed = raw.trim()
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

function stripInlineHashComment(raw: string): string {
  let quote: '"' | "'" | null = null
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    if (quote) {
      if (ch === '\\') {
        i++
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '#') {
      // Preserve hex colors like `#1a1b26` when `#` is part of the value rather than a comment.
      const prev = i > 0 ? raw[i - 1]! : ''
      const rest = raw.slice(i)
      if (
        /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})(?:\s|$)/.test(rest)
      ) {
        continue
      }
      if (i === 0 || /\s/.test(prev)) {
        return raw.slice(0, i).trimEnd()
      }
    }
  }
  return raw.trimEnd()
}

function parseGhosttyColorLines(content: string): TerminalPalette | undefined {
  const palette: TerminalPalette = {}
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eqIdx = line.indexOf('=')
    if (eqIdx === -1) continue
    const key = line.slice(0, eqIdx).trim().toLowerCase()
    const val = unquoteValue(line.slice(eqIdx + 1))
    if (!val) continue

    if (key === 'background') {
      const color = normalizeColorString(val)
      if (color) palette.background = color
    } else if (key === 'foreground') {
      const color = normalizeColorString(val)
      if (color) palette.foreground = color
    } else if (key === 'cursor-color') {
      const color = normalizeColorString(val)
      if (color) palette.cursor = color
    } else if (key === 'cursor-text') {
      const color = normalizeColorString(val)
      if (color) palette.cursorAccent = color
    } else if (key === 'selection-background') {
      const color = normalizeColorString(val)
      if (color) palette.selectionBackground = color
    } else if (key === 'selection-foreground') {
      const color = normalizeColorString(val)
      if (color) palette.selectionForeground = color
    } else if (key === 'palette') {
      const palMatch = /^(\d{1,2})\s*=\s*(.+)$/.exec(val)
      if (!palMatch) continue
      const idx = Number.parseInt(palMatch[1]!, 10)
      const ansiKey = ANSI_COLOR_KEYS[idx]
      const color = normalizeColorString(palMatch[2]!)
      if (ansiKey && color) palette[ansiKey] = color
    }
  }
  return hasAnyPaletteColors(palette) ? palette : undefined
}

function parseGhosttyThemeDirective(
  raw: string,
):
  | { kind: 'adaptive'; light?: string; dark?: string }
  | { kind: 'single'; name: string }
  | null {
  const trimmed = unquoteValue(raw)
  if (!trimmed) return null
  if (/(?:^|,)\s*(?:light|dark)\s*:/.test(trimmed)) {
    let light: string | undefined
    let dark: string | undefined
    for (const part of trimmed.split(',')) {
      const colonIdx = part.indexOf(':')
      if (colonIdx === -1) continue
      const mode = part.slice(0, colonIdx).trim().toLowerCase()
      const name = unquoteValue(part.slice(colonIdx + 1))
      if (mode === 'light' && name) light = name
      else if (mode === 'dark' && name) dark = name
    }
    if (light || dark) return { kind: 'adaptive', light, dark }
  }
  return { kind: 'single', name: trimmed }
}

function resolveGhosttyThemePalette(
  themeName: string,
  themeDirs: readonly string[],
  readText: (filePath: string) => string | null,
): TerminalPalette | undefined {
  const safeName = themeName.trim()
  if (
    safeName &&
    !safeName.includes('/') &&
    !safeName.includes('\\') &&
    !safeName.includes('\0') &&
    safeName !== '.' &&
    safeName !== '..'
  ) {
    for (const dir of themeDirs) {
      const candidate = join(dir, safeName)
      const content = readText(candidate)
      if (content !== null) {
        const parsed = parseGhosttyColorLines(content)
        if (parsed) return parsed
      }
    }
  }
  return lookupBuiltinNamedPalette(safeName)
}

function buildTextTerminalProfile(
  fields: Omit<InheritedTerminalProfile, 'palette'> & {
    palette?: TerminalPalette
  },
): InheritedTerminalProfile {
  const out: Record<string, unknown> = {
    sourceAppId: fields.sourceAppId,
    sourceAppName: fields.sourceAppName,
    configPaths: fields.configPaths,
    fontFamilies: fields.fontFamilies,
  }
  for (const [key, val] of Object.entries(fields)) {
    if (
      key === 'sourceAppId' ||
      key === 'sourceAppName' ||
      key === 'configPaths' ||
      key === 'fontFamilies' ||
      val === undefined
    ) {
      continue
    }
    if (key === 'palette' && !hasAnyPaletteColors(val as TerminalPalette)) {
      continue
    }
    out[key] = val
  }
  return out as InheritedTerminalProfile
}

/** Parses Ghostty `config` files statically (supporting `light:...,dark:...` themes). */
export function parseGhosttyConfig(options: {
  files: readonly { path: string; content: string }[]
  themeDirs?: readonly string[]
  readText?: (filePath: string) => string | null
}): InheritedTerminalProfile {
  const fontFamilies: string[] = []
  let fontSize: number | undefined
  let lineHeight: number | undefined
  let cursorStyle: TerminalCursorStyle | undefined
  let cursorBlink: boolean | undefined
  let optionAsMeta: TerminalOptionAsMeta | undefined
  let themeDirective: ReturnType<typeof parseGhosttyThemeDirective> = null
  let inlineColors: TerminalPalette | undefined

  for (const file of options.files) {
    const filePalette = parseGhosttyColorLines(file.content)
    inlineColors = mergePalettes(inlineColors, filePalette)

    for (const rawLine of file.content.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line || line.startsWith('#')) continue
      const eqIdx = line.indexOf('=')
      if (eqIdx === -1) continue
      const key = line.slice(0, eqIdx).trim().toLowerCase()
      const val = unquoteValue(line.slice(eqIdx + 1))

      if (key === 'font-family') {
        if (!val) {
          fontFamilies.length = 0
        } else if (!fontFamilies.includes(val)) {
          fontFamilies.push(val)
        }
      } else if (key === 'font-size') {
        const n = Number.parseFloat(val)
        if (Number.isFinite(n) && n >= 6 && n <= 72) fontSize = n
      } else if (key === 'adjust-cell-height') {
        const pct = /^(-?\d+(?:\.\d+)?)%$/.exec(val)
        if (pct) {
          const ratio = 1 + Number.parseFloat(pct[1]!) / 100
          if (Number.isFinite(ratio) && ratio >= 0.8 && ratio <= 2.5) {
            lineHeight = Number(ratio.toFixed(2))
          }
        }
      } else if (key === 'theme') {
        themeDirective = parseGhosttyThemeDirective(val)
      } else if (key === 'cursor-style') {
        const lower = val.toLowerCase()
        if (lower === 'bar') cursorStyle = 'bar'
        else if (lower === 'underline') cursorStyle = 'underline'
        else if (lower === 'block' || lower === 'block_hollow') {
          cursorStyle = 'block'
        }
      } else if (key === 'cursor-style-blink') {
        const lower = val.toLowerCase()
        if (lower === 'true') cursorBlink = true
        else if (lower === 'false') cursorBlink = false
      } else if (key === 'macos-option-as-alt') {
        const lower = val.toLowerCase()
        if (lower === 'true') optionAsMeta = 'both'
        else if (lower === 'false') optionAsMeta = 'none'
        else if (lower === 'left') optionAsMeta = 'left'
        else if (lower === 'right') optionAsMeta = 'right'
      }
    }
  }

  const readText = options.readText ?? (() => null)
  const themeDirs = options.themeDirs ?? []

  let colorSchemeName: string | undefined
  let palette: TerminalPalette | undefined
  let lightPalette: TerminalPalette | undefined
  let darkPalette: TerminalPalette | undefined

  if (themeDirective?.kind === 'adaptive') {
    const resolvedLight = themeDirective.light
      ? resolveGhosttyThemePalette(themeDirective.light, themeDirs, readText)
      : undefined
    const resolvedDark = themeDirective.dark
      ? resolveGhosttyThemePalette(themeDirective.dark, themeDirs, readText)
      : undefined
    lightPalette = mergePalettes(resolvedLight, inlineColors)
    darkPalette = mergePalettes(resolvedDark, inlineColors)
    colorSchemeName = [themeDirective.light, themeDirective.dark]
      .filter(Boolean)
      .join(' / ')
  } else if (themeDirective?.kind === 'single') {
    colorSchemeName = themeDirective.name
    palette = mergePalettes(
      resolveGhosttyThemePalette(themeDirective.name, themeDirs, readText),
      inlineColors,
    )
  } else if (inlineColors) {
    palette = inlineColors
  }

  return buildTextTerminalProfile({
    sourceAppId: 'ghostty',
    sourceAppName: 'Ghostty',
    configPaths: options.files.map((file) => file.path),
    fontFamilies,
    fontSize,
    lineHeight,
    cursorStyle,
    cursorBlink,
    optionAsMeta,
    colorSchemeName,
    palette,
    lightPalette,
    darkPalette,
  })
}

/** Parses Kitty `kitty.conf` statically (with safe 1-level relative `include` inside config dir). */
export function parseKittyConfig(options: {
  path: string
  content: string
  configDir: string
  readText?: (filePath: string) => string | null
}): InheritedTerminalProfile {
  const configPaths = [options.path]
  const fontFamilies: string[] = []
  let fontSize: number | undefined
  let lineHeight: number | undefined
  let cursorStyle: TerminalCursorStyle | undefined
  let cursorBlink: boolean | undefined
  let scrollback: number | undefined
  let optionAsMeta: TerminalOptionAsMeta | undefined
  const palette: TerminalPalette = {}

  const resolvedConfigDir = resolve(options.configDir)

  const processLines = (content: string, allowInclude: boolean) => {
    for (const rawLine of content.split(/\r?\n/)) {
      const cleaned = stripInlineHashComment(rawLine).trim()
      if (!cleaned || cleaned.startsWith('#')) continue
      const match = /^([A-Za-z0-9_]+)\s+(.+)$/.exec(cleaned)
      if (!match) continue
      const key = match[1]!.toLowerCase()
      const val = unquoteValue(match[2]!)
      if (!val) continue

      if (key === 'include' && allowInclude && options.readText) {
        if (
          !val.includes('\0') &&
          !val.startsWith('/') &&
          !val.startsWith('~')
        ) {
          const target = resolve(resolvedConfigDir, val)
          if (target.startsWith(`${resolvedConfigDir}${sep}`)) {
            const included = options.readText(target)
            if (included !== null) {
              if (!configPaths.includes(target)) configPaths.push(target)
              processLines(included, false)
            }
          }
        }
        continue
      }

      if (key === 'font_family') {
        const family = val.startsWith('family=')
          ? unquoteValue(val.slice(7))
          : val
        if (family && family.toLowerCase() !== 'auto') {
          fontFamilies.length = 0
          fontFamilies.push(family)
        }
      } else if (key === 'font_size') {
        const n = Number.parseFloat(val)
        if (Number.isFinite(n) && n >= 6 && n <= 72) fontSize = n
      } else if (key === 'modify_font') {
        const cellHeight = /^cell_height\s+([0-9.]+)%$/.exec(val)
        if (cellHeight) {
          const ratio = Number.parseFloat(cellHeight[1]!) / 100
          if (Number.isFinite(ratio) && ratio >= 0.8 && ratio <= 2.5) {
            lineHeight = Number(ratio.toFixed(2))
          }
        }
      } else if (key === 'cursor_shape') {
        const lower = val.toLowerCase()
        if (lower === 'beam') cursorStyle = 'bar'
        else if (lower === 'underline') cursorStyle = 'underline'
        else if (lower === 'block') cursorStyle = 'block'
      } else if (key === 'cursor_blink_interval') {
        const n = Number.parseFloat(val)
        if (Number.isFinite(n)) cursorBlink = n > 0
      } else if (key === 'scrollback_lines') {
        const n = Number.parseInt(val, 10)
        if (Number.isFinite(n) && n > 0) scrollback = n
      } else if (key === 'macos_option_as_alt') {
        const lower = val.toLowerCase()
        if (lower === 'yes' || lower === 'both' || lower === 'true') {
          optionAsMeta = 'both'
        } else if (lower === 'left') optionAsMeta = 'left'
        else if (lower === 'right') optionAsMeta = 'right'
        else if (lower === 'no' || lower === 'false') optionAsMeta = 'none'
      } else if (key === 'background') {
        const color = normalizeColorString(val)
        if (color) palette.background = color
      } else if (key === 'foreground') {
        const color = normalizeColorString(val)
        if (color) palette.foreground = color
      } else if (key === 'cursor') {
        const color = normalizeColorString(val)
        if (color) palette.cursor = color
      } else if (key === 'cursor_text_color') {
        const color = normalizeColorString(val)
        if (color) palette.cursorAccent = color
      } else if (key === 'selection_background') {
        const color = normalizeColorString(val)
        if (color) palette.selectionBackground = color
      } else if (key === 'selection_foreground') {
        const color = normalizeColorString(val)
        if (color) palette.selectionForeground = color
      } else {
        const colorIdx = /^color(\d{1,2})$/.exec(key)
        if (colorIdx) {
          const ansiKey = ANSI_COLOR_KEYS[Number.parseInt(colorIdx[1]!, 10)]
          const color = normalizeColorString(val)
          if (ansiKey && color) palette[ansiKey] = color
        }
      }
    }
  }

  processLines(options.content, true)

  return buildTextTerminalProfile({
    sourceAppId: 'kitty',
    sourceAppName: 'Kitty',
    configPaths,
    fontFamilies,
    fontSize,
    lineHeight,
    cursorStyle,
    cursorBlink,
    scrollback,
    optionAsMeta,
    palette,
  })
}

/** Parses Alacritty `alacritty.toml` statically using a strict TOML section/key-value reader. */
export function parseAlacrittyConfig(options: {
  path: string
  content: string
}): InheritedTerminalProfile {
  const fontFamilies: string[] = []
  let fontSize: number | undefined
  let cursorStyle: TerminalCursorStyle | undefined
  let cursorBlink: boolean | undefined
  let scrollback: number | undefined
  let optionAsMeta: TerminalOptionAsMeta | undefined
  const palette: TerminalPalette = {}

  let section = ''
  const colorNameToNormal: Readonly<Record<string, keyof TerminalPalette>> = {
    black: 'black',
    red: 'red',
    green: 'green',
    yellow: 'yellow',
    blue: 'blue',
    magenta: 'magenta',
    cyan: 'cyan',
    white: 'white',
  }
  const colorNameToBright: Readonly<Record<string, keyof TerminalPalette>> = {
    black: 'brightBlack',
    red: 'brightRed',
    green: 'brightGreen',
    yellow: 'brightYellow',
    blue: 'brightBlue',
    magenta: 'brightMagenta',
    cyan: 'brightCyan',
    white: 'brightWhite',
  }

  for (const rawLine of options.content.split(/\r?\n/)) {
    const cleaned = stripInlineHashComment(rawLine).trim()
    if (!cleaned || cleaned.startsWith('#')) continue

    const sectionMatch = /^\[([A-Za-z0-9_.-]+)\]$/.exec(cleaned)
    if (sectionMatch) {
      section = sectionMatch[1]!.toLowerCase()
      continue
    }

    const eqIdx = cleaned.indexOf('=')
    if (eqIdx === -1) continue
    const rawKey = cleaned.slice(0, eqIdx).trim().toLowerCase()
    const fullKey = section ? `${section}.${rawKey}` : rawKey
    const val = unquoteValue(cleaned.slice(eqIdx + 1))
    if (!val) continue

    if (fullKey === 'font.normal.family') {
      fontFamilies.length = 0
      fontFamilies.push(val)
    } else if (fullKey === 'font.size') {
      const n = Number.parseFloat(val)
      if (Number.isFinite(n) && n >= 6 && n <= 72) fontSize = n
    } else if (fullKey === 'scrolling.history') {
      const n = Number.parseInt(val, 10)
      if (Number.isFinite(n) && n > 0) scrollback = n
    } else if (fullKey === 'cursor.style.shape') {
      const lower = val.toLowerCase()
      if (lower === 'beam') cursorStyle = 'bar'
      else if (lower === 'underline') cursorStyle = 'underline'
      else if (lower === 'block') cursorStyle = 'block'
    } else if (fullKey === 'cursor.style.blinking') {
      const lower = val.toLowerCase()
      if (lower === 'never' || lower === 'off') cursorBlink = false
      else if (lower === 'on' || lower === 'always') cursorBlink = true
    } else if (fullKey === 'window.option_as_alt') {
      const lower = val.toLowerCase()
      if (lower === 'onlyleft') optionAsMeta = 'left'
      else if (lower === 'onlyright') optionAsMeta = 'right'
      else if (lower === 'both') optionAsMeta = 'both'
      else if (lower === 'none') optionAsMeta = 'none'
    } else if (fullKey === 'colors.primary.background') {
      const color = normalizeColorString(val)
      if (color) palette.background = color
    } else if (fullKey === 'colors.primary.foreground') {
      const color = normalizeColorString(val)
      if (color) palette.foreground = color
    } else if (fullKey === 'colors.cursor.cursor') {
      const color = normalizeColorString(val)
      if (color) palette.cursor = color
    } else if (fullKey === 'colors.cursor.text') {
      const color = normalizeColorString(val)
      if (color) palette.cursorAccent = color
    } else if (fullKey === 'colors.selection.background') {
      const color = normalizeColorString(val)
      if (color) palette.selectionBackground = color
    } else if (fullKey === 'colors.selection.text') {
      const color = normalizeColorString(val)
      if (color) palette.selectionForeground = color
    } else if (fullKey.startsWith('colors.normal.')) {
      const target = colorNameToNormal[fullKey.slice('colors.normal.'.length)]
      const color = normalizeColorString(val)
      if (target && color) palette[target] = color
    } else if (fullKey.startsWith('colors.bright.')) {
      const target = colorNameToBright[fullKey.slice('colors.bright.'.length)]
      const color = normalizeColorString(val)
      if (target && color) palette[target] = color
    }
  }

  return buildTextTerminalProfile({
    sourceAppId: 'alacritty',
    sourceAppName: 'Alacritty',
    configPaths: [options.path],
    fontFamilies,
    fontSize,
    cursorStyle,
    cursorBlink,
    scrollback,
    optionAsMeta,
    palette,
  })
}
