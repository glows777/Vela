import { useMemo, useRef, useSyncExternalStore } from 'react'
import { initialSnapshot, type Snapshot } from './store-state.ts'
import { applyChatTextSize, applyTheme } from './theme.ts'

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
    applyTheme(change.settings.theme)
    applyChatTextSize(change.settings.chatTextSize)
  }
  snapshot = { ...snapshot, ...change }
  // The callback never closes over a delta. A commit or reset supersedes the pending frame.
  if (batch) frame ??= requestAnimationFrame(notify)
  else notify()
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

type InspectorSlice = {
  messages: Snapshot['messages'][string]
  hidden: Snapshot['hidden']
  tools: Snapshot['streams'][string] extends infer S
    ? S extends { tools: infer T }
      ? T | undefined
      : undefined
    : undefined
  allMessages: Snapshot['messages']
  allStreams: Snapshot['streams']
}

const sameInspectorSlice = (
  a: InspectorSlice | undefined,
  b: InspectorSlice | undefined,
) =>
  a?.messages === b?.messages &&
  a?.hidden === b?.hidden &&
  a?.tools === b?.tools

/**
 * Overlays live message/tool state for an open `SessionInspector` without subscribing to
 * streaming `text_delta` updates (which leave `messages`, `hidden`, and `streams[sid].tools` intact).
 */
export function useInspectorSnapshot(
  frame: Snapshot,
  sessionId: string | undefined,
): Snapshot {
  const live = useStoreSelector(
    (state): InspectorSlice | undefined =>
      sessionId
        ? {
            messages: state.messages[sessionId],
            hidden: state.hidden,
            tools: state.streams[sessionId]?.tools,
            allMessages: state.messages,
            allStreams: state.streams,
          }
        : undefined,
    sameInspectorSlice,
  )
  return useMemo(
    () =>
      sessionId && live
        ? {
            ...frame,
            messages: live.allMessages,
            hidden: live.hidden,
            streams: live.allStreams,
          }
        : frame,
    [frame, sessionId, live],
  )
}
