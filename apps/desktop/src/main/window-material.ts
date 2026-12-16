import { type BrowserWindow, nativeTheme } from 'electron'
import tokens from '../../design/tokens.json'
import type { ThemePreference } from '../shared/bridge.ts'

const canvas = tokens.tokens['vela-white']

export type ResolvedTheme = keyof typeof canvas

export function resolveTheme(
  preferredTheme: ThemePreference = 'system',
): ResolvedTheme {
  if (preferredTheme !== 'system') return preferredTheme
  if (nativeTheme.shouldUseHighContrastColors) return 'high-contrast'
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
}

/**
 * Every platform uses a solid canvas background so the floating sidebar card stays on the
 * same evergreen palette without macOS dark vibrancy washing it into neutral charcoal.
 */
export function windowMaterialOptions(theme: ResolvedTheme) {
  return { backgroundColor: canvas[theme] }
}

/**
 * Keep macOS native chrome (menus, scrollbars, traffic lights) synced with the chosen
 * theme via `nativeTheme.themeSource`, and update each live window's solid canvas color.
 */
export function applyWindowTheme(
  windows: readonly BrowserWindow[],
  preferred: ThemePreference,
  { syncThemeSource = true }: { syncThemeSource?: boolean } = {},
): void {
  if (process.platform === 'darwin' && syncThemeSource) {
    const source =
      preferred === 'dark'
        ? 'dark'
        : preferred === 'system'
          ? 'system'
          : 'light'
    if (nativeTheme.themeSource !== source) nativeTheme.themeSource = source
  }
  const bg = canvas[resolveTheme(preferred)]
  for (const window of windows) {
    if (!window.isDestroyed()) window.setBackgroundColor(bg)
  }
}
