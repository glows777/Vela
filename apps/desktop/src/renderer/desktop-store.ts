import { useRef, useSyncExternalStore } from 'react'
import {
  type DesktopPreferences,
  type Event,
  normalizeTerminalFontSize,
  type SettingsState,
} from '../shared/bridge.ts'
import {
  type DirectModelsConfigState,
  mergeDirectModelsConfig,
} from '../shared/models-config.ts'
import { errorMessage } from './errors.ts'
import { applyLocalePreference } from './i18n.tsx'
import { applyAppearance, applyChatTextSize } from './theme.ts'
import { vela } from './vela.ts'

export type DesktopSnapshot = {
  ready: boolean
  settings?: SettingsState
  error: string
}

const initialSnapshot: DesktopSnapshot = {
  ready: false,
  error: '',
}

export let snapshot: DesktopSnapshot = initialSnapshot
let displayed: DesktopSnapshot = snapshot
const listeners = new Set<() => void>()

function notify() {
  displayed = snapshot
  for (const listener of listeners) listener()
}

function publish(change: Partial<DesktopSnapshot>) {
  if (change.settings) {
    applyAppearance(change.settings)
    applyChatTextSize(change.settings.chatTextSize)
    applyLocalePreference(
      change.settings.locale ?? 'system',
      change.settings.resolvedLocale,
    )
  }
  snapshot = { ...snapshot, ...change }
  notify()
}

export function applyDirectModelsConfig(direct: DirectModelsConfigState): void {
  if (snapshot.settings) {
    publish({ settings: mergeDirectModelsConfig(snapshot.settings, direct) })
  }
}

let errorView = 'home'
let viewGeneration = 0

export function dismissPageError() {
  publish({ error: '' })
}

export function reportPageError(view: string, cause: unknown) {
  const generation = viewGeneration
  const message = errorMessage(cause)
  if (message && (generation !== viewGeneration || view !== errorView)) return
  publish({ error: message })
}

export function setErrorView(view: string) {
  if (view === errorView) return
  errorView = view
  viewGeneration += 1
  if (snapshot.error) publish({ error: '' })
}

let terminalPrefSaveInFlight = 0
let terminalPrefCommittedSeq = 0
let terminalPrefSaveDone: Promise<void> = Promise.resolve()
let resolveTerminalPrefSaveDone: (() => void) | undefined
const terminalPrefListeners = new Set<() => void>()

export function beginTerminalPrefSave(): void {
  if (terminalPrefSaveInFlight === 0) {
    terminalPrefSaveDone = new Promise<void>((resolve) => {
      resolveTerminalPrefSaveDone = resolve
    })
  }
  terminalPrefSaveInFlight += 1
}

export function finishTerminalPrefSave(): void {
  terminalPrefSaveInFlight = Math.max(0, terminalPrefSaveInFlight - 1)
  terminalPrefCommittedSeq += 1
  if (terminalPrefSaveInFlight === 0) {
    const resolve = resolveTerminalPrefSaveDone
    resolveTerminalPrefSaveDone = undefined
    resolve?.()
  }
  for (const listener of terminalPrefListeners) listener()
}

export function getTerminalPrefSaveState(): {
  inFlight: number
  committedSeq: number
} {
  return {
    inFlight: terminalPrefSaveInFlight,
    committedSeq: terminalPrefCommittedSeq,
  }
}

export function waitForTerminalPrefSave(): Promise<void> {
  return terminalPrefSaveInFlight > 0 ? terminalPrefSaveDone : Promise.resolve()
}

export function onTerminalPrefCommitted(listener: () => void): () => void {
  terminalPrefListeners.add(listener)
  return () => {
    terminalPrefListeners.delete(listener)
  }
}

const current = () => displayed
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function shallowEqual<T>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true
  if (
    typeof a !== 'object' ||
    a === null ||
    typeof b !== 'object' ||
    b === null
  ) {
    return false
  }
  const recA = a as Record<string, unknown>
  const recB = b as Record<string, unknown>
  const keysA = Object.keys(recA)
  if (keysA.length !== Object.keys(recB).length) return false
  for (const key of keysA) {
    if (!Object.hasOwn(recB, key) || !Object.is(recA[key], recB[key])) {
      return false
    }
  }
  return true
}

/**
 * Generic `useSyncExternalStore` selector hook retaining the prior slice
 * reference while `isEqual` holds so unrelated store updates skip re-renders.
 */
export function useExternalStoreSelector<TSnapshot, T>(
  subscribeStore: (listener: () => void) => () => void,
  getCurrent: () => TSnapshot,
  initial: TSnapshot,
  selector: (state: TSnapshot) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
  getServerSnapshot?: () => T,
): T {
  const cacheRef = useRef<{
    hasValue: boolean
    snapshot: TSnapshot
    selector: (state: TSnapshot) => T
    isEqual: (a: T, b: T) => boolean
    value: T
  }>({
    hasValue: false,
    snapshot: initial,
    selector,
    isEqual,
    value: undefined as T,
  })
  const getSnapshot = () => {
    const nextSnapshot = getCurrent()
    const cache = cacheRef.current
    if (
      cache.hasValue &&
      cache.snapshot === nextSnapshot &&
      cache.selector === selector &&
      cache.isEqual === isEqual
    ) {
      return cache.value
    }
    const nextValue = selector(nextSnapshot)
    cache.snapshot = nextSnapshot
    cache.selector = selector
    cache.isEqual = isEqual
    if (cache.hasValue && isEqual(cache.value, nextValue)) {
      return cache.value
    }
    cache.value = nextValue
    cache.hasValue = true
    return nextValue
  }
  return useSyncExternalStore(
    subscribeStore,
    getSnapshot,
    getServerSnapshot ?? getSnapshot,
  )
}

/**
 * Subscribes to a selected slice of the store snapshot, retaining the previous
 * reference while `isEqual` holds so `useSyncExternalStore` skips unrelated renders.
 */
export function useStoreSelector<T>(
  selector: (state: DesktopSnapshot) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  return useExternalStoreSelector(
    subscribe,
    current,
    initialSnapshot,
    selector,
    isEqual,
  )
}

const identitySnapshot = (state: DesktopSnapshot) => state
const sameFrameSnapshot = (a: DesktopSnapshot, b: DesktopSnapshot) =>
  a.ready === b.ready && a.settings === b.settings && a.error === b.error

/** Subscribes to structural shell state (`ready`, `settings`, `error`). */
export const useFrameSnapshot = () =>
  useStoreSelector(identitySnapshot, sameFrameSnapshot)

let starting: Promise<void> | undefined

export async function refresh(): Promise<void> {
  try {
    const settings = await vela.settings()
    publish({ ready: true, settings, error: '' })
  } catch (cause) {
    publish({ ready: true, error: errorMessage(cause) })
  }
}

export function applyDesktopBridgeEvent(event: Event): void {
  if (event.type === 'settings') {
    publish({ settings: event.value })
  } else if (event.type === 'locale_changed') {
    if (snapshot.settings) {
      publish({
        settings: {
          ...snapshot.settings,
          locale: event.locale,
          resolvedLocale: event.resolvedLocale,
        },
      })
    } else {
      applyLocalePreference(event.locale, event.resolvedLocale)
    }
  } else if (event.type === 'system_theme_changed' && snapshot.settings) {
    applyAppearance(snapshot.settings)
  } else if (event.type === 'error') {
    publish({ error: event.value.message })
  }
}

/** Subscribes once to main-process shell events and loads initial settings. */
export async function start(): Promise<void> {
  starting ??= (async () => {
    vela.onEvent(applyDesktopBridgeEvent)
    await refresh()
  })()
  return starting
}

export async function savePreferences(
  input: Partial<DesktopPreferences>,
): Promise<SettingsState> {
  const touchesTerminalPrefs =
    input.defaultTerminal !== undefined ||
    input.terminalAppearance !== undefined
  if (touchesTerminalPrefs) beginTerminalPrefSave()
  const prev = snapshot.settings
  if (prev) {
    const {
      terminalFontSize: patchFontSize,
      utilityModel: patchUtilityModel,
      ...restInput
    } = input
    const optimistic: SettingsState = { ...prev, ...restInput }
    if (patchFontSize === null) {
      delete optimistic.terminalFontSize
    } else if (patchFontSize !== undefined) {
      const normalized = normalizeTerminalFontSize(patchFontSize)
      if (normalized !== undefined) optimistic.terminalFontSize = normalized
    }
    if (patchUtilityModel === null) {
      delete optimistic.utilityModel
    } else if (patchUtilityModel !== undefined) {
      const trimmed = patchUtilityModel.trim()
      if (!trimmed || trimmed.toLowerCase() === 'default') {
        delete optimistic.utilityModel
      } else {
        optimistic.utilityModel = trimmed
      }
    }
    if (input.locale !== undefined) {
      if (input.locale === 'system') delete optimistic.resolvedLocale
      else optimistic.resolvedLocale = input.locale
    }
    publish({ settings: optimistic })
  }
  try {
    const settings = await vela.savePreferences(input)
    publish({ settings })
    return settings
  } catch (cause) {
    if (prev) publish({ settings: prev })
    throw cause
  } finally {
    if (touchesTerminalPrefs) finishTerminalPrefSave()
  }
}
