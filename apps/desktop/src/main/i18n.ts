/**
 * Active main-process locale holder (pure Node, no `electron` import).
 *
 * Pure models accept an explicit `locale` parameter defaulting to `DEFAULT_LOCALE`
 * so unit tests stay deterministic; live Electron services and IPC handlers sync
 * this holder at startup and on every `savePreferences({ locale })` update.
 */

import {
  createTranslator,
  DEFAULT_LOCALE,
  type SupportedLocale,
  type TranslateFn,
} from '../shared/i18n/index.ts'

let activeMainLocale: SupportedLocale = DEFAULT_LOCALE

const TEST_RESET_HOOKS_KEY = Symbol.for('vela.test.afterEachResetHooks')
const testResetHooks = (
  globalThis as Record<symbol, Set<() => void> | undefined>
)[TEST_RESET_HOOKS_KEY]
testResetHooks?.add(() => {
  activeMainLocale = DEFAULT_LOCALE
})

export function getMainLocale(): SupportedLocale {
  return activeMainLocale
}

export function setMainLocale(locale: SupportedLocale): void {
  activeMainLocale = locale
}

export function getMainTranslator(locale?: SupportedLocale): TranslateFn {
  return createTranslator(locale ?? activeMainLocale)
}
