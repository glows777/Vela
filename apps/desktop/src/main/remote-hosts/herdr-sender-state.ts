/**
 * Electron-free per-sender remote Herdr state tracker (transcript watch
 * refcounts, draft terminal partitions, active terminal presence, and
 * side-chat host affinity) with clean host-disconnect, reconnect-replay, and
 * sender-teardown semantics.
 */

import type { HerdrWatchSubagentInput } from '../../shared/herdr.ts'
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
  private readonly interactionWatchedBySender = new Map<
    number,
    Map<RemoteHostId, Map<string, boolean>>
  >()
  private readonly subagentWatchedBySender = new Map<
    number,
    Map<RemoteHostId, Map<string, HerdrWatchSubagentInput>>
  >()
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

  getSenderInteractionProbe(
    senderId: number,
    hostId: RemoteHostId,
    remoteAddr: string,
  ): boolean | undefined {
    return this.interactionWatchedBySender
      .get(senderId)
      ?.get(hostId)
      ?.get(remoteAddr)
  }

  private getInteractionWatchSummary(
    hostId: RemoteHostId,
    remoteAddr: string,
  ): { stillWatched: boolean; probeUnreported: boolean } {
    let stillWatched = false
    let probeUnreported = false
    for (const h of this.interactionWatchedBySender.values()) {
      const m = h.get(hostId)
      if (m?.has(remoteAddr)) {
        stillWatched = true
        if (m.get(remoteAddr)) probeUnreported = true
      }
    }
    return { stillWatched, probeUnreported }
  }

  trackInteractionWatch(
    senderId: number,
    hostId: RemoteHostId,
    remoteAddr: string,
    probeUnreported: boolean,
  ): { probeUnreported: boolean } {
    let byHost = this.interactionWatchedBySender.get(senderId)
    if (!byHost) {
      byHost = new Map()
      this.interactionWatchedBySender.set(senderId, byHost)
    }
    let map = byHost.get(hostId)
    if (!map) {
      map = new Map()
      byHost.set(hostId, map)
    }
    map.set(remoteAddr, probeUnreported)
    return {
      probeUnreported: this.getInteractionWatchSummary(hostId, remoteAddr)
        .probeUnreported,
    }
  }

  untrackInteractionWatch(
    senderId: number,
    hostId: RemoteHostId,
    remoteAddr: string,
  ): {
    stillWatched: boolean
    probeUnreported: boolean
    probeChanged: boolean
  } {
    const prev = this.getInteractionWatchSummary(hostId, remoteAddr)
    const byHost = this.interactionWatchedBySender.get(senderId)
    const map = byHost?.get(hostId)
    if (map) {
      map.delete(remoteAddr)
      if (map.size === 0) byHost?.delete(hostId)
      if (byHost && byHost.size === 0) {
        this.interactionWatchedBySender.delete(senderId)
      }
    }
    const next = this.getInteractionWatchSummary(hostId, remoteAddr)
    return {
      ...next,
      probeChanged:
        next.stillWatched && prev.probeUnreported !== next.probeUnreported,
    }
  }

  getInteractionWatchedForHost(
    hostId: RemoteHostId,
  ): Array<{ remoteAddress: string; probeUnreported: boolean }> {
    const merged = new Map<string, boolean>()
    for (const byHost of this.interactionWatchedBySender.values()) {
      const map = byHost.get(hostId)
      if (!map) continue
      for (const [addr, probe] of map) {
        merged.set(addr, Boolean(merged.get(addr) || probe))
      }
    }
    return [...merged.entries()].map(([remoteAddress, probeUnreported]) => ({
      remoteAddress,
      probeUnreported,
    }))
  }

  trackSubagentWatch(
    senderId: number,
    hostId: RemoteHostId,
    input: HerdrWatchSubagentInput,
  ): void {
    const key = `${input.terminal}\0${input.subagentId}`
    let byHost = this.subagentWatchedBySender.get(senderId)
    if (!byHost) {
      byHost = new Map()
      this.subagentWatchedBySender.set(senderId, byHost)
    }
    let map = byHost.get(hostId)
    if (!map) {
      map = new Map()
      byHost.set(hostId, map)
    }
    map.set(key, input)
  }

  untrackSubagentWatch(
    senderId: number,
    hostId: RemoteHostId,
    remoteAddr: string,
    subagentId?: string,
  ): Array<{ remoteAddress: string; subagentId: string }> {
    const byHost = this.subagentWatchedBySender.get(senderId)
    const map = byHost?.get(hostId)
    const removed: Array<{ remoteAddress: string; subagentId: string }> = []
    if (map) {
      for (const [k, v] of [...map.entries()]) {
        if (v.terminal !== remoteAddr) continue
        if (subagentId !== undefined && v.subagentId !== subagentId) continue
        map.delete(k)
        removed.push({ remoteAddress: v.terminal, subagentId: v.subagentId })
      }
      if (map.size === 0) byHost?.delete(hostId)
      if (byHost && byHost.size === 0) {
        this.subagentWatchedBySender.delete(senderId)
      }
    }
    return removed.filter(
      (item) =>
        !this.isAnySenderWatchingSubagent(
          hostId,
          item.remoteAddress,
          item.subagentId,
        ),
    )
  }

  private isAnySenderWatchingSubagent(
    hostId: RemoteHostId,
    remoteAddr: string,
    subagentId: string,
  ): boolean {
    const key = `${remoteAddr}\0${subagentId}`
    for (const byHost of this.subagentWatchedBySender.values()) {
      if (byHost.get(hostId)?.has(key)) return true
    }
    return false
  }

  getSubagentWatchedForHost(hostId: RemoteHostId): HerdrWatchSubagentInput[] {
    const merged = new Map<string, HerdrWatchSubagentInput>()
    for (const byHost of this.subagentWatchedBySender.values()) {
      const map = byHost.get(hostId)
      if (!map) continue
      for (const [key, item] of map) {
        const existing = merged.get(key)
        if (!existing) {
          merged.set(key, item)
        } else if (
          item.limit !== undefined &&
          (existing.limit === undefined || item.limit > existing.limit)
        ) {
          merged.set(key, { ...existing, limit: item.limit })
        }
      }
    }
    return [...merged.values()]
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
    for (const byHost of this.interactionWatchedBySender.values()) {
      byHost.delete(hostId)
    }
    for (const byHost of this.subagentWatchedBySender.values()) {
      byHost.delete(hostId)
    }
    for (const byHost of this.draftsBySender.values()) byHost.delete(hostId)
    for (const [senderId, active] of [...this.activeBySender.entries()]) {
      if (active.hostId === hostId) this.activeBySender.delete(senderId)
    }
  }

  closeSender(senderId: number): {
    unwatchTargets: Array<{ hostId: RemoteHostId; remoteAddress: string }>
    unwatchInteractionTargets: Array<{
      hostId: RemoteHostId
      remoteAddress: string
    }>
    updateInteractionTargets: Array<{
      hostId: RemoteHostId
      remoteAddress: string
      probeUnreported: boolean
    }>
    unwatchSubagentTargets: Array<{
      hostId: RemoteHostId
      remoteAddress: string
      subagentId: string
    }>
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
    const unwatchInteractionTargets: Array<{
      hostId: RemoteHostId
      remoteAddress: string
    }> = []
    const updateInteractionTargets: Array<{
      hostId: RemoteHostId
      remoteAddress: string
      probeUnreported: boolean
    }> = []
    const intWatched = this.interactionWatchedBySender.get(senderId)
    if (intWatched) {
      const entries: Array<{ hostId: RemoteHostId; remoteAddress: string }> = []
      for (const [hostId, map] of intWatched) {
        for (const remoteAddress of map.keys()) {
          entries.push({ hostId, remoteAddress })
        }
      }
      for (const { hostId, remoteAddress } of entries) {
        const res = this.untrackInteractionWatch(
          senderId,
          hostId,
          remoteAddress,
        )
        if (!res.stillWatched) {
          unwatchInteractionTargets.push({ hostId, remoteAddress })
        } else if (res.probeChanged) {
          updateInteractionTargets.push({
            hostId,
            remoteAddress,
            probeUnreported: res.probeUnreported,
          })
        }
      }
    }
    const unwatchSubagentTargets: Array<{
      hostId: RemoteHostId
      remoteAddress: string
      subagentId: string
    }> = []
    const subWatched = this.subagentWatchedBySender.get(senderId)
    if (subWatched) {
      this.subagentWatchedBySender.delete(senderId)
      for (const [hostId, map] of subWatched) {
        for (const item of map.values()) {
          if (
            !this.isAnySenderWatchingSubagent(
              hostId,
              item.terminal,
              item.subagentId,
            )
          ) {
            unwatchSubagentTargets.push({
              hostId,
              remoteAddress: item.terminal,
              subagentId: item.subagentId,
            })
          }
        }
      }
    }
    const affectedActiveHost = this.setActive(senderId, null)
    const prevDrafts = this.draftsBySender.get(senderId)
    const affectedDraftHosts = prevDrafts ? [...prevDrafts.keys()] : []
    if (prevDrafts) this.draftsBySender.delete(senderId)
    return {
      unwatchTargets,
      unwatchInteractionTargets,
      updateInteractionTargets,
      unwatchSubagentTargets,
      affectedActiveHost,
      affectedDraftHosts,
    }
  }

  clear(): void {
    this.watchedBySender.clear()
    this.interactionWatchedBySender.clear()
    this.subagentWatchedBySender.clear()
    this.draftsBySender.clear()
    this.activeBySender.clear()
    this.sideChatByRequestId.clear()
    this.sideChatByThread.clear()
  }
}
