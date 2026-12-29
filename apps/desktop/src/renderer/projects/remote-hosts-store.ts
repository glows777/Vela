/**
 * Client store for `window.vela.remoteHosts` (`list` + `onEvent`), keeping
 * Sidebar, Workspace, Home, and Command Palette live-synced with remote host
 * connection, latency, auth_required, and error transitions.
 */

import {
  isLocalProjectHostId,
  type RemoteHostId,
  type RemoteHostSummary,
  type RemoteHostsBridge,
  type RemoteHostsEvent,
} from '../../shared/remote-hosts.ts'
import { shallowEqual } from '../desktop-store.ts'
import { errorMessage } from '../errors.ts'
import { useCachedExternalStore } from './project-key-helpers.ts'

export type RemoteHostsStoreState = {
  available: boolean
  ready: boolean
  loading: boolean
  error: string | null
  hosts: RemoteHostSummary[]
}

const INITIAL_STATE: RemoteHostsStoreState = {
  available: false,
  ready: false,
  loading: false,
  error: null,
  hosts: [],
}

type HostsChangeListener = (
  prevHosts: readonly RemoteHostSummary[],
  nextHosts: readonly RemoteHostSummary[],
) => void

let state: RemoteHostsStoreState = INITIAL_STATE
let started = false
let unsubscribeEvent: (() => void) | null = null
const listeners = new Set<() => void>()
const hostsChangeListeners = new Set<HostsChangeListener>()
let inflightList: Promise<RemoteHostSummary[]> | null = null

function emit(): void {
  for (const listener of [...listeners]) listener()
}

function notifyHostsChanged(
  prevHosts: readonly RemoteHostSummary[],
  nextHosts: readonly RemoteHostSummary[],
): void {
  if (prevHosts === nextHosts) return
  for (const listener of [...hostsChangeListeners]) {
    try {
      listener(prevHosts, nextHosts)
    } catch {
      // Isolate store observer failures.
    }
  }
}

function updateState(
  updater: (prev: RemoteHostsStoreState) => RemoteHostsStoreState,
): void {
  const prev = state
  const next = updater(prev)
  if (next === prev) return
  state = next
  emit()
  if (next.hosts !== prev.hosts) {
    notifyHostsChanged(prev.hosts, next.hosts)
  }
}

function getRemoteHostsBridge(): RemoteHostsBridge | undefined {
  if (typeof window === 'undefined') return undefined
  return window.vela?.remoteHosts
}

export function applyRemoteHostsEvent(event: RemoteHostsEvent): void {
  if (event.type !== 'hosts_updated') return
  const nextHosts = Array.isArray(event.hosts) ? [...event.hosts] : []
  updateState((prev) => ({
    ...prev,
    available: true,
    ready: true,
    loading: false,
    error: null,
    hosts: nextHosts,
  }))
}

async function refreshRemoteHosts(): Promise<RemoteHostSummary[]> {
  const bridge = getRemoteHostsBridge()
  if (!bridge) return []
  if (inflightList) return inflightList

  updateState((prev) => ({
    ...prev,
    available: true,
    loading: true,
    error: null,
  }))

  const task = (async (): Promise<RemoteHostSummary[]> => {
    try {
      const raw = await bridge.list()
      const hosts = Array.isArray(raw) ? [...raw] : []
      updateState((prev) => ({
        ...prev,
        available: true,
        ready: true,
        loading: false,
        error: null,
        hosts,
      }))
      return hosts
    } catch (cause) {
      updateState((prev) => ({
        ...prev,
        available: true,
        ready: true,
        loading: false,
        error: errorMessage(cause),
      }))
      return state.hosts
    } finally {
      inflightList = null
    }
  })()

  inflightList = task
  return task
}

export async function reconnectRemoteHost(
  hostId: RemoteHostId,
): Promise<RemoteHostSummary | null> {
  const bridge = getRemoteHostsBridge()
  if (!bridge) throw new Error('Remote hosts runtime is unavailable.')
  const updated = await bridge.reconnect(hostId)
  updateState((prev) => {
    const idx = prev.hosts.findIndex((item) => item.id === updated.id)
    const nextHosts =
      idx >= 0
        ? prev.hosts.map((item, i) => (i === idx ? updated : item))
        : [...prev.hosts, updated]
    return {
      ...prev,
      available: true,
      ready: true,
      hosts: nextHosts,
    }
  })
  return updated
}

export function startRemoteHostsStore(): void {
  if (started) return
  const bridge = getRemoteHostsBridge()
  if (!bridge) {
    if (!state.ready) {
      state = { ...INITIAL_STATE, available: false, ready: true }
      emit()
    }
    return
  }
  started = true
  state = { ...state, available: true }
  unsubscribeEvent = bridge.onEvent(applyRemoteHostsEvent)
  void refreshRemoteHosts()
}

function stopRemoteHostsStore(): void {
  unsubscribeEvent?.()
  unsubscribeEvent = null
  started = false
  inflightList = null
}

export function resetRemoteHostsStoreForTest(): void {
  stopRemoteHostsStore()
  state = INITIAL_STATE
  listeners.clear()
  hostsChangeListeners.clear()
}

export function getRemoteHostsStoreSnapshot(): RemoteHostsStoreState {
  return state
}

export function getRemoteHostSummary(
  hostId: string | null | undefined,
): RemoteHostSummary | undefined {
  if (isLocalProjectHostId(hostId)) return undefined
  return state.hosts.find((item) => item.id === hostId)
}

export function onRemoteHostsChange(listener: HostsChangeListener): () => void {
  hostsChangeListeners.add(listener)
  return () => {
    hostsChangeListeners.delete(listener)
  }
}

function subscribe(listener: () => void): () => void {
  if (!started) startRemoteHostsStore()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && !getRemoteHostsBridge()) {
      stopRemoteHostsStore()
    }
  }
}

export function useRemoteHostsSelector<T>(
  selector: (snap: RemoteHostsStoreState) => T,
  isEqual: (a: T, b: T) => boolean = shallowEqual,
): T {
  return useCachedExternalStore(
    subscribe,
    () => state,
    INITIAL_STATE,
    selector,
    isEqual,
  )
}

/** Resolves a concise display label for a remote host chip or badge. */
export function remoteHostDisplayLabel(
  hostId: string | null | undefined,
  fallbackHostName?: string,
  hosts: readonly RemoteHostSummary[] = state.hosts,
): string | null {
  if (isLocalProjectHostId(hostId)) return null
  const found = hosts.find((item) => item.id === hostId)
  return found?.name || fallbackHostName || hostId || null
}
