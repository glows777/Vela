/**
 * Live terminal appearance, inherited profile subscription (`useTerminalProfile`),
 * and DOM theme/media observer hook for `TerminalPane`. Kept strictly decoupled
 * from `terminal.attach` so switching `defaultTerminal`, `terminalAppearance`,
 * or Light/Dark mode updates xterm options and surface chrome in-place without
 * dropping the active PTY stream.
 */

import type { Terminal } from '@xterm/xterm'
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import {
  DEFAULT_TERMINAL_WIDTH_MODE,
  type KnownTerminalAppId,
  type TerminalAppearanceMode,
  type TerminalAppId,
  type TerminalOptionAsMeta,
  type TerminalProfileSnapshot,
  type TerminalWidthMode,
} from '../../shared/terminal-profile.ts'
import { useStoreSelector } from '../store-snapshot.ts'
import {
  ensureTerminalProfile,
  useTerminalProfile,
} from '../terminal-profile-store.ts'
import {
  ensureTerminalBundledFonts,
  refreshTerminalFontMetrics,
} from './terminal-fonts.ts'
import {
  type ResolvedTerminalAppearance,
  type ResolvedTerminalSurface,
  readDocumentThemeMode,
  readSystemPrefersDark,
  readVelaTerminalTokens,
  resolveTerminalAppearance,
  type TerminalSearchDecorations,
} from './terminal-theme.ts'

function surfacesEqual(
  a: ResolvedTerminalSurface,
  b: ResolvedTerminalSurface,
): boolean {
  return (
    a.background === b.background &&
    a.foreground === b.foreground &&
    a.raisedBackground === b.raisedBackground &&
    a.lightPanelBackground === b.lightPanelBackground &&
    a.borderColor === b.borderColor &&
    a.mutedForeground === b.mutedForeground &&
    a.isLight === b.isLight
  )
}

function readCurrentTerminalAppearance(
  snapshot: TerminalProfileSnapshot | null,
  appearanceMode: TerminalAppearanceMode | undefined,
  terminalFontSize: number | undefined,
  compact: boolean,
): ResolvedTerminalAppearance {
  const themeMode = readDocumentThemeMode()
  return resolveTerminalAppearance({
    snapshot,
    appearanceMode,
    terminalFontSize,
    themeMode,
    prefersDark: readSystemPrefersDark(),
    compact,
    tokens: readVelaTerminalTokens(themeMode),
  })
}

export function useTerminalAppearance({
  compact,
  termRef,
  fittedRef,
  visibleRef,
  resolveEffectiveFontSize,
  fitInteractive,
  scheduleSyncLayout,
  refreshDecorations,
}: {
  compact: boolean
  termRef: RefObject<Terminal | null>
  fittedRef: RefObject<boolean>
  visibleRef: RefObject<boolean>
  resolveEffectiveFontSize?: (
    next: ResolvedTerminalAppearance,
    options?: { forceRemeasure?: boolean },
  ) => number
  fitInteractive: () => void
  scheduleSyncLayout: () => void
  refreshDecorations: (decorations: TerminalSearchDecorations) => void
}) {
  const configuredTerminalApp = useStoreSelector(
    (s) => s.settings?.defaultTerminal,
  )
  const configuredAppearanceMode = useStoreSelector(
    (s) => s.settings?.terminalAppearance,
  )
  const configuredFontSize = useStoreSelector(
    (s) => s.settings?.terminalFontSize,
  )
  const configuredWidthMode: TerminalWidthMode = useStoreSelector(
    (s) => s.settings?.terminalWidthMode ?? DEFAULT_TERMINAL_WIDTH_MODE,
  )
  const { snapshot: profileSnapshot } = useTerminalProfile(
    configuredTerminalApp,
    configuredAppearanceMode,
  )

  const compactRef = useRef(compact)
  compactRef.current = compact
  const profileSnapshotRef = useRef<TerminalProfileSnapshot | null>(
    profileSnapshot,
  )
  const configuredTerminalAppRef = useRef<TerminalAppId | undefined>(
    configuredTerminalApp,
  )
  const appearanceModeRef = useRef<TerminalAppearanceMode | undefined>(
    configuredAppearanceMode,
  )
  const configuredFontSizeRef = useRef<number | undefined>(configuredFontSize)
  const resolveEffectiveFontSizeRef = useRef(resolveEffectiveFontSize)
  resolveEffectiveFontSizeRef.current = resolveEffectiveFontSize
  const optionAsMetaRef = useRef<TerminalOptionAsMeta>(
    profileSnapshot?.profile?.optionAsMeta ?? 'none',
  )
  profileSnapshotRef.current = profileSnapshot
  configuredTerminalAppRef.current = configuredTerminalApp
  appearanceModeRef.current = configuredAppearanceMode
  configuredFontSizeRef.current = configuredFontSize

  const initialAppearanceRef = useRef<ResolvedTerminalAppearance | null>(null)
  if (initialAppearanceRef.current === null) {
    initialAppearanceRef.current = readCurrentTerminalAppearance(
      profileSnapshot,
      configuredAppearanceMode,
      configuredFontSize,
      compact,
    )
  }

  const [surface, setSurface] = useState<ResolvedTerminalSurface>(
    () => initialAppearanceRef.current!.surface,
  )
  const [fontLigatures, setFontLigatures] = useState<boolean>(
    () => initialAppearanceRef.current!.fontLigatures,
  )
  const [baseFontSize, setBaseFontSize] = useState<number>(
    () => initialAppearanceRef.current!.fontSize,
  )
  const [autoFontSize, setAutoFontSize] = useState<number>(
    () => initialAppearanceRef.current!.autoFontSize,
  )
  const surfaceRef = useRef(surface)
  surfaceRef.current = surface
  const appliedBundledFontAppRef = useRef<KnownTerminalAppId | null>(null)

  const getProfileSnapshot = useCallback(() => profileSnapshotRef.current, [])

  const getEffectiveAppearanceMode = useCallback(
    (snapshot?: TerminalProfileSnapshot | null): TerminalAppearanceMode =>
      appearanceModeRef.current ??
      snapshot?.appearanceMode ??
      profileSnapshotRef.current?.appearanceMode ??
      'system',
    [],
  )

  const loadProfile = useCallback(
    () =>
      ensureTerminalProfile({
        defaultTerminal: configuredTerminalAppRef.current,
        terminalAppearance: appearanceModeRef.current,
      }),
    [],
  )

  const readAppearance = useCallback(
    () =>
      readCurrentTerminalAppearance(
        profileSnapshotRef.current,
        appearanceModeRef.current,
        configuredFontSizeRef.current,
        compactRef.current,
      ),
    [],
  )

  const applyAppearance = useCallback(
    (
      overrideSnapshot?: TerminalProfileSnapshot | null,
      options?: {
        skipLayout?: boolean
        forceFontRemeasure?: boolean
        bundledFontsApplied?: boolean
      },
    ) => {
      const activeSnapshot =
        overrideSnapshot !== undefined
          ? overrideSnapshot
          : profileSnapshotRef.current
      if (overrideSnapshot !== undefined) {
        profileSnapshotRef.current = overrideSnapshot
      }
      const next = readCurrentTerminalAppearance(
        activeSnapshot,
        appearanceModeRef.current,
        configuredFontSizeRef.current,
        compactRef.current,
      )
      optionAsMetaRef.current = next.optionAsMeta
      const prevIsLight = surfaceRef.current.isLight
      surfaceRef.current = next.surface
      setSurface((prev) =>
        surfacesEqual(prev, next.surface) ? prev : next.surface,
      )
      setFontLigatures((prev) =>
        prev === next.fontLigatures ? prev : next.fontLigatures,
      )
      setBaseFontSize((prev) => (prev === next.fontSize ? prev : next.fontSize))
      setAutoFontSize((prev) =>
        prev === next.autoFontSize ? prev : next.autoFontSize,
      )

      const term = termRef.current
      if (!term) return

      const effectiveMode =
        appearanceModeRef.current ?? activeSnapshot?.appearanceMode ?? 'system'
      if (
        options?.bundledFontsApplied &&
        effectiveMode === 'system' &&
        activeSnapshot?.profile?.sourceAppId
      ) {
        appliedBundledFontAppRef.current = activeSnapshot.profile.sourceAppId
      }

      const targetFontSize = resolveEffectiveFontSizeRef.current
        ? resolveEffectiveFontSizeRef.current(next, {
            forceRemeasure: Boolean(options?.forceFontRemeasure),
          })
        : next.fontSize

      const fontFamilyChanged = term.options.fontFamily !== next.fontFamily
      const metricsChanged =
        fontFamilyChanged ||
        term.options.fontSize !== targetFontSize ||
        term.options.lineHeight !== next.lineHeight ||
        Boolean(options?.forceFontRemeasure)
      const weightsChanged =
        term.options.fontWeight !== next.fontWeight ||
        term.options.fontWeightBold !== next.fontWeightBold

      term.options.theme = next.theme
      if (term.options.minimumContrastRatio !== next.minimumContrastRatio) {
        term.options.minimumContrastRatio = next.minimumContrastRatio
      }
      if (term.options.cursorStyle !== next.cursorStyle) {
        term.options.cursorStyle = next.cursorStyle
      }
      if (term.options.cursorBlink !== next.cursorBlink) {
        term.options.cursorBlink = next.cursorBlink
      }
      if (term.options.scrollback !== next.scrollback) {
        term.options.scrollback = next.scrollback
      }
      if (weightsChanged) {
        term.options.fontWeight = next.fontWeight
        term.options.fontWeightBold = next.fontWeightBold
      }
      if (metricsChanged) {
        if (options?.forceFontRemeasure) {
          refreshTerminalFontMetrics(term, next.fontFamily)
        } else if (fontFamilyChanged) {
          term.options.fontFamily = next.fontFamily
        }
        term.options.fontSize = targetFontSize
        term.options.lineHeight = next.lineHeight
        if (!options?.skipLayout && visibleRef.current) {
          if (fittedRef.current) {
            fitInteractive()
          } else {
            term.refresh(0, Math.max(0, term.rows - 1))
            scheduleSyncLayout()
          }
        }
      } else if (weightsChanged && !options?.skipLayout && visibleRef.current) {
        term.refresh(0, Math.max(0, term.rows - 1))
      }

      if (prevIsLight !== next.surface.isLight) {
        refreshDecorations(next.surface.searchDecorations)
        if (!options?.skipLayout && visibleRef.current) {
          term.refresh(0, Math.max(0, term.rows - 1))
        }
      }
    },
    [
      fittedRef,
      fitInteractive,
      refreshDecorations,
      scheduleSyncLayout,
      termRef,
      visibleRef,
    ],
  )

  // Apply updated profile snapshots and Settings preference toggles live without re-attaching PTY.
  useEffect(() => {
    void profileSnapshot
    void configuredAppearanceMode
    void configuredFontSize
    void compact
    applyAppearance()
  }, [
    profileSnapshot,
    configuredAppearanceMode,
    configuredFontSize,
    compact,
    applyAppearance,
  ])

  // Load app-bundled fonts live when switching into `'system'` appearance or switching default terminal.
  useEffect(() => {
    const effectiveMode =
      configuredAppearanceMode ?? profileSnapshot?.appearanceMode ?? 'system'
    const appId =
      effectiveMode === 'system'
        ? (profileSnapshot?.profile?.sourceAppId ?? null)
        : null
    if (!appId || appliedBundledFontAppRef.current === appId) return

    let cancelled = false
    void ensureTerminalBundledFonts(appId).then((loaded) => {
      if (cancelled || !loaded) return
      if (appliedBundledFontAppRef.current === appId) return
      appliedBundledFontAppRef.current = appId
      applyAppearance(undefined, {
        forceFontRemeasure: true,
        bundledFontsApplied: true,
      })
    })
    return () => {
      cancelled = true
    }
  }, [configuredAppearanceMode, profileSnapshot, applyAppearance])

  // Keep terminal palette and font size synchronized with Vela/OS theme & text-size switches.
  useEffect(() => {
    const sync = () => applyAppearance()
    const observer = new MutationObserver(sync)
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: [
        'data-theme',
        'data-theme-preset',
        'data-chat-size',
        'style',
      ],
    })
    const mediaQueries =
      typeof window.matchMedia === 'function'
        ? [
            window.matchMedia('(prefers-color-scheme: dark)'),
            window.matchMedia('(prefers-contrast: more)'),
            window.matchMedia('(forced-colors: active)'),
          ]
        : []
    for (const mql of mediaQueries) {
      mql.addEventListener('change', sync)
    }
    return () => {
      observer.disconnect()
      for (const mql of mediaQueries) {
        mql.removeEventListener('change', sync)
      }
    }
  }, [applyAppearance])

  return {
    surface,
    surfaceRef,
    fontLigatures,
    baseFontSize,
    autoFontSize,
    hasCustomFontSize: configuredFontSize !== undefined,
    widthMode: configuredWidthMode,
    optionAsMetaRef,
    readAppearance,
    getProfileSnapshot,
    getEffectiveAppearanceMode,
    loadProfile,
    applyAppearance,
  }
}
