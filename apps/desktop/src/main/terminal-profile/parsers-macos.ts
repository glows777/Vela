/**
 * Strictly static, read-only macOS plist parsers for iTerm2 (`com.googlecode.iterm2.plist`)
 * and Apple Terminal.app (`com.apple.Terminal.plist`, including `NSKeyedArchiver` blobs).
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
  srgbFloatsToHex,
} from './palettes.ts'
import {
  isPlistDict,
  type PlistBufferDecoder,
  type PlistValue,
  resolveKeyedArchiveUid,
} from './plist.ts'

/** Normalizes PostScript/macOS font names like `SFMono-Regular` or `JetBrainsMono-Medium`. */
function normalizeMacFontFamily(rawName: string): string {
  const trimmed = rawName.trim()
  if (!trimmed) return ''
  const withoutStyle = trimmed.replace(
    /-(?:Regular|Medium|SemiBold|Semibold|Bold|Light|Thin|Italic|Oblique|Roman|Book)$/i,
    '',
  )
  const knownAliases: Readonly<Record<string, string>> = {
    sfmono: 'SF Mono',
    'sf mono': 'SF Mono',
    jetbrainsmono: 'JetBrains Mono',
    jetbrainsmononf: 'JetBrainsMono Nerd Font',
    jetbrainsmononfm: 'JetBrainsMono Nerd Font Mono',
    jetbrainsmononl: 'JetBrains Mono NL',
    firacode: 'Fira Code',
    cascadiacode: 'Cascadia Code',
    cascadiamono: 'Cascadia Mono',
    meslolgsnf: 'MesloLGS NF',
    sourcecodepro: 'Source Code Pro',
    ibmplexmono: 'IBM Plex Mono',
    ptmono: 'PT Mono',
    andale: 'Andale Mono',
    maplemono: 'Maple Mono',
  }
  const key = withoutStyle.replace(/[\s_-]+/g, '').toLowerCase()
  return knownAliases[key] ?? withoutStyle
}

/** Parses iTerm2's `"FontName 14"` format into `{ family, size }`. */
function parseITermFontSpec(raw: unknown): { family?: string; size?: number } {
  if (typeof raw !== 'string') return {}
  const trimmed = raw.trim()
  if (!trimmed) return {}
  const match = /^(.+?)\s+([0-9]+(?:\.[0-9]+)?)$/.exec(trimmed)
  if (!match) {
    const family = normalizeMacFontFamily(trimmed)
    return family ? { family } : {}
  }
  const family = normalizeMacFontFamily(match[1]!)
  const size = Number.parseFloat(match[2]!)
  return {
    ...(family ? { family } : {}),
    ...(Number.isFinite(size) && size >= 6 && size <= 72 ? { size } : {}),
  }
}

function parseITermColor(value: PlistValue | undefined): string | undefined {
  if (!isPlistDict(value)) return undefined
  const r = value['Red Component']
  const g = value['Green Component']
  const b = value['Blue Component']
  if (typeof r !== 'number' || typeof g !== 'number' || typeof b !== 'number') {
    return undefined
  }
  return srgbFloatsToHex(r, g, b)
}

function extractITermPalette(
  bookmark: { [key: string]: PlistValue },
  suffix: '' | ' (Light)' | ' (Dark)',
): TerminalPalette | undefined {
  const palette: TerminalPalette = {}
  const pairs: readonly [string, keyof TerminalPalette][] = [
    [`Background Color${suffix}`, 'background'],
    [`Foreground Color${suffix}`, 'foreground'],
    [`Cursor Color${suffix}`, 'cursor'],
    [`Cursor Text Color${suffix}`, 'cursorAccent'],
    [`Selection Color${suffix}`, 'selectionBackground'],
    [`Selected Text Color${suffix}`, 'selectionForeground'],
  ]
  for (const [key, field] of pairs) {
    const color = parseITermColor(bookmark[key])
    if (color) palette[field] = color
  }
  for (let i = 0; i < 16; i++) {
    const color = parseITermColor(bookmark[`Ansi ${i} Color${suffix}`])
    const ansiKey = ANSI_COLOR_KEYS[i]
    if (color && ansiKey) palette[ansiKey] = color
  }
  return hasAnyPaletteColors(palette) ? palette : undefined
}

function parseITermOptionAsMeta(
  leftCode: PlistValue | undefined,
  rightCode: PlistValue | undefined,
): TerminalOptionAsMeta | undefined {
  if (typeof leftCode !== 'number' && typeof rightCode !== 'number') {
    return undefined
  }
  // iTerm2: 0 = Normal, 1 = Meta (high bit), 2 = Esc+ (standard terminal Alt/Meta).
  const leftMeta = leftCode === 2
  const rightMeta = rightCode === 2
  if (leftMeta && rightMeta) return 'both'
  if (leftMeta) return 'left'
  if (rightMeta) return 'right'
  return 'none'
}

/** Parses `com.googlecode.iterm2.plist` JSON/XML1 object statically. */
export function parseITerm2Plist(
  plist: PlistValue | null,
  configPath: string,
): InheritedTerminalProfile | null {
  if (!isPlistDict(plist)) return null
  const bookmarks = plist['New Bookmarks']
  if (!Array.isArray(bookmarks) || bookmarks.length === 0) return null

  const defaultGuid =
    typeof plist['Default Bookmark Guid'] === 'string'
      ? plist['Default Bookmark Guid']
      : undefined
  const selected =
    (defaultGuid
      ? bookmarks.find((item) => isPlistDict(item) && item.Guid === defaultGuid)
      : undefined) ?? bookmarks.find((item) => isPlistDict(item))
  if (!isPlistDict(selected)) return null

  const fontFamilies: string[] = []
  const normalFont = parseITermFontSpec(selected['Normal Font'])
  if (normalFont.family) fontFamilies.push(normalFont.family)

  if (selected['Use Non-ASCII Font'] === true) {
    const nonAscii = parseITermFontSpec(selected['Non Ascii Font'])
    if (nonAscii.family && !fontFamilies.includes(nonAscii.family)) {
      fontFamilies.push(nonAscii.family)
    }
  }

  let lineHeight: number | undefined
  if (
    typeof selected['Vertical Spacing'] === 'number' &&
    selected['Vertical Spacing'] >= 0.8 &&
    selected['Vertical Spacing'] <= 2.5
  ) {
    lineHeight = Number(selected['Vertical Spacing'].toFixed(2))
  }

  let cursorStyle: TerminalCursorStyle | undefined
  if (selected['Cursor Type'] === 0) cursorStyle = 'underline'
  else if (selected['Cursor Type'] === 1) cursorStyle = 'bar'
  else if (selected['Cursor Type'] === 2) cursorStyle = 'block'

  const cursorBlink =
    typeof selected['Blinking Cursor'] === 'boolean'
      ? selected['Blinking Cursor']
      : undefined

  let scrollback: number | undefined
  if (
    selected['Unlimited Scrollback'] !== true &&
    typeof selected['Scrollback Lines'] === 'number' &&
    selected['Scrollback Lines'] > 0
  ) {
    scrollback = Math.round(selected['Scrollback Lines'])
  }

  const optionAsMeta = parseITermOptionAsMeta(
    selected['Option Key Sends'],
    selected['Right Option Key Sends'],
  )

  const separateLightDark =
    selected['Use Separate Colors for Light and Dark Mode'] === true
  const palette = separateLightDark
    ? undefined
    : extractITermPalette(selected, '')
  const lightPalette = separateLightDark
    ? extractITermPalette(selected, ' (Light)')
    : undefined
  const darkPalette = separateLightDark
    ? extractITermPalette(selected, ' (Dark)')
    : undefined

  const profileName =
    typeof selected.Name === 'string' && selected.Name.trim()
      ? selected.Name.trim()
      : undefined

  return {
    sourceAppId: 'iterm2',
    sourceAppName: 'iTerm2',
    configPaths: [configPath],
    fontFamilies,
    ...(normalFont.size !== undefined ? { fontSize: normalFont.size } : {}),
    ...(lineHeight !== undefined ? { lineHeight } : {}),
    ...(cursorStyle ? { cursorStyle } : {}),
    ...(cursorBlink !== undefined ? { cursorBlink } : {}),
    ...(scrollback !== undefined ? { scrollback } : {}),
    ...(optionAsMeta ? { optionAsMeta } : {}),
    ...(profileName ? { colorSchemeName: profileName } : {}),
    ...(palette ? { palette } : {}),
    ...(lightPalette ? { lightPalette } : {}),
    ...(darkPalette ? { darkPalette } : {}),
  }
}

function decodeBase64Ascii(raw: PlistValue | undefined): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  // When decoded from XML1 `<data>`, `NSRGB`/`NSWhite` are base64-encoded ASCII floats.
  try {
    const text = Buffer.from(raw, 'base64')
      .toString('utf8')
      .replace(/\0+$/, '')
      .trim()
    if (/^[0-9eE.+-\s]+$/.test(text)) return text
  } catch {
    // Fall through to plain string check.
  }
  if (/^[0-9eE.+-\s]+$/.test(raw.trim())) return raw.trim()
  return undefined
}

/** Extracts an `#rrggbb` hex string from a decoded `NSKeyedArchiver` `NSColor` plist. */
function extractArchivedNSColor(
  archive: PlistValue | null,
): string | undefined {
  if (!isPlistDict(archive)) return undefined
  const objects = archive.$objects
  const top = archive.$top
  if (!Array.isArray(objects) || !isPlistDict(top)) return undefined
  const root = resolveKeyedArchiveUid(objects, top.root)
  if (!isPlistDict(root)) return undefined

  const rgbRaw = decodeBase64Ascii(resolveKeyedArchiveUid(objects, root.NSRGB))
  if (rgbRaw) {
    const parts = rgbRaw.split(/\s+/).map(Number)
    if (
      parts.length >= 3 &&
      parts.slice(0, 3).every((n) => Number.isFinite(n))
    ) {
      return srgbFloatsToHex(parts[0]!, parts[1]!, parts[2]!)
    }
  }

  const componentsRaw = decodeBase64Ascii(
    resolveKeyedArchiveUid(objects, root.NSComponents),
  )
  if (componentsRaw) {
    const parts = componentsRaw.split(/\s+/).map(Number)
    if (
      parts.length >= 3 &&
      parts.slice(0, 3).every((n) => Number.isFinite(n))
    ) {
      return srgbFloatsToHex(parts[0]!, parts[1]!, parts[2]!)
    }
  }

  const whiteRaw = decodeBase64Ascii(
    resolveKeyedArchiveUid(objects, root.NSWhite),
  )
  if (whiteRaw) {
    const parts = whiteRaw.split(/\s+/).map(Number)
    if (parts.length >= 1 && Number.isFinite(parts[0]!)) {
      return srgbFloatsToHex(parts[0]!, parts[0]!, parts[0]!)
    }
  }

  return undefined
}

/** Extracts `{ family, size }` from a decoded `NSKeyedArchiver` `NSFont` plist. */
function extractArchivedNSFont(archive: PlistValue | null): {
  family?: string
  size?: number
} {
  if (!isPlistDict(archive)) return {}
  const objects = archive.$objects
  const top = archive.$top
  if (!Array.isArray(objects) || !isPlistDict(top)) return {}
  const root = resolveKeyedArchiveUid(objects, top.root)
  if (!isPlistDict(root)) return {}

  const rawName = resolveKeyedArchiveUid(objects, root.NSName)
  const family =
    typeof rawName === 'string' ? normalizeMacFontFamily(rawName) : undefined
  const rawSize = root.NSSize
  const size =
    typeof rawSize === 'number' && rawSize >= 6 && rawSize <= 72
      ? rawSize
      : undefined
  return {
    ...(family ? { family } : {}),
    ...(size !== undefined ? { size } : {}),
  }
}

const TERMINAL_APP_COLOR_FIELDS: readonly [string, keyof TerminalPalette][] = [
  ['BackgroundColor', 'background'],
  ['TextColor', 'foreground'],
  ['CursorColor', 'cursor'],
  ['SelectionColor', 'selectionBackground'],
  ['ANSIBlackColor', 'black'],
  ['ANSIRedColor', 'red'],
  ['ANSIGreenColor', 'green'],
  ['ANSIYellowColor', 'yellow'],
  ['ANSIBlueColor', 'blue'],
  ['ANSIMagentaColor', 'magenta'],
  ['ANSICyanColor', 'cyan'],
  ['ANSIWhiteColor', 'white'],
  ['ANSIBrightBlackColor', 'brightBlack'],
  ['ANSIBrightRedColor', 'brightRed'],
  ['ANSIBrightGreenColor', 'brightGreen'],
  ['ANSIBrightYellowColor', 'brightYellow'],
  ['ANSIBrightBlueColor', 'brightBlue'],
  ['ANSIBrightMagentaColor', 'brightMagenta'],
  ['ANSIBrightCyanColor', 'brightCyan'],
  ['ANSIBrightWhiteColor', 'brightWhite'],
]

/** Parses Apple `com.apple.Terminal.plist` statically (decoding `NSKeyedArchiver` blobs safely). */
export async function parseTerminalAppPlist(
  plist: PlistValue | null,
  configPath: string,
  decodeArchive: PlistBufferDecoder,
): Promise<InheritedTerminalProfile | null> {
  if (!isPlistDict(plist)) return null
  const windowSettings = plist['Window Settings']
  if (!isPlistDict(windowSettings)) return null

  const defaultName =
    typeof plist['Default Window Settings'] === 'string' &&
    plist['Default Window Settings'].trim()
      ? plist['Default Window Settings'].trim()
      : 'Basic'
  const profileDict = windowSettings[defaultName]
  if (!isPlistDict(profileDict)) return null

  const fontFamilies: string[] = []
  let fontSize: number | undefined
  if (typeof profileDict.Font === 'string' && profileDict.Font.trim()) {
    const decoded = await decodeArchive(Buffer.from(profileDict.Font, 'base64'))
    const parsedFont = extractArchivedNSFont(decoded)
    if (parsedFont.family) fontFamilies.push(parsedFont.family)
    if (parsedFont.size !== undefined) fontSize = parsedFont.size
  }

  let lineHeight: number | undefined
  if (
    typeof profileDict.LineSpacing === 'number' &&
    profileDict.LineSpacing >= 0.8 &&
    profileDict.LineSpacing <= 2.5
  ) {
    lineHeight = Number(profileDict.LineSpacing.toFixed(2))
  }

  // Apple Terminal.app: 0 = Block, 1 = Underline, 2 = Vertical Bar.
  let cursorStyle: TerminalCursorStyle | undefined
  if (profileDict.CursorType === 0) cursorStyle = 'block'
  else if (profileDict.CursorType === 1) cursorStyle = 'underline'
  else if (profileDict.CursorType === 2) cursorStyle = 'bar'

  const cursorBlink =
    typeof profileDict.CursorBlink === 'boolean'
      ? profileDict.CursorBlink
      : undefined

  const optionAsMeta: TerminalOptionAsMeta | undefined =
    typeof profileDict.useOptionAsMetaKey === 'boolean'
      ? profileDict.useOptionAsMetaKey
        ? 'both'
        : 'none'
      : undefined

  const palette: TerminalPalette = {}
  for (const [plistKey, paletteField] of TERMINAL_APP_COLOR_FIELDS) {
    const blob = profileDict[plistKey]
    if (typeof blob !== 'string' || !blob.trim()) continue
    const decoded = await decodeArchive(Buffer.from(blob, 'base64'))
    const hex = extractArchivedNSColor(decoded)
    if (hex) palette[paletteField] = hex
  }
  // Apple Terminal's built-in "Basic" profile stores white background / black foreground
  // implicitly unless overridden.
  if (defaultName === 'Basic') {
    if (!palette.background) palette.background = '#ffffff'
    if (!palette.foreground) palette.foreground = '#000000'
  }

  return {
    sourceAppId: 'terminal',
    sourceAppName: 'Terminal',
    configPaths: [configPath],
    fontFamilies,
    ...(fontSize !== undefined ? { fontSize } : {}),
    ...(lineHeight !== undefined ? { lineHeight } : {}),
    ...(cursorStyle ? { cursorStyle } : {}),
    ...(cursorBlink !== undefined ? { cursorBlink } : {}),
    ...(optionAsMeta ? { optionAsMeta } : {}),
    colorSchemeName: defaultName,
    ...(hasAnyPaletteColors(palette) ? { palette } : {}),
  }
}
