/**
 * Theme mode, preset metadata, and managed CSS token inventory.
 *
 * `mono` is the default out-of-the-box preset (`DEFAULT_THEME_PRESET`).
 * The `vela` preset (Paper & ink) and `high-contrast` mode are served natively
 * from `design/tokens.json` / `tokens.generated.css` with zero inline overrides.
 */

export const THEME_PREFERENCES = [
  'system',
  'light',
  'dark',
  'high-contrast',
] as const

export type ThemePreference = (typeof THEME_PREFERENCES)[number]

export const THEME_PRESETS = [
  'mono',
  'vela',
  'soft-dark',
  'linen',
  'pacific',
  'dusk',
] as const

export type ThemePresetId = (typeof THEME_PRESETS)[number]

export const DEFAULT_THEME_PRESET: ThemePresetId = 'mono'

export type ThemeColorMode = 'light' | 'dark'

export type ResolvedThemeMode = ThemeColorMode | 'high-contrast'

export type ThemeOverridePresetId = Exclude<ThemePresetId, 'vela'>

interface ThemePresetPreview {
  canvas: string
  sidebar: string
  paper: string
  navSelected: string
  ink: string
  muted: string
  button: string
}

interface ThemePresetMeta {
  id: ThemePresetId
  label: string
  description: string
  swatch: string
  defaultSeed: string
  /** Optional preferred light/dark mode applied when explicitly picking this preset. */
  preferredMode?: ThemeColorMode
  preview: Record<ThemeColorMode, ThemePresetPreview>
}

interface CuratedAccentSwatch {
  hex: string
  label: string
}

export const CURATED_ACCENT_SWATCHES: readonly CuratedAccentSwatch[] = [
  { hex: '#0071e3', label: 'Blue' },
  { hex: '#2e6f5e', label: 'Pine' },
  { hex: '#9a5b2c', label: 'Amber' },
  { hex: '#6452a3', label: 'Iris' },
  { hex: '#9e3b52', label: 'Burgundy' },
]

export const THEME_PRESET_LIST: readonly ThemePresetMeta[] = [
  {
    id: 'mono',
    label: 'Mono',
    description: 'Black & white',
    swatch: 'linear-gradient(135deg, #ffffff 0 49%, #141416 51% 100%)',
    defaultSeed: '#141416',
    preview: {
      light: {
        canvas: '#f7f7f8',
        sidebar: '#f0f0f2',
        paper: '#ffffff',
        navSelected: '#e5e5ea',
        ink: '#141416',
        muted: '#4d4d54',
        button: '#141416',
      },
      dark: {
        canvas: '#111113',
        sidebar: '#0a0a0c',
        paper: '#18181b',
        navSelected: '#27272b',
        ink: '#f5f5f7',
        muted: '#a1a1a8',
        button: '#f5f5f7',
      },
    },
  },
  {
    id: 'vela',
    label: 'Vela',
    description: 'Paper & ink',
    swatch: 'linear-gradient(135deg, #d6efe0 0 49%, #122f30 51% 100%)',
    defaultSeed: '#2b6369',
    preview: {
      light: {
        canvas: '#fafbfa',
        sidebar: '#f1f4f2',
        paper: '#ffffff',
        navSelected: '#d6efe0',
        ink: '#122f30',
        muted: '#4e6260',
        button: '#142e2f',
      },
      dark: {
        canvas: '#101716',
        sidebar: '#0b1110',
        paper: '#16201e',
        navSelected: '#1c312b',
        ink: '#f2f1eb',
        muted: '#9eb0aa',
        button: '#f2f1eb',
      },
    },
  },
  {
    id: 'soft-dark',
    label: 'Soft Dark',
    description: 'Low-glare dark',
    swatch: 'linear-gradient(135deg, #2a2a2f 0 49%, #e2e2e7 51% 100%)',
    defaultSeed: '#4d4d57',
    preferredMode: 'dark',
    preview: {
      light: {
        canvas: '#f4f4f6',
        sidebar: '#ececf0',
        paper: '#fbfbfc',
        navSelected: '#e2e2e8',
        ink: '#202026',
        muted: '#54545d',
        button: '#26262d',
      },
      dark: {
        canvas: '#222226',
        sidebar: '#1e1e22',
        paper: '#2a2a2f',
        navSelected: '#37383e',
        ink: '#e2e2e7',
        muted: '#a8a8b3',
        button: '#e2e2e7',
      },
    },
  },
  {
    id: 'linen',
    label: 'Linen',
    description: 'Warm cotton',
    swatch: 'linear-gradient(135deg, #f3ede2 0 49%, #8c5a32 51% 100%)',
    defaultSeed: '#8c5a32',
    preview: {
      light: {
        canvas: '#faf8f4',
        sidebar: '#f2eee6',
        paper: '#fffefb',
        navSelected: '#eae1d3',
        ink: '#231f1b',
        muted: '#574f46',
        button: '#241f1a',
      },
      dark: {
        canvas: '#141210',
        sidebar: '#0f0d0c',
        paper: '#1c1916',
        navSelected: '#2b241e',
        ink: '#f2ede6',
        muted: '#aba094',
        button: '#f2ede6',
      },
    },
  },
  {
    id: 'pacific',
    label: 'Pacific',
    description: 'Slate & blue',
    swatch: 'linear-gradient(135deg, #e2eaf4 0 49%, #2c5282 51% 100%)',
    defaultSeed: '#2c5282',
    preview: {
      light: {
        canvas: '#f9fafc',
        sidebar: '#f0f3f7',
        paper: '#ffffff',
        navSelected: '#dfe9f5',
        ink: '#141c29',
        muted: '#475366',
        button: '#1a273b',
      },
      dark: {
        canvas: '#10141c',
        sidebar: '#0b0e14',
        paper: '#161c26',
        navSelected: '#1c293d',
        ink: '#eef2f7',
        muted: '#9ba9bc',
        button: '#eef2f7',
      },
    },
  },
  {
    id: 'dusk',
    label: 'Dusk',
    description: 'Deep purple',
    swatch: 'linear-gradient(135deg, #eae5f2 0 49%, #594a78 51% 100%)',
    defaultSeed: '#594a78',
    preview: {
      light: {
        canvas: '#faf9fc',
        sidebar: '#f2f0f5',
        paper: '#ffffff',
        navSelected: '#e9e3f2',
        ink: '#1e1a26',
        muted: '#4f485c',
        button: '#251f30',
      },
      dark: {
        canvas: '#121017',
        sidebar: '#0c0b10',
        paper: '#191620',
        navSelected: '#262034',
        ink: '#f2eff7',
        muted: '#a59db5',
        button: '#f2eff7',
      },
    },
  },
]

export const MANAGED_THEME_TOKEN_KEYS = [
  'vela-white',
  'vela-paper',
  'vela-sidebar',
  'vela-sidebar-edge',
  'vela-sidebar-shadow',
  'vela-glass-edge',
  'vela-sidebar-hover',
  'vela-sidebar-selected',
  'vela-on-nav-selected-hint',
  'vela-tree-guide',
  'vela-fill-quiet',
  'vela-group-bg',
  'vela-hairline',
  'vela-surface-subtle',
  'vela-surface-active',
  'vela-paper-edge',
  'vela-rule-soft',
  'vela-rule-list',
  'vela-progress-track',
  'vela-line',
  'vela-border-strong',
  'vela-subtle',
  'vela-menu-hover',
  'vela-bubble',
  'vela-diff-remove',
  'vela-mint',
  'vela-on-mint',
  'vela-selected',
  'vela-on-selected',
  'vela-bullet-mint',
  'vela-muted',
  'vela-teal',
  'vela-ink',
  'vela-evergreen',
  'vela-inverse',
  'vela-inverse-raised',
  'vela-on-inverse',
  'vela-terminal-border',
  'vela-terminal-tool',
  'vela-button',
  'vela-on-button',
  'vela-button-hover',
  'vela-button-active',
  'vela-button-hint',
  'vela-focus-ring',
  'vela-switch-track',
  'vela-popover-bg',
  'vela-popover-shadow',
  'vela-paper-shadow',
  'vela-dialog-shadow',
  'vela-tab-shadow',
  'vela-nav-selected',
  'vela-on-nav-selected',
  'vela-nav-selected-edge',
  'vela-thinking-start',
  'vela-thinking-end',
  'vela-code-bg',
  'vela-code-head',
  'vela-syn-kw',
  'vela-syn-fn',
  'vela-syn-str',
  'vela-syn-num',
  'vela-syn-type',
  'vela-syn-cm',
  'vela-syn-op',
] as const

type ManagedThemeTokenKey = (typeof MANAGED_THEME_TOKEN_KEYS)[number]
export type ThemeTokenMap = Readonly<Record<ManagedThemeTokenKey, string>>
