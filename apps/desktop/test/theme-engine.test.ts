import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import tokens from '../design/tokens.json'
import { loadPreferences, savePreferences } from '../src/main/preferences.ts'
import { buildAppPaletteItems } from '../src/renderer/frame/app-palette.ts'
import {
  applyAppearance,
  applyStoredAppearance,
} from '../src/renderer/theme.ts'
import type { ThemeAppearance } from '../src/shared/bridge.ts'
import {
  contrastRatioRgb,
  deriveCustomThemeTokens,
  hexToOklch,
  normalizeThemeAccent,
  oklchToHex,
  parseHexRgb,
  resolveThemeCanvasColor,
  resolveThemeTokenOverrides,
} from '../src/shared/theme-engine.ts'
import { PRESET_TOKEN_OVERRIDES } from '../src/shared/theme-palette-tokens.ts'
import {
  MANAGED_THEME_TOKEN_KEYS,
  THEME_PRESETS,
  type ThemeColorMode,
} from '../src/shared/theme-palettes.ts'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function parseForeground(
  raw: string,
  bg: readonly [number, number, number],
): readonly [number, number, number] {
  const hex = parseHexRgb(raw)
  if (hex) return hex
  const match =
    /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(
      raw.trim(),
    )
  if (!match) throw new Error(`Unsupported color value: ${raw}`)
  const r = Number(match[1]) / 255
  const g = Number(match[2]) / 255
  const b = Number(match[3]) / 255
  const a = match[4] === undefined ? 1 : Number(match[4])
  return [
    r * a + bg[0] * (1 - a),
    g * a + bg[1] * (1 - a),
    b * a + bg[2] * (1 - a),
  ]
}

const CONTRAST_PAIRS: ReadonlyArray<
  readonly [label: string, fgKey: string, bgKey: string]
> = [
  ['ink/paper', 'vela-ink', 'vela-paper'],
  ['muted/paper', 'vela-muted', 'vela-paper'],
  ['on-nav-selected/nav-selected', 'vela-on-nav-selected', 'vela-nav-selected'],
  [
    'on-nav-selected-hint/nav-selected',
    'vela-on-nav-selected-hint',
    'vela-nav-selected',
  ],
  ['on-button/button', 'vela-on-button', 'vela-button'],
  ['on-mint/mint', 'vela-on-mint', 'vela-mint'],
  ['teal/paper', 'vela-teal', 'vela-paper'],
  ['accent-ink/paper', 'vela-accent-ink', 'vela-paper'],
]

function baseThemeTokens(mode: ThemeColorMode | 'high-contrast') {
  const map: Record<string, string> = {}
  for (const [key, value] of Object.entries(tokens.tokens)) {
    map[key] = typeof value === 'string' ? value : value[mode]
  }
  return map
}

function assertWcagAA(label: string, resolved: Record<string, string>) {
  for (const [pairName, fgKey, bgKey] of CONTRAST_PAIRS) {
    const bg = parseHexRgb(resolved[bgKey] ?? '')
    expect(bg, `${label}: valid hex bg for ${bgKey}`).toBeDefined()
    const fg = parseForeground(resolved[fgKey] ?? '', bg!)
    const ratio = contrastRatioRgb(fg, bg!)
    expect(
      ratio,
      `${label} ${pairName} (${resolved[fgKey]} on ${resolved[bgKey]})`,
    ).toBeGreaterThanOrEqual(4.5)
  }
}

describe('theme engine & curated presets', () => {
  test('all 5 curated presets pass WCAG AA across Light and Dark modes', () => {
    for (const preset of THEME_PRESETS) {
      for (const mode of ['light', 'dark'] as const) {
        const merged = {
          ...baseThemeTokens(mode),
          ...(resolveThemeTokenOverrides(mode, { themePreset: preset }) ?? {}),
        }
        assertWcagAA(`preset:${preset}:${mode}`, merged)
      }
    }
    assertWcagAA('high-contrast', baseThemeTokens('high-contrast'))
  })

  test('custom OKLCH derivation guarantees WCAG AA for extreme hex seeds and 360-degree hue sweep', () => {
    const extremes = [
      '#ffee00',
      '#00ff88',
      '#ffffff',
      '#000000',
      '#111111',
      '#808080',
      '#ff2d55',
      '#7c3aed',
      '#0284c7',
      '#ff6b00',
      '#0071e3',
      '#9a5b2c',
    ]
    for (const hex of extremes) {
      for (const mode of ['light', 'dark'] as const) {
        for (const tinted of [true, false]) {
          const merged = {
            ...baseThemeTokens(mode),
            ...deriveCustomThemeTokens(mode, hex, tinted),
          }
          assertWcagAA(`extreme:${hex}:${mode}:tint=${tinted}`, merged)
        }
      }
    }
    for (let h = 0; h < 360; h += 15) {
      const hex = oklchToHex(0.62, 0.17, h)
      for (const mode of ['light', 'dark'] as const) {
        const merged = {
          ...baseThemeTokens(mode),
          ...deriveCustomThemeTokens(mode, hex, true),
        }
        assertWcagAA(`sweep:h${h}:${mode}`, merged)
      }
    }
  })

  test('vela default and high-contrast emit zero overrides; canvas color stays synced for Electron', () => {
    expect(
      resolveThemeTokenOverrides('light', { themePreset: 'vela' }),
    ).toBeUndefined()
    expect(
      resolveThemeTokenOverrides('dark', { themePreset: 'vela' }),
    ).toBeUndefined()
    expect(
      resolveThemeTokenOverrides('high-contrast', {
        themePreset: 'mono',
        themeAccent: '#0071e3',
      }),
    ).toBeUndefined()

    expect(
      resolveThemeCanvasColor('light', '#fafbfa', { themePreset: 'mono' }),
    ).toBe(PRESET_TOKEN_OVERRIDES.mono.light['vela-white'])
    expect(
      resolveThemeCanvasColor('dark', '#101716', { themePreset: 'dusk' }),
    ).toBe(PRESET_TOKEN_OVERRIDES.dusk.dark['vela-white'])
    expect(
      resolveThemeCanvasColor('high-contrast', '#ffffff', {
        themePreset: 'dusk',
        themeAccent: '#0071e3',
      }),
    ).toBe('#ffffff')

    const customCanvas = resolveThemeCanvasColor('dark', '#101716', {
      themeAccent: '#0071e3',
      themeSurfaceTint: false,
    })
    const untintedOklch = hexToOklch(customCanvas)
    expect(untintedOklch.C).toBeLessThan(0.005)
  })

  test('every managed override key exists in design/tokens.json', () => {
    const tokenKeys = new Set(Object.keys(tokens.tokens))
    for (const key of MANAGED_THEME_TOKEN_KEYS) {
      expect(tokenKeys.has(key), `missing token ${key}`).toBe(true)
    }
  })

  test('normalizeThemeAccent validates and canonicalizes 6-digit hex colors', () => {
    expect(normalizeThemeAccent('#0071E3')).toBe('#0071e3')
    expect(normalizeThemeAccent('2b6369')).toBe('#2b6369')
    expect(normalizeThemeAccent('')).toBeUndefined()
    expect(normalizeThemeAccent('#fff')).toBeUndefined()
    expect(normalizeThemeAccent('rgb(0,0,0)')).toBeUndefined()
  })
})

describe('desktop preference persistence & command palette', () => {
  test('savePreferences/loadPreferences round-trips themePreset, themeAccent, and themeSurfaceTint', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vela-theme-prefs-'))
    tempDirs.push(dir)

    const saved = savePreferences(
      {
        theme: 'dark',
        themePreset: 'linen',
        themeAccent: '#0071E3',
        themeSurfaceTint: false,
      },
      dir,
    )
    expect(saved.themePreset).toBe('linen')
    expect(saved.themeAccent).toBe('#0071e3')
    expect(saved.themeSurfaceTint).toBe(false)
    expect(loadPreferences(dir)).toEqual(saved)

    // Clearing accent with empty string and resetting preset to default vela omits defaults cleanly.
    const reset = savePreferences(
      {
        themePreset: 'vela',
        themeAccent: '',
        themeSurfaceTint: true,
      },
      dir,
    )
    expect(reset.themePreset).toBeUndefined()
    expect(reset.themeAccent).toBeUndefined()
    expect(reset.themeSurfaceTint).toBeUndefined()
    expect(loadPreferences(dir)).toEqual(reset)
  })

  test('buildAppPaletteItems exposes toggle, high contrast, all 5 presets, and contextual reset', () => {
    const patches: Partial<ThemeAppearance>[] = []
    const themes: string[] = []
    const items = buildAppPaletteItems({
      projects: [],
      sessions: {},
      hasSessionsRail: false,
      panelOpen: false,
      sidebarCollapsed: false,
      canInspect: false,
      inspectorOpen: false,
      mod: '⌘',
      shiftMod: '⇧⌘',
      openProjectPage: () => {},
      openSession: () => {},
      newSession: () => {},
      openNewProject: () => {},
      goHome: () => {},
      goRoutines: () => {},
      goMemory: () => {},
      toggleSidebar: () => {},
      togglePanel: () => {},
      toggleInspector: () => {},
      openProjectSettings: () => {},
      openGeneralSettings: () => {},
      openSettingsSection: () => {},
      setTheme: (next) => themes.push(next),
      appearance: {
        theme: 'high-contrast',
        themePreset: 'pacific',
        themeAccent: '#0071e3',
      },
      updateAppearance: (patch) => patches.push(patch),
    })

    const byId = new Map(items.map((item) => [item.id, item]))
    expect(byId.has('cmd:theme-toggle')).toBe(true)
    expect(byId.has('cmd:theme-high-contrast')).toBe(true)
    for (const preset of THEME_PRESETS) {
      expect(byId.has(`cmd:theme-preset-${preset}`)).toBe(true)
    }
    expect(byId.has('cmd:theme-reset-accent')).toBe(true)

    byId.get('cmd:theme-preset-mono')!.onSelect()
    expect(patches[0]).toEqual({
      theme: 'light',
      themePreset: 'mono',
      themeAccent: '',
    })

    byId.get('cmd:theme-reset-accent')!.onSelect()
    expect(patches[1]).toEqual({ themeAccent: '' })

    byId.get('cmd:theme-high-contrast')!.onSelect()
    expect(themes).toEqual(['high-contrast'])
  })

  test('applyAppearance and applyStoredAppearance apply and clear inline token overrides', () => {
    const originalDocument = Object.getOwnPropertyDescriptor(
      globalThis,
      'document',
    )
    const originalStorage = Object.getOwnPropertyDescriptor(
      globalThis,
      'localStorage',
    )
    const props = new Map<string, string>()
    const dataset: Record<string, string> = {}
    const classes = new Set<string>()
    const storage = new Map<string, string>()
    const root = {
      dataset,
      classList: {
        add: (name: string) => classes.add(name),
        remove: (name: string) => classes.delete(name),
      },
      style: {
        setProperty: (key: string, value: string) => props.set(key, value),
        removeProperty: (key: string) => props.delete(key),
      },
    }

    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { documentElement: root },
    })
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      },
    })

    try {
      applyAppearance({ theme: 'dark', themePreset: 'dusk' }, true, false)
      expect(dataset.theme).toBe('dark')
      expect(dataset.themePreset).toBe('dusk')
      expect(props.get('--vela-white')).toBe(
        PRESET_TOKEN_OVERRIDES.dusk.dark['vela-white'],
      )

      // Simulate cold boot restore from localStorage.
      props.clear()
      delete dataset.theme
      delete dataset.themePreset
      applyAppearance({ theme: 'system' }, false, false)
      applyStoredAppearance()
      expect(dataset.theme).toBe('dark')
      expect(dataset.themePreset).toBe('dusk')
      expect(props.get('--vela-white')).toBe(
        PRESET_TOKEN_OVERRIDES.dusk.dark['vela-white'],
      )

      // Returning to default Vela removes all managed inline overrides cleanly.
      applyAppearance({ theme: 'light', themePreset: 'vela' }, true, false)
      expect(dataset.theme).toBe('light')
      expect(dataset.themePreset).toBeUndefined()
      expect(props.size).toBe(0)
      expect(storage.has('vela:appearance')).toBe(false)
    } finally {
      if (originalDocument) {
        Object.defineProperty(globalThis, 'document', originalDocument)
      } else {
        Reflect.deleteProperty(globalThis, 'document')
      }
      if (originalStorage) {
        Object.defineProperty(globalThis, 'localStorage', originalStorage)
      } else {
        Reflect.deleteProperty(globalThis, 'localStorage')
      }
    }
  })
})
