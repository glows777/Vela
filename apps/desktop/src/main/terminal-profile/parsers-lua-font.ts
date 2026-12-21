/**
 * Strictly static Lua font stack, font weight (static & Kaku Light/Dark adaptive),
 * and HarfBuzz ligature parsers shared by `parsers-lua.ts`. Never executes Lua.
 */

export type ExtractedBalancedBlock = {
  body: string
  endIndex: number
}

/** Extracts a balanced `{ ... }` or `( ... )` block starting at `openIndex`. */
export function extractBalancedLuaBlock(
  text: string,
  openIndex: number,
  openChar: '{' | '(',
  closeChar: '}' | ')',
): ExtractedBalancedBlock | null {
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

export function unescapeLuaString(raw: string): string {
  return raw.replace(/\\(['"\\])/g, '$1').trim()
}

const LUA_FONT_WEIGHT_MAP: Readonly<Record<string, number>> = {
  thin: 100,
  extralight: 200,
  ultralight: 200,
  light: 300,
  demilight: 350,
  book: 400,
  regular: 400,
  normal: 400,
  medium: 500,
  demibold: 600,
  semibold: 600,
  bold: 700,
  extrabold: 800,
  ultrabold: 800,
  black: 900,
  extrablack: 900,
  heavy: 900,
}

/** Maps a WezTerm/Kaku Lua weight name or numeric string into a CSS numeric font weight (`100..900`). */
function parseLuaFontWeightName(raw: string | undefined): number | undefined {
  if (!raw) return undefined
  const key = raw.replace(/[\s_-]+/g, '').toLowerCase()
  if (key in LUA_FONT_WEIGHT_MAP) return LUA_FONT_WEIGHT_MAP[key]
  const numeric = Number.parseInt(key, 10)
  if (
    Number.isFinite(numeric) &&
    numeric >= 100 &&
    numeric <= 900 &&
    String(numeric) === key
  ) {
    return numeric
  }
  return undefined
}

export type ParsedLuaFonts = {
  fontFamilies: string[]
  fontWeight?: number
  fontWeightBold?: number
  lightFontWeight?: number
  lightFontWeightBold?: number
  darkFontWeight?: number
  darkFontWeightBold?: number
  fontLigatures?: boolean
}

function findPrimaryFontCall(code: string): RegExpExecArray | null {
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
  return lastMatch
}

function parsePrimaryFontCall(code: string): {
  fontFamilies: string[]
  fontWeight?: number
} {
  const families: string[] = []
  let primaryWeight: number | undefined
  const addFamily = (raw: string) => {
    const clean = unescapeLuaString(raw)
    if (clean && !families.includes(clean)) families.push(clean)
  }

  const lastMatch = findPrimaryFontCall(code)
  if (!lastMatch || lastMatch.index === undefined) {
    return { fontFamilies: families }
  }

  const callKind = lastMatch[1]!
  const openIdx = lastMatch.index + lastMatch[0].length - 1
  const callBlock = extractBalancedLuaBlock(code, openIdx, '(', ')')
  if (!callBlock) return { fontFamilies: families }

  const inner = callBlock.body.trim()
  if (callKind === 'font') {
    const directStr = /^(['"])((?:\\.|[^\\])*?)\1/.exec(inner)
    if (directStr) {
      addFamily(directStr[2]!)
      const trailingWeight = /\bweight\s*=\s*(['"])((?:\\.|[^\\])*?)\1/.exec(
        inner.slice(directStr[0].length),
      )
      if (trailingWeight) {
        primaryWeight = parseLuaFontWeightName(
          unescapeLuaString(trailingWeight[2]!),
        )
      }
      return {
        fontFamilies: families,
        ...(primaryWeight !== undefined ? { fontWeight: primaryWeight } : {}),
      }
    }
    const familyProp = /\bfamily\s*=\s*(['"])((?:\\.|[^\\])*?)\1/.exec(inner)
    if (familyProp) addFamily(familyProp[2]!)
    const weightProp = /\bweight\s*=\s*(['"])((?:\\.|[^\\])*?)\1/.exec(inner)
    if (weightProp) {
      primaryWeight = parseLuaFontWeightName(unescapeLuaString(weightProp[2]!))
    }
    return {
      fontFamilies: families,
      ...(primaryWeight !== undefined ? { fontWeight: primaryWeight } : {}),
    }
  }

  // `font_with_fallback({ ... })`
  const braceIdx = inner.indexOf('{')
  const listBody =
    braceIdx >= 0
      ? (extractBalancedLuaBlock(inner, braceIdx, '{', '}')?.body ?? inner)
      : inner

  let i = 0
  while (i < listBody.length) {
    const ch = listBody[i]!
    if (ch === '{') {
      const itemBlock = extractBalancedLuaBlock(listBody, i, '{', '}')
      if (!itemBlock) break
      const familyProp = /\bfamily\s*=\s*(['"])((?:\\.|[^\\])*?)\1/.exec(
        itemBlock.body,
      )
      if (familyProp) {
        const isFirst = families.length === 0
        addFamily(familyProp[2]!)
        if (isFirst) {
          const weightProp = /\bweight\s*=\s*(['"])((?:\\.|[^\\])*?)\1/.exec(
            itemBlock.body,
          )
          if (weightProp) {
            primaryWeight = parseLuaFontWeightName(
              unescapeLuaString(weightProp[2]!),
            )
          }
        }
      }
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

  return {
    fontFamilies: families,
    ...(primaryWeight !== undefined ? { fontWeight: primaryWeight } : {}),
  }
}

/** Extracts bold weight from `font_rules` when a static `intensity = 'Bold'` rule declares `weight = '...'`. */
function parseBoldFontRuleWeight(code: string): number | undefined {
  const rulesRe = /(?:^|[\s{;,])(?:config\.)?font_rules\s*=\s*\{/g
  let boldWeight: number | undefined
  for (const match of code.matchAll(rulesRe)) {
    if (match.index === undefined) continue
    const block = extractBalancedLuaBlock(
      code,
      match.index + match[0].length - 1,
      '{',
      '}',
    )
    if (!block) continue
    let i = 0
    while (i < block.body.length) {
      if (block.body[i] !== '{') {
        i++
        continue
      }
      const ruleBlock = extractBalancedLuaBlock(block.body, i, '{', '}')
      if (!ruleBlock) break
      if (/\bintensity\s*=\s*(['"])Bold\1/.test(ruleBlock.body)) {
        const weightProp = /\bweight\s*=\s*(['"])((?:\\.|[^\\])*?)\1/.exec(
          ruleBlock.body,
        )
        if (weightProp) {
          const parsed = parseLuaFontWeightName(
            unescapeLuaString(weightProp[2]!),
          )
          if (parsed !== undefined) boldWeight = parsed
        }
      }
      i = ruleBlock.endIndex
    }
  }
  return boldWeight
}

/**
 * Extracts Kaku's adaptive Light/Dark weight declarations:
 * `local base_weight = is_light and 'Medium' or 'Regular'`
 * `local bold_weight = is_light and 'SemiBold' or 'Medium'`
 */
function parseAdaptiveFontWeights(code: string): {
  lightFontWeight?: number
  darkFontWeight?: number
  lightFontWeightBold?: number
  darkFontWeightBold?: number
} {
  const matchWeightTernary = (
    varName: string,
  ): { light: number; dark: number } | undefined => {
    const re = new RegExp(
      `\\blocal\\s+${varName}\\s*=\\s*is_light\\s+and\\s+(['"])([^'"]+)\\1\\s+or\\s+(['"])([^'"]+)\\3`,
    )
    const match = re.exec(code)
    if (!match) return undefined
    const light = parseLuaFontWeightName(unescapeLuaString(match[2]!))
    const dark = parseLuaFontWeightName(unescapeLuaString(match[4]!))
    if (light === undefined || dark === undefined) return undefined
    return { light, dark }
  }

  const base = matchWeightTernary('base_weight')
  const bold = matchWeightTernary('bold_weight')
  return {
    ...(base ? { lightFontWeight: base.light, darkFontWeight: base.dark } : {}),
    ...(bold
      ? { lightFontWeightBold: bold.light, darkFontWeightBold: bold.dark }
      : {}),
  }
}

/** Parses `config.harfbuzz_features = { 'calt=0', 'clig=0', 'liga=0' }` into a ligature boolean. */
function parseLuaFontLigatures(code: string): boolean | undefined {
  const re = /(?:^|[\s{;,])(?:config\.)?harfbuzz_features\s*=\s*\{/g
  let lastBlock: string | undefined
  for (const match of code.matchAll(re)) {
    if (match.index === undefined) continue
    const block = extractBalancedLuaBlock(
      code,
      match.index + match[0].length - 1,
      '{',
      '}',
    )
    if (block) lastBlock = block.body
  }
  if (lastBlock === undefined) return undefined

  let disabled = false
  let enabled = false
  const entryRe = /(['"])((?:\\.|[^\\])*?)\1/g
  for (const match of lastBlock.matchAll(entryRe)) {
    const feature = unescapeLuaString(match[2]!).toLowerCase()
    if (feature === 'calt=0' || feature === 'liga=0' || feature === 'clig=0') {
      disabled = true
    } else if (
      feature === 'calt=1' ||
      feature === 'liga=1' ||
      feature === 'clig=1'
    ) {
      enabled = true
    }
  }
  if (disabled) return false
  if (enabled) return true
  return undefined
}

/** Parses font families, static/adaptive font weights, and HarfBuzz ligature flags from comment-stripped Lua. */
export function parseLuaFontSettings(
  fullCode: string,
  topLevelCode: string,
): ParsedLuaFonts {
  const primary = parsePrimaryFontCall(topLevelCode)
  const adaptive = parseAdaptiveFontWeights(fullCode)
  const boldRuleWeight = parseBoldFontRuleWeight(fullCode)
  const fontLigatures = parseLuaFontLigatures(topLevelCode)

  return {
    fontFamilies: primary.fontFamilies,
    ...(primary.fontWeight !== undefined
      ? { fontWeight: primary.fontWeight }
      : {}),
    ...(boldRuleWeight !== undefined ? { fontWeightBold: boldRuleWeight } : {}),
    ...adaptive,
    ...(fontLigatures !== undefined ? { fontLigatures } : {}),
  }
}
