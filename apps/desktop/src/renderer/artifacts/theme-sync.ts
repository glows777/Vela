/**
 * Live Paper & Ink theme observer for inline Mermaid diagrams and sandboxed
 * `vela-artifact://` preview frames. Reads resolved `--vela-*` CSS variables
 * straight from `document.documentElement` so light/dark/preset switches sync immediately.
 */

import { useEffect, useState } from 'react'

export type VelaThemeSnapshot = {
  appearance: 'light' | 'dark'
  signature: string
  tokens: Record<string, string>
}

const SYNCED_VELA_TOKENS = [
  '--vela-white',
  '--vela-paper',
  '--vela-sidebar',
  '--vela-surface-subtle',
  '--vela-surface-active',
  '--vela-fill-quiet',
  '--vela-hairline',
  '--vela-line',
  '--vela-paper-edge',
  '--vela-border-strong',
  '--vela-ink',
  '--vela-muted',
  '--vela-subtle',
  '--vela-teal',
  '--vela-selected',
  '--vela-on-selected',
  '--vela-nav-selected',
  '--vela-on-nav-selected',
  '--vela-mint',
  '--vela-live-dot',
  '--vela-live-soft',
  '--vela-done',
  '--vela-accent',
  '--vela-accent-ink',
  '--vela-accent-soft',
  '--vela-note-paper',
  '--vela-note-ink',
  '--vela-code-bg',
  '--vela-code-head',
  '--vela-family-sans',
  '--vela-family-mono',
] as const

const LIGHT_DEFAULTS: Readonly<Record<string, string>> = {
  '--vela-white': '#fafbfa',
  '--vela-paper': '#ffffff',
  '--vela-sidebar': '#f1f4f2',
  '--vela-surface-subtle': '#f1f4f2',
  '--vela-surface-active': '#e3ebe6',
  '--vela-fill-quiet': 'rgba(18, 47, 48, 0.05)',
  '--vela-hairline': 'rgba(18, 47, 48, 0.12)',
  '--vela-line': 'rgba(18, 47, 48, 0.12)',
  '--vela-paper-edge': 'rgba(18, 47, 48, 0.14)',
  '--vela-border-strong': '#94a8a4',
  '--vela-ink': '#122f30',
  '--vela-muted': '#4e6260',
  '--vela-subtle': '#5d716e',
  '--vela-teal': '#2b6369',
  '--vela-selected': '#d6efe0',
  '--vela-on-selected': '#0f3331',
  '--vela-nav-selected': '#d6efe0',
  '--vela-on-nav-selected': '#0f3331',
  '--vela-mint': '#b8e8c8',
  '--vela-live-dot': '#1f7a53',
  '--vela-live-soft': 'rgba(31, 122, 83, 0.14)',
  '--vela-done': '#1f7a53',
  '--vela-accent': '#e05a3e',
  '--vela-accent-ink': '#b93f25',
  '--vela-accent-soft': 'rgba(224, 90, 62, 0.10)',
  '--vela-note-paper': '#fffbea',
  '--vela-note-ink': '#173c36',
  '--vela-code-bg': '#f4f6f5',
  '--vela-code-head': '#ecf0ed',
  '--vela-family-sans': 'Geist, -apple-system, BlinkMacSystemFont, sans-serif',
  '--vela-family-mono': '"Geist Mono", ui-monospace, monospace',
}

const DARK_DEFAULTS: Readonly<Record<string, string>> = {
  '--vela-white': '#101716',
  '--vela-paper': '#16201e',
  '--vela-sidebar': '#0b1110',
  '--vela-surface-subtle': '#131c1a',
  '--vela-surface-active': '#21302d',
  '--vela-fill-quiet': 'rgba(230, 242, 236, 0.065)',
  '--vela-hairline': 'rgba(230, 242, 236, 0.12)',
  '--vela-line': 'rgba(230, 242, 236, 0.12)',
  '--vela-paper-edge': 'rgba(230, 242, 236, 0.14)',
  '--vela-border-strong': '#475e59',
  '--vela-ink': '#f2f1eb',
  '--vela-muted': '#9eb0aa',
  '--vela-subtle': '#798c86',
  '--vela-teal': '#8fd0ca',
  '--vela-selected': '#1c312b',
  '--vela-on-selected': '#d7f6e2',
  '--vela-nav-selected': '#1c312b',
  '--vela-on-nav-selected': '#d7f6e2',
  '--vela-mint': '#7fdca4',
  '--vela-live-dot': '#7fdca4',
  '--vela-live-soft': 'rgba(127, 220, 164, 0.14)',
  '--vela-done': '#7fdca4',
  '--vela-accent': '#f47c5b',
  '--vela-accent-ink': '#f47c5b',
  '--vela-accent-soft': 'rgba(244, 124, 91, 0.14)',
  '--vela-note-paper': '#ebe2c6',
  '--vela-note-ink': '#173c36',
  '--vela-code-bg': '#0c1312',
  '--vela-code-head': '#131d1b',
  '--vela-family-sans': 'Geist, -apple-system, BlinkMacSystemFont, sans-serif',
  '--vela-family-mono': '"Geist Mono", ui-monospace, monospace',
}

function detectAppearance(): 'light' | 'dark' {
  if (typeof document !== 'undefined') {
    const explicit = document.documentElement.dataset.theme
    if (explicit === 'dark') return 'dark'
    if (explicit === 'light' || explicit === 'high-contrast') return 'light'
  }
  if (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches
  ) {
    return 'dark'
  }
  return 'light'
}

/** Reads the current resolved appearance and `--vela-*` CSS token values from the DOM. */
export function readVelaThemeSnapshot(
  forcedAppearance?: 'light' | 'dark',
): VelaThemeSnapshot {
  const appearance = forcedAppearance ?? detectAppearance()
  const defaults = appearance === 'dark' ? DARK_DEFAULTS : LIGHT_DEFAULTS
  const tokens: Record<string, string> = {}

  if (
    typeof document !== 'undefined' &&
    typeof getComputedStyle === 'function' &&
    !forcedAppearance
  ) {
    const computed = getComputedStyle(document.documentElement)
    for (const key of SYNCED_VELA_TOKENS) {
      const value = computed.getPropertyValue(key).trim()
      tokens[key] = value || defaults[key] || ''
    }
  } else {
    for (const key of SYNCED_VELA_TOKENS) {
      tokens[key] = defaults[key] || ''
    }
  }

  const signature = [
    appearance,
    tokens['--vela-paper'],
    tokens['--vela-ink'],
    tokens['--vela-teal'],
    tokens['--vela-selected'],
    tokens['--vela-border-strong'],
  ].join('|')

  return { appearance, signature, tokens }
}

/** Subscribes to live Light/Dark/Preset theme mutations on `document.documentElement`. */
export function useLiveVelaThemeSnapshot(): VelaThemeSnapshot {
  const [snapshot, setSnapshot] = useState<VelaThemeSnapshot>(() =>
    readVelaThemeSnapshot(),
  )

  useEffect(() => {
    if (typeof document === 'undefined') return
    const sync = () => {
      const next = readVelaThemeSnapshot()
      setSnapshot((prev) => (prev.signature === next.signature ? prev : next))
    }
    sync()

    const observer = new MutationObserver(sync)
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-theme-preset', 'style'],
    })

    const mql =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: dark)')
        : null
    mql?.addEventListener?.('change', sync)

    return () => {
      observer.disconnect()
      mql?.removeEventListener?.('change', sync)
    }
  }, [])

  return snapshot
}

/** Translates a live Vela theme snapshot into Paper & Ink `mermaid@13` `themeVariables`. */
export function buildMermaidThemeVariables(
  snapshot: VelaThemeSnapshot,
): Record<string, string | boolean> {
  const t = snapshot.tokens
  const isDark = snapshot.appearance === 'dark'
  const paper = t['--vela-paper'] || (isDark ? '#16201e' : '#ffffff')
  const subtle = t['--vela-surface-subtle'] || (isDark ? '#131c1a' : '#f1f4f2')
  const white = t['--vela-white'] || (isDark ? '#101716' : '#fafbfa')
  const ink = t['--vela-ink'] || (isDark ? '#f2f1eb' : '#122f30')
  const muted = t['--vela-muted'] || (isDark ? '#9eb0aa' : '#4e6260')
  const teal = t['--vela-teal'] || (isDark ? '#8fd0ca' : '#2b6369')
  const border = t['--vela-border-strong'] || (isDark ? '#475e59' : '#94a8a4')
  const selected = t['--vela-selected'] || (isDark ? '#1c312b' : '#d6efe0')
  const onSelected = t['--vela-on-selected'] || (isDark ? '#d7f6e2' : '#0f3331')
  const notePaper = t['--vela-note-paper'] || (isDark ? '#ebe2c6' : '#fffbea')
  const noteInk = t['--vela-note-ink'] || '#173c36'
  const fontFamily =
    t['--vela-family-sans'] ||
    'Geist, -apple-system, BlinkMacSystemFont, sans-serif'

  return {
    darkMode: isDark,
    background: paper,
    mainBkg: subtle,
    primaryColor: selected,
    primaryTextColor: onSelected,
    primaryBorderColor: teal,
    secondaryColor: subtle,
    secondaryTextColor: ink,
    secondaryBorderColor: border,
    tertiaryColor: white,
    tertiaryTextColor: ink,
    tertiaryBorderColor: border,
    nodeBorder: border,
    nodeTextColor: ink,
    clusterBkg: white,
    clusterBorder: border,
    lineColor: muted,
    arrowheadColor: muted,
    textColor: ink,
    edgeLabelBackground: paper,
    actorBkg: subtle,
    actorBorder: border,
    actorTextColor: ink,
    actorLineColor: border,
    signalColor: muted,
    signalTextColor: ink,
    labelBoxBkgColor: paper,
    labelBoxBorderColor: border,
    labelTextColor: ink,
    loopTextColor: muted,
    noteBkgColor: notePaper,
    noteTextColor: noteInk,
    noteBorderColor: border,
    fontFamily,
    fontSize: '13px',
  }
}
