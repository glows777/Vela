import { useEffect, useState } from 'react'
import {
  type ChatTextSize,
  type Event,
  isChatTextSize,
  type ThemeAppearance,
  type ThemePreference,
} from '../shared/bridge.ts'
import {
  isThemePreference,
  isThemePreset,
  normalizeThemeAccent,
  resolveThemeTokenOverrides,
} from '../shared/theme-engine.ts'
import {
  DEFAULT_THEME_PRESET,
  MANAGED_THEME_TOKEN_KEYS,
  type ResolvedThemeMode,
} from '../shared/theme-palettes.ts'

const THEME_STORAGE_KEY = 'vela:theme'
const APPEARANCE_STORAGE_KEY = 'vela:appearance'
const CHAT_SIZE_STORAGE_KEY = 'vela:chatTextSize'

let themeSwitchToken = 0
let activeAppearance: ThemeAppearance = { theme: 'system' }
let lastAppliedKey = ''

/** Resolves `'system'` to the active light, dark, or high-contrast mode via media queries. */
export function resolveRenderedThemeMode(
  theme: ThemePreference,
): ResolvedThemeMode {
  if (theme !== 'system') return theme
  if (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function'
  ) {
    if (
      window.matchMedia('(prefers-contrast: more)').matches ||
      window.matchMedia('(forced-colors: active)').matches
    ) {
      return 'high-contrast'
    }
    if (window.matchMedia('(prefers-color-scheme: dark)').matches) return 'dark'
  }
  return 'light'
}

/** React hook returning the resolved light/dark/high-contrast mode, updating live on OS changes. */
export function useResolvedThemeMode(
  theme: ThemePreference,
): ResolvedThemeMode {
  const [resolved, setResolved] = useState<ResolvedThemeMode>(() =>
    resolveRenderedThemeMode(theme),
  )

  useEffect(() => {
    setResolved(resolveRenderedThemeMode(theme))
    if (
      theme !== 'system' ||
      typeof window === 'undefined' ||
      typeof window.matchMedia !== 'function'
    ) {
      return
    }
    const update = () => setResolved(resolveRenderedThemeMode('system'))
    const queries = [
      '(prefers-color-scheme: dark)',
      '(prefers-contrast: more)',
      '(forced-colors: active)',
    ].map((query) => {
      const mql = window.matchMedia(query)
      mql.addEventListener?.('change', update)
      return mql
    })
    return () => {
      for (const mql of queries) {
        mql.removeEventListener?.('change', update)
      }
    }
  }, [theme])

  return theme === 'system' ? resolved : theme
}

/**
 * Suppresses CSS transitions across two animation frames so theme color switches
 * paint atomically without lagging chrome or inputs.
 */
function suppressThemeTransitionsOnce(
  root: HTMLElement | undefined = typeof document !== 'undefined'
    ? document.documentElement
    : undefined,
): void {
  if (!root) return
  themeSwitchToken += 1
  const token = themeSwitchToken
  root.classList.add('theme-switching')
  const finish = () => {
    if (token === themeSwitchToken) root.classList.remove('theme-switching')
  }
  if (typeof requestAnimationFrame !== 'function') {
    finish()
    return
  }
  requestAnimationFrame(() => {
    if (token !== themeSwitchToken) return
    requestAnimationFrame(finish)
  })
}

/** Wraps a synchronous theme DOM update inside a two-frame atomic transition freeze. */
export function withAtomicThemeSwitch(
  apply: () => void,
  root: HTMLElement | undefined = typeof document !== 'undefined'
    ? document.documentElement
    : undefined,
): void {
  if (!root) {
    apply()
    return
  }
  themeSwitchToken += 1
  const token = themeSwitchToken
  root.classList.add('theme-switching')
  try {
    apply()
  } finally {
    const finish = () => {
      if (token === themeSwitchToken) root.classList.remove('theme-switching')
    }
    if (typeof requestAnimationFrame !== 'function') {
      finish()
    } else {
      requestAnimationFrame(() => {
        if (token !== themeSwitchToken) return
        requestAnimationFrame(finish)
      })
    }
  }
}

function writeAppearanceDom(
  root: HTMLElement,
  appearance: ThemeAppearance,
  resolvedMode: ResolvedThemeMode,
): void {
  if (appearance.theme === 'system') delete root.dataset.theme
  else root.dataset.theme = appearance.theme

  const overrides = resolveThemeTokenOverrides(resolvedMode, appearance)
  if (!overrides) {
    delete root.dataset.themePreset
    for (const key of MANAGED_THEME_TOKEN_KEYS) {
      root.style.removeProperty(`--${key}`)
    }
    return
  }
  root.dataset.themePreset = appearance.themeAccent
    ? 'custom'
    : (appearance.themePreset ?? DEFAULT_THEME_PRESET)
  for (const key of MANAGED_THEME_TOKEN_KEYS) {
    root.style.setProperty(`--${key}`, overrides[key])
  }
}

function appearanceSignature(
  appearance: ThemeAppearance,
  resolvedMode: ResolvedThemeMode,
): string {
  const preset = isThemePreset(appearance.themePreset)
    ? appearance.themePreset
    : DEFAULT_THEME_PRESET
  const accent = normalizeThemeAccent(appearance.themeAccent) ?? ''
  const tint = appearance.themeSurfaceTint === false ? '0' : '1'
  return `${appearance.theme}|${resolvedMode}|${preset}|${accent}|${tint}`
}

function persistAppearance(appearance: ThemeAppearance): void {
  if (typeof localStorage === 'undefined') return
  try {
    if (appearance.theme === 'system')
      localStorage.removeItem(THEME_STORAGE_KEY)
    else localStorage.setItem(THEME_STORAGE_KEY, appearance.theme)

    const preset =
      isThemePreset(appearance.themePreset) &&
      appearance.themePreset !== DEFAULT_THEME_PRESET
        ? appearance.themePreset
        : undefined
    const accent = normalizeThemeAccent(appearance.themeAccent)
    const surfaceTint =
      appearance.themeSurfaceTint === false ? false : undefined
    if (!preset && !accent && surfaceTint === undefined) {
      localStorage.removeItem(APPEARANCE_STORAGE_KEY)
    } else {
      localStorage.setItem(
        APPEARANCE_STORAGE_KEY,
        JSON.stringify({
          ...(preset ? { preset } : {}),
          ...(accent ? { accent } : {}),
          ...(surfaceTint === false ? { surfaceTint: false } : {}),
        }),
      )
    }
  } catch {
    // Storage may be unavailable under restricted contexts; ignore safely.
  }
}

/** Applies full theme mode, preset palette, and custom accent seed, mirroring to localStorage. */
export function applyAppearance(
  appearance: ThemeAppearance,
  persist = true,
  animateAtomically = persist,
): void {
  activeAppearance = {
    theme: appearance.theme,
    ...(isThemePreset(appearance.themePreset) &&
    appearance.themePreset !== DEFAULT_THEME_PRESET
      ? { themePreset: appearance.themePreset }
      : {}),
    ...(normalizeThemeAccent(appearance.themeAccent)
      ? { themeAccent: normalizeThemeAccent(appearance.themeAccent) }
      : {}),
    ...(appearance.themeSurfaceTint === false
      ? { themeSurfaceTint: false }
      : {}),
  }
  if (typeof document === 'undefined') return
  const root = document.documentElement
  const resolvedMode = resolveRenderedThemeMode(activeAppearance.theme)
  const nextSig = appearanceSignature(activeAppearance, resolvedMode)
  if (nextSig !== lastAppliedKey) {
    const write = () => writeAppearanceDom(root, activeAppearance, resolvedMode)
    if (animateAtomically) withAtomicThemeSwitch(write, root)
    else write()
    lastAppliedKey = nextSig
  }
  if (persist) persistAppearance(activeAppearance)
}

/** Applies the chosen theme mode (`system` removes `data-theme`) while preserving active palette/accent. */
export function applyTheme(
  theme: ThemePreference,
  persist = true,
  animateAtomically = persist,
): void {
  applyAppearance({ ...activeAppearance, theme }, persist, animateAtomically)
}

/** Live 60fps preview during color-picker / hue-slider drags without writing disk or localStorage. */
export function previewThemeAppearance(patch: Partial<ThemeAppearance>): void {
  const next: ThemeAppearance = {
    theme: patch.theme ?? activeAppearance.theme,
    themePreset:
      patch.themePreset !== undefined
        ? patch.themePreset
        : activeAppearance.themePreset,
    themeAccent:
      patch.themeAccent !== undefined
        ? patch.themeAccent
        : activeAppearance.themeAccent,
    themeSurfaceTint:
      patch.themeSurfaceTint !== undefined
        ? patch.themeSurfaceTint
        : activeAppearance.themeSurfaceTint,
  }
  applyAppearance(next, false, false)
}

export function applyChatTextSize(size: ChatTextSize): void {
  if (typeof document === 'undefined') return
  const { dataset } = document.documentElement
  if (dataset.chatSize === size) return
  dataset.chatSize = size
  try {
    localStorage.setItem(CHAT_SIZE_STORAGE_KEY, size)
  } catch {
    // The host still supplies saved preferences before the conversation mounts.
  }
}

/** Restore cached appearance before first paint without an inline script. */
export function applyStoredAppearance(): void {
  let theme: ThemePreference = 'system'
  let themePreset: ThemeAppearance['themePreset']
  let themeAccent: string | undefined
  let themeSurfaceTint: boolean | undefined
  let size: string | null = null

  if (typeof localStorage !== 'undefined') {
    try {
      const storedTheme = localStorage.getItem(THEME_STORAGE_KEY)
      if (isThemePreference(storedTheme)) theme = storedTheme
      const rawAppearance = localStorage.getItem(APPEARANCE_STORAGE_KEY)
      if (rawAppearance) {
        const parsed = JSON.parse(rawAppearance) as {
          preset?: unknown
          accent?: unknown
          surfaceTint?: unknown
        }
        if (
          isThemePreset(parsed?.preset) &&
          parsed.preset !== DEFAULT_THEME_PRESET
        ) {
          themePreset = parsed.preset
        }
        themeAccent = normalizeThemeAccent(parsed?.accent)
        if (parsed?.surfaceTint === false) themeSurfaceTint = false
      }
      size = localStorage.getItem(CHAT_SIZE_STORAGE_KEY)
    } catch {
      // Ignore storage read errors before boot and still apply the default preset.
    }
  }

  lastAppliedKey = ''
  applyAppearance(
    {
      theme,
      ...(themePreset ? { themePreset } : {}),
      ...(themeAccent ? { themeAccent } : {}),
      ...(themeSurfaceTint === false ? { themeSurfaceTint: false } : {}),
    },
    false,
    false,
  )
  if (typeof document !== 'undefined' && isChatTextSize(size)) {
    document.documentElement.dataset.chatSize = size
  }
}

/** Keeps OS theme & contrast changes atomic when running in `system` mode. */
export function installSystemThemeSync(
  subscribe?: (listener: (event: Event) => void) => () => void,
): () => void {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return () => {}
  }
  const onSystemUpdate = () => {
    if (!document.documentElement.dataset.theme) {
      if (
        (activeAppearance.themePreset ?? DEFAULT_THEME_PRESET) !== 'vela' ||
        activeAppearance.themeAccent
      ) {
        applyAppearance(activeAppearance, false, true)
      } else {
        suppressThemeTransitionsOnce()
      }
    }
  }
  const queries: MediaQueryList[] = []
  if (typeof window.matchMedia === 'function') {
    for (const query of [
      '(prefers-color-scheme: dark)',
      '(prefers-contrast: more)',
      '(forced-colors: active)',
    ]) {
      const mql = window.matchMedia(query)
      mql.addEventListener?.('change', onSystemUpdate)
      queries.push(mql)
    }
  }
  const unsubscribeBridge = subscribe
    ? subscribe((event) => {
        if (event.type === 'system_theme_changed') onSystemUpdate()
      })
    : () => {}
  return () => {
    for (const mql of queries) {
      mql.removeEventListener?.('change', onSystemUpdate)
    }
    unsubscribeBridge()
  }
}
