/**
 * Strictly static, read-only Lua configuration parser for Kaku (`kaku.lua`) and
 * WezTerm (`wezterm.lua` / `.wezterm.lua`). NEVER executes user Lua code.
 */

import type {
  InheritedTerminalProfile,
  TerminalCursorStyle,
  TerminalOptionAsMeta,
  TerminalPalette,
} from '../../shared/terminal-profile.ts'
import {
  ANSI_COLOR_KEYS,
  hasAnyPaletteColors,
  KAKU_DARK_PALETTE,
  KAKU_LIGHT_PALETTE,
  lookupBuiltinNamedPalette,
  mergePalettes,
  normalizeColorString,
} from './palettes.ts'

type ParsedLuaConfig = {
  fontFamilies: string[]
  fontSize?: number
  lineHeight?: number
  cursorStyle?: TerminalCursorStyle
  cursorBlink?: boolean
  scrollback?: number
  leftAltComposed?: boolean
  rightAltComposed?: boolean
  colorScheme?: string
  adaptiveSchemes?: { dark: string; light: string }
  colorSchemes: Record<string, TerminalPalette>
  colors?: TerminalPalette
}

/** Strips Lua `--` line comments and `--[[ ... ]]` block comments while preserving string literals. */
export function stripLuaComments(source: string): string {
  const out: string[] = []
  let i = 0
  const len = source.length
  while (i < len) {
    const ch = source[i]!
    const next = source[i + 1]
    if (ch === '"' || ch === "'") {
      const quote = ch
      out.push(ch)
      i++
      while (i < len) {
        const cur = source[i]!
        out.push(cur)
        i++
        if (cur === '\\' && i < len) {
          out.push(source[i]!)
          i++
          continue
        }
        if (cur === quote) break
      }
      continue
    }
    if (ch === '-' && next === '-') {
      const longStart = /^--\[(=*)\[/.exec(source.slice(i))
      if (longStart) {
        const closing = `]${longStart[1]}]`
        const closeIdx = source.indexOf(closing, i + longStart[0].length)
        if (closeIdx === -1) break
        const skipped = source.slice(i, closeIdx + closing.length)
        out.push(skipped.replace(/[^\n]/g, ' '))
        i = closeIdx + closing.length
        continue
      }
      while (i < len && source[i] !== '\n') i++
      continue
    }
    out.push(ch)
    i++
  }
  return out.join('')
}

/** Extracts a balanced `{ ... }` or `( ... )` block starting at `openIndex`. */
function extractBalancedBlock(
  text: string,
  openIndex: number,
  openChar: '{' | '(',
  closeChar: '}' | ')',
): { body: string; endIndex: number } | null {
  if (text[openIndex] !== openChar) return null
  let depth = 0
  let i = openIndex
  const len = text.length
  while (i < len) {
    const ch = text[i]!
    if (ch === '"' || ch === "'") {
      const quote = ch
      i++
      while (i < len) {
        const cur = text[i]!
        i++
        if (cur === '\\' && i < len) {
          i++
          continue
        }
        if (cur === quote) break
      }
      continue
    }
    if (ch === openChar) depth++
    else if (ch === closeChar) {
      depth--
      if (depth === 0) {
        return {
          body: text.slice(openIndex + 1, i),
          endIndex: i + 1,
        }
      }
    }
    i++
  }
  return null
}

function unescapeLuaString(raw: string): string {
  return raw.replace(/\\(['"\\])/g, '$1').trim()
}

function extractConstTables(code: string): Map<string, string> {
  const constants = new Map<string, string>()
  const tableRe = /\blocal\s+([A-Z_][A-Z0-9_]*)\s*=\s*\{/g
  for (const match of code.matchAll(tableRe)) {
    const tableName = match[1]!
    const openIdx = (match.index ?? 0) + match[0].length - 1
    const block = extractBalancedBlock(code, openIdx, '{', '}')
    if (!block) continue
    const entryRe =
      /\b([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(['"])((?:\\.|[^\\])*?)\2/g
    for (const entry of block.body.matchAll(entryRe)) {
      const normalized = normalizeColorString(unescapeLuaString(entry[3]!))
      if (normalized) {
        constants.set(`${tableName}.${entry[1]!}`, normalized)
      }
    }
  }
  return constants
}

function resolveLuaColorExpr(
  rawExpr: string,
  constants: ReadonlyMap<string, string>,
): string | undefined {
  const trimmed = rawExpr.trim()
  const strMatch = /^(['"])((?:\\.|[^\\])*?)\1$/.exec(trimmed)
  if (strMatch) {
    return normalizeColorString(unescapeLuaString(strMatch[2]!))
  }
  return constants.get(trimmed)
}

function parseLuaColorArray(
  body: string,
  constants: ReadonlyMap<string, string>,
): string[] {
  const colors: string[] = []
  const itemRe =
    /(['"])((?:\\.|[^\\])*?)\1|\b([A-Z_][A-Z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*)\b/g
  for (const match of body.matchAll(itemRe)) {
    const token = match[1] ? `${match[1]}${match[2]}${match[1]}` : match[3]!
    const resolved = resolveLuaColorExpr(token, constants)
    if (resolved) colors.push(resolved)
  }
  return colors
}

function parseLuaPaletteTable(
  body: string,
  constants: ReadonlyMap<string, string>,
): TerminalPalette | undefined {
  const palette: TerminalPalette = {}
  const scalarFields: readonly [string, keyof TerminalPalette][] = [
    ['background', 'background'],
    ['foreground', 'foreground'],
    ['cursor_bg', 'cursor'],
    ['cursor_fg', 'cursorAccent'],
    ['selection_bg', 'selectionBackground'],
    ['selection_fg', 'selectionForeground'],
  ]
  for (const [luaKey, targetKey] of scalarFields) {
    const re = new RegExp(
      `\\b${luaKey}\\s*=\\s*((['"])(?:\\\\.|[^\\\\])*?\\2|[A-Z_][A-Z0-9_]*\\.[A-Za-z_][A-Za-z0-9_]*)`,
    )
    const match = re.exec(body)
    if (!match) continue
    const color = resolveLuaColorExpr(match[1]!, constants)
    if (color) palette[targetKey] = color
  }

  for (const [luaKey, offset] of [
    ['ansi', 0],
    ['brights', 8],
  ] as const) {
    const re = new RegExp(`\\b${luaKey}\\s*=\\s*\\{`)
    const match = re.exec(body)
    if (!match || match.index === undefined) continue
    const block = extractBalancedBlock(
      body,
      match.index + match[0].length - 1,
      '{',
      '}',
    )
    if (!block) continue
    const entries = parseLuaColorArray(block.body, constants)
    for (let idx = 0; idx < Math.min(8, entries.length); idx++) {
      const ansiKey = ANSI_COLOR_KEYS[offset + idx]
      if (ansiKey && entries[idx]) {
        palette[ansiKey] = entries[idx]
      }
    }
  }

  return hasAnyPaletteColors(palette) ? palette : undefined
}

function parseLuaFontFamilies(code: string): string[] {
  const families: string[] = []
  const addFamily = (raw: string) => {
    const clean = unescapeLuaString(raw)
    if (clean && !families.includes(clean)) families.push(clean)
  }

  // Prefer explicit `config.font = ...` assignments over nested table fields (e.g. `font_rules`).
  const configFontRe =
    /(?:^|[\s{;,])config\.font\s*=\s*(?:wezterm\.)?(font_with_fallback|font)\s*\(/g
  const bareFontRe =
    /(?:^|[\s{;,])font\s*=\s*(?:wezterm\.)?(font_with_fallback|font)\s*\(/g
  let lastMatch: RegExpExecArray | null = null
  for (const match of code.matchAll(configFontRe)) {
    lastMatch = match
  }
  if (!lastMatch) {
    for (const match of code.matchAll(bareFontRe)) {
      lastMatch = match
    }
  }
  if (!lastMatch || lastMatch.index === undefined) return families

  const callKind = lastMatch[1]!
  const openIdx = lastMatch.index + lastMatch[0].length - 1
  const callBlock = extractBalancedBlock(code, openIdx, '(', ')')
  if (!callBlock) return families

  const inner = callBlock.body.trim()
  if (callKind === 'font') {
    const directStr = /^(['"])((?:\\.|[^\\])*?)\1/.exec(inner)
    if (directStr) {
      addFamily(directStr[2]!)
      return families
    }
    const familyProp = /\bfamily\s*=\s*(['"])((?:\\.|[^\\])*?)\1/.exec(inner)
    if (familyProp) addFamily(familyProp[2]!)
    return families
  }

  // `font_with_fallback({ ... })`
  const braceIdx = inner.indexOf('{')
  const listBody =
    braceIdx >= 0
      ? (extractBalancedBlock(inner, braceIdx, '{', '}')?.body ?? inner)
      : inner

  // Scan top-level elements of the fallback array in declaration order.
  let i = 0
  while (i < listBody.length) {
    const ch = listBody[i]!
    if (ch === '{') {
      const itemBlock = extractBalancedBlock(listBody, i, '{', '}')
      if (!itemBlock) break
      const familyProp = /\bfamily\s*=\s*(['"])((?:\\.|[^\\])*?)\1/.exec(
        itemBlock.body,
      )
      if (familyProp) addFamily(familyProp[2]!)
      i = itemBlock.endIndex
      continue
    }
    if (ch === '"' || ch === "'") {
      const quote = ch
      let j = i + 1
      while (j < listBody.length) {
        if (listBody[j] === '\\') {
          j += 2
          continue
        }
        if (listBody[j] === quote) break
        j++
      }
      addFamily(listBody.slice(i + 1, j))
      i = j + 1
      continue
    }
    i++
  }
  return families
}

function parseLuaCursorStyle(raw: string | undefined): {
  cursorStyle?: TerminalCursorStyle
  cursorBlink?: boolean
} {
  if (!raw) return {}
  const lower = raw.trim().toLowerCase()
  const blink = lower.startsWith('blinking')
    ? true
    : lower.startsWith('steady')
      ? false
      : undefined
  let cursorStyle: TerminalCursorStyle | undefined
  if (lower.includes('bar')) cursorStyle = 'bar'
  else if (lower.includes('underline')) cursorStyle = 'underline'
  else if (lower.includes('block')) cursorStyle = 'block'
  return {
    ...(cursorStyle ? { cursorStyle } : {}),
    ...(blink !== undefined ? { cursorBlink: blink } : {}),
  }
}

function lastNumberAssign(code: string, key: string): number | undefined {
  const re = new RegExp(
    `(?:^|[\\s{;,])(?:config\\.)?${key}\\s*=\\s*([0-9]+(?:\\.[0-9]+)?)\\b`,
    'g',
  )
  let value: number | undefined
  for (const match of code.matchAll(re)) {
    const n = Number.parseFloat(match[1]!)
    if (Number.isFinite(n)) value = n
  }
  return value
}

function lastBoolAssign(code: string, key: string): boolean | undefined {
  const re = new RegExp(
    `(?:^|[\\s{;,])(?:config\\.)?${key}\\s*=\\s*(true|false)\\b`,
    'g',
  )
  let value: boolean | undefined
  for (const match of code.matchAll(re)) {
    value = match[1] === 'true'
  }
  return value
}

function lastStringAssign(code: string, key: string): string | undefined {
  const re = new RegExp(
    `(?:^|[\\s{;,])(?:config\\.)?${key}\\s*=\\s*(['"])((?:\\\\.|[^\\\\])*?)\\1`,
    'g',
  )
  let value: string | undefined
  for (const match of code.matchAll(re)) {
    value = unescapeLuaString(match[2]!)
  }
  return value
}

function parseAdaptiveAppearanceSchemes(
  code: string,
): { dark: string; light: string } | undefined {
  if (!/get_appearance\s*\(/.test(code)) return undefined
  // Pattern 1: `appearance:find('Dark') and 'DarkScheme' or 'LightScheme'`
  const ternary =
    /find\s*\(\s*['"]Dark['"][^)]*\)\s+and\s+(['"])([^'"]+)\1\s+or\s+(['"])([^'"]+)\3/.exec(
      code,
    )
  if (ternary) {
    return { dark: ternary[2]!, light: ternary[4]! }
  }
  // Pattern 2: `if appearance:find 'Dark' then return 'DarkScheme' else return 'LightScheme' end`
  const ifBranch =
    /find\s*\(?\s*['"]Dark['"]\s*\)?[\s\S]{0,120}?then[\s\S]{0,60}?(?:return|=)\s*(['"])([^'"]+)\1[\s\S]{0,80}?else[\s\S]{0,60}?(?:return|=)\s*(['"])([^'"]+)\3/.exec(
      code,
    )
  if (ifBranch) {
    return { dark: ifBranch[2]!, light: ifBranch[4]! }
  }
  return undefined
}

function parseLuaSource(rawSource: string): ParsedLuaConfig {
  const code = stripLuaComments(rawSource)
  const constants = extractConstTables(code)

  const fontFamilies = parseLuaFontFamilies(code)
  const fontSize = lastNumberAssign(code, 'font_size')
  const lineHeight = lastNumberAssign(code, 'line_height')
  const scrollback = lastNumberAssign(code, 'scrollback_lines')
  const cursorRaw = lastStringAssign(code, 'default_cursor_style')
  const { cursorStyle, cursorBlink } = parseLuaCursorStyle(cursorRaw)
  const leftAltComposed = lastBoolAssign(
    code,
    'send_composed_key_when_left_alt_is_pressed',
  )
  const rightAltComposed = lastBoolAssign(
    code,
    'send_composed_key_when_right_alt_is_pressed',
  )

  const colorScheme = lastStringAssign(code, 'color_scheme')
  const adaptiveSchemes = parseAdaptiveAppearanceSchemes(code)

  const colorSchemes: Record<string, TerminalPalette> = {}
  const schemeRe =
    /(?:config\.)?color_schemes\s*\[\s*(['"])((?:\\.|[^\\])*?)\1\s*\]\s*=\s*\{/g
  for (const match of code.matchAll(schemeRe)) {
    if (match.index === undefined) continue
    const schemeName = unescapeLuaString(match[2]!)
    const openIdx = match.index + match[0].length - 1
    const block = extractBalancedBlock(code, openIdx, '{', '}')
    if (!block) continue
    const parsed = parseLuaPaletteTable(block.body, constants)
    if (parsed) colorSchemes[schemeName] = parsed
  }

  let colors: TerminalPalette | undefined
  const colorsRe = /(?:^|[\s{;,])(?:config\.)?colors\s*=\s*\{/g
  for (const match of code.matchAll(colorsRe)) {
    if (match.index === undefined) continue
    const openIdx = match.index + match[0].length - 1
    const block = extractBalancedBlock(code, openIdx, '{', '}')
    if (!block) continue
    const parsed = parseLuaPaletteTable(block.body, constants)
    if (parsed) colors = mergePalettes(colors, parsed)
  }

  return {
    fontFamilies,
    ...(fontSize !== undefined && fontSize >= 6 && fontSize <= 72
      ? { fontSize }
      : {}),
    ...(lineHeight !== undefined && lineHeight >= 0.8 && lineHeight <= 2.5
      ? { lineHeight }
      : {}),
    ...(cursorStyle ? { cursorStyle } : {}),
    ...(cursorBlink !== undefined ? { cursorBlink } : {}),
    ...(scrollback !== undefined && scrollback > 0
      ? { scrollback: Math.round(scrollback) }
      : {}),
    ...(leftAltComposed !== undefined ? { leftAltComposed } : {}),
    ...(rightAltComposed !== undefined ? { rightAltComposed } : {}),
    ...(colorScheme ? { colorScheme } : {}),
    ...(adaptiveSchemes ? { adaptiveSchemes } : {}),
    colorSchemes,
    ...(colors ? { colors } : {}),
  }
}

function optionAsMetaFromAltFlags(
  leftAltComposed: boolean | undefined,
  rightAltComposed: boolean | undefined,
  defaultLeftComposed: boolean,
  defaultRightComposed: boolean,
): TerminalOptionAsMeta {
  const leftIsMeta = !(leftAltComposed ?? defaultLeftComposed)
  const rightIsMeta = !(rightAltComposed ?? defaultRightComposed)
  if (leftIsMeta && rightIsMeta) return 'both'
  if (leftIsMeta) return 'left'
  if (rightIsMeta) return 'right'
  return 'none'
}

function resolveSchemePalette(
  name: string,
  customSchemes: Readonly<Record<string, TerminalPalette>>,
): TerminalPalette | undefined {
  if (customSchemes[name]) return { ...customSchemes[name] }
  const lower = name.toLowerCase()
  for (const [k, v] of Object.entries(customSchemes)) {
    if (k.toLowerCase() === lower) return { ...v }
  }
  return lookupBuiltinNamedPalette(name)
}

/**
 * Parses Kaku configuration statically, layering user `~/.config/kaku/kaku.lua`
 * on top of bundled Kaku defaults.
 */
export function parseKakuConfig(options: {
  userConfig?: { path: string; content: string }
  bundledConfig?: { path: string; content: string }
}): InheritedTerminalProfile {
  const configPaths: string[] = []
  const bundled = options.bundledConfig
    ? parseLuaSource(options.bundledConfig.content)
    : undefined
  if (options.bundledConfig) configPaths.push(options.bundledConfig.path)

  const user = options.userConfig
    ? parseLuaSource(options.userConfig.content)
    : undefined
  if (options.userConfig) configPaths.push(options.userConfig.path)

  const customSchemes: Record<string, TerminalPalette> = {
    'Kaku Dark': KAKU_DARK_PALETTE,
    'Kaku Light': KAKU_LIGHT_PALETTE,
    'Kaku Theme': KAKU_DARK_PALETTE,
    ...bundled?.colorSchemes,
    ...user?.colorSchemes,
  }
  // Keep xterm-safe ANSI 0 black for Kaku Dark when bundled Kaku sets `#c8c6cc`
  // solely for its WezTerm-only `color_overrides`.
  if (
    customSchemes['Kaku Dark']?.background === '#15141b' &&
    customSchemes['Kaku Dark']?.black === '#c8c6cc'
  ) {
    customSchemes['Kaku Dark'] = {
      ...customSchemes['Kaku Dark'],
      black: KAKU_DARK_PALETTE.black,
    }
  }

  const fontFamilies =
    user && user.fontFamilies.length > 0
      ? user.fontFamilies
      : bundled && bundled.fontFamilies.length > 0
        ? bundled.fontFamilies
        : ['JetBrains Mono', 'PingFang SC']

  const fontSize = user?.fontSize ?? bundled?.fontSize
  const lineHeight = user?.lineHeight ?? bundled?.lineHeight ?? 1.28
  const cursorStyle = user?.cursorStyle ?? bundled?.cursorStyle ?? 'bar'
  const cursorBlink = user?.cursorBlink ?? bundled?.cursorBlink ?? true
  const scrollback = user?.scrollback ?? bundled?.scrollback ?? 10_000
  const optionAsMeta = optionAsMetaFromAltFlags(
    user?.leftAltComposed ?? bundled?.leftAltComposed,
    user?.rightAltComposed ?? bundled?.rightAltComposed,
    false,
    true,
  )

  const colorOverride = mergePalettes(bundled?.colors, user?.colors)
  const explicitUserScheme = user?.colorScheme
  const isUserAuto =
    !explicitUserScheme || explicitUserScheme.toLowerCase() === 'auto'

  let colorSchemeName: string | undefined
  let palette: TerminalPalette | undefined
  let lightPalette: TerminalPalette | undefined
  let darkPalette: TerminalPalette | undefined

  if (isUserAuto) {
    const darkName = user?.adaptiveSchemes?.dark ?? 'Kaku Dark'
    const lightName = user?.adaptiveSchemes?.light ?? 'Kaku Light'
    darkPalette = mergePalettes(
      resolveSchemePalette(darkName, customSchemes) ?? KAKU_DARK_PALETTE,
      colorOverride,
    )
    lightPalette = mergePalettes(
      resolveSchemePalette(lightName, customSchemes) ?? KAKU_LIGHT_PALETTE,
      colorOverride,
    )
    colorSchemeName = `${lightName} / ${darkName}`
  } else {
    colorSchemeName = explicitUserScheme
    palette = mergePalettes(
      resolveSchemePalette(explicitUserScheme, customSchemes),
      colorOverride,
    )
  }

  return {
    sourceAppId: 'kaku',
    sourceAppName: 'Kaku',
    configPaths,
    fontFamilies,
    ...(fontSize !== undefined ? { fontSize } : {}),
    lineHeight,
    cursorStyle,
    cursorBlink,
    scrollback,
    optionAsMeta,
    ...(colorSchemeName ? { colorSchemeName } : {}),
    ...(palette ? { palette } : {}),
    ...(lightPalette ? { lightPalette } : {}),
    ...(darkPalette ? { darkPalette } : {}),
  }
}

/** Parses WezTerm Lua configuration statically (never executing Lua). */
export function parseWezTermConfig(options: {
  path: string
  content: string
}): InheritedTerminalProfile {
  const parsed = parseLuaSource(options.content)
  const customSchemes = parsed.colorSchemes

  let colorSchemeName: string | undefined
  let palette: TerminalPalette | undefined
  let lightPalette: TerminalPalette | undefined
  let darkPalette: TerminalPalette | undefined

  if (parsed.adaptiveSchemes && !parsed.colorScheme) {
    const { light, dark } = parsed.adaptiveSchemes
    lightPalette = mergePalettes(
      resolveSchemePalette(light, customSchemes),
      parsed.colors,
    )
    darkPalette = mergePalettes(
      resolveSchemePalette(dark, customSchemes),
      parsed.colors,
    )
    colorSchemeName = `${light} / ${dark}`
  } else if (parsed.colorScheme) {
    colorSchemeName = parsed.colorScheme
    palette = mergePalettes(
      resolveSchemePalette(parsed.colorScheme, customSchemes),
      parsed.colors,
    )
  } else if (parsed.colors) {
    palette = parsed.colors
  }

  const hasExplicitAlt =
    parsed.leftAltComposed !== undefined ||
    parsed.rightAltComposed !== undefined

  return {
    sourceAppId: 'wezterm',
    sourceAppName: 'WezTerm',
    configPaths: [options.path],
    fontFamilies: parsed.fontFamilies,
    ...(parsed.fontSize !== undefined ? { fontSize: parsed.fontSize } : {}),
    ...(parsed.lineHeight !== undefined
      ? { lineHeight: parsed.lineHeight }
      : {}),
    ...(parsed.cursorStyle ? { cursorStyle: parsed.cursorStyle } : {}),
    ...(parsed.cursorBlink !== undefined
      ? { cursorBlink: parsed.cursorBlink }
      : {}),
    ...(parsed.scrollback !== undefined
      ? { scrollback: parsed.scrollback }
      : {}),
    ...(hasExplicitAlt
      ? {
          optionAsMeta: optionAsMetaFromAltFlags(
            parsed.leftAltComposed,
            parsed.rightAltComposed,
            false,
            true,
          ),
        }
      : {}),
    ...(colorSchemeName ? { colorSchemeName } : {}),
    ...(palette ? { palette } : {}),
    ...(lightPalette ? { lightPalette } : {}),
    ...(darkPalette ? { darkPalette } : {}),
  }
}
