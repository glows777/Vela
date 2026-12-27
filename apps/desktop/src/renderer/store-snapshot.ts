import { useRef, useSyncExternalStore } from 'react'
import {
  type DirectModelsConfigState,
  mergeDirectModelsConfig,
} from '../shared/models-config.ts'
import { applyLocalePreference } from './i18n.tsx'
import { initialSnapshot, type Snapshot } from './store-state.ts'
import { applyAppearance, applyChatTextSize } from './theme.ts'

// Reducers read the latest input immediately. React sees only published snapshots.
export let snapshot = initialSnapshot
let displayed = snapshot
const listeners = new Set<() => void>()
let frame: number | undefined

function notify() {
  if (frame !== undefined) cancelAnimationFrame(frame)
  frame = undefined
  displayed = snapshot
  for (const listener of listeners) listener()
}

export function publish(change: Partial<Snapshot>, batch = false) {
  if (change.settings) {
    applyAppearance(change.settings)
    applyChatTextSize(change.settings.chatTextSize)
    applyLocalePreference(
      change.settings.locale ?? 'system',
      change.settings.resolvedLocale,
    )
  }
  snapshot = { ...snapshot, ...change }
  // The callback never closes over a delta. A commit or reset supersedes the pending frame.
  if (batch) frame ??= requestAnimationFrame(notify)
  else notify()
}

export function applyDirectModelsConfig(direct: DirectModelsConfigState): void {
  if (snapshot.settings)
    publish({ settings: mergeDirectModelsConfig(snapshot.settings, direct) })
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
 * Subscribes to a selected slice of the store snapshot, retaining the previous
 * reference while `isEqual` holds so `useSyncExternalStore` skips unrelated renders.
 */
export function useStoreSelector<T>(
  selector: (state: Snapshot) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  const cacheRef = useRef<{
    hasValue: boolean
    snapshot: Snapshot
    selector: (state: Snapshot) => T
    isEqual: (a: T, b: T) => boolean
    value: T
  }>({
    hasValue: false,
    snapshot: initialSnapshot,
    selector,
    isEqual,
    value: undefined as T,
  })
  const getSnapshot = () => {
    const nextSnapshot = current()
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
  return useSyncExternalStore(subscribe, getSnapshot)
}

const identitySnapshot = (state: Snapshot) => state
const sameFrameSnapshot = (a: Snapshot, b: Snapshot) =>
  a.ready === b.ready &&
  a.settings === b.settings &&
  a.projects === b.projects &&
  a.sessions === b.sessions &&
  a.connections === b.connections &&
  a.error === b.error

/** Subscribes only to structural frame fields so stream/message updates skip App, Sidebar, and HeaderBar. */
export const useFrameSnapshot = () =>
  useStoreSelector(identitySnapshot, sameFrameSnapshot)

/** Subscribes to one session's volatile display fields without tracking other sessions. */
export function useSessionSlice(sessionId: string) {
  return useStoreSelector(
    (state) => ({
      messages: state.messages[sessionId],
      hidden: state.hidden,
      stream: state.streams[sessionId],
      progress: state.progress[sessionId],
      failure: state.failures[sessionId],
      status: state.statuses[sessionId],
      earlier: state.earlier[sessionId] === true,
    }),
    shallowEqual,
  )
}
