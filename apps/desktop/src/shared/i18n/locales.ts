/** Supported desktop locales, metadata registry, and BCP-47 resolution. */

export const SUPPORTED_LOCALES = ['en', 'zh-Hans'] as const
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number]

export type LocalePreference = 'system' | SupportedLocale

type LocaleTier = 'complete' | 'in-progress'

export const I18N_DOMAINS = [
  'common',
  'nav',
  'chat',
  'herdr',
  'inspector',
  'artifacts',
  'projects',
  'settings',
  'main',
] as const

export type I18nDomain = (typeof I18N_DOMAINS)[number]

export interface LocaleSpec {
  readonly id: SupportedLocale
  readonly htmlLang: string
  readonly autonym: string
  readonly tier: LocaleTier
  readonly fallbackChain: readonly SupportedLocale[]
}

export const DEFAULT_LOCALE: SupportedLocale = 'en'

export const LOCALE_SPECS: Readonly<Record<SupportedLocale, LocaleSpec>> = {
  en: {
    id: 'en',
    htmlLang: 'en',
    autonym: 'English',
    tier: 'complete',
    fallbackChain: [],
  },
  'zh-Hans': {
    id: 'zh-Hans',
    htmlLang: 'zh-Hans',
    autonym: '简体中文',
    tier: 'complete',
    fallbackChain: ['en'],
  },
}

export const LOCALE_SPEC_LIST: readonly LocaleSpec[] = SUPPORTED_LOCALES.map(
  (id) => LOCALE_SPECS[id],
)

export function isSupportedLocale(value: unknown): value is SupportedLocale {
  return (
    typeof value === 'string' &&
    SUPPORTED_LOCALES.some((locale) => locale === value)
  )
}

export function isLocalePreference(value: unknown): value is LocalePreference {
  return value === 'system' || isSupportedLocale(value)
}

/**
 * Normalizes a BCP-47 language tag (or POSIX locale like `zh_CN.UTF-8`) to a supported locale.
 *
 * Simplified Chinese tags (`zh`, `zh-CN`, `zh-SG`, `zh-Hans`, `zh-Hans-*`) resolve to `zh-Hans`.
 * Explicit Traditional Chinese tags (`zh-Hant*`, `zh-TW`, `zh-HK`, `zh-MO`) return `undefined`
 * so the caller can fall through to the next preferred system language or `en`.
 */
export function normalizeBcp47ToSupportedLocale(
  rawTag: string | null | undefined,
): SupportedLocale | undefined {
  if (typeof rawTag !== 'string') return undefined
  const stripped = rawTag.trim().split('.')[0]?.split('@')[0] ?? ''
  if (!stripped) return undefined
  const parts = stripped
    .replaceAll('_', '-')
    .toLowerCase()
    .split('-')
    .filter(Boolean)
  if (parts.length === 0) return undefined

  const language = parts[0]
  if (language === 'en') return 'en'
  if (language === 'zh') {
    if (parts.length === 1) return 'zh-Hans'
    if (parts.includes('hans')) return 'zh-Hans'
    if (parts.includes('hant')) return undefined
    if (parts.includes('cn') || parts.includes('sg')) return 'zh-Hans'
    return undefined
  }
  return undefined
}

/** Resolves an ordered list of system BCP-47 tags to the first supported locale, falling back to `en`. */
export function resolveSystemLocale(
  systemLanguages?: readonly string[] | string | null,
): SupportedLocale {
  if (!systemLanguages) return DEFAULT_LOCALE
  const tags =
    typeof systemLanguages === 'string' ? [systemLanguages] : systemLanguages
  for (const tag of tags) {
    const matched = normalizeBcp47ToSupportedLocale(tag)
    if (matched) return matched
  }
  return DEFAULT_LOCALE
}

/** Resolves an explicit locale preference or `'system'` against the host's preferred languages. */
export function resolveLocale(
  preference: LocalePreference | undefined,
  systemLanguages?: readonly string[] | string | null,
): SupportedLocale {
  if (preference && preference !== 'system' && isSupportedLocale(preference)) {
    return preference
  }
  return resolveSystemLocale(systemLanguages)
}

/** Returns the ordered catalog lookup chain for a locale, always terminating with `en`. */
export function getLocaleFallbackChain(
  locale: SupportedLocale,
): readonly SupportedLocale[] {
  const seen = new Set<SupportedLocale>([locale])
  const chain: SupportedLocale[] = [locale]
  for (const candidate of LOCALE_SPECS[locale].fallbackChain) {
    if (!seen.has(candidate)) {
      seen.add(candidate)
      chain.push(candidate)
    }
  }
  if (!seen.has(DEFAULT_LOCALE)) chain.push(DEFAULT_LOCALE)
  return chain
}
