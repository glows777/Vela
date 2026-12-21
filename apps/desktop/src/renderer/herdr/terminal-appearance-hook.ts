/**
 * Live terminal appearance, inherited profile subscription (`useTerminalProfile`),
 * and DOM theme/media observer hook for `TerminalPane`. Kept strictly decoupled
 * from `terminal.attach` so switching `defaultTerminal`, `terminalAppearance`,
 * or Light/Dark mode updates xterm options and surface chrome in-place without
 * dropping the active PTY stream.
 */

import type { Terminal } from '@xterm/xterm'
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import type {
  KnownTerminalAppId,
  TerminalAppearanceMode,
  TerminalAppId,
  TerminalOptionAsMeta,
  TerminalProfileSnapshot,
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
    a.borderColor === b.borderColor &&
    a.mutedForeground === b.mutedForeground &&
    a.isLight === b.isLight
  )
}

function readCurrentTerminalAppearance(
  snapshot: TerminalProfileSnapshot | null,
  appearanceMode: TerminalAppearanceMode | undefined,
  compact: boolean,
): ResolvedTerminalAppearance {
  const themeMode = readDocumentThemeMode()
  return resolveTerminalAppearance({
    snapshot,
    appearanceMode,
    themeMode,
    prefersDark: readSystemPrefersDark(),
    compact,
    tokens: readVelaTerminalTokens(themeMode),
  })
}

export function useTerminalAppearance({
  compact,
  termRef,
  engagedRef,
  visibleRef,
  fitInteractive,
  scheduleMeasureOverflow,
  refreshDecorations,
}: {
  compact: boolean
  termRef: RefObject<Terminal | null>
  engagedRef: RefObject<boolean>
  visibleRef: RefObject<boolean>
  fitInteractive: () => void
  scheduleMeasureOverflow: () => void
  refreshDecorations: (decorations: TerminalSearchDecorations) => void
}) {
  const configuredTerminalApp = useStoreSelector(
    (s) => s.settings?.defaultTerminal,
  )
  const configuredAppearanceMode = useStoreSelector(
    (s) => s.settings?.terminalAppearance,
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
  const optionAsMetaRef = useRef<TerminalOptionAsMeta>(
    profileSnapshot?.profile?.optionAsMeta ?? 'none',
  )
  profileSnapshotRef.current = profileSnapshot
  configuredTerminalAppRef.current = configuredTerminalApp
  appearanceModeRef.current = configuredAppearanceMode

  const initialAppearanceRef = useRef<ResolvedTerminalAppearance | null>(null)
  if (initialAppearanceRef.current === null) {
    initialAppearanceRef.current = readCurrentTerminalAppearance(
      profileSnapshot,
      configuredAppearanceMode,
      compact,
    )
  }

  const [surface, setSurface] = useState<ResolvedTerminalSurface>(
    () => initialAppearanceRef.current!.surface,
  )
  const [fontLigatures, setFontLigatures] = useState<boolean>(
    () => initialAppearanceRef.current!.fontLigatures,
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

      const fontFamilyChanged = term.options.fontFamily !== next.fontFamily
      const metricsChanged =
        fontFamilyChanged ||
        term.options.fontSize !== next.fontSize ||
        term.options.lineHeight !== next.lineHeight ||
        Boolean(options?.forceFontRemeasure)
      const weightsChanged =
        term.options.fontWeight !== next.fontWeight ||
        term.options.fontWeightBold !== next.fontWeightBold

      term.options.theme = next.theme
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
        term.options.fontSize = next.fontSize
        term.options.lineHeight = next.lineHeight
        if (!options?.skipLayout && visibleRef.current) {
          if (engagedRef.current) {
            fitInteractive()
          } else {
            term.refresh(0, Math.max(0, term.rows - 1))
            scheduleMeasureOverflow()
          }
        }
      } else if (weightsChanged && !options?.skipLayout && visibleRef.current) {
        term.refresh(0, Math.max(0, term.rows - 1))
      }

      if (prevIsLight !== next.surface.isLight) {
        refreshDecorations(next.surface.searchDecorations)
      }
    },
    [
      engagedRef,
      fitInteractive,
      refreshDecorations,
      scheduleMeasureOverflow,
      termRef,
      visibleRef,
    ],
  )

  // Apply updated profile snapshots and Settings preference toggles live without re-attaching PTY.
  useEffect(() => {
    void profileSnapshot
    void configuredAppearanceMode
    void compact
    applyAppearance()
  }, [profileSnapshot, configuredAppearanceMode, compact, applyAppearance])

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
    optionAsMetaRef,
    readAppearance,
    getProfileSnapshot,
    getEffectiveAppearanceMode,
    loadProfile,
    applyAppearance,
  }
}
