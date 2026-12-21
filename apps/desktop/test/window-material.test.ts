import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { $ } from 'bun'
import tokens from '../design/tokens.json'
import { PRESET_TOKEN_OVERRIDES } from '../src/shared/theme-palette-tokens.ts'

const defaultCanvas = {
  light: PRESET_TOKEN_OVERRIDES.mono.light['vela-white'],
  dark: PRESET_TOKEN_OVERRIDES.mono.dark['vela-white'],
  'high-contrast': tokens.tokens['vela-white']['high-contrast'],
} as const

function runFixture(platform: 'darwin' | 'linux' | 'win32') {
  const fixture = join(import.meta.dir, 'fixtures/window-material.ts')
  return $`${process.execPath} ${fixture} ${platform}`.json()
}

for (const platform of ['darwin', 'linux'] as const) {
  test(`windowMaterialOptions and applyWindowTheme use solid canvas colors on ${platform}`, async () => {
    const result = await runFixture(platform)
    expect(result.options).toEqual({
      light: { backgroundColor: defaultCanvas.light },
      dark: { backgroundColor: defaultCanvas.dark },
      'high-contrast': {
        backgroundColor: defaultCanvas['high-contrast'],
      },
    })
    for (const theme of tokens.themes) {
      expect('vibrancy' in result.options[theme]).toBe(false)
      expect('visualEffectState' in result.options[theme]).toBe(false)
    }

    expect(result.afterDark).toEqual({
      themeSource: platform === 'darwin' ? 'dark' : 'system',
      live: [defaultCanvas.dark],
      gone: [],
    })
    expect(result.afterHighContrast).toEqual({
      themeSource: platform === 'darwin' ? 'light' : 'system',
      live: [defaultCanvas.dark, defaultCanvas['high-contrast']],
    })
    expect(result.afterSystemNoSync).toEqual({
      themeSource: platform === 'darwin' ? 'light' : 'system',
      live: [
        defaultCanvas.dark,
        defaultCanvas['high-contrast'],
        defaultCanvas.dark,
      ],
    })
    expect(result.afterSystemSync).toEqual({
      themeSource: 'system',
      live: [
        defaultCanvas.dark,
        defaultCanvas['high-contrast'],
        defaultCanvas.dark,
        defaultCanvas.dark,
      ],
    })
  })
}

function parseColor(
  value: string,
): [r: number, g: number, b: number, a: number] {
  const hex = /^#([0-9a-f]{6})$/i.exec(value.trim())
  if (hex) {
    const raw = hex[1]!
    return [
      Number.parseInt(raw.slice(0, 2), 16),
      Number.parseInt(raw.slice(2, 4), 16),
      Number.parseInt(raw.slice(4, 6), 16),
      1,
    ]
  }
  const rgba =
    /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(
      value.trim(),
    )
  if (!rgba) throw new Error(`Unsupported color format: ${value}`)
  return [
    Number(rgba[1]),
    Number(rgba[2]),
    Number(rgba[3]),
    rgba[4] === undefined ? 1 : Number(rgba[4]),
  ]
}

function contrastRatio(fgRaw: string, bgRaw: string): number {
  const [fr, fg, fb, fa] = parseColor(fgRaw)
  const [br, bg, bb] = parseColor(bgRaw)
  const blend = [
    fr * fa + br * (1 - fa),
    fg * fa + bg * (1 - fa),
    fb * fa + bb * (1 - fa),
  ]
  const lum = (rgb: number[]) => {
    const [r, g, b] = rgb.map((c) => {
      const s = c / 255
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
  }
  const [l1, l2] = [lum(blend), lum([br, bg, bb])].sort((a, b) => b - a)
  return (l1! + 0.05) / (l2! + 0.05)
}

test('selected sidebar hint token achieves WCAG AA contrast across all themes and glass token is removed', () => {
  const all = tokens.tokens as Record<
    string,
    string | Record<string, string> | undefined
  >
  expect(all['vela-sidebar-glass']).toBeUndefined()
  expect(tokens.tokens['vela-sidebar']).toEqual({
    light: '#f1f4f2',
    dark: '#0b1110',
    'high-contrast': '#ffffff',
  })
  expect(tokens.tokens['vela-sidebar-shadow'].light).not.toBe('none')
  expect(tokens.tokens['vela-sidebar-shadow'].dark).not.toBe('none')
  expect(tokens.tokens['vela-sidebar-shadow']['high-contrast']).toBe('none')
  const hint = all['vela-on-nav-selected-hint'] as Record<string, string>
  const bg = tokens.tokens['vela-nav-selected']
  expect(hint).toBeDefined()
  for (const theme of tokens.themes) {
    expect(contrastRatio(hint[theme]!, bg[theme]!)).toBeGreaterThanOrEqual(4.5)
  }
})
