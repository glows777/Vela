/**
 * Lightweight renderer-side cache and formatting helpers for `TerminalProfileSnapshot`.
 * Shared by Settings, Project cards/settings, and Herdr folder actions so every surface
 * displays the same detected terminal name without redundant IPC round-trips, while
 * guaranteeing fresh post-save reloads after `store.savePreferences` commits to disk.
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
import { ensureTerminalBundledFonts } from './herdr/terminal-fonts.ts'
import { getTerminalProfile } from './owner-api.ts'
import {
  getTerminalPrefSaveState,
  onTerminalPrefCommitted,
  waitForTerminalPrefSave,
} from './store-snapshot.ts'
import { vela } from './vela.ts'

type Listener = (snapshot: TerminalProfileSnapshot | null) => void

let cachedSnapshot: TerminalProfileSnapshot | null = null
let cachedCommittedSeq = -1
let latestFetchSeq = 0
let inflight: Promise<TerminalProfileSnapshot | null> | null = null
let inflightCommittedSeq = -1
const listeners = new Set<Listener>()

function notify(next: TerminalProfileSnapshot | null) {
  cachedSnapshot = next
  if (next?.appearanceMode === 'system' && next.profile?.sourceAppId) {
    void ensureTerminalBundledFonts(next.profile.sourceAppId).catch(() => {})
  }
  for (const listener of listeners) listener(next)
}

function resolveProfileFetcher():
  | (() => Promise<TerminalProfileSnapshot>)
  | null {
  if (typeof vela?.getTerminalProfile === 'function') {
    return () => getTerminalProfile()
  }
  if (
    typeof window !== 'undefined' &&
    typeof window.vela?.getTerminalProfile === 'function'
  ) {
    return () => window.vela.getTerminalProfile()
  }
  return null
}

function canFetchTerminalProfile(): boolean {
  return resolveProfileFetcher() !== null
}

function isCacheFresh(expected?: {
  defaultTerminal?: TerminalAppId
  terminalAppearance?: TerminalAppearanceMode
}): boolean {
  if (cachedSnapshot === null) return false
  const saveState = getTerminalPrefSaveState()
  if (saveState.inFlight > 0) return false
  if (cachedCommittedSeq !== saveState.committedSeq) return false
  if (
    expected?.defaultTerminal !== undefined &&
    cachedSnapshot.configuredApp !== expected.defaultTerminal
  ) {
    return false
  }
  if (
    expected?.terminalAppearance !== undefined &&
    cachedSnapshot.appearanceMode !== expected.terminalAppearance
  ) {
    return false
  }
  return true
}

/**
 * Refreshes the cached `TerminalProfileSnapshot` from main.
 * Uses a monotonic fetch sequence so stale pre-save responses can never overwrite
 * a newer post-save snapshot, and bypasses coalescing when `force` is true.
 */
function refreshTerminalProfile(options?: {
  force?: boolean
}): Promise<TerminalProfileSnapshot | null> {
  const fetcher = resolveProfileFetcher()
  if (!fetcher) return Promise.resolve(cachedSnapshot)
  const startedCommittedSeq = getTerminalPrefSaveState().committedSeq
  if (
    !options?.force &&
    inflight &&
    inflightCommittedSeq === startedCommittedSeq
  ) {
    return inflight
  }
  const seq = ++latestFetchSeq
  const request = fetcher()
    .then((next) => {
      if (seq === latestFetchSeq) {
        cachedCommittedSeq = Math.max(
          startedCommittedSeq,
          getTerminalPrefSaveState().committedSeq,
        )
        notify(next)
        return next
      }
      return cachedSnapshot
    })
    .finally(() => {
      if (inflight === request) {
        inflight = null
        inflightCommittedSeq = -1
      }
    })
  inflight = request
  inflightCommittedSeq = startedCommittedSeq
  return request
}

// Always force a non-coalesced reload after `store.savePreferences` persists or rolls back
// `defaultTerminal` / `terminalAppearance` on disk.
onTerminalPrefCommitted(() => {
  if (!canFetchTerminalProfile()) return
  if (cachedSnapshot === null && inflight === null && listeners.size === 0) {
    return
  }
  void refreshTerminalProfile({ force: true }).catch(() => {})
})

/**
 * Returns the cached snapshot when it matches the latest committed preferences,
 * waiting for any in-flight preference save and refreshing when stale or absent.
 */
export async function ensureTerminalProfile(expected?: {
  defaultTerminal?: TerminalAppId
  terminalAppearance?: TerminalAppearanceMode
}): Promise<TerminalProfileSnapshot | null> {
  await waitForTerminalPrefSave()
  if (isCacheFresh(expected)) return cachedSnapshot
  try {
    return await refreshTerminalProfile({ force: cachedSnapshot !== null })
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

  const runFetch = useCallback(async (force = true) => {
    if (!canFetchTerminalProfile()) {
      setLoading(false)
      return
    }
    setLoading(true)
    setError('')
    try {
      const next = await refreshTerminalProfile({ force })
      setSnapshot(next)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    // While `store.savePreferences` is writing to disk, wait for `onTerminalPrefCommitted`
    // instead of firing a pre-save `getTerminalProfile()` that would read stale disk state.
    if (getTerminalPrefSaveState().inFlight > 0) return
    if (isCacheFresh({ defaultTerminal, terminalAppearance })) {
      setSnapshot(cachedSnapshot)
      setLoading(false)
      return
    }
    void runFetch(cachedSnapshot !== null)
  }, [defaultTerminal, terminalAppearance, runFetch])

  return {
    snapshot,
    loading,
    error,
    refresh: () => runFetch(true),
  }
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
