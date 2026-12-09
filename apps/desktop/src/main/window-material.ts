import { type BrowserWindow, nativeTheme } from 'electron'
import tokens from '../../design/tokens.json'
import type { ThemePreference } from '../shared/bridge.ts'

const canvas = tokens.tokens['vela-white']

export type ResolvedTheme = keyof typeof canvas

const isMac = process.platform === 'darwin'

export function resolveTheme(
  preferredTheme: ThemePreference = 'system',
): ResolvedTheme {
  if (preferredTheme !== 'system') return preferredTheme
  if (nativeTheme.shouldUseHighContrastColors) return 'high-contrast'
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
}

/**
 * macOS draws the window material (sidebar vibrancy) behind a transparent page, so the
 * page paints its own opaque content surfaces. Elsewhere the window keeps a solid canvas.
 */
export function windowMaterialOptions(theme: ResolvedTheme) {
  return isMac
    ? {
        vibrancy: 'sidebar' as const,
        visualEffectState: 'followWindow' as const,
        backgroundColor: '#00000000',
      }
    : { backgroundColor: canvas[theme] }
}

/**
 * The vibrancy material follows the app appearance, so an explicit Light/Dark choice must
 * also drive `nativeTheme.themeSource`; otherwise a dark system would tint a light page.
 */
export function applyWindowTheme(
  windows: readonly BrowserWindow[],
  preferred: ThemePreference,
  { syncThemeSource = true }: { syncThemeSource?: boolean } = {},
): void {
  if (isMac) {
    if (!syncThemeSource) return
    const source =
      preferred === 'dark'
        ? 'dark'
        : preferred === 'system'
          ? 'system'
          : 'light'
    if (nativeTheme.themeSource !== source) nativeTheme.themeSource = source
    return
  }
  const bg = canvas[resolveTheme(preferred)]
  for (const window of windows) {
    if (!window.isDestroyed()) window.setBackgroundColor(bg)
  }
}
