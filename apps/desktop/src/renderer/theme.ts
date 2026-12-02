import { THEME_PREFERENCES, type ThemePreference } from '../shared/bridge.ts'

const THEME_STORAGE_KEY = 'vela:theme'

function isThemePreference(value: unknown): value is ThemePreference {
  return (
    typeof value === 'string' &&
    (THEME_PREFERENCES as readonly string[]).includes(value)
  )
}

/** Applies the chosen theme (`system` removes `data-theme` so media queries apply) and mirrors it to localStorage. */
export function applyTheme(theme: ThemePreference, persist = true): void {
  if (typeof document === 'undefined') return
  if (theme === 'system') delete document.documentElement.dataset.theme
  else document.documentElement.dataset.theme = theme
  if (!persist || typeof localStorage === 'undefined') return
  try {
    if (theme === 'system') localStorage.removeItem(THEME_STORAGE_KEY)
    else localStorage.setItem(THEME_STORAGE_KEY, theme)
  } catch {
    // Storage may be unavailable under restricted contexts; ignore safely.
  }
}

/** Restores any cached non-system theme before first paint without an inline script. */
export function applyStoredTheme(): void {
  if (typeof localStorage === 'undefined') return
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY)
    if (isThemePreference(stored) && stored !== 'system') {
      applyTheme(stored, false)
    }
  } catch {
    // Ignore storage read errors before boot.
  }
}
