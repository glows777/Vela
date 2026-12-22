/** Typed message translator with `{param}` interpolation, `Intl.PluralRules`, and fallback chains. */

import {
  DESKTOP_CATALOGS,
  type MessageCatalog,
  type MessageEntry,
} from './catalogs.ts'
import { getLocaleFallbackChain, type SupportedLocale } from './locales.ts'
import type { MessageKey, MessageParamsMap } from './types.generated.ts'

type TranslateParams = Readonly<Record<string, string | number>>

export type TranslateFn = <K extends MessageKey>(
  ...args: MessageParamsMap[K] extends undefined
    ? [key: K]
    : [key: K, params: MessageParamsMap[K]]
) => string

const PLACEHOLDER_RE = /\{([a-zA-Z0-9_]+)\}/g

const pluralRulesCache = new Map<SupportedLocale, Intl.PluralRules>()
const translatorCache = new Map<SupportedLocale, TranslateFn>()

function getPluralRules(locale: SupportedLocale): Intl.PluralRules {
  let rules = pluralRulesCache.get(locale)
  if (!rules) {
    rules = new Intl.PluralRules(locale)
    pluralRulesCache.set(locale, rules)
  }
  return rules
}

function isUsableEntry(entry: MessageEntry | undefined): entry is MessageEntry {
  if (typeof entry === 'string') return entry.length > 0
  return (
    typeof entry === 'object' &&
    entry !== null &&
    typeof entry.other === 'string' &&
    entry.other.length > 0
  )
}

function interpolate(template: string, params?: TranslateParams): string {
  if (!params) return template
  return template.replace(PLACEHOLDER_RE, (token, name: string) => {
    if (!Object.hasOwn(params, name)) return token
    return String(params[name])
  })
}

function resolveTemplate(
  entry: MessageEntry,
  locale: SupportedLocale,
  params?: TranslateParams,
): string {
  if (typeof entry === 'string') return entry
  const count =
    params && typeof params.count === 'number' && Number.isFinite(params.count)
      ? params.count
      : 0
  const category = getPluralRules(locale).select(count)
  const chosen = entry[category]
  return typeof chosen === 'string' && chosen.length > 0 ? chosen : entry.other
}

/**
 * Low-level translator over caller-supplied catalogs (used by `createTranslator` and unit tests).
 * Walks the locale's fallback chain to `en` and never leaks raw catalog keys on missing entries.
 */
export function createCatalogTranslator(
  locale: SupportedLocale,
  catalogs: Readonly<Record<SupportedLocale, MessageCatalog>>,
): (key: string, params?: TranslateParams) => string {
  const chain = getLocaleFallbackChain(locale)
  return (key: string, params?: TranslateParams): string => {
    for (const candidate of chain) {
      const catalog = catalogs[candidate]
      if (!catalog || !Object.hasOwn(catalog, key)) continue
      const entry = catalog[key]
      if (!isUsableEntry(entry)) continue
      const template = resolveTemplate(entry, candidate, params)
      return interpolate(template, params)
    }
    return ''
  }
}

/** Returns a memoized strongly-typed translator bound to `locale`. */
export function createTranslator(locale: SupportedLocale): TranslateFn {
  let fn = translatorCache.get(locale)
  if (!fn) {
    const raw = createCatalogTranslator(locale, DESKTOP_CATALOGS)
    fn = ((key: MessageKey, params?: TranslateParams) =>
      raw(key, params)) as TranslateFn
    translatorCache.set(locale, fn)
  }
  return fn
}
