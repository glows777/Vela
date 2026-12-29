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
  /** Pure `<slug>` accepted by `ProjectSlugSchema` on main/Bridge. */
  projectSlug: string
  /** Omitted for local projects so legacy single-host RPC shapes stay intact. */
  hostId?: string
  /** Canonical composite key (`<slug>` local, `@<hostId>/<slug>` remote). */
  key: ProjectKey
  isRemote: boolean
}

/** Returns the canonical `ProjectKey` for a `ProjectRecord`. */
export function projectRecordKey(
  project: Pick<ProjectRecord, 'hostId' | 'slug'>,
): ProjectKey {
  return formatProjectKey(project.hostId, project.slug)
}

/** Returns `'local'` or the owning remote `hostId` for a `ProjectRecord`. */
export function projectHostIdOf(
  project: Pick<ProjectRecord, 'hostId'>,
): string {
  return isLocalProjectHostId(project.hostId)
    ? LOCAL_PROJECT_HOST_ID
    : project.hostId!
}

/**
 * Splits a `ProjectKey` (or plain local `<slug>`) into pure `projectSlug`,
 * optional remote `hostId`, canonical `key`, and `isRemote`.
 */
export function splitProjectKey(projectKey: ProjectKey): SplitProjectKey {
  const { hostId, slug } = parseProjectKey(projectKey)
  if (isLocalProjectHostId(hostId)) {
    return {
      projectSlug: slug,
      key: slug,
      isRemote: false,
    }
  }
  return {
    projectSlug: slug,
    hostId,
    key: formatProjectKey(hostId, slug),
    isRemote: true,
  }
}

/** Builds a cached `useSyncExternalStore` selector hook. */
export function useCachedExternalStore<S, T>(
  subscribeStore: (listener: () => void) => () => void,
  getStoreState: () => S,
  initialState: S,
  selector: (snap: S) => T,
  isEqual: (a: T, b: T) => boolean = shallowEqual,
): T {
  const cacheRef = useRef<{
    hasValue: boolean
    snap: S
    selector: (snap: S) => T
    isEqual: (a: T, b: T) => boolean
    value: T
  }>({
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
    if (cache.hasValue && isEqual(cache.value, nextValue)) {
      return cache.value
    }
    cache.value = nextValue
    cache.hasValue = true
    return nextValue
  }
  return useSyncExternalStore(subscribeStore, getSnap, getSnap)
}
