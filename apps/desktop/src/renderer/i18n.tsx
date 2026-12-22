import {
  createContext,
  type ReactNode,
  useContext,
  useMemo,
  useSyncExternalStore,
} from 'react'
import type { Event } from '../shared/bridge.ts'
import {
  createFormatters,
  createTranslator,
  DEFAULT_LOCALE,
  type I18nFormatters,
  isLocalePreference,
  isSupportedLocale,
  LOCALE_SPECS,
  type LocalePreference,
  resolveLocale,
  type SupportedLocale,
  type TranslateFn,
} from '../shared/i18n/index.ts'

export const LOCALE_STORAGE_KEY = 'vela:locale'

export interface I18nState {
  readonly preference: LocalePreference
  readonly locale: SupportedLocale
}

export interface I18nContextValue extends I18nState {
  readonly t: TranslateFn
  readonly fmt: I18nFormatters
}

let activeState: I18nState = {
  preference: 'system',
  locale: DEFAULT_LOCALE,
}

const listeners = new Set<() => void>()

function readBrowserSystemLanguages(): readonly string[] {
  if (typeof navigator === 'undefined') return []
  if (Array.isArray(navigator.languages) && navigator.languages.length > 0) {
    return navigator.languages
  }
  return navigator.language ? [navigator.language] : []
}

function writeLocaleDom(locale: SupportedLocale): void {
  if (typeof document === 'undefined') return
  const htmlLang = LOCALE_SPECS[locale].htmlLang
  if (document.documentElement.lang !== htmlLang) {
    document.documentElement.lang = htmlLang
  }
}

function persistLocalePreference(preference: LocalePreference): void {
  if (typeof localStorage === 'undefined') return
  try {
    if (preference === 'system') localStorage.removeItem(LOCALE_STORAGE_KEY)
    else localStorage.setItem(LOCALE_STORAGE_KEY, preference)
  } catch {
    // Storage may be unavailable under restricted contexts; ignore safely.
  }
}

function updateState(next: I18nState): void {
  if (
    activeState.preference === next.preference &&
    activeState.locale === next.locale
  ) {
    writeLocaleDom(next.locale)
    return
  }
  activeState = next
  writeLocaleDom(next.locale)
  for (const listener of listeners) listener()
}

function subscribeLocale(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getLocaleState(): I18nState {
  return activeState
}

/**
 * Updates the active locale preference, `<html lang>`, optional `localStorage` mirror,
 * and notifies all React subscribers synchronously without reloading the page.
 */
export function applyLocalePreference(
  preference: LocalePreference,
  resolvedOverride?: SupportedLocale,
  persist = true,
): I18nState {
  const cleanPref: LocalePreference = isLocalePreference(preference)
    ? preference
    : 'system'
  const locale: SupportedLocale =
    cleanPref !== 'system'
      ? cleanPref
      : resolvedOverride && isSupportedLocale(resolvedOverride)
        ? resolvedOverride
        : resolveLocale('system', readBrowserSystemLanguages())
  updateState({ preference: cleanPref, locale })
  if (persist) persistLocalePreference(cleanPref)
  return activeState
}

/** Restores the cached locale preference synchronously before first paint. */
export function applyStoredLocale(): I18nState {
  let preference: LocalePreference = 'system'
  if (typeof localStorage !== 'undefined') {
    try {
      const stored = localStorage.getItem(LOCALE_STORAGE_KEY)
      if (isLocalePreference(stored)) preference = stored
    } catch {
      // Ignore storage read errors before boot and fall back to system locale.
    }
  }
  return applyLocalePreference(preference, undefined, false)
}

/** Keeps the renderer synced with main-process locale changes and OS language changes. */
export function installLocaleSync(
  subscribe?: (listener: (event: Event) => void) => () => void,
): () => void {
  const onLanguageChange = () => {
    if (activeState.preference === 'system') {
      applyLocalePreference('system', undefined, false)
    }
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('languagechange', onLanguageChange)
  }
  const unsubscribeBridge = subscribe
    ? subscribe((event) => {
        if (event.type === 'locale_changed') {
          applyLocalePreference(event.locale, event.resolvedLocale, true)
        }
      })
    : () => {}
  return () => {
    if (typeof window !== 'undefined') {
      window.removeEventListener('languagechange', onLanguageChange)
    }
    unsubscribeBridge()
  }
}

const I18nContext = createContext<I18nContextValue | null>(null)

export function I18nProvider({
  children,
  locale: localeOverride,
  preference: preferenceOverride,
}: {
  children: ReactNode
  locale?: SupportedLocale
  preference?: LocalePreference
}) {
  const storeState = useSyncExternalStore(subscribeLocale, getLocaleState)
  const preference = preferenceOverride ?? storeState.preference
  const locale = localeOverride ?? storeState.locale
  const value = useMemo<I18nContextValue>(
    () => ({
      preference,
      locale,
      t: createTranslator(locale),
      fmt: createFormatters(locale),
    }),
    [preference, locale],
  )
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}

export function useI18n(): I18nContextValue {
  const context = useContext(I18nContext)
  const storeState = useSyncExternalStore(subscribeLocale, getLocaleState)
  const fallback = useMemo<I18nContextValue>(
    () => ({
      preference: storeState.preference,
      locale: storeState.locale,
      t: createTranslator(storeState.locale),
      fmt: createFormatters(storeState.locale),
    }),
    [storeState.preference, storeState.locale],
  )
  return context ?? fallback
}
