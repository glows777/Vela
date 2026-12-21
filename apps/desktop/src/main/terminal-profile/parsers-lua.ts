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

/**
 * Replaces nested sub-config blocks (e.g. `config.window_frame = { ... }`,
 * `config.window_frame = (function() ... end)()`, `font_rules = { ... }`,
 * `tab_bar = { ... }`) with spaces so top-level `font` and `font_size` scanners
 * never pick up tab-bar or rule overrides.
 */
function stripNamedLuaBlocks(code: string, names: readonly string[]): string {
  const pattern = new RegExp(
    `(?:^|[\\s{;,])(?:config\\.)?(?:${names.join('|')})\\s*=\\s*([{(])`,
    'g',
  )
  const ranges: Array<[number, number]> = []
  for (const match of code.matchAll(pattern)) {
    if (match.index === undefined) continue
    const openChar = match[1] as '{' | '('
    const closeChar = openChar === '{' ? '}' : ')'
    const openIdx = match.index + match[0].length - 1
    const block = extractBalancedBlock(code, openIdx, openChar, closeChar)
    if (!block) continue
    let endIdx = block.endIndex
    if (openChar === '(' && code.slice(endIdx, endIdx + 2) === '()') {
      endIdx += 2
    }
    ranges.push([openIdx, endIdx])
  }
  if (ranges.length === 0) return code
  let cursor = 0
  const chunks: string[] = []
  for (const [start, end] of ranges) {
    if (start < cursor) continue
    chunks.push(code.slice(cursor, start))
    chunks.push(code.slice(start, end).replace(/[^\n]/g, ' '))
    cursor = end
  }
  chunks.push(code.slice(cursor))
  return chunks.join('')
}

function parseLuaFontFamilies(code: string): string[] {
  const families: string[] = []
  const addFamily = (raw: string) => {
    const clean = unescapeLuaString(raw)
    if (clean && !families.includes(clean)) families.push(clean)
  }

  // 1. Prefer explicit `config.font = wezterm.font[_with_fallback](...)`.
  const configFontRe =
    /(?:^|[\s{;,])config\.font\s*=\s*(?:wezterm\.)?(font_with_fallback|font)\s*\(/g
  let lastMatch: RegExpExecArray | null = null
  for (const match of code.matchAll(configFontRe)) {
    lastMatch = match
  }

  // 2. Support `local <ident> = wezterm.font[_with_fallback](...)` + `config.font = <ident>`
  //    (used by Kaku's bundled `build_font_config()`).
  if (!lastMatch) {
    const refRe = /(?:^|[\s{;,])config\.font\s*=\s*([A-Za-z_][A-Za-z0-9_]*)\b/g
    let refIdent: string | undefined
    for (const match of code.matchAll(refRe)) {
      if (match[1] !== 'wezterm') refIdent = match[1]
    }
    if (refIdent) {
      const localRe = new RegExp(
        `(?:^|[\\s{;,])local\\s+${refIdent}\\s*=\\s*(?:wezterm\\.)?(font_with_fallback|font)\\s*\\(`,
        'g',
      )
      for (const match of code.matchAll(localRe)) {
        lastMatch = match
      }
    }
  }

  // 3. Fallback for table-return configs (`return { font = wezterm.font(...) }`).
  if (!lastMatch) {
    const bareFontRe =
      /(?:^|[\s{;,])font\s*=\s*(?:wezterm\.)?(font_with_fallback|font)\s*\(/g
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

type AdaptiveSchemeMatch = {
  dark: string
  light: string
  startIndex: number
  endIndex: number
}

function parseAdaptiveAppearanceSchemes(
  code: string,
): AdaptiveSchemeMatch | undefined {
  if (!/get_appearance\s*\(/.test(code)) return undefined
  let best: AdaptiveSchemeMatch | undefined
  const record = (candidate: AdaptiveSchemeMatch) => {
    if (!best || candidate.endIndex >= best.endIndex) best = candidate
  }

  // Pattern 1: `appearance:find('Dark'|'Light') and 'SchemeA' or 'SchemeB'`
  const ternaryRe =
    /find\s*\(\s*['"](Dark|Light)['"][^)]*\)\s+and\s+(['"])([^'"]+)\2\s+or\s+(['"])([^'"]+)\4/g
  for (const match of code.matchAll(ternaryRe)) {
    if (match.index === undefined) continue
    const isDarkFirst = match[1] === 'Dark'
    record({
      dark: isDarkFirst ? match[3]! : match[5]!,
      light: isDarkFirst ? match[5]! : match[3]!,
      startIndex: match.index,
      endIndex: match.index + match[0].length,
    })
  }

  // Pattern 2: `if ...:find('Dark'|'Light') then (return | config.color_scheme =) 'A' else ... 'B' end`
  const ifBranchRe =
    /find\s*\(?\s*['"](Dark|Light)['"][^)\n]*\)?[\s\S]{0,160}?then[\s\S]{0,120}?(?:return|(?:config\.)?color_scheme\s*=)\s*(['"])([^'"]+)\2[\s\S]{0,120}?else[\s\S]{0,120}?(?:return|(?:config\.)?color_scheme\s*=)\s*(['"])([^'"]+)\4[\s\S]{0,40}?\bend\b/g
  for (const match of code.matchAll(ifBranchRe)) {
    if (match.index === undefined) continue
    const isDarkFirst = match[1] === 'Dark'
    record({
      dark: isDarkFirst ? match[3]! : match[5]!,
      light: isDarkFirst ? match[5]! : match[3]!,
      startIndex: match.index,
      endIndex: match.index + match[0].length,
    })
  }

  return best
}

function lastStandaloneColorScheme(
  code: string,
  adaptive: AdaptiveSchemeMatch | undefined,
): { value: string; index: number } | undefined {
  const re =
    /(?:^|[\s{;,])(?:config\.)?color_scheme\s*=\s*(['"])((?:\\.|[^\\])*?)\1/g
  let last: { value: string; index: number } | undefined
  for (const match of code.matchAll(re)) {
    if (match.index === undefined) continue
    if (
      adaptive &&
      match.index >= adaptive.startIndex &&
      match.index < adaptive.endIndex
    ) {
      continue
    }
    last = { value: unescapeLuaString(match[2]!), index: match.index }
  }
  return last
}

function parseLuaSource(rawSource: string): ParsedLuaConfig {
  const code = stripLuaComments(rawSource)
  const topLevelCode = stripNamedLuaBlocks(code, [
    'window_frame',
    'font_rules',
    'tab_bar',
  ])
  const constants = extractConstTables(code)

  const fontFamilies = parseLuaFontFamilies(topLevelCode)
  const fontSize = lastNumberAssign(topLevelCode, 'font_size')
  const lineHeight = lastNumberAssign(topLevelCode, 'line_height')
  const scrollback = lastNumberAssign(topLevelCode, 'scrollback_lines')
  const cursorRaw = lastStringAssign(topLevelCode, 'default_cursor_style')
  const { cursorStyle, cursorBlink } = parseLuaCursorStyle(cursorRaw)
  const leftAltComposed = lastBoolAssign(
    topLevelCode,
    'send_composed_key_when_left_alt_is_pressed',
  )
  const rightAltComposed = lastBoolAssign(
    topLevelCode,
    'send_composed_key_when_right_alt_is_pressed',
  )

  const adaptiveMatch = parseAdaptiveAppearanceSchemes(topLevelCode)
  const standaloneColorScheme = lastStandaloneColorScheme(
    topLevelCode,
    adaptiveMatch,
  )
  const hasLaterStaticScheme = Boolean(
    standaloneColorScheme &&
      standaloneColorScheme.value.toLowerCase() !== 'auto' &&
      (!adaptiveMatch || standaloneColorScheme.index > adaptiveMatch.endIndex),
  )
  const colorScheme = hasLaterStaticScheme
    ? standaloneColorScheme?.value
    : adaptiveMatch
      ? undefined
      : standaloneColorScheme?.value
  const adaptiveSchemes =
    adaptiveMatch && !hasLaterStaticScheme
      ? { dark: adaptiveMatch.dark, light: adaptiveMatch.light }
      : undefined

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
