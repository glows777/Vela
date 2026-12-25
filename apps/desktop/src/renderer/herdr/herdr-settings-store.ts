/**
 * Lightweight shared renderer store for `HerdrSettings` (`window.vela.herdr.getSettings` / `saveSettings`)
 * so `SidebarAgents` and `SettingsHerdr` stay immediately in sync when muting/unmuting or toggling alerts.
 * Tracks per-key optimistic & persisted sequence numbers so concurrent toggles, rapid double-toggles,
 * slow `refresh()` responses, and out-of-order failures never clobber sibling keys or roll back to
 * unconfirmed values.
 */

import { useEffect, useSyncExternalStore } from 'react'
import {
  DEFAULT_HERDR_SETTINGS,
  type HerdrSettings,
} from '../../shared/herdr.ts'
import { createTranslator } from '../../shared/i18n/index.ts'
import { getLocaleState } from '../i18n.tsx'
import { getHerdrBridge } from './herdr-store.ts'

type HerdrSettingsApi = {
  getSettings(): Promise<HerdrSettings>
  saveSettings(patch: Partial<HerdrSettings>): Promise<HerdrSettings>
}

type HerdrSettingsKey = keyof HerdrSettings

const SETTINGS_KEYS: readonly HerdrSettingsKey[] = [
  'suppressWhenHerdrFrontmost',
  'bypassPermissionsByDefault',
  'injectHostContext',
  'notifyOnTurnComplete',
  'autoSleepMinutes',
  'autoRetryTransport',
  'defaultAgent',
  'mutedTerminals',
  'mutedSpaces',
]

function makeZeroSeqs(): Record<HerdrSettingsKey, number> {
  return {
    suppressWhenHerdrFrontmost: 0,
    bypassPermissionsByDefault: 0,
    injectHostContext: 0,
    notifyOnTurnComplete: 0,
    autoSleepMinutes: 0,
    autoRetryTransport: 0,
    defaultAgent: 0,
    mutedTerminals: 0,
    mutedSpaces: 0,
  }
}

export function normalizeHerdrSettings(
  raw: Partial<HerdrSettings> | null | undefined,
): HerdrSettings {
  const defaultAgent =
    typeof raw?.defaultAgent === 'string' && raw.defaultAgent.trim()
      ? raw.defaultAgent.trim()
      : null
  return {
    suppressWhenHerdrFrontmost:
      typeof raw?.suppressWhenHerdrFrontmost === 'boolean'
        ? raw.suppressWhenHerdrFrontmost
        : DEFAULT_HERDR_SETTINGS.suppressWhenHerdrFrontmost,
    bypassPermissionsByDefault:
      typeof raw?.bypassPermissionsByDefault === 'boolean'
        ? raw.bypassPermissionsByDefault
        : DEFAULT_HERDR_SETTINGS.bypassPermissionsByDefault,
    injectHostContext:
      typeof raw?.injectHostContext === 'boolean'
        ? raw.injectHostContext
        : DEFAULT_HERDR_SETTINGS.injectHostContext,
    notifyOnTurnComplete:
      typeof raw?.notifyOnTurnComplete === 'boolean'
        ? raw.notifyOnTurnComplete
        : DEFAULT_HERDR_SETTINGS.notifyOnTurnComplete,
    autoSleepMinutes:
      typeof raw?.autoSleepMinutes === 'number' &&
      Number.isFinite(raw.autoSleepMinutes)
        ? Math.max(0, Math.min(1440, Math.trunc(raw.autoSleepMinutes)))
        : (DEFAULT_HERDR_SETTINGS.autoSleepMinutes ?? 30),
    autoRetryTransport:
      typeof raw?.autoRetryTransport === 'boolean'
        ? raw.autoRetryTransport
        : (DEFAULT_HERDR_SETTINGS.autoRetryTransport ?? true),
    defaultAgent,
    mutedTerminals: Array.isArray(raw?.mutedTerminals)
      ? raw.mutedTerminals.filter((x): x is string => typeof x === 'string')
      : [],
    mutedSpaces: Array.isArray(raw?.mutedSpaces)
      ? raw.mutedSpaces.filter((x): x is string => typeof x === 'string')
      : [],
  }
}

function assignSettingKey<K extends HerdrSettingsKey>(
  target: HerdrSettings,
  key: K,
  value: HerdrSettings[K],
): void {
  target[key] = value
}

export function createHerdrSettingsStore(
  getApi: () => HerdrSettingsApi | null,
) {
  const listeners = new Set<() => void>()
  let persisted: HerdrSettings = normalizeHerdrSettings(undefined)
  let current: HerdrSettings = { ...persisted }
  const keySeq = makeZeroSeqs()
  const savedSeq = makeZeroSeqs()
  let loaded = false
  let inFlightLoad: Promise<HerdrSettings> | null = null

  const emit = () => {
    for (const listener of listeners) listener()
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
    if (!api || typeof api.getSettings !== 'function') {
      return Promise.resolve(current)
    }
    if (inFlightLoad) return inFlightLoad
    const startKeySeq = { ...keySeq }
    const startSavedSeq = { ...savedSeq }
    const load = api
      .getSettings()
      .then((raw) => {
        loaded = true
        const fetched = normalizeHerdrSettings(raw)
        const nextPersisted: HerdrSettings = { ...persisted }
        const nextCurrent: HerdrSettings = { ...current }
        let changed = false
        for (const key of SETTINGS_KEYS) {
          if (savedSeq[key] === startSavedSeq[key]) {
            assignSettingKey(nextPersisted, key, fetched[key])
          }
          if (keySeq[key] === startKeySeq[key]) {
            assignSettingKey(nextCurrent, key, fetched[key])
            changed = true
          }
        }
        persisted = nextPersisted
        if (changed) {
          current = nextCurrent
          emit()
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

  const update = async (
    patch: Partial<HerdrSettings>,
  ): Promise<HerdrSettings> => {
    const api = getApi()
    if (!api || typeof api.saveSettings !== 'function') {
      throw new Error(
        createTranslator(getLocaleState().locale)(
          'herdr.rename.integrationUnavailable',
        ),
      )
    }
    const touchedKeys = SETTINGS_KEYS.filter((key) => patch[key] !== undefined)
    if (touchedKeys.length === 0) return current

    const normalized = normalizeHerdrSettings({ ...current, ...patch })
    const reqSeq: Partial<Record<HerdrSettingsKey, number>> = {}
    const optimistic: HerdrSettings = { ...current }
    for (const key of touchedKeys) {
      const nextSeq = ++keySeq[key]
      reqSeq[key] = nextSeq
      assignSettingKey(optimistic, key, normalized[key])
    }
    current = optimistic
    emit()

    try {
      const saved = normalizeHerdrSettings(await api.saveSettings(patch))
      loaded = true
      const nextPersisted: HerdrSettings = { ...persisted }
      const nextCurrent: HerdrSettings = { ...current }
      let changed = false
      for (const key of touchedKeys) {
        const seq = reqSeq[key]!
        if (seq >= savedSeq[key]) {
          savedSeq[key] = seq
          assignSettingKey(nextPersisted, key, saved[key])
        }
        if (keySeq[key] === seq) {
          assignSettingKey(nextCurrent, key, saved[key])
          changed = true
        }
      }
      persisted = nextPersisted
      if (changed) {
        current = nextCurrent
        emit()
      }
      return current
    } catch (error) {
      const nextCurrent: HerdrSettings = { ...current }
      let hasActiveKey = false
      for (const key of touchedKeys) {
        if (keySeq[key] === reqSeq[key]) {
          hasActiveKey = true
          assignSettingKey(nextCurrent, key, persisted[key])
        }
      }
      if (!hasActiveKey) {
        // Every key in this failed request was already superseded by a newer mutation.
        return current
      }
      current = nextCurrent
      emit()
      throw error
    }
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
