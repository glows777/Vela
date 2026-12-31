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
import { createExternalStore } from './project-key-helpers.ts'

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

let started = false
let unsubscribeEvent: (() => void) | null = null
const hostsChangeListeners = new Set<HostsChangeListener>()
let inflightList: Promise<RemoteHostSummary[]> | null = null

function getRemoteHostsBridge(): RemoteHostsBridge | undefined {
  return typeof window === 'undefined' ? undefined : window.vela?.remoteHosts
}

const store = createExternalStore<RemoteHostsStoreState>(INITIAL_STATE, {
  onSubscribe: () => {
    if (!started) startRemoteHostsStore()
  },
  onEmpty: () => {
    if (!getRemoteHostsBridge()) stopRemoteHostsStore()
  },
  onChange: (prev, next) => {
    if (next.hosts === prev.hosts) return
    for (const listener of [...hostsChangeListeners]) {
      try {
        listener(prev.hosts, next.hosts)
      } catch {
        // Isolate store observer failures.
      }
    }
  },
})

export function applyRemoteHostsEvent(event: RemoteHostsEvent): void {
  if (event.type !== 'hosts_updated') return
  const hosts = Array.isArray(event.hosts) ? [...event.hosts] : []
  store.update((prev) => ({
    ...prev,
    available: true,
    ready: true,
    loading: false,
    error: null,
    hosts,
  }))
}

async function refreshRemoteHosts(): Promise<RemoteHostSummary[]> {
  const bridge = getRemoteHostsBridge()
  if (!bridge) return []
  if (inflightList) return inflightList
  store.update((prev) => ({
    ...prev,
    available: true,
    loading: true,
    error: null,
  }))
  const task = (async (): Promise<RemoteHostSummary[]> => {
    try {
      const raw = await bridge.list()
      const hosts = Array.isArray(raw) ? [...raw] : []
      store.update((prev) => ({
        ...prev,
        available: true,
        ready: true,
        loading: false,
        error: null,
        hosts,
      }))
      return hosts
    } catch (cause) {
      store.update((prev) => ({
        ...prev,
        available: true,
        ready: true,
        loading: false,
        error: errorMessage(cause),
      }))
      return store.get().hosts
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
  store.update((prev) => {
    const idx = prev.hosts.findIndex((item) => item.id === updated.id)
    const hosts =
      idx >= 0
        ? prev.hosts.map((item, i) => (i === idx ? updated : item))
        : [...prev.hosts, updated]
    return { ...prev, available: true, ready: true, hosts }
  })
  return updated
}

export function startRemoteHostsStore(): void {
  if (started) return
  const bridge = getRemoteHostsBridge()
  if (!bridge) {
    if (!store.get().ready) {
      store.set({ ...INITIAL_STATE, available: false, ready: true })
    }
    return
  }
  started = true
  store.update((prev) => ({ ...prev, available: true }))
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
  store.reset()
  hostsChangeListeners.clear()
}

export const getRemoteHostsStoreSnapshot = store.get

export function getRemoteHostSummary(
  hostId: string | null | undefined,
): RemoteHostSummary | undefined {
  if (isLocalProjectHostId(hostId)) return undefined
  return store.get().hosts.find((item) => item.id === hostId)
}

export function onRemoteHostsChange(listener: HostsChangeListener): () => void {
  hostsChangeListeners.add(listener)
  return () => {
    hostsChangeListeners.delete(listener)
  }
}

export function useRemoteHostsSelector<T>(
  selector: (snap: RemoteHostsStoreState) => T,
  isEqual: (a: T, b: T) => boolean = shallowEqual,
): T {
  return store.useSelector(selector, isEqual)
}

export function remoteHostDisplayLabel(
  hostId: string | null | undefined,
  fallbackHostName?: string,
  hosts: readonly RemoteHostSummary[] = store.get().hosts,
): string | null {
  if (isLocalProjectHostId(hostId)) return null
  return (
    hosts.find((i) => i.id === hostId)?.name ||
    fallbackHostName ||
    hostId ||
    null
  )
}
