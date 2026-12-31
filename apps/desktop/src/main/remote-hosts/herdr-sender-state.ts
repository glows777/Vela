/**
 * Electron-free per-sender remote Herdr state tracker (transcript watch
 * refcounts, draft terminal partitions, active terminal presence, and
 * side-chat host affinity) with clean host-disconnect, reconnect-replay, and
 * sender-teardown semantics.
 */

import {
  isBridgeTerminalAddress,
  parseBridgeTerminalAddress,
  type RemoteHostId,
} from '../../shared/remote-hosts.ts'

type SenderHostStore = Map<number, Map<RemoteHostId, Set<string>>>

function collectHostAddresses(
  store: SenderHostStore,
  hostId: RemoteHostId,
): string[] {
  const out = new Set<string>()
  for (const byHost of store.values()) {
    const set = byHost.get(hostId)
    if (set) for (const addr of set) out.add(addr)
  }
  return [...out]
}

function addSenderHostAddress(
  store: SenderHostStore,
  senderId: number,
  hostId: RemoteHostId,
  addr: string,
): void {
  let byHost = store.get(senderId)
  if (!byHost) {
    byHost = new Map()
    store.set(senderId, byHost)
  }
  let set = byHost.get(hostId)
  if (!set) {
    set = new Set()
    byHost.set(hostId, set)
  }
  set.add(addr)
}

function removeSenderHostAddress(
  store: SenderHostStore,
  senderId: number,
  hostId: RemoteHostId,
  addr: string,
): void {
  const byHost = store.get(senderId)
  const set = byHost?.get(hostId)
  if (!set) return
  set.delete(addr)
  if (set.size === 0) byHost?.delete(hostId)
  if (byHost && byHost.size === 0) store.delete(senderId)
}

function deleteHostEntries<TKey>(
  map: Map<TKey, RemoteHostId>,
  hostId: RemoteHostId,
): void {
  for (const [key, mapped] of [...map.entries()]) {
    if (mapped === hostId) map.delete(key)
  }
}

export class RemoteHerdrSenderState {
  private readonly watchedBySender: SenderHostStore = new Map()
  private readonly draftsBySender: SenderHostStore = new Map()
  private readonly activeBySender = new Map<
    number,
    { hostId: RemoteHostId; remoteAddress: string }
  >()
  readonly sideChatByRequestId = new Map<string, RemoteHostId>()
  readonly sideChatByThread = new Map<string, RemoteHostId>()

  trackWatch(senderId: number, hostId: RemoteHostId, remoteAddr: string): void {
    addSenderHostAddress(this.watchedBySender, senderId, hostId, remoteAddr)
  }

  untrackWatch(
    senderId: number,
    hostId: RemoteHostId,
    remoteAddr: string,
  ): boolean {
    removeSenderHostAddress(this.watchedBySender, senderId, hostId, remoteAddr)
    return this.isAnySenderWatching(hostId, remoteAddr)
  }

  isAnySenderWatching(hostId: RemoteHostId, remoteAddr: string): boolean {
    for (const byHost of this.watchedBySender.values()) {
      if (byHost.get(hostId)?.has(remoteAddr)) return true
    }
    return false
  }

  getWatchedForHost(hostId: RemoteHostId): string[] {
    return collectHostAddresses(this.watchedBySender, hostId)
  }

  getDraftsForHost(hostId: RemoteHostId): string[] {
    return collectHostAddresses(this.draftsBySender, hostId)
  }

  getLatestActiveForHost(hostId: RemoteHostId): string | null {
    let latest: string | null = null
    for (const active of this.activeBySender.values()) {
      if (active.hostId === hostId) latest = active.remoteAddress
    }
    return latest
  }

  setActive(
    senderId: number,
    next: { hostId: RemoteHostId; remoteAddress: string } | null,
  ): RemoteHostId | null {
    const prevHost = this.activeBySender.get(senderId)?.hostId ?? null
    this.activeBySender.delete(senderId)
    if (next) this.activeBySender.set(senderId, next)
    return prevHost
  }

  /**
   * Partitions a sender's draft terminal list into local items and registered
   * remote addresses (dropping unregistered/malformed `bridge:*` addresses so
   * stale remote addresses never leak into local Herdr state).
   */
  updateDrafts(
    senderId: number,
    rawTerminals: readonly unknown[],
    hasHost: (hostId: RemoteHostId) => boolean,
  ): { localTerminals: unknown[]; affectedHosts: RemoteHostId[] } {
    const localTerminals: unknown[] = []
    const remoteByHost = new Map<RemoteHostId, Set<string>>()
    for (const item of rawTerminals) {
      if (typeof item === 'string' && isBridgeTerminalAddress(item)) {
        const parsed = parseBridgeTerminalAddress(item)
        if (
          parsed &&
          !isBridgeTerminalAddress(parsed.remoteAddress) &&
          hasHost(parsed.hostId)
        ) {
          let set = remoteByHost.get(parsed.hostId)
          if (!set) {
            set = new Set()
            remoteByHost.set(parsed.hostId, set)
          }
          set.add(parsed.remoteAddress)
        }
        continue
      }
      localTerminals.push(item)
    }
    const prevHosts = new Set(this.draftsBySender.get(senderId)?.keys() ?? [])
    if (remoteByHost.size > 0) this.draftsBySender.set(senderId, remoteByHost)
    else this.draftsBySender.delete(senderId)
    return {
      localTerminals,
      affectedHosts: [
        ...new Set<RemoteHostId>([...prevHosts, ...remoteByHost.keys()]),
      ],
    }
  }

  clearSideChatsForHost(hostId: RemoteHostId): void {
    deleteHostEntries(this.sideChatByRequestId, hostId)
    deleteHostEntries(this.sideChatByThread, hostId)
  }

  unbindHost(hostId: RemoteHostId): void {
    this.clearSideChatsForHost(hostId)
    for (const byHost of this.watchedBySender.values()) byHost.delete(hostId)
    for (const byHost of this.draftsBySender.values()) byHost.delete(hostId)
    for (const [senderId, active] of [...this.activeBySender.entries()]) {
      if (active.hostId === hostId) this.activeBySender.delete(senderId)
    }
  }

  closeSender(senderId: number): {
    unwatchTargets: Array<{ hostId: RemoteHostId; remoteAddress: string }>
    affectedActiveHost: RemoteHostId | null
    affectedDraftHosts: RemoteHostId[]
  } {
    const unwatchTargets: Array<{
      hostId: RemoteHostId
      remoteAddress: string
    }> = []
    const watched = this.watchedBySender.get(senderId)
    if (watched) {
      this.watchedBySender.delete(senderId)
      for (const [hostId, addrs] of watched) {
        for (const remoteAddress of addrs) {
          if (!this.isAnySenderWatching(hostId, remoteAddress)) {
            unwatchTargets.push({ hostId, remoteAddress })
          }
        }
      }
    }
    const affectedActiveHost = this.setActive(senderId, null)
    const prevDrafts = this.draftsBySender.get(senderId)
    const affectedDraftHosts = prevDrafts ? [...prevDrafts.keys()] : []
    if (prevDrafts) this.draftsBySender.delete(senderId)
    return { unwatchTargets, affectedActiveHost, affectedDraftHosts }
  }

  clear(): void {
    this.watchedBySender.clear()
    this.draftsBySender.clear()
    this.activeBySender.clear()
    this.sideChatByRequestId.clear()
    this.sideChatByThread.clear()
  }
}
