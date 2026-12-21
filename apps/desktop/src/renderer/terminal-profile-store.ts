/**
 * Lightweight renderer-side cache and formatting helpers for `TerminalProfileSnapshot`.
 * Shared by Settings, Project cards/settings, and Herdr folder actions so every surface
 * displays the same detected terminal name without redundant IPC round-trips.
 */

import { useCallback, useEffect, useState } from 'react'
import type {
  InheritedTerminalProfile,
  TerminalAppearanceMode,
  TerminalAppId,
  TerminalOptionAsMeta,
  TerminalProfileSnapshot,
} from '../shared/bridge.ts'
import { errorMessage } from './errors.ts'
import { getTerminalProfile } from './owner-api.ts'
import { vela } from './vela.ts'

type Listener = (snapshot: TerminalProfileSnapshot | null) => void

let cachedSnapshot: TerminalProfileSnapshot | null = null
let inflight: Promise<TerminalProfileSnapshot | null> | null = null
const listeners = new Set<Listener>()

function notify(next: TerminalProfileSnapshot | null) {
  cachedSnapshot = next
  for (const listener of listeners) listener(next)
}

function canFetchTerminalProfile(): boolean {
  return typeof vela?.getTerminalProfile === 'function'
}

/** Refreshes the cached `TerminalProfileSnapshot` from main (deduping concurrent calls). */
function refreshTerminalProfile(): Promise<TerminalProfileSnapshot | null> {
  if (!canFetchTerminalProfile()) return Promise.resolve(cachedSnapshot)
  if (!inflight) {
    inflight = getTerminalProfile()
      .then((next) => {
        notify(next)
        return next
      })
      .finally(() => {
        inflight = null
      })
  }
  return inflight
}

/** Returns cached snapshot immediately if available, otherwise fetches once cleanly. */
export async function ensureTerminalProfile(): Promise<TerminalProfileSnapshot | null> {
  if (cachedSnapshot) return cachedSnapshot
  try {
    return await refreshTerminalProfile()
  } catch {
    return cachedSnapshot
  }
}

/** Subscribes to the host terminal profile and re-fetches whenever relevant preferences change. */
export function useTerminalProfile(
  defaultTerminal?: TerminalAppId,
  terminalAppearance?: TerminalAppearanceMode,
): {
  snapshot: TerminalProfileSnapshot | null
  loading: boolean
  error: string
  refresh: () => Promise<void>
} {
  const [snapshot, setSnapshot] = useState<TerminalProfileSnapshot | null>(
    () => cachedSnapshot,
  )
  const [loading, setLoading] = useState(
    () => cachedSnapshot === null && canFetchTerminalProfile(),
  )
  const [error, setError] = useState('')

  useEffect(() => {
    const onUpdate: Listener = (next) => setSnapshot(next)
    listeners.add(onUpdate)
    return () => {
      listeners.delete(onUpdate)
    }
  }, [])

  const runFetch = useCallback(async () => {
    if (!canFetchTerminalProfile()) {
      setLoading(false)
      return
    }
    setLoading(true)
    setError('')
    try {
      const next = await refreshTerminalProfile()
      setSnapshot(next)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    const needsSync =
      cachedSnapshot === null ||
      (defaultTerminal !== undefined &&
        cachedSnapshot.configuredApp !== defaultTerminal) ||
      (terminalAppearance !== undefined &&
        cachedSnapshot.appearanceMode !== terminalAppearance)
    if (!needsSync) {
      setSnapshot(cachedSnapshot)
      setLoading(false)
      return
    }
    void runFetch()
  }, [defaultTerminal, terminalAppearance, runFetch])

  return { snapshot, loading, error, refresh: runFetch }
}

/** Display name for external open actions (e.g. `Kaku`, `Ghostty`, fallback `Terminal`). */
export function resolveExternalTerminalName(
  snapshot: TerminalProfileSnapshot | null | undefined,
): string {
  return snapshot?.resolvedApp.name || 'Terminal'
}

function formatOptionAsMetaLabel(
  optionAsMeta: TerminalOptionAsMeta | undefined,
): string | undefined {
  switch (optionAsMeta) {
    case 'left':
      return 'Left ⌥ Meta'
    case 'right':
      return 'Right ⌥ Meta'
    case 'both':
      return 'Both ⌥ Meta'
    case 'none':
      return 'Standard ⌥'
    default:
      return undefined
  }
}

function formatPaletteSummary(
  profile: InheritedTerminalProfile,
): string | undefined {
  if (profile.colorSchemeName) return profile.colorSchemeName
  if (profile.lightPalette && profile.darkPalette) return 'Light / Dark palette'
  const palette = profile.darkPalette ?? profile.lightPalette ?? profile.palette
  if (palette?.background && palette?.foreground) {
    return `${palette.background} / ${palette.foreground}`
  }
  return undefined
}

/** Compact mono summary shown in `Settings -> General -> Terminal`. */
export function formatTerminalProfileSummary(
  snapshot: TerminalProfileSnapshot,
  appearanceMode: TerminalAppearanceMode,
): string {
  if (appearanceMode === 'vela') {
    return 'Using Vela theme palette and typography.'
  }
  const profile = snapshot.profile
  if (!profile) {
    return `No readable config for ${snapshot.resolvedApp.name} — using Vela defaults.`
  }
  const parts: string[] = []
  const primaryFont = profile.fontFamilies[0]
  if (primaryFont) {
    const sizePart =
      profile.fontSize !== undefined ? ` ${profile.fontSize}px` : ''
    const nerdPart =
      profile.nerdFontFamily &&
      !primaryFont.toLowerCase().includes('nerd') &&
      !primaryFont.toLowerCase().includes('nf')
        ? ` + ${profile.nerdFontFamily}`
        : ''
    parts.push(`${primaryFont}${sizePart}${nerdPart}`)
  } else if (profile.nerdFontFamily) {
    parts.push(profile.nerdFontFamily)
  }

  const palettePart = formatPaletteSummary(profile)
  if (palettePart) parts.push(palettePart)

  const optionPart = formatOptionAsMetaLabel(profile.optionAsMeta)
  if (optionPart) parts.push(optionPart)

  if (parts.length === 0) {
    return `Using ${snapshot.resolvedApp.name} defaults.`
  }
  return parts.join(' · ')
}
