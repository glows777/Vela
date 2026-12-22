/** Shared desktop i18n public API. */

export {
  LOCALE_COVERAGE,
  type LocaleCoverageSnapshot,
} from './coverage.generated.ts'
export { createFormatters, type I18nFormatters } from './format.ts'
export {
  DEFAULT_LOCALE,
  getLocaleFallbackChain,
  I18N_DOMAINS,
  isLocalePreference,
  isSupportedLocale,
  LOCALE_SPEC_LIST,
  LOCALE_SPECS,
  type LocalePreference,
  type LocaleSpec,
  normalizeBcp47ToSupportedLocale,
  resolveLocale,
  resolveSystemLocale,
  SUPPORTED_LOCALES,
  type SupportedLocale,
} from './locales.ts'
export {
  createCatalogTranslator,
  createTranslator,
  type TranslateFn,
} from './translate.ts'
export type { MessageKey, MessageParamsMap } from './types.generated.ts'
