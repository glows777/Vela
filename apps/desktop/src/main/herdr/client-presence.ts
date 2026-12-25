/**
 * Per-client presence tracking for `HerdrRuntime`: active viewed terminals,
 * GUI Composer draft presence, and refcounted transcript subscriptions.
 */

import type { Message } from '../../shared/bridge.ts'
import type { HerdrTranscriptState } from '../../shared/herdr.ts'

export class HerdrClientPresence {
  private readonly watchedByClient = new Map<number, Map<string, number>>()
  private readonly watchersByAddress = new Map<string, Set<number>>()
  private readonly activeTerminalByClient = new Map<number, string>()
  private readonly draftTerminalsByClient = new Map<number, Set<string>>()
  private nextWatchToken = 0

  setActiveTerminal(senderId: number, address: string | null): void {
    if (address === null) {
      this.activeTerminalByClient.delete(senderId)
    } else {
      this.activeTerminalByClient.set(senderId, address)
    }
  }

  setDraftTerminals(senderId: number, terminals: readonly string[]): void {
    if (terminals.length === 0) {
      this.draftTerminalsByClient.delete(senderId)
      return
    }
    this.draftTerminalsByClient.set(senderId, new Set(terminals))
  }

  activeTerminals(): Iterable<string> {
    return this.activeTerminalByClient.values()
  }

  isViewed(
    address: string,
    hasActiveAttach: (address: string) => boolean,
  ): boolean {
    for (const active of this.activeTerminalByClient.values()) {
      if (active === address) return true
    }
    if (this.watchersByAddress.has(address)) return true
    return hasActiveAttach(address)
  }

  hasGuiDraft(address: string): boolean {
    for (const drafts of this.draftTerminalsByClient.values()) {
      if (drafts.has(address)) return true
    }
    return false
  }

  unwatchTranscript(
    clientId: number,
    address: string,
    onLastUnwatched: (address: string) => void,
  ): void {
    const addresses = this.watchedByClient.get(clientId)
    if (!addresses?.delete(address)) return
    if (addresses.size === 0) this.watchedByClient.delete(clientId)

    const clients = this.watchersByAddress.get(address)
    if (!clients) return
    clients.delete(clientId)
    if (clients.size === 0) {
      this.watchersByAddress.delete(address)
      onLastUnwatched(address)
    }
  }

  async watchTranscript(
    clientId: number,
    address: string,
    load: () => Promise<HerdrTranscriptState<Message>>,
    onLastUnwatched: (address: string) => void,
  ): Promise<HerdrTranscriptState<Message>> {
    let addresses = this.watchedByClient.get(clientId)
    if (!addresses) {
      addresses = new Map()
      this.watchedByClient.set(clientId, addresses)
    }
    const existingToken = addresses.get(address)
    const registrationToken =
      existingToken === undefined ? ++this.nextWatchToken : undefined
    if (registrationToken !== undefined) {
      addresses.set(address, registrationToken)
    }

    let clients = this.watchersByAddress.get(address)
    if (!clients) {
      clients = new Set()
      this.watchersByAddress.set(address, clients)
    }
    clients.add(clientId)

    try {
      return await load()
    } catch (error) {
      if (
        registrationToken !== undefined &&
        this.watchedByClient.get(clientId)?.get(address) === registrationToken
      ) {
        this.unwatchTranscript(clientId, address, onLastUnwatched)
      }
      throw error
    }
  }

  disconnectClient(
    senderId: number,
    onLastUnwatched: (address: string) => void,
  ): boolean {
    const activeChanged = this.activeTerminalByClient.delete(senderId)
    this.draftTerminalsByClient.delete(senderId)
    const addresses = this.watchedByClient.get(senderId)
    if (addresses) {
      this.watchedByClient.delete(senderId)
      for (const address of addresses.keys()) {
        const clients = this.watchersByAddress.get(address)
        if (!clients) continue
        clients.delete(senderId)
        if (clients.size === 0) {
          this.watchersByAddress.delete(address)
          onLastUnwatched(address)
        }
      }
    }
    return activeChanged
  }

  pruneMissing(
    liveAddresses: ReadonlySet<string>,
    hasPendingMissGrace: (address: string) => boolean,
    onLastUnwatched: (address: string) => void,
  ): boolean {
    for (const address of [...this.watchersByAddress.keys()]) {
      if (liveAddresses.has(address) || hasPendingMissGrace(address)) {
        continue
      }
      const clients = this.watchersByAddress.get(address)
      this.watchersByAddress.delete(address)
      if (clients) {
        for (const clientId of clients) {
          const addresses = this.watchedByClient.get(clientId)
          if (!addresses) continue
          addresses.delete(address)
          if (addresses.size === 0) this.watchedByClient.delete(clientId)
        }
      }
      onLastUnwatched(address)
    }
    let activeChanged = false
    for (const [clientId, activeAddress] of [...this.activeTerminalByClient]) {
      if (
        liveAddresses.has(activeAddress) ||
        hasPendingMissGrace(activeAddress)
      ) {
        continue
      }
      this.activeTerminalByClient.delete(clientId)
      activeChanged = true
    }
    return activeChanged
  }

  handleRelaunched(
    oldAddress: string,
    newAddress: string,
  ): { wasViewed: boolean; activeChanged: boolean } {
    let wasViewed = this.watchersByAddress.has(oldAddress)
    let activeChanged = false
    for (const [clientId, active] of [...this.activeTerminalByClient]) {
      if (active !== oldAddress) continue
      this.activeTerminalByClient.set(clientId, newAddress)
      wasViewed = true
      activeChanged = true
    }
    for (const drafts of this.draftTerminalsByClient.values()) {
      if (drafts.delete(oldAddress)) {
        drafts.add(newAddress)
      }
    }
    return { wasViewed, activeChanged }
  }

  clearActive(): void {
    this.activeTerminalByClient.clear()
  }

  clearAll(): void {
    this.watchedByClient.clear()
    this.watchersByAddress.clear()
    this.activeTerminalByClient.clear()
    this.draftTerminalsByClient.clear()
  }
}
