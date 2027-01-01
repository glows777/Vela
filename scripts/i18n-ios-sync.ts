/**
 * Single-source shared-domain i18n compiler: compiles cross-platform UI strings
 * declared in `apps/desktop/src/shared/i18n/shared-ios-manifest.json` from the
 * canonical Desktop locale catalogs (`apps/desktop/src/shared/i18n/locales/`)
 * deterministically into iOS `Localizable.xcstrings` while preserving 100% of
 * existing iOS-native `.xcstrings` keys.
 *
 * Usage:
 *   bun scripts/i18n-ios-sync.ts          # sync shared keys into Localizable.xcstrings
 *   bun scripts/i18n-ios-sync.ts --check  # fail non-zero on manifest error or drift
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  DEFAULT_LOCALE,
  I18N_DOMAINS,
  SUPPORTED_LOCALES,
  type SupportedLocale,
} from '../apps/desktop/src/shared/i18n/locales.ts'

const REPO_ROOT = resolve(import.meta.dir, '..')
export const SHARED_IOS_MANIFEST_REL_PATH =
  'apps/desktop/src/shared/i18n/shared-ios-manifest.json'
const PLACEHOLDER_RE = /\{([a-zA-Z0-9_]+)\}/g
const VALID_SWIFT_SPECIFIER_RE = /^%(?:@|lld|ld|d|u|f)$/

export interface SharedIosManifestEntryObject {
  readonly desktopKey: string
  readonly iosKey?: string
  readonly placeholders?: Readonly<Record<string, string>>
}

export type SharedIosManifestEntry = string | SharedIosManifestEntryObject

export interface SharedIosManifest {
  readonly target: string
  readonly entries: readonly SharedIosManifestEntry[]
}

interface XcstringsUnit {
  state: string
  value: string
}

interface XcstringsLocalization {
  stringUnit?: XcstringsUnit
  variations?: {
    plural?: Record<string, { stringUnit: XcstringsUnit }>
  }
}

interface XcstringsEntry {
  localizations?: Record<string, XcstringsLocalization>
  [key: string]: unknown
}

interface XcstringsDocument {
  sourceLanguage: string
  strings: Record<string, XcstringsEntry>
  version: string
  [key: string]: unknown
}

export interface SharedIosCompileResult {
  readonly targetPath: string
  readonly compiledCount: number
  readonly nativePreservedCount: number
  readonly nextContent: string
  readonly errors: readonly string[]
}

export interface SharedIosCheckResult {
  readonly targetPath: string
  readonly compiledCount: number
  readonly nativePreservedCount: number
  readonly errors: readonly string[]
}

export interface SharedIosSyncResult extends SharedIosCheckResult {
  readonly changed: boolean
}

type DesktopEntryValue = string | Readonly<Record<string, string>>

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function extractOrderedPlaceholders(text: string): string[] {
  return [...text.matchAll(PLACEHOLDER_RE)].map((m) => m[1]!)
}

function toPositionalSpecifier(specifier: string, index1Based: number): string {
  return `%${index1Based}$${specifier.slice(1)}`
}

function compileTemplateString(
  text: string,
  enOrder: readonly string[],
  placeholders: Readonly<Record<string, string>>,
  usePositional: boolean,
): string {
  const positionByName = new Map<string, number>()
  enOrder.forEach((name, idx) => {
    if (!positionByName.has(name)) positionByName.set(name, idx + 1)
  })
  return text.replace(PLACEHOLDER_RE, (_match, name: string) => {
    const spec = placeholders[name]
    if (!spec) return `{${name}}`
    if (!usePositional) return spec
    const pos = positionByName.get(name) ?? 1
    return toPositionalSpecifier(spec, pos)
  })
}

function loadDesktopCatalogs(
  repoRoot: string,
  errors: string[],
): Record<SupportedLocale, Map<string, DesktopEntryValue>> {
  const localesDir = join(repoRoot, 'apps/desktop/src/shared/i18n/locales')
  const result = {} as Record<SupportedLocale, Map<string, DesktopEntryValue>>
  for (const locale of SUPPORTED_LOCALES) {
    const map = new Map<string, DesktopEntryValue>()
    for (const domain of I18N_DOMAINS) {
      const filePath = join(localesDir, locale, `${domain}.json`)
      if (!existsSync(filePath)) {
        errors.push(`Shared iOS i18n sync: missing desktop catalog ${filePath}`)
        continue
      }
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Record<
        string,
        DesktopEntryValue
      >
      for (const [key, value] of Object.entries(parsed)) {
        map.set(key, value)
      }
    }
    result[locale] = map
  }
  return result
}

function normalizeEntry(
  raw: SharedIosManifestEntry,
): SharedIosManifestEntryObject | null {
  if (typeof raw === 'string') {
    return raw.trim() ? { desktopKey: raw } : null
  }
  if (
    raw &&
    typeof raw === 'object' &&
    typeof raw.desktopKey === 'string' &&
    raw.desktopKey.trim()
  ) {
    return raw
  }
  return null
}

function requiredPluralCategories(locale: string): readonly string[] {
  return new Intl.PluralRules(locale).resolvedOptions().pluralCategories
}

function collectPlaceholdersFromEntry(entry: DesktopEntryValue): string[] {
  const seen = new Set<string>()
  if (typeof entry === 'string') {
    for (const name of extractOrderedPlaceholders(entry)) seen.add(name)
  } else {
    for (const form of Object.values(entry)) {
      if (typeof form === 'string') {
        for (const name of extractOrderedPlaceholders(form)) seen.add(name)
      }
    }
  }
  return [...seen].sort(compareCodeUnits)
}

function needsPositionalFormatting(
  enOrder: readonly string[],
  targetOrder: readonly string[],
): boolean {
  if (enOrder.length < 2) return false
  if (enOrder.length !== targetOrder.length) return true
  for (let i = 0; i < enOrder.length; i++) {
    if (enOrder[i] !== targetOrder[i]) return true
  }
  return false
}

function compileLocaleEntry(
  locale: SupportedLocale,
  value: DesktopEntryValue,
  enOrder: readonly string[],
  placeholders: Readonly<Record<string, string>>,
  errors: string[],
  desktopKey: string,
): XcstringsLocalization | null {
  if (typeof value === 'string') {
    const targetOrder = extractOrderedPlaceholders(value)
    const usePositional = needsPositionalFormatting(enOrder, targetOrder)
    const compiled = compileTemplateString(
      value,
      enOrder,
      placeholders,
      usePositional,
    )
    if (PLACEHOLDER_RE.test(compiled)) {
      PLACEHOLDER_RE.lastIndex = 0
      errors.push(
        `Shared iOS i18n ${desktopKey} (${locale}): unmapped placeholder remained in "${compiled}"`,
      )
      return null
    }
    PLACEHOLDER_RE.lastIndex = 0
    return {
      stringUnit: {
        state: 'translated',
        value: compiled,
      },
    }
  }

  const plural: Record<string, { stringUnit: XcstringsUnit }> = {}
  const categories = [...requiredPluralCategories(locale)].sort(
    compareCodeUnits,
  )
  for (const cat of categories) {
    const rawForm = value[cat]
    if (typeof rawForm !== 'string' || !rawForm.trim()) {
      errors.push(
        `Shared iOS i18n ${desktopKey} (${locale}): missing required plural category "${cat}"`,
      )
      return null
    }
    const targetOrder = extractOrderedPlaceholders(rawForm)
    const usePositional = needsPositionalFormatting(enOrder, targetOrder)
    const compiled = compileTemplateString(
      rawForm,
      enOrder,
      placeholders,
      usePositional,
    )
    if (PLACEHOLDER_RE.test(compiled)) {
      PLACEHOLDER_RE.lastIndex = 0
      errors.push(
        `Shared iOS i18n ${desktopKey} (${locale}.${cat}): unmapped placeholder remained in "${compiled}"`,
      )
      return null
    }
    PLACEHOLDER_RE.lastIndex = 0
    plural[cat] = {
      stringUnit: {
        state: 'translated',
        value: compiled,
      },
    }
  }
  return { variations: { plural } }
}

export function compileSharedIosCatalog(
  repoRoot: string = REPO_ROOT,
): SharedIosCompileResult {
  const errors: string[] = []
  const manifestPath = join(repoRoot, SHARED_IOS_MANIFEST_REL_PATH)
  if (!existsSync(manifestPath)) {
    return {
      targetPath: '',
      compiledCount: 0,
      nativePreservedCount: 0,
      nextContent: '',
      errors: [
        `Missing shared iOS i18n manifest: ${SHARED_IOS_MANIFEST_REL_PATH}`,
      ],
    }
  }

  let manifest: SharedIosManifest
  try {
    manifest = JSON.parse(
      readFileSync(manifestPath, 'utf8'),
    ) as SharedIosManifest
  } catch (cause) {
    return {
      targetPath: '',
      compiledCount: 0,
      nativePreservedCount: 0,
      nextContent: '',
      errors: [
        `Invalid JSON in ${SHARED_IOS_MANIFEST_REL_PATH}: ${cause instanceof Error ? cause.message : String(cause)}`,
      ],
    }
  }

  if (
    !manifest ||
    typeof manifest.target !== 'string' ||
    !Array.isArray(manifest.entries)
  ) {
    return {
      targetPath: '',
      compiledCount: 0,
      nativePreservedCount: 0,
      nextContent: '',
      errors: [
        `${SHARED_IOS_MANIFEST_REL_PATH}: expected { target: string, entries: array }`,
      ],
    }
  }

  const targetPath = join(repoRoot, manifest.target)
  if (!existsSync(targetPath)) {
    return {
      targetPath,
      compiledCount: 0,
      nativePreservedCount: 0,
      nextContent: '',
      errors: [`Shared iOS i18n target .xcstrings missing: ${manifest.target}`],
    }
  }

  const catalogs = loadDesktopCatalogs(repoRoot, errors)
  const compiledEntries = new Map<
    string,
    Record<string, XcstringsLocalization>
  >()

  for (let i = 0; i < manifest.entries.length; i++) {
    const entry = normalizeEntry(manifest.entries[i]!)
    if (!entry) {
      errors.push(
        `${SHARED_IOS_MANIFEST_REL_PATH}[${i}]: invalid manifest entry`,
      )
      continue
    }
    const { desktopKey } = entry
    const enValue = catalogs[DEFAULT_LOCALE].get(desktopKey)
    if (enValue === undefined) {
      errors.push(
        `${SHARED_IOS_MANIFEST_REL_PATH}: desktopKey "${desktopKey}" does not exist in en desktop catalogs`,
      )
      continue
    }

    const placeholders = entry.placeholders ?? {}
    const expectedPlaceholders = collectPlaceholdersFromEntry(enValue)
    for (const [name, spec] of Object.entries(placeholders)) {
      if (!VALID_SWIFT_SPECIFIER_RE.test(spec)) {
        errors.push(
          `${SHARED_IOS_MANIFEST_REL_PATH}#${desktopKey}: invalid Swift format specifier "${spec}" for placeholder "{${name}}"`,
        )
      }
      if (!expectedPlaceholders.includes(name)) {
        errors.push(
          `${SHARED_IOS_MANIFEST_REL_PATH}#${desktopKey}: unused placeholder mapping "{${name}}"`,
        )
      }
    }
    for (const name of expectedPlaceholders) {
      if (!Object.hasOwn(placeholders, name)) {
        errors.push(
          `${SHARED_IOS_MANIFEST_REL_PATH}#${desktopKey}: missing Swift placeholder mapping for "{${name}}"`,
        )
      }
    }

    const enBaseText =
      typeof enValue === 'string' ? enValue : (enValue.other ?? '')
    const enOrder = extractOrderedPlaceholders(enBaseText)
    const localizations: Record<string, XcstringsLocalization> = {}
    let entryValid = true

    for (const locale of SUPPORTED_LOCALES) {
      const locValue = catalogs[locale].get(desktopKey)
      if (locValue === undefined) {
        errors.push(
          `${SHARED_IOS_MANIFEST_REL_PATH}#${desktopKey}: missing "${locale}" translation in desktop catalogs`,
        )
        entryValid = false
        continue
      }
      if ((typeof locValue === 'string') !== (typeof enValue === 'string')) {
        errors.push(
          `${SHARED_IOS_MANIFEST_REL_PATH}#${desktopKey}: plural/string type mismatch in "${locale}"`,
        )
        entryValid = false
        continue
      }
      const compiled = compileLocaleEntry(
        locale,
        locValue,
        enOrder,
        placeholders,
        errors,
        desktopKey,
      )
      if (!compiled) {
        entryValid = false
        continue
      }
      localizations[locale] = compiled
    }

    if (!entryValid) continue
    const compiledEnKey =
      typeof enValue === 'string'
        ? localizations.en!.stringUnit!.value
        : localizations.en!.variations!.plural!.other!.stringUnit.value
    const iosKey = entry.iosKey ?? compiledEnKey
    if (compiledEntries.has(iosKey)) {
      errors.push(
        `${SHARED_IOS_MANIFEST_REL_PATH}#${desktopKey}: duplicate target iOS key "${iosKey}"`,
      )
      continue
    }
    compiledEntries.set(iosKey, localizations)
  }

  const existingDoc = JSON.parse(
    readFileSync(targetPath, 'utf8'),
  ) as XcstringsDocument
  const existingStrings = existingDoc.strings ?? {}
  const mergedStrings: Record<string, XcstringsEntry> = {}
  const allKeys = new Set<string>([
    ...Object.keys(existingStrings),
    ...compiledEntries.keys(),
  ])
  const sortedKeys = [...allKeys].sort(compareCodeUnits)

  let nativePreservedCount = 0
  for (const key of sortedKeys) {
    const compiledLocs = compiledEntries.get(key)
    const prev = existingStrings[key]
    if (compiledLocs) {
      const { localizations: _ignored, ...rest } = prev ?? {}
      mergedStrings[key] = {
        ...rest,
        localizations: compiledLocs,
      }
    } else if (prev) {
      mergedStrings[key] = prev
      nativePreservedCount += 1
    }
  }

  const nextDoc: XcstringsDocument = {
    ...existingDoc,
    strings: mergedStrings,
  }
  const nextContent = `${JSON.stringify(nextDoc, null, 2)}\n`

  return {
    targetPath,
    compiledCount: compiledEntries.size,
    nativePreservedCount,
    nextContent,
    errors,
  }
}

export function checkSharedIosCatalog(
  repoRoot: string = REPO_ROOT,
): SharedIosCheckResult {
  const compiled = compileSharedIosCatalog(repoRoot)
  const errors = [...compiled.errors]
  if (errors.length === 0 && compiled.targetPath) {
    const existing = readFileSync(compiled.targetPath, 'utf8')
    if (existing !== compiled.nextContent) {
      errors.push(
        `Shared domain iOS i18n catalog is out of date (${compiled.compiledCount} shared keys). Run \`bun run i18n:generate\`.`,
      )
    }
  }
  return {
    targetPath: compiled.targetPath,
    compiledCount: compiled.compiledCount,
    nativePreservedCount: compiled.nativePreservedCount,
    errors,
  }
}

export function syncSharedIosCatalog(
  repoRoot: string = REPO_ROOT,
): SharedIosSyncResult {
  const compiled = compileSharedIosCatalog(repoRoot)
  if (compiled.errors.length > 0) {
    return {
      targetPath: compiled.targetPath,
      compiledCount: compiled.compiledCount,
      nativePreservedCount: compiled.nativePreservedCount,
      changed: false,
      errors: compiled.errors,
    }
  }
  const existing = existsSync(compiled.targetPath)
    ? readFileSync(compiled.targetPath, 'utf8')
    : ''
  const changed = existing !== compiled.nextContent
  if (changed) {
    writeFileSync(compiled.targetPath, compiled.nextContent, 'utf8')
  }
  return {
    targetPath: compiled.targetPath,
    compiledCount: compiled.compiledCount,
    nativePreservedCount: compiled.nativePreservedCount,
    changed,
    errors: [],
  }
}

if (import.meta.main) {
  const checkMode = process.argv.includes('--check')
  if (checkMode) {
    const result = checkSharedIosCatalog(REPO_ROOT)
    if (result.errors.length > 0) {
      console.error(result.errors.join('\n'))
      process.exit(1)
    }
    console.log(
      `Shared domain iOS i18n catalog is up to date (${result.compiledCount} shared, ${result.nativePreservedCount} iOS-native preserved).`,
    )
  } else {
    const result = syncSharedIosCatalog(REPO_ROOT)
    if (result.errors.length > 0) {
      console.error(result.errors.join('\n'))
      process.exit(1)
    }
    console.log(
      `Synced shared domain iOS i18n catalog (${result.compiledCount} shared, ${result.nativePreservedCount} iOS-native preserved, changed=${result.changed}).`,
    )
  }
}
