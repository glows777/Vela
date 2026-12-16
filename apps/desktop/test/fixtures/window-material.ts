import { mock } from 'bun:test'
import type { BrowserWindow } from 'electron'

const nativeTheme = {
  themeSource: 'system' as 'system' | 'light' | 'dark',
  shouldUseDarkColors: false,
  shouldUseHighContrastColors: false,
}

mock.module('electron', () => ({ nativeTheme }))

const platformArg = process.argv[2]
if (platformArg) {
  Object.defineProperty(process, 'platform', {
    configurable: true,
    value: platformArg,
  })
}

const { applyWindowTheme, windowMaterialOptions } = await import(
  '../../src/main/window-material.ts'
)

const makeWindow = (destroyed = false) => {
  const colors: string[] = []
  return {
    colors,
    win: {
      isDestroyed: () => destroyed,
      setBackgroundColor: (color: string) => {
        colors.push(color)
      },
    } as unknown as BrowserWindow,
  }
}

const options = {
  light: windowMaterialOptions('light'),
  dark: windowMaterialOptions('dark'),
  'high-contrast': windowMaterialOptions('high-contrast'),
}

const live = makeWindow(false)
const gone = makeWindow(true)

applyWindowTheme([live.win, gone.win], 'dark')
const afterDark = {
  themeSource: nativeTheme.themeSource,
  live: [...live.colors],
  gone: [...gone.colors],
}

applyWindowTheme([live.win], 'high-contrast')
const afterHighContrast = {
  themeSource: nativeTheme.themeSource,
  live: [...live.colors],
}

nativeTheme.shouldUseDarkColors = true
applyWindowTheme([live.win], 'system', { syncThemeSource: false })
const afterSystemNoSync = {
  themeSource: nativeTheme.themeSource,
  live: [...live.colors],
}

applyWindowTheme([live.win], 'system')
const afterSystemSync = {
  themeSource: nativeTheme.themeSource,
  live: [...live.colors],
}

console.log(
  JSON.stringify({
    platform: process.platform,
    options,
    afterDark,
    afterHighContrast,
    afterSystemNoSync,
    afterSystemSync,
  }),
)
