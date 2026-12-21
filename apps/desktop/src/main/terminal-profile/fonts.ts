/**
 * Safe main-process discovery and in-memory loading of font files bundled privately
 * inside an allowlisted macOS terminal `.app` bundle (e.g. `Kaku.app/Contents/Resources/fonts`).
 *
 * Security boundaries:
 * - Only accepts a resolved allowlisted `DetectedTerminalApp` (never renderer-supplied paths).
 * - Confines every candidate directory and font file inside `<app.path>/Contents/Resources`
 *   via `realpathSync`, rejecting symlink escapes outside the bundle.
 * - Accepts only regular files with `.ttf`, `.otf`, or `.woff2` extensions.
 * - Enforces per-file size cap, total byte cap, and face count cap.
 */

import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { extname, join, sep } from 'node:path'
import type {
  DetectedTerminalApp,
  TerminalBundledFontFace,
} from '../../shared/terminal-profile.ts'

const MAX_BUNDLED_FONT_FILE_BYTES = 4 * 1024 * 1024
const MAX_BUNDLED_FONT_TOTAL_BYTES = 16 * 1024 * 1024
const MAX_BUNDLED_FONT_FACES = 8

const ALLOWED_FONT_EXTENSIONS = new Set(['.ttf', '.otf', '.woff2'])

const BUNDLED_FONT_SUBDIRS: readonly string[] = [
  'fonts',
  join('ghostty', 'fonts'),
]

const KNOWN_FAMILY_ALIASES: Readonly<Record<string, string>> = {
  jetbrainsmono: 'JetBrains Mono',
  jetbrainsmononl: 'JetBrains Mono NL',
  jetbrainsmononerdfontmono: 'JetBrainsMono Nerd Font Mono',
  jetbrainsmononfm: 'JetBrainsMono Nerd Font Mono',
  jetbrainsmononerdfont: 'JetBrainsMono Nerd Font',
  jetbrainsmononf: 'JetBrainsMono Nerd Font',
  symbolsnerdfontmono: 'Symbols Nerd Font Mono',
  symbolsnerdfont: 'Symbols Nerd Font',
  nerdfontssymbolsonly: 'Symbols Nerd Font Mono',
  firacode: 'Fira Code',
  firamono: 'Fira Mono',
  cascadiacode: 'Cascadia Code',
  cascadiamono: 'Cascadia Mono',
  sourcecodepro: 'Source Code Pro',
  ibmplexmono: 'IBM Plex Mono',
  sfmono: 'SF Mono',
  maplemono: 'Maple Mono',
  maplemononf: 'Maple Mono NF',
  hacknerdfontmono: 'Hack Nerd Font Mono',
  meslolgsnf: 'MesloLGS NF',
  geistmono: 'Geist Mono',
  berkeleymono: 'Berkeley Mono',
  iosevka: 'Iosevka',
}

const WEIGHT_TOKEN_MAP: Readonly<Record<string, string>> = {
  thin: '100',
  hairline: '100',
  extralight: '200',
  ultralight: '200',
  light: '300',
  regular: '400',
  normal: '400',
  book: '400',
  roman: '400',
  medium: '500',
  semibold: '600',
  demibold: '600',
  bold: '700',
  extrabold: '800',
  ultrabold: '800',
  black: '900',
  heavy: '900',
}

const ALWAYS_INCLUDE_SYMBOL_FAMILIES = new Set([
  'symbols nerd font mono',
  'symbols nerd font',
])

const CORE_WEIGHT_RANK: Readonly<Record<string, number>> = {
  '400': 0,
  '500': 1,
  '600': 2,
  '700': 3,
}

function faceSortPriority(parsed: {
  family: string
  weight: string
  style: 'normal' | 'italic'
}): number {
  const isSymbol = ALWAYS_INCLUDE_SYMBOL_FAMILIES.has(
    parsed.family.toLowerCase(),
  )
  const isUpright = parsed.style === 'normal'
  if (isSymbol && isUpright && parsed.weight === '400') return 10
  if (!isSymbol && isUpright && parsed.weight in CORE_WEIGHT_RANK) {
    return CORE_WEIGHT_RANK[parsed.weight]!
  }
  if (!isSymbol && isUpright)
    return 20 + Number.parseInt(parsed.weight, 10) / 100
  if (!isSymbol && parsed.weight in CORE_WEIGHT_RANK) {
    return 40 + CORE_WEIGHT_RANK[parsed.weight]!
  }
  return 60
}

function normalizeFamilyKey(name: string): string {
  return name.replace(/[\s_-]+/g, '').toLowerCase()
}

function normalizeFamilyName(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  const alias = KNOWN_FAMILY_ALIASES[normalizeFamilyKey(trimmed)]
  if (alias) return alias
  return trimmed
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim()
}

function parseStyleSuffix(rawSuffix: string): {
  weight: string
  style: 'normal' | 'italic'
} | null {
  const token = rawSuffix.replace(/[\s_]+/g, '').toLowerCase()
  if (!token) return null

  let style: 'normal' | 'italic' = 'normal'
  let weightToken = token
  if (weightToken.endsWith('italic')) {
    style = 'italic'
    weightToken = weightToken.slice(0, -'italic'.length)
  } else if (weightToken.endsWith('oblique')) {
    style = 'italic'
    weightToken = weightToken.slice(0, -'oblique'.length)
  }

  if (!weightToken) {
    return { weight: '400', style }
  }
  const weight = WEIGHT_TOKEN_MAP[weightToken]
  if (!weight) return null
  return { weight, style }
}

/**
 * Parses a bundled font filename (e.g. `JetBrainsMono-Medium.ttf`,
 * `SymbolsNerdFontMono-Regular.ttf`) into CSS `FontFace` metadata.
 * Returns `null` for unsupported extensions or unreadable filenames.
 */
export function parseBundledFontFilename(filename: string): {
  family: string
  weight: string
  style: 'normal' | 'italic'
} | null {
  const ext = extname(filename).toLowerCase()
  if (!ALLOWED_FONT_EXTENSIONS.has(ext)) return null

  const stem = filename.slice(0, -ext.length).trim()
  if (!stem) return null

  const dashIdx = stem.lastIndexOf('-')
  if (dashIdx > 0) {
    const stylePart = parseStyleSuffix(stem.slice(dashIdx + 1))
    if (stylePart) {
      const family = normalizeFamilyName(stem.slice(0, dashIdx))
      if (!family) return null
      return { family, weight: stylePart.weight, style: stylePart.style }
    }
  }

  const family = normalizeFamilyName(stem)
  if (!family) return null
  return { family, weight: '400', style: 'normal' }
}

function isConfinedPath(candidate: string, realRoot: string): boolean {
  return candidate === realRoot || candidate.startsWith(`${realRoot}${sep}`)
}

function safeRealpath(targetPath: string): string | null {
  try {
    return realpathSync(targetPath)
  } catch {
    return null
  }
}

export type LoadAppBundledFontsOptions = {
  app: DetectedTerminalApp
  requestedFamilies?: readonly string[]
  nerdFontFamily?: string
  maxFileBytes?: number
  maxTotalBytes?: number
  maxFaces?: number
}

/**
 * Discovers and reads matching bundled font files inside `<app.path>/Contents/Resources/fonts`.
 * Returns an empty array when the app is not installed, has no bundled fonts directory,
 * or no matching safe regular font files exist.
 */
export function loadAppBundledFonts(
  options: LoadAppBundledFontsOptions,
): TerminalBundledFontFace[] {
  const { app } = options
  if (!app.installed || !app.path) return []

  const maxFileBytes = options.maxFileBytes ?? MAX_BUNDLED_FONT_FILE_BYTES
  const maxTotalBytes = options.maxTotalBytes ?? MAX_BUNDLED_FONT_TOTAL_BYTES
  const maxFaces = options.maxFaces ?? MAX_BUNDLED_FONT_FACES

  const realAppDir = safeRealpath(app.path)
  if (!realAppDir) return []

  const resourcesDir = join(realAppDir, 'Contents', 'Resources')
  const realResourcesDir = safeRealpath(resourcesDir)
  if (!realResourcesDir || !isConfinedPath(realResourcesDir, realAppDir)) {
    return []
  }

  const wantedKeys = new Set<string>()
  for (const family of options.requestedFamilies ?? []) {
    const key = normalizeFamilyKey(family)
    if (key) wantedKeys.add(key)
  }
  if (options.nerdFontFamily) {
    const key = normalizeFamilyKey(options.nerdFontFamily)
    if (key) wantedKeys.add(key)
  }
  const filterByWanted = wantedKeys.size > 0

  type CandidateFont = {
    entry: string
    realFontDir: string
    parsed: { family: string; weight: string; style: 'normal' | 'italic' }
    priority: number
  }

  const candidates: CandidateFont[] = []
  for (const subdir of BUNDLED_FONT_SUBDIRS) {
    const fontDir = join(realResourcesDir, subdir)
    const realFontDir = safeRealpath(fontDir)
    if (!realFontDir || !isConfinedPath(realFontDir, realResourcesDir)) {
      continue
    }

    let entries: string[]
    try {
      entries = readdirSync(realFontDir).sort()
    } catch {
      continue
    }

    for (const entry of entries) {
      const parsed = parseBundledFontFilename(entry)
      if (!parsed) continue

      const familyLower = parsed.family.toLowerCase()
      const familyKey = normalizeFamilyKey(parsed.family)
      if (
        filterByWanted &&
        !wantedKeys.has(familyKey) &&
        !ALWAYS_INCLUDE_SYMBOL_FAMILIES.has(familyLower)
      ) {
        continue
      }

      candidates.push({
        entry,
        realFontDir,
        parsed,
        priority: faceSortPriority(parsed),
      })
    }
  }

  candidates.sort(
    (a, b) => a.priority - b.priority || a.entry.localeCompare(b.entry),
  )

  const faces: TerminalBundledFontFace[] = []
  const seenFaceKeys = new Set<string>()
  let totalBytes = 0

  for (const { entry, realFontDir, parsed } of candidates) {
    if (faces.length >= maxFaces) break
    const faceKey = `${parsed.family.toLowerCase()}|${parsed.weight}|${parsed.style}`
    if (seenFaceKeys.has(faceKey)) continue

    const realFile = safeRealpath(join(realFontDir, entry))
    if (!realFile?.startsWith(`${realResourcesDir}${sep}`)) {
      continue
    }

    let size: number
    try {
      const stats = statSync(realFile)
      if (!stats.isFile()) continue
      size = stats.size
    } catch {
      continue
    }
    if (size <= 0 || size > maxFileBytes) continue
    if (totalBytes + size > maxTotalBytes) continue

    let data: Uint8Array
    try {
      const buf = readFileSync(realFile)
      if (buf.byteLength <= 0 || buf.byteLength > maxFileBytes) continue
      if (totalBytes + buf.byteLength > maxTotalBytes) continue
      // Copy into a plain Uint8Array (not a Node Buffer) for clean Electron structured clone.
      data = new Uint8Array(buf.byteLength)
      data.set(buf)
    } catch {
      continue
    }

    seenFaceKeys.add(faceKey)
    totalBytes += data.byteLength
    faces.push({
      family: parsed.family,
      weight: parsed.weight,
      style: parsed.style,
      data,
    })
  }

  return faces
}
