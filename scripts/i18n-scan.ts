/**
 * Static scanners for Desktop (TypeScript AST) and iOS (String Catalog `.xcstrings` + SwiftUI literals).
 * Used by `scripts/i18n-status.ts` to compute true dual-metric progress and enforce CI ratchets.
 */

import { existsSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { Glob } from 'bun'
import ts from 'typescript'
import {
  I18N_DOMAINS,
  type I18nDomain,
  type SupportedLocale,
} from '../apps/desktop/src/shared/i18n/locales.ts'

export interface HardcodedHit {
  readonly file: string
  readonly line: number
  readonly domain: I18nDomain
  readonly text: string
}

export interface DesktopDomainExtraction {
  readonly totalFiles: number
  readonly migratedFiles: number
  readonly hardcodedCount: number
}

export interface DesktopExtractionReport {
  readonly totalFiles: number
  readonly migratedFiles: number
  readonly hardcodedCount: number
  readonly byDomain: Readonly<Record<I18nDomain, DesktopDomainExtraction>>
  readonly hits: readonly HardcodedHit[]
}

export interface IosCatalogLocaleReport {
  readonly translated: number
  readonly total: number
  readonly percent: number
  readonly missing: readonly string[]
  readonly needsReview: readonly string[]
  readonly placeholderMismatches: readonly string[]
}

export interface IosSwiftHit {
  readonly file: string
  readonly line: number
  readonly text: string
  readonly reason: 'uncataloged' | 'missing-module-bundle'
}

export interface IosReport {
  readonly catalogFiles: readonly string[]
  readonly pending: boolean
  readonly totalKeys: number
  readonly locales: Readonly<Record<string, IosCatalogLocaleReport>>
  readonly totalViews: number
  readonly migratedViews: number
  readonly uncatalogedCount: number
  readonly hits: readonly IosSwiftHit[]
}

/** Brand and high-recognition developer terms intentionally kept untranslated (Glossary 4A). */
export const DO_NOT_TRANSLATE_EXACT = new Set<string>([
  'Vela',
  'Vela Desktop',
  'Vela Dev',
  'Herdr',
  'Herdr.app',
  'Lark',
  'Tailscale',
  'Claude Code',
  'Claude',
  'Codex',
  'pi',
  'agy',
  'Projects',
  'Agents',
  'Artifacts',
  'Worktree',
  'Git',
  'Diff',
  'Commit',
  'SSH',
  'MCP',
  'Skills',
  'CLI',
  'SDK',
  'API',
  'URL',
  'Token',
  'JSON',
  'JSONL',
  'HTML',
  'CSS',
  'SVG',
  'JSX',
  'TSX',
  'UTF-8',
  'OK',
  'XL',
  'ID',
  'PATH',
  'VELA_DIR',
  'config.json',
  'auth.json',
  'vela.db',
  'English',
  '简体中文',
  '日本語',
  'macOS',
  'Linux',
  'Windows',
  'Docker',
  'Ghostty',
  'iTerm2',
  'Terminal',
  'Warp',
  'Alacritty',
  'Kitty',
  'WezTerm',
  'Kaku',
  'VS Code',
  'Cursor',
  'Zed',
  'Sublime Text',
  'Mono',
  'Linen',
  'Pacific',
  'Dusk',
  'OKLCH',
  'WCAG AA',
])

const UI_JSX_ATTRIBUTES = new Set([
  'title',
  'placeholder',
  'aria-label',
  'alt',
  'label',
  'description',
  'emptyText',
  'heading',
  'subtitle',
])

const MAIN_UI_PROPERTIES = new Set([
  'label',
  'title',
  'message',
  'detail',
  'tooltip',
])

const CODE_JSX_ELEMENTS = new Set(['code', 'kbd', 'pre', 'samp', 'var'])

const PLACEHOLDER_ONLY_RE =
  /^(?:\{[a-zA-Z0-9_]+\}|[\s\d.,:;!?()[\]{}<>/\\|·•—–\-+%@#&*=~`'"…])+$/

/** Returns true when a string contains no translatable prose (only placeholders, punctuation, or DNT terms). */
export function isDoNotTranslate(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed) return true
  if (DO_NOT_TRANSLATE_EXACT.has(trimmed)) return true
  if (PLACEHOLDER_ONLY_RE.test(trimmed)) return true
  if (/^\/[a-z0-9_-]+$/i.test(trimmed)) return true
  if (/^(?:⌘|⇧|⌥|⌃|Ctrl\+|Alt\+|Shift\+|Meta\+).+/.test(trimmed)) return true
  return false
}

/** Heuristic filter to keep AST scanning focused on user-facing English UI copy, not identifiers/paths. */
export function isLikelyUiString(raw: string): boolean {
  const text = raw.replace(/\s+/g, ' ').trim()
  if (text.length < 2) return false
  if (isDoNotTranslate(text)) return false
  if (!/[A-Za-z]{2,}/.test(text)) return false
  if (/^(?:https?:\/\/|mailto:|file:\/\/|vela-artifact:|ws:\/\/)/.test(text))
    return false
  if (/^(?:\.?\.?\/|~\/|--[a-z]|[A-Z0-9_]{2,}$)/.test(text)) return false
  if (
    !text.includes(' ') &&
    (/^[a-z0-9_.:/-]+$/.test(text) ||
      /^[a-z]+[A-Z][A-Za-z0-9]*$/.test(text) ||
      /\.[a-z0-9]{1,5}$/i.test(text))
  ) {
    return false
  }
  return true
}

export function classifyDesktopDomain(relPath: string): I18nDomain {
  const normalized = relPath.replaceAll('\\', '/')
  if (normalized.startsWith('apps/desktop/src/main/')) return 'main'
  const sub = normalized.replace(/^apps\/desktop\/src\/renderer\//, '')
  if (sub.startsWith('settings/')) return 'settings'
  if (sub.startsWith('herdr/')) return 'herdr'
  if (sub.startsWith('inspector/')) return 'inspector'
  if (sub.startsWith('artifacts/') || sub.startsWith('intelligent-ui/'))
    return 'artifacts'
  if (
    sub.startsWith('project/') ||
    sub.startsWith('memory/') ||
    sub.startsWith('routines/') ||
    sub.startsWith('setup/')
  ) {
    return 'projects'
  }
  if (sub.startsWith('session/') || sub.startsWith('components/')) return 'chat'
  if (
    sub.startsWith('frame/') ||
    sub.startsWith('home/') ||
    sub === 'app.tsx' ||
    sub === 'main.tsx'
  ) {
    return 'nav'
  }
  return 'common'
}

function hasIgnoreComment(
  lines: readonly string[],
  line1Based: number,
): boolean {
  const cur = lines[line1Based - 1] ?? ''
  const prev = lines[line1Based - 2] ?? ''
  return cur.includes('i18n-ignore') || prev.includes('i18n-ignore')
}

function getJsxAttributeString(attr: ts.JsxAttribute): string | undefined {
  if (!attr.initializer) return undefined
  if (ts.isStringLiteral(attr.initializer)) return attr.initializer.text
  if (
    ts.isJsxExpression(attr.initializer) &&
    attr.initializer.expression &&
    (ts.isStringLiteral(attr.initializer.expression) ||
      ts.isNoSubstitutionTemplateLiteral(attr.initializer.expression))
  ) {
    return attr.initializer.expression.text
  }
  return undefined
}

function isInsideCodeElement(node: ts.Node): boolean {
  let cur: ts.Node | undefined = node.parent
  while (cur) {
    if (ts.isJsxElement(cur)) {
      const tag = cur.openingElement.tagName
      if (ts.isIdentifier(tag) && CODE_JSX_ELEMENTS.has(tag.text)) return true
    }
    cur = cur.parent
  }
  return false
}

function fileImportsI18n(sf: ts.SourceFile): boolean {
  for (const stmt of sf.statements) {
    if (
      ts.isImportDeclaration(stmt) &&
      ts.isStringLiteral(stmt.moduleSpecifier) &&
      /(?:^|\/)i18n(?:\.(?:ts|tsx)|\/|$)/.test(stmt.moduleSpecifier.text)
    ) {
      return true
    }
  }
  return false
}

function scanDesktopFile(
  absPath: string,
  relPath: string,
  isMain: boolean,
): { domain: I18nDomain; usesI18n: boolean; hits: HardcodedHit[] } {
  const source = readFileSync(absPath, 'utf8')
  const lines = source.split('\n')
  const sf = ts.createSourceFile(
    absPath,
    source,
    ts.ScriptTarget.Latest,
    true,
    absPath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
  const domain = classifyDesktopDomain(relPath)
  const usesI18n = fileImportsI18n(sf)
  const hits: HardcodedHit[] = []

  const record = (node: ts.Node, rawText: string) => {
    const cleaned = rawText.replace(/\s+/g, ' ').trim()
    if (!isLikelyUiString(cleaned)) return
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
    const lineNum = line + 1
    if (hasIgnoreComment(lines, lineNum)) return
    hits.push({ file: relPath, line: lineNum, domain, text: cleaned })
  }

  const visit = (node: ts.Node) => {
    if (!isMain) {
      if (ts.isJsxText(node)) {
        if (!isInsideCodeElement(node)) {
          record(node, node.getText(sf))
        }
      } else if (ts.isJsxAttribute(node)) {
        const name = ts.isIdentifier(node.name) ? node.name.text : ''
        if (UI_JSX_ATTRIBUTES.has(name)) {
          const val = getJsxAttributeString(node)
          if (val !== undefined) record(node, val)
        }
      }
    } else if (ts.isPropertyAssignment(node)) {
      const propName =
        ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)
          ? node.name.text
          : ''
      if (
        MAIN_UI_PROPERTIES.has(propName) &&
        (ts.isStringLiteral(node.initializer) ||
          ts.isNoSubstitutionTemplateLiteral(node.initializer))
      ) {
        record(node.initializer, node.initializer.text)
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return { domain, usesI18n, hits }
}

export async function scanDesktopExtraction(
  repoRoot: string,
): Promise<DesktopExtractionReport> {
  const domainStats: Record<
    I18nDomain,
    { totalFiles: number; migratedFiles: number; hardcodedCount: number }
  > = {
    common: { totalFiles: 0, migratedFiles: 0, hardcodedCount: 0 },
    nav: { totalFiles: 0, migratedFiles: 0, hardcodedCount: 0 },
    chat: { totalFiles: 0, migratedFiles: 0, hardcodedCount: 0 },
    herdr: { totalFiles: 0, migratedFiles: 0, hardcodedCount: 0 },
    inspector: { totalFiles: 0, migratedFiles: 0, hardcodedCount: 0 },
    artifacts: { totalFiles: 0, migratedFiles: 0, hardcodedCount: 0 },
    projects: { totalFiles: 0, migratedFiles: 0, hardcodedCount: 0 },
    settings: { totalFiles: 0, migratedFiles: 0, hardcodedCount: 0 },
    main: { totalFiles: 0, migratedFiles: 0, hardcodedCount: 0 },
  }

  const hits: HardcodedHit[] = []
  const rendererDir = join(repoRoot, 'apps/desktop/src/renderer')
  const mainDir = join(repoRoot, 'apps/desktop/src/main')

  if (existsSync(rendererDir)) {
    const rendererFiles: string[] = []
    for await (const rel of new Glob('**/*.{ts,tsx}').scan(rendererDir)) {
      rendererFiles.push(rel)
    }
    rendererFiles.sort()
    for (const rel of rendererFiles) {
      const norm = rel.replaceAll('\\', '/')
      if (
        norm.endsWith('-styles.ts') ||
        norm === 'styles.ts' ||
        norm.endsWith('/styles.ts') ||
        norm === 'specimen.tsx' ||
        norm === 'i18n.tsx' ||
        norm.includes('.generated.') ||
        norm.endsWith('.d.ts')
      ) {
        continue
      }
      const abs = join(rendererDir, rel)
      const fullRel = relative(repoRoot, abs).replaceAll('\\', '/')
      const result = scanDesktopFile(abs, fullRel, false)
      const isUiFile =
        norm.endsWith('.tsx') || result.usesI18n || result.hits.length > 0
      if (!isUiFile) continue
      const bucket = domainStats[result.domain]
      bucket.totalFiles += 1
      bucket.hardcodedCount += result.hits.length
      if (result.hits.length === 0) bucket.migratedFiles += 1
      hits.push(...result.hits)
    }
  }

  if (existsSync(mainDir)) {
    const mainFiles: string[] = []
    for await (const rel of new Glob('**/*.ts').scan(mainDir)) {
      mainFiles.push(rel)
    }
    mainFiles.sort()
    for (const rel of mainFiles) {
      const norm = rel.replaceAll('\\', '/')
      if (
        norm.startsWith('testing/') ||
        norm.includes('.generated.') ||
        norm.endsWith('.d.ts')
      ) {
        continue
      }
      const abs = join(mainDir, rel)
      const fullRel = relative(repoRoot, abs).replaceAll('\\', '/')
      const result = scanDesktopFile(abs, fullRel, true)
      const isUiFile = result.usesI18n || result.hits.length > 0
      if (!isUiFile) continue
      const bucket = domainStats.main
      bucket.totalFiles += 1
      bucket.hardcodedCount += result.hits.length
      if (result.hits.length === 0) bucket.migratedFiles += 1
      hits.push(...result.hits)
    }
  }

  let totalFiles = 0
  let migratedFiles = 0
  let hardcodedCount = 0
  for (const domain of I18N_DOMAINS) {
    totalFiles += domainStats[domain].totalFiles
    migratedFiles += domainStats[domain].migratedFiles
    hardcodedCount += domainStats[domain].hardcodedCount
  }

  return {
    totalFiles,
    migratedFiles,
    hardcodedCount,
    byDomain: domainStats,
    hits,
  }
}

interface XcstringsStringUnit {
  state?: string
  value?: string
}

interface XcstringsLocalization {
  stringUnit?: XcstringsStringUnit
  variations?: {
    plural?: Record<string, { stringUnit?: XcstringsStringUnit }>
  }
}

interface XcstringsEntry {
  extractionState?: string
  shouldTranslate?: boolean
  localizations?: Record<string, XcstringsLocalization>
}

interface XcstringsFile {
  sourceLanguage?: string
  strings?: Record<string, XcstringsEntry>
}

const SWIFT_FORMAT_SPECIFIER_RE =
  /%(?:(\d+)\$)?((?:[-+# 0])*(?:\d+|\*)?(?:\.(?:\d+|\*))?(?:hh|h|ll|l|q|L|z|t|j)?[@dDuUxXoOfeEgGcCsSpaAF])/g

interface ParsedSwiftSpecifiers {
  readonly slots: readonly string[]
  readonly error?: string
}

function parseSwiftSpecifiers(text: string): ParsedSwiftSpecifiers {
  const withoutEscaped = text.replaceAll('%%', '')
  const matches = [...withoutEscaped.matchAll(SWIFT_FORMAT_SPECIFIER_RE)]
  if (matches.length === 0) return { slots: [] }

  const hasPositional = matches.some((m) => m[1] !== undefined)
  const hasSequential = matches.some((m) => m[1] === undefined)
  if (hasPositional && hasSequential) {
    return {
      slots: [],
      error: `mixed positional and sequential specifiers (${matches.map((m) => m[0]).join(', ')})`,
    }
  }

  const slotMap = new Map<number, string>()
  let maxPos = 0
  for (let i = 0; i < matches.length; i++) {
    const posStr = matches[i]![1]
    const specBody = matches[i]![2]!
    const pos = posStr !== undefined ? Number(posStr) : i + 1
    if (!Number.isInteger(pos) || pos <= 0) {
      return {
        slots: [],
        error: `invalid positional specifier ${matches[i]![0]}`,
      }
    }
    const spec = `%${specBody}`
    const prev = slotMap.get(pos)
    if (prev !== undefined && prev !== spec) {
      return {
        slots: [],
        error: `conflicting specifiers for argument %${pos}$ (${prev} vs ${spec})`,
      }
    }
    slotMap.set(pos, spec)
    if (pos > maxPos) maxPos = pos
  }

  if (hasPositional) {
    for (let pos = 1; pos <= maxPos; pos++) {
      if (!slotMap.has(pos)) {
        return {
          slots: [],
          error: `missing positional argument %${pos}$ in [${matches.map((m) => m[0]).join(', ')}]`,
        }
      }
    }
  }

  const slots = [...slotMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([pos, spec]) => `%${pos}$${spec.slice(1)}`)
  return { slots }
}

function compareSwiftSpecifiers(
  enParsed: ParsedSwiftSpecifiers,
  targetText: string,
): string | null {
  if (enParsed.error) {
    return `invalid English format specifiers: ${enParsed.error}`
  }
  const targetParsed = parseSwiftSpecifiers(targetText)
  if (targetParsed.error) {
    return `invalid format specifiers: ${targetParsed.error}`
  }
  if (
    enParsed.slots.length !== targetParsed.slots.length ||
    enParsed.slots.some((slot, idx) => slot !== targetParsed.slots[idx])
  ) {
    return `expected [${enParsed.slots.join(', ')}], got [${targetParsed.slots.join(', ')}]`
  }
  return null
}

function requiredPluralCategoriesFor(locale: string): readonly string[] {
  return new Intl.PluralRules(locale).resolvedOptions().pluralCategories
}

const SWIFT_UI_LITERAL_RES = [
  /\b(?:Text|Label|Button|Section|Toggle|Picker|TextField|SecureField)\(\s*"([^"\\]*(?:\\.[^"\\]*)*)"/g,
  /\.(?:navigationTitle|alert|confirmationDialog|accessibilityLabel|accessibilityHint|help)\(\s*"([^"\\]*(?:\\.[^"\\]*)*)"/g,
] as const

export async function scanIosI18n(
  repoRoot: string,
  targetLocales: readonly SupportedLocale[],
): Promise<IosReport> {
  const mobileRoot = join(repoRoot, 'apps/mobile')
  const catalogFiles: string[] = []
  const appCatalogKeys = new Set<string>()
  let totalKeys = 0

  const localeAcc: Record<
    string,
    {
      translated: number
      missing: string[]
      needsReview: string[]
      placeholderMismatches: string[]
    }
  > = {}
  for (const locale of targetLocales) {
    localeAcc[locale] = {
      translated: 0,
      missing: [],
      needsReview: [],
      placeholderMismatches: [],
    }
  }

  if (existsSync(mobileRoot)) {
    for await (const rel of new Glob('**/*.xcstrings').scan(mobileRoot)) {
      const norm = rel.replaceAll('\\', '/')
      if (
        norm.includes('/.build/') ||
        norm.startsWith('.build/') ||
        norm.includes('DerivedData/')
      ) {
        continue
      }
      catalogFiles.push(`apps/mobile/${norm}`)
    }
    catalogFiles.sort()
  }

  for (const rel of catalogFiles) {
    const abs = join(repoRoot, rel)
    const parsed = JSON.parse(readFileSync(abs, 'utf8')) as XcstringsFile
    const isAppCatalog = rel.startsWith('apps/mobile/Vela/')
    const strings = parsed.strings ?? {}
    for (const [key, entry] of Object.entries(strings)) {
      if (!key.trim() || entry?.shouldTranslate === false) continue
      totalKeys += 1
      if (isAppCatalog) appCatalogKeys.add(key)

      const enLoc = entry?.localizations?.en
      const enText = enLoc?.stringUnit?.value ?? key
      const enPlural = enLoc?.variations?.plural
      const enSpecs = enPlural
        ? parseSwiftSpecifiers(enPlural.other?.stringUnit?.value ?? key)
        : parseSwiftSpecifiers(enText)

      for (const locale of targetLocales) {
        const acc = localeAcc[locale]!
        const loc = entry?.localizations?.[locale]
        const ref = `${rel}#${key}`
        if (!loc) {
          acc.missing.push(ref)
          continue
        }
        if (loc.variations?.plural) {
          const plural = loc.variations.plural
          const required = requiredPluralCategoriesFor(locale)
          let allTranslated = true
          let hasNeedsReview = false
          for (const cat of required) {
            const unit = plural[cat]?.stringUnit
            if (!unit?.value) {
              allTranslated = false
              continue
            }
            if (unit.state === 'needs_review' || unit.state === 'stale') {
              hasNeedsReview = true
            } else if (unit.state !== 'translated') {
              allTranslated = false
            }
          }
          if (hasNeedsReview) acc.needsReview.push(ref)
          if (allTranslated && !hasNeedsReview) {
            acc.translated += 1
            const pluralMismatch = compareSwiftSpecifiers(
              enSpecs,
              plural.other?.stringUnit?.value ?? '',
            )
            if (pluralMismatch) {
              acc.placeholderMismatches.push(`${ref}: ${pluralMismatch}`)
            }
          } else {
            acc.missing.push(ref)
          }
          continue
        }

        const unit = loc.stringUnit
        if (!unit?.value) {
          acc.missing.push(ref)
          continue
        }
        if (unit.state === 'needs_review' || unit.state === 'stale') {
          acc.needsReview.push(ref)
          acc.missing.push(ref)
          continue
        }
        if (unit.state === 'translated') {
          acc.translated += 1
          const mismatch = compareSwiftSpecifiers(enSpecs, unit.value)
          if (mismatch) {
            acc.placeholderMismatches.push(`${ref}: ${mismatch}`)
          }
        } else {
          acc.missing.push(ref)
        }
      }
    }
  }

  const locales: Record<string, IosCatalogLocaleReport> = {}
  for (const locale of targetLocales) {
    const acc = localeAcc[locale]!
    locales[locale] = {
      translated: acc.translated,
      total: totalKeys,
      percent:
        totalKeys === 0 ? 0 : Math.floor((acc.translated / totalKeys) * 100),
      missing: acc.missing,
      needsReview: acc.needsReview,
      placeholderMismatches: acc.placeholderMismatches,
    }
  }

  const swiftRoots = [
    {
      dir: join(repoRoot, 'apps/mobile/Packages/VelaMobile/Sources/VelaUI'),
      isPackageModule: true,
    },
    {
      dir: join(repoRoot, 'apps/mobile/Vela'),
      isPackageModule: false,
    },
  ]

  let totalViews = 0
  let migratedViews = 0
  const hits: IosSwiftHit[] = []

  for (const { dir, isPackageModule } of swiftRoots) {
    if (!existsSync(dir)) continue
    const files: string[] = []
    for await (const rel of new Glob('**/*.swift').scan(dir)) {
      files.push(rel)
    }
    files.sort()
    for (const rel of files) {
      const norm = rel.replaceAll('\\', '/')
      if (
        norm.startsWith('Stage/') ||
        norm.includes('L10n') ||
        norm.endsWith('Theme.swift')
      ) {
        continue
      }
      const abs = join(dir, rel)
      const fullRel = relative(repoRoot, abs).replaceAll('\\', '/')
      const source = readFileSync(abs, 'utf8')
      const lines = source.split('\n')
      const fileHits: IosSwiftHit[] = []
      const looksLikeView =
        /\bimport\s+SwiftUI\b/.test(source) || /:\s*View\b/.test(source)

      for (let i = 0; i < lines.length; i++) {
        const lineText = lines[i]!
        if (hasIgnoreComment(lines, i + 1)) continue
        if (
          lineText.includes('VelaL10n') ||
          lineText.includes('bundle: .module') ||
          lineText.includes('String(localized:') ||
          lineText.includes('verbatim:')
        ) {
          continue
        }
        for (const pattern of SWIFT_UI_LITERAL_RES) {
          pattern.lastIndex = 0
          for (const match of lineText.matchAll(pattern)) {
            const rawLiteral = match[1] ?? ''
            // Strip Swift string interpolations \(...) before checking prose.
            const withoutInterp = rawLiteral.replace(/\\\([^)]*\)/g, '').trim()
            if (!isLikelyUiString(withoutInterp)) continue
            if (!isPackageModule && appCatalogKeys.has(rawLiteral)) continue
            fileHits.push({
              file: fullRel,
              line: i + 1,
              text: rawLiteral,
              reason: isPackageModule ? 'missing-module-bundle' : 'uncataloged',
            })
          }
        }
      }

      if (looksLikeView || fileHits.length > 0) {
        totalViews += 1
        if (fileHits.length === 0) migratedViews += 1
        hits.push(...fileHits)
      }
    }
  }

  return {
    catalogFiles,
    pending: catalogFiles.length === 0,
    totalKeys,
    locales,
    totalViews,
    migratedViews,
    uncatalogedCount: hits.length,
    hits,
  }
}
