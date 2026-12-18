import { type BrowserWindow, nativeTheme } from 'electron'
import tokens from '../../design/tokens.json'
import type { ThemePreference } from '../shared/bridge.ts'
import {
  resolveThemeCanvasColor,
  type ThemeAppearanceOptions,
} from '../shared/theme-engine.ts'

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
 * Every platform uses a solid canvas background matching the active theme preset or
 * custom seed so the floating sidebar card stays cohesive without macOS vibrancy wash.
 */
export function windowMaterialOptions(
  theme: ResolvedTheme,
  appearance?: ThemeAppearanceOptions,
) {
  return {
    backgroundColor: resolveThemeCanvasColor(theme, canvas[theme], appearance),
  }
}

/**
 * Keep macOS native chrome (menus, scrollbars, traffic lights) synced with the chosen
 * theme via `nativeTheme.themeSource`, and update each live window's solid canvas color.
 */
export function applyWindowTheme(
  windows: readonly BrowserWindow[],
  preferred: ThemePreference,
  {
    syncThemeSource = true,
    appearance,
  }: { syncThemeSource?: boolean; appearance?: ThemeAppearanceOptions } = {},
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
  const resolved = resolveTheme(preferred)
  const bg = resolveThemeCanvasColor(resolved, canvas[resolved], appearance)
  for (const window of windows) {
    if (!window.isDestroyed()) window.setBackgroundColor(bg)
  }
}
