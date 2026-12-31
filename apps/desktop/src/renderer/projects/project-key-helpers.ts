/**
 * Shared leaf helpers for composite `ProjectKey` addressing (`<slug>` for local,
 * `@<hostId>/<slug>` for remote) and cached external store subscriptions.
 *
 * Strictly a leaf module (zero imports from other `renderer/projects/*` files)
 * so `project-messages-store.ts`, `remote-hosts-store.ts`, and
 * `projects-store.ts` form a clean DAG.
 */

import { useRef, useSyncExternalStore } from 'react'
import type { ProjectRecord } from '../../shared/projects.ts'
import {
  formatProjectKey,
  isLocalProjectHostId,
  LOCAL_PROJECT_HOST_ID,
  type ProjectKey,
  parseProjectKey,
} from '../../shared/remote-hosts.ts'
import { shallowEqual } from '../desktop-store.ts'

export type SplitProjectKey = {
  projectSlug: string
  hostId?: string
  key: ProjectKey
  isRemote: boolean
}

export function projectRecordKey(
  project: Pick<ProjectRecord, 'hostId' | 'slug'>,
): ProjectKey {
  return formatProjectKey(project.hostId, project.slug)
}

export function projectHostIdOf(
  project: Pick<ProjectRecord, 'hostId'>,
): string {
  return isLocalProjectHostId(project.hostId)
    ? LOCAL_PROJECT_HOST_ID
    : project.hostId!
}

export function splitProjectKey(projectKey: ProjectKey): SplitProjectKey {
  const { hostId, slug } = parseProjectKey(projectKey)
  if (isLocalProjectHostId(hostId)) {
    return { projectSlug: slug, key: slug, isRemote: false }
  }
  return {
    projectSlug: slug,
    hostId,
    key: formatProjectKey(hostId, slug),
    isRemote: true,
  }
}

function useCachedExternalStore<S, T>(
  subscribeStore: (listener: () => void) => () => void,
  getStoreState: () => S,
  initialState: S,
  selector: (snap: S) => T,
  isEqual: (a: T, b: T) => boolean = shallowEqual,
): T {
  const cacheRef = useRef({
    hasValue: false,
    snap: initialState,
    selector,
    isEqual,
    value: undefined as T,
  })
  const getSnap = () => {
    const nextSnap = getStoreState()
    const cache = cacheRef.current
    if (
      cache.hasValue &&
      cache.snap === nextSnap &&
      cache.selector === selector &&
      cache.isEqual === isEqual
    ) {
      return cache.value
    }
    const nextValue = selector(nextSnap)
    cache.snap = nextSnap
    cache.selector = selector
    cache.isEqual = isEqual
    if (cache.hasValue && isEqual(cache.value, nextValue)) return cache.value
    cache.value = nextValue
    cache.hasValue = true
    return nextValue
  }
  return useSyncExternalStore(subscribeStore, getSnap, getSnap)
}

/** Creates a minimal reactive store with cached `useSyncExternalStore` selector support. */
export function createExternalStore<S>(
  initialState: S,
  opts?: {
    onSubscribe?: () => void
    onEmpty?: () => void
    onChange?: (prev: S, next: S) => void
  },
) {
  let current = initialState
  const listeners = new Set<() => void>()
  const emit = () => {
    for (const listener of [...listeners]) listener()
  }
  const get = () => current
  const set = (next: S) => {
    if (next === current) return
    const prev = current
    current = next
    emit()
    opts?.onChange?.(prev, next)
  }
  const update = (updater: (prev: S) => S) => set(updater(current))
  const subscribe = (listener: () => void) => {
    opts?.onSubscribe?.()
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0) opts?.onEmpty?.()
    }
  }
  const reset = () => {
    current = initialState
    listeners.clear()
  }
  const useSelector = <T>(
    selector: (snap: S) => T,
    isEqual: (a: T, b: T) => boolean = shallowEqual,
  ) => useCachedExternalStore(subscribe, get, initialState, selector, isEqual)
  return { get, set, update, reset, useSelector }
}
