/**
 * Lightweight shared renderer store for `HerdrSettings` (`window.vela.herdr.getSettings` / `saveSettings`)
 * so `SidebarAgents` and `SettingsHerdr` stay immediately in sync when muting/unmuting or toggling alerts.
 * Uses a revision guard against stale `refresh()` responses and a serialized save queue so concurrent
 * or failing mutations never clobber sibling updates.
 */

import { useEffect, useSyncExternalStore } from 'react'
import {
  DEFAULT_HERDR_SETTINGS,
  type HerdrSettings,
} from '../../shared/herdr.ts'
import { getHerdrBridge } from './herdr-store.ts'

type HerdrSettingsApi = {
  getSettings(): Promise<HerdrSettings>
  saveSettings(patch: Partial<HerdrSettings>): Promise<HerdrSettings>
}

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

export function createHerdrSettingsStore(
  getApi: () => HerdrSettingsApi | null,
) {
  const listeners = new Set<() => void>()
  let confirmed: HerdrSettings = normalizeHerdrSettings(undefined)
  let current: HerdrSettings = confirmed
  let loaded = false
  let revision = 0
  let nextPatchId = 1
  const pendingPatches: Array<{ id: number; patch: Partial<HerdrSettings> }> =
    []
  let inFlightLoad: Promise<HerdrSettings> | null = null
  let saveChain: Promise<void> = Promise.resolve()

  const emit = () => {
    for (const listener of listeners) listener()
  }

  const recompute = () => {
    let next = confirmed
    for (const entry of pendingPatches) {
      next = normalizeHerdrSettings({ ...next, ...entry.patch })
    }
    current = next
    emit()
  }

  const removePending = (id: number) => {
    const idx = pendingPatches.findIndex((entry) => entry.id === id)
    if (idx >= 0) pendingPatches.splice(idx, 1)
  }

  const getSnapshot = () => current

  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  const refresh = (): Promise<HerdrSettings> => {
    const api = getApi()
    if (!api) return Promise.resolve(current)
    if (inFlightLoad) return inFlightLoad
    const startRev = revision
    const load = api
      .getSettings()
      .then((raw) => {
        loaded = true
        // Ignore stale refresh if a mutation started or committed while loading.
        if (revision === startRev && pendingPatches.length === 0) {
          confirmed = normalizeHerdrSettings(raw)
          recompute()
        }
        return current
      })
      .catch(() => current)
      .finally(() => {
        if (inFlightLoad === load) inFlightLoad = null
      })
    inFlightLoad = load
    return load
  }

  const update = (patch: Partial<HerdrSettings>): Promise<HerdrSettings> => {
    const api = getApi()
    if (!api) {
      return Promise.reject(new Error('Herdr integration is unavailable.'))
    }
    revision += 1
    const id = nextPatchId++
    pendingPatches.push({ id, patch })
    recompute()

    const run = saveChain.then(async () => {
      try {
        const saved = normalizeHerdrSettings(await api.saveSettings(patch))
        revision += 1
        removePending(id)
        confirmed = saved
        loaded = true
        recompute()
        return saved
      } catch (error) {
        revision += 1
        removePending(id)
        recompute()
        throw error
      }
    })
    saveChain = run.then(
      () => {},
      () => {},
    )
    return run
  }

  return {
    getSnapshot,
    subscribe,
    refresh,
    update,
    isLoaded: () => loaded,
  }
}

const defaultStore = createHerdrSettingsStore(() => getHerdrBridge() ?? null)

export function getHerdrSettingsSnapshot(): HerdrSettings {
  return defaultStore.getSnapshot()
}

export function refreshHerdrSettings(): Promise<HerdrSettings> {
  return defaultStore.refresh()
}

export function updateHerdrSettings(
  patch: Partial<HerdrSettings>,
): Promise<HerdrSettings> {
  return defaultStore.update(patch)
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
    defaultStore.subscribe,
    defaultStore.getSnapshot,
    defaultStore.getSnapshot,
  )

  useEffect(() => {
    if (!defaultStore.isLoaded()) {
      void defaultStore.refresh()
    }
  }, [])

  return settings
}
