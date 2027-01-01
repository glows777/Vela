/**
 * Unified Vela i18n progress tracker, typed codegen, and CI ratchet.
 *
 * Usage:
 *   bun run i18n:status           # Human-readable Desktop + iOS progress table
 *   bun run i18n:status --md      # Markdown summary for PRs / Epic / health checks
 *   bun run i18n:status --json    # Machine-readable JSON report
 *   bun run i18n:generate         # Regenerate types.generated.ts & coverage.generated.ts
 *   bun run i18n:check            # CI gate: catalogs + generated drift + ratchet ceilings
 *   bun scripts/i18n-status.ts --update-ratchet
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  DEFAULT_LOCALE,
  I18N_DOMAINS,
  type I18nDomain,
  LOCALE_SPECS,
  SUPPORTED_LOCALES,
  type SupportedLocale,
} from '../apps/desktop/src/shared/i18n/locales.ts'
import {
  checkSharedIosCatalog,
  SHARED_IOS_MANIFEST_REL_PATH,
  syncSharedIosCatalog,
} from './i18n-ios-sync.ts'
import {
  type DesktopLocaleCatalogReport,
  type DomainCatalogCoverage,
  formatMarkdownReport,
  formatTextReport,
  type I18nAnalysis,
  type I18nRatchet,
  type ParsedCatalogEntry,
  percentOf,
  renderCoverageGenerated,
  renderDomainTypesGenerated,
  renderTypesGenerated,
} from './i18n-report.ts'
import {
  isDoNotTranslate,
  scanDesktopExtraction,
  scanIosI18n,
} from './i18n-scan.ts'

export { formatMarkdownReport, formatTextReport }

const REPO_ROOT = resolve(import.meta.dir, '..')
const PLACEHOLDER_RE = /\{([a-zA-Z0-9_]+)\}/g
const VALID_PLURAL_CATEGORIES = new Set([
  'zero',
  'one',
  'two',
  'few',
  'many',
  'other',
])

function extractPlaceholders(text: string): string[] {
  const names = new Set<string>()
  for (const match of text.matchAll(PLACEHOLDER_RE)) {
    names.add(match[1]!)
  }
  return [...names].sort()
}

function requiredPluralCategories(locale: string): readonly string[] {
  return new Intl.PluralRules(locale).resolvedOptions().pluralCategories
}

function readJsonRecord(
  filePath: string,
  errors: string[],
): Record<string, unknown> {
  if (!existsSync(filePath)) {
    errors.push(`Missing catalog file: ${filePath}`)
    return {}
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      errors.push(`Catalog must be a JSON object: ${filePath}`)
      return {}
    }
    return parsed as Record<string, unknown>
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    errors.push(`Invalid JSON in ${filePath}: ${detail}`)
    return {}
  }
}

function parseEntry(
  locale: SupportedLocale,
  domain: I18nDomain,
  key: string,
  raw: unknown,
  errors: string[],
  pluralMismatches: string[],
): ParsedCatalogEntry | undefined {
  if (typeof raw === 'string') {
    if (!raw.trim()) return undefined
    const placeholders = extractPlaceholders(raw)
    return {
      key,
      domain,
      isPlural: false,
      text: raw,
      placeholders,
      otherPlaceholders: placeholders,
    }
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const forms: Record<string, string> = {}
    const placeholderSet = new Set<string>()
    for (const [cat, val] of Object.entries(raw as Record<string, unknown>)) {
      if (!VALID_PLURAL_CATEGORIES.has(cat)) {
        const msg = `${locale}/${domain}.json#${key}: invalid plural category "${cat}"`
        pluralMismatches.push(msg)
        errors.push(msg)
        continue
      }
      if (typeof val !== 'string' || !val.trim()) {
        const msg = `${locale}/${domain}.json#${key}.${cat}: plural form must be a non-empty string`
        pluralMismatches.push(msg)
        errors.push(msg)
        continue
      }
      forms[cat] = val
      for (const p of extractPlaceholders(val)) placeholderSet.add(p)
    }
    const required = requiredPluralCategories(locale)
    for (const req of required) {
      if (!forms[req]) {
        const msg = `${locale}/${domain}.json#${key}: missing required plural category "${req}" for ${locale}`
        pluralMismatches.push(msg)
        errors.push(msg)
      }
    }
    if (!forms.other) return undefined
    return {
      key,
      domain,
      isPlural: true,
      forms,
      placeholders: [...placeholderSet].sort(),
      otherPlaceholders: extractPlaceholders(forms.other),
    }
  }
  errors.push(
    `${locale}/${domain}.json#${key}: value must be a string or plural object`,
  )
  return undefined
}

function buildRatchetFromAnalysis(analysis: I18nAnalysis): I18nRatchet {
  const byDomain = {} as Record<I18nDomain, number>
  for (const domain of I18N_DOMAINS) {
    byDomain[domain] =
      analysis.desktop.extraction.byDomain[domain].hardcodedCount
  }
  return {
    desktop: {
      totalHardcoded: analysis.desktop.extraction.hardcodedCount,
      byDomain,
    },
    ios: {
      uncatalogedStrings: analysis.ios.uncatalogedCount,
    },
  }
}

function shouldProcessSharedIosManifest(
  repoRoot: string,
  requireSharedIosManifest?: boolean,
): boolean {
  return (
    requireSharedIosManifest === true ||
    resolve(repoRoot) === REPO_ROOT ||
    existsSync(join(repoRoot, SHARED_IOS_MANIFEST_REL_PATH))
  )
}

export async function analyzeI18n(
  repoRoot: string = REPO_ROOT,
  options?: {
    checkGenerated?: boolean
    checkRatchet?: boolean
    requireSharedIosManifest?: boolean
  },
): Promise<I18nAnalysis> {
  const errors: string[] = []
  const warnings: string[] = []
  const localesDir = join(repoRoot, 'apps/desktop/src/shared/i18n/locales')

  // 1. Parse English source catalogs.
  const sourceEntries = new Map<string, ParsedCatalogEntry>()
  const sourceByDomain = new Map<I18nDomain, ParsedCatalogEntry[]>()
  const enPluralMismatches: string[] = []

  for (const domain of I18N_DOMAINS) {
    const filePath = join(localesDir, DEFAULT_LOCALE, `${domain}.json`)
    const record = readJsonRecord(filePath, errors)
    const domainList: ParsedCatalogEntry[] = []
    for (const key of Object.keys(record).sort()) {
      if (!key.startsWith(`${domain}.`)) {
        errors.push(
          `en/${domain}.json#${key}: key must start with domain prefix "${domain}."`,
        )
      }
      if (sourceEntries.has(key)) {
        errors.push(
          `en/${domain}.json#${key}: duplicate key across desktop domains`,
        )
        continue
      }
      const parsed = parseEntry(
        DEFAULT_LOCALE,
        domain,
        key,
        record[key],
        errors,
        enPluralMismatches,
      )
      if (!parsed) {
        errors.push(`en/${domain}.json#${key}: empty source message`)
        continue
      }
      sourceEntries.set(key, parsed)
      domainList.push(parsed)
    }
    sourceByDomain.set(domain, domainList)
  }

  const sortedSourceEntries = [...sourceEntries.values()].sort((a, b) =>
    a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
  )

  const desktopLocales = {} as Record<
    SupportedLocale,
    DesktopLocaleCatalogReport
  >

  const enDomains = {} as Record<I18nDomain, DomainCatalogCoverage>
  for (const domain of I18N_DOMAINS) {
    const count = sourceByDomain.get(domain)?.length ?? 0
    enDomains[domain] = { translated: count, total: count, percent: 100 }
  }
  desktopLocales.en = {
    locale: 'en',
    tier: LOCALE_SPECS.en.tier,
    translated: sortedSourceEntries.length,
    total: sortedSourceEntries.length,
    percent: 100,
    domains: enDomains,
    missing: [],
    extra: [],
    placeholderMismatches: [],
    pluralMismatches: enPluralMismatches,
    identicalWarnings: [],
  }

  // 2. Validate every non-English target locale.
  const targetLocales = SUPPORTED_LOCALES.filter((l) => l !== DEFAULT_LOCALE)
  for (const locale of targetLocales) {
    const spec = LOCALE_SPECS[locale]
    const missing: string[] = []
    const extra: string[] = []
    const placeholderMismatches: string[] = []
    const pluralMismatches: string[] = []
    const identicalWarnings: string[] = []
    const domains = {} as Record<I18nDomain, DomainCatalogCoverage>
    let totalTranslated = 0

    for (const domain of I18N_DOMAINS) {
      const filePath = join(localesDir, locale, `${domain}.json`)
      const record = readJsonRecord(filePath, errors)
      const expectedList = sourceByDomain.get(domain) ?? []
      const expectedKeys = new Set(expectedList.map((e) => e.key))
      let domainTranslated = 0

      for (const key of Object.keys(record).sort()) {
        if (!expectedKeys.has(key)) {
          extra.push(`${locale}/${domain}.json#${key}`)
          errors.push(
            `${locale}/${domain}.json#${key}: extra key not present in en/${domain}.json`,
          )
        }
      }

      for (const src of expectedList) {
        if (!Object.hasOwn(record, src.key)) {
          missing.push(`${locale}/${domain}.json#${src.key}`)
          if (spec.tier === 'complete') {
            errors.push(
              `${locale}/${domain}.json#${src.key}: missing translation for complete locale ${locale}`,
            )
          }
          continue
        }
        const parsed = parseEntry(
          locale,
          domain,
          src.key,
          record[src.key],
          errors,
          pluralMismatches,
        )
        if (!parsed) {
          missing.push(`${locale}/${domain}.json#${src.key}`)
          if (spec.tier === 'complete') {
            errors.push(
              `${locale}/${domain}.json#${src.key}: empty translation for complete locale ${locale}`,
            )
          }
          continue
        }
        if (parsed.isPlural !== src.isPlural) {
          const msg = `${locale}/${domain}.json#${src.key}: type mismatch (expected ${src.isPlural ? 'plural object' : 'string'})`
          pluralMismatches.push(msg)
          errors.push(msg)
          continue
        }
        if (!src.isPlural) {
          if (
            JSON.stringify(parsed.placeholders) !==
            JSON.stringify(src.placeholders)
          ) {
            const msg = `${locale}/${domain}.json#${src.key}: placeholder mismatch (expected [${src.placeholders.join(', ')}], got [${parsed.placeholders.join(', ')}])`
            placeholderMismatches.push(msg)
            errors.push(msg)
            continue
          }
          if (parsed.text === src.text && !isDoNotTranslate(src.text ?? '')) {
            const warn = `${locale}/${domain}.json#${src.key}: identical to English ("${src.text}")`
            identicalWarnings.push(warn)
            warnings.push(warn)
          }
        } else {
          const expectedOther = src.otherPlaceholders
          const actualOther = parsed.otherPlaceholders
          const unknownInAny = parsed.placeholders.filter(
            (p) => !src.placeholders.includes(p),
          )
          if (
            unknownInAny.length > 0 ||
            JSON.stringify(actualOther) !== JSON.stringify(expectedOther)
          ) {
            const msg = `${locale}/${domain}.json#${src.key}: plural placeholder mismatch (expected [${expectedOther.join(', ')}], got [${actualOther.join(', ')}])`
            placeholderMismatches.push(msg)
            errors.push(msg)
            continue
          }
        }
        domainTranslated += 1
        totalTranslated += 1
      }

      domains[domain] = {
        translated: domainTranslated,
        total: expectedList.length,
        percent: percentOf(domainTranslated, expectedList.length),
      }
    }

    desktopLocales[locale] = {
      locale,
      tier: spec.tier,
      translated: totalTranslated,
      total: sortedSourceEntries.length,
      percent: percentOf(totalTranslated, sortedSourceEntries.length),
      domains,
      missing,
      extra,
      placeholderMismatches,
      pluralMismatches,
      identicalWarnings,
    }
  }

  // 3. Render generated files and optionally check drift.
  const generatedDomainTypes = {} as Record<I18nDomain, string>
  for (const domain of I18N_DOMAINS) {
    const domainEntries = [...(sourceByDomain.get(domain) ?? [])].sort((a, b) =>
      a.key.localeCompare(b.key),
    )
    generatedDomainTypes[domain] = renderDomainTypesGenerated(domainEntries)
  }
  const generatedTypes = renderTypesGenerated()
  const generatedCoverage = renderCoverageGenerated(desktopLocales)

  if (options?.checkGenerated) {
    const typesPath = join(
      repoRoot,
      'apps/desktop/src/shared/i18n/types.generated.ts',
    )
    const coveragePath = join(
      repoRoot,
      'apps/desktop/src/shared/i18n/coverage.generated.ts',
    )
    if (
      !existsSync(typesPath) ||
      readFileSync(typesPath, 'utf8') !== generatedTypes
    ) {
      errors.push(
        'apps/desktop/src/shared/i18n/types.generated.ts is out of date. Run `bun run i18n:generate`.',
      )
    }
    for (const domain of I18N_DOMAINS) {
      const domainPath = join(
        repoRoot,
        `apps/desktop/src/shared/i18n/generated/${domain}.generated.ts`,
      )
      if (
        !existsSync(domainPath) ||
        readFileSync(domainPath, 'utf8') !== generatedDomainTypes[domain]
      ) {
        errors.push(
          `apps/desktop/src/shared/i18n/generated/${domain}.generated.ts is out of date. Run \`bun run i18n:generate\`.`,
        )
      }
    }
    if (
      !existsSync(coveragePath) ||
      readFileSync(coveragePath, 'utf8') !== generatedCoverage
    ) {
      errors.push(
        'apps/desktop/src/shared/i18n/coverage.generated.ts is out of date. Run `bun run i18n:generate`.',
      )
    }
    if (
      shouldProcessSharedIosManifest(
        repoRoot,
        options?.requireSharedIosManifest,
      )
    ) {
      const sharedIosCheck = checkSharedIosCatalog(repoRoot)
      errors.push(...sharedIosCheck.errors)
    }
  }

  // 4. Dual-metric scanners (Desktop AST + iOS .xcstrings / Swift literals).
  const [extraction, ios] = await Promise.all([
    scanDesktopExtraction(repoRoot),
    scanIosI18n(repoRoot, targetLocales),
  ])

  if (!ios.pending) {
    for (const locale of targetLocales) {
      const locReport = ios.locales[locale]
      if (!locReport) continue
      if (LOCALE_SPECS[locale].tier === 'complete') {
        for (const miss of locReport.missing) {
          errors.push(`iOS ${locale}: missing/untranslated key ${miss}`)
        }
      }
      for (const mismatch of locReport.placeholderMismatches) {
        errors.push(`iOS ${locale}: placeholder mismatch ${mismatch}`)
      }
    }
  }

  // 5. Ratchet verification.
  const ratchetPath = join(repoRoot, 'scripts/i18n-ratchet.json')
  let ratchet: I18nRatchet | undefined
  if (existsSync(ratchetPath)) {
    try {
      ratchet = JSON.parse(readFileSync(ratchetPath, 'utf8')) as I18nRatchet
    } catch (cause) {
      errors.push(
        `Invalid JSON in scripts/i18n-ratchet.json: ${cause instanceof Error ? cause.message : String(cause)}`,
      )
    }
  } else if (options?.checkRatchet) {
    errors.push(
      'Missing scripts/i18n-ratchet.json. Run `bun scripts/i18n-status.ts --update-ratchet`.',
    )
  }

  if (options?.checkRatchet && ratchet) {
    if (extraction.hardcodedCount > ratchet.desktop.totalHardcoded) {
      errors.push(
        `Desktop hardcoded UI strings regressed: ${extraction.hardcodedCount} > ratchet ceiling ${ratchet.desktop.totalHardcoded}`,
      )
    } else if (extraction.hardcodedCount < ratchet.desktop.totalHardcoded) {
      errors.push(
        `Desktop hardcoded UI strings dropped below ratchet ceiling (${extraction.hardcodedCount} < ${ratchet.desktop.totalHardcoded}); lower the ceiling by running \`bun scripts/i18n-status.ts --update-ratchet\`.`,
      )
    }
    for (const domain of I18N_DOMAINS) {
      const actual = extraction.byDomain[domain].hardcodedCount
      const ceiling = ratchet.desktop.byDomain[domain] ?? 0
      if (actual > ceiling) {
        const sample = extraction.hits
          .filter((h) => h.domain === domain)
          .slice(0, 5)
          .map((h) => `${h.file}:${h.line} "${h.text}"`)
          .join('; ')
        errors.push(
          `Desktop domain "${domain}" hardcoded strings regressed: ${actual} > ceiling ${ceiling}${sample ? ` (e.g. ${sample})` : ''}`,
        )
      } else if (actual < ceiling) {
        errors.push(
          `Desktop domain "${domain}" hardcoded strings dropped below ratchet ceiling (${actual} < ${ceiling}); lower the ceiling by running \`bun scripts/i18n-status.ts --update-ratchet\`.`,
        )
      }
    }
    if (ios.uncatalogedCount > ratchet.ios.uncatalogedStrings) {
      const sample = ios.hits
        .slice(0, 5)
        .map((h) => `${h.file}:${h.line} "${h.text}"`)
        .join('; ')
      errors.push(
        `iOS uncataloged Swift UI strings regressed: ${ios.uncatalogedCount} > ceiling ${ratchet.ios.uncatalogedStrings}${sample ? ` (e.g. ${sample})` : ''}`,
      )
    } else if (ios.uncatalogedCount < ratchet.ios.uncatalogedStrings) {
      errors.push(
        `iOS uncataloged Swift UI strings dropped below ratchet ceiling (${ios.uncatalogedCount} < ${ratchet.ios.uncatalogedStrings}); lower the ceiling by running \`bun scripts/i18n-status.ts --update-ratchet\`.`,
      )
    }
  }

  return {
    desktop: {
      locales: desktopLocales,
      extraction,
      generatedDomainTypes,
      generatedTypes,
      generatedCoverage,
    },
    ios,
    errors,
    warnings,
    ratchet,
  }
}

export function writeGeneratedFiles(
  analysis: I18nAnalysis,
  repoRoot: string = REPO_ROOT,
  options?: { requireSharedIosManifest?: boolean },
): void {
  const typesPath = join(
    repoRoot,
    'apps/desktop/src/shared/i18n/types.generated.ts',
  )
  const generatedDir = join(repoRoot, 'apps/desktop/src/shared/i18n/generated')
  const coveragePath = join(
    repoRoot,
    'apps/desktop/src/shared/i18n/coverage.generated.ts',
  )
  mkdirSync(dirname(typesPath), { recursive: true })
  mkdirSync(generatedDir, { recursive: true })
  for (const domain of I18N_DOMAINS) {
    writeFileSync(
      join(generatedDir, `${domain}.generated.ts`),
      analysis.desktop.generatedDomainTypes[domain],
      'utf8',
    )
  }
  writeFileSync(typesPath, analysis.desktop.generatedTypes, 'utf8')
  writeFileSync(coveragePath, analysis.desktop.generatedCoverage, 'utf8')
  if (
    shouldProcessSharedIosManifest(repoRoot, options?.requireSharedIosManifest)
  ) {
    const iosSync = syncSharedIosCatalog(repoRoot)
    if (iosSync.errors.length > 0) {
      throw new Error(
        `Failed to sync shared iOS i18n catalog:\n${iosSync.errors.join('\n')}`,
      )
    }
  }
}

export function writeRatchetFile(
  analysis: I18nAnalysis,
  repoRoot: string = REPO_ROOT,
): I18nRatchet {
  const ratchet = buildRatchetFromAnalysis(analysis)
  const ratchetPath = join(repoRoot, 'scripts/i18n-ratchet.json')
  mkdirSync(dirname(ratchetPath), { recursive: true })
  writeFileSync(ratchetPath, `${JSON.stringify(ratchet, null, 2)}\n`, 'utf8')
  return ratchet
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2))
  const generate = args.has('--generate')
  const check = args.has('--check')
  const updateRatchet = args.has('--update-ratchet')
  const asJson = args.has('--json')
  const asMd = args.has('--md')

  const analysis = await analyzeI18n(REPO_ROOT, {
    checkGenerated: check,
    checkRatchet: check,
  })

  if (generate) {
    writeGeneratedFiles(analysis, REPO_ROOT)
    console.log(
      'Generated apps/desktop/src/shared/i18n/types.generated.ts and coverage.generated.ts.',
    )
  }

  if (updateRatchet) {
    const ratchet = writeRatchetFile(analysis, REPO_ROOT)
    console.log(
      `Updated scripts/i18n-ratchet.json (Desktop ${ratchet.desktop.totalHardcoded}, iOS ${ratchet.ios.uncatalogedStrings}).`,
    )
  }

  if (asJson) {
    const payload = {
      desktop: {
        locales: analysis.desktop.locales,
        extraction: {
          totalFiles: analysis.desktop.extraction.totalFiles,
          migratedFiles: analysis.desktop.extraction.migratedFiles,
          hardcodedCount: analysis.desktop.extraction.hardcodedCount,
          byDomain: analysis.desktop.extraction.byDomain,
        },
      },
      ios: {
        catalogFiles: analysis.ios.catalogFiles,
        pending: analysis.ios.pending,
        totalKeys: analysis.ios.totalKeys,
        locales: analysis.ios.locales,
        totalViews: analysis.ios.totalViews,
        migratedViews: analysis.ios.migratedViews,
        uncatalogedCount: analysis.ios.uncatalogedCount,
      },
      ratchet: analysis.ratchet,
      errors: analysis.errors,
      warnings: analysis.warnings,
    }
    console.log(JSON.stringify(payload, null, 2))
  } else if (asMd) {
    console.log(formatMarkdownReport(analysis))
  } else if (!generate && !updateRatchet) {
    console.log(formatTextReport(analysis))
  }

  if (check && analysis.errors.length > 0) {
    if (generate || updateRatchet) console.error(formatTextReport(analysis))
    process.exit(1)
  }
}

if (import.meta.main) {
  await main()
}
