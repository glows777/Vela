/**
 * Lightweight shared renderer store for `HerdrSettings` (`window.vela.herdr.getSettings` / `saveSettings`)
 * so `SidebarAgents` and `SettingsHerdr` stay immediately in sync when muting/unmuting or toggling alerts.
 */

import { useEffect, useSyncExternalStore } from 'react'
import {
  DEFAULT_HERDR_SETTINGS,
  type HerdrSettings,
} from '../../shared/herdr.ts'
import { getHerdrBridge } from './herdr-store.ts'

const listeners = new Set<() => void>()
let currentSettings: HerdrSettings = {
  ...DEFAULT_HERDR_SETTINGS,
  mutedTerminals: [],
  mutedSpaces: [],
}
let loaded = false
let inFlightLoad: Promise<HerdrSettings> | null = null

export function normalizeHerdrSettings(
  raw: Partial<HerdrSettings> | null | undefined,
): HerdrSettings {
  return {
    suppressWhenHerdrFrontmost:
      typeof raw?.suppressWhenHerdrFrontmost === 'boolean'
        ? raw.suppressWhenHerdrFrontmost
        : DEFAULT_HERDR_SETTINGS.suppressWhenHerdrFrontmost,
    bypassPermissionsByDefault:
      typeof raw?.bypassPermissionsByDefault === 'boolean'
        ? raw.bypassPermissionsByDefault
        : DEFAULT_HERDR_SETTINGS.bypassPermissionsByDefault,
    notifyOnTurnComplete:
      typeof raw?.notifyOnTurnComplete === 'boolean'
        ? raw.notifyOnTurnComplete
        : DEFAULT_HERDR_SETTINGS.notifyOnTurnComplete,
    mutedTerminals: Array.isArray(raw?.mutedTerminals)
      ? raw.mutedTerminals.filter((x): x is string => typeof x === 'string')
      : [],
    mutedSpaces: Array.isArray(raw?.mutedSpaces)
      ? raw.mutedSpaces.filter((x): x is string => typeof x === 'string')
      : [],
  }
}

function emit(): void {
  for (const listener of listeners) listener()
}

function setSettings(next: HerdrSettings): void {
  currentSettings = next
  emit()
}

export function getHerdrSettingsSnapshot(): HerdrSettings {
  return currentSettings
}

export function refreshHerdrSettings(): Promise<HerdrSettings> {
  const bridge = getHerdrBridge()
  if (!bridge) return Promise.resolve(currentSettings)
  if (inFlightLoad) return inFlightLoad
  inFlightLoad = bridge
    .getSettings()
    .then((raw) => {
      loaded = true
      const normalized = normalizeHerdrSettings(raw)
      setSettings(normalized)
      return normalized
    })
    .catch(() => currentSettings)
    .finally(() => {
      inFlightLoad = null
    })
  return inFlightLoad
}

export async function updateHerdrSettings(
  patch: Partial<HerdrSettings>,
): Promise<HerdrSettings> {
  const bridge = getHerdrBridge()
  if (!bridge) {
    throw new Error('Herdr integration is unavailable.')
  }
  const previous = currentSettings
  const optimistic = normalizeHerdrSettings({ ...previous, ...patch })
  setSettings(optimistic)
  try {
    const saved = normalizeHerdrSettings(await bridge.saveSettings(patch))
    loaded = true
    setSettings(saved)
    return saved
  } catch (error) {
    setSettings(previous)
    throw error
  }
}

export function toggleMutedEntry(
  list: readonly string[],
  entry: string,
): string[] {
  return list.includes(entry)
    ? list.filter((item) => item !== entry)
    : [...list, entry]
}

export function useHerdrSettings(): HerdrSettings {
  const settings = useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    getHerdrSettingsSnapshot,
    getHerdrSettingsSnapshot,
  )

  useEffect(() => {
    if (!loaded) {
      void refreshHerdrSettings()
    }
  }, [])

  return settings
}
