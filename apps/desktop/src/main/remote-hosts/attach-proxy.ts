/**
 * Electron-free per-sender remote binary PTY attach proxy (`RemoteAttachRegistry`)
 * mapping Desktop `HERDR_ATTACH_CONTROL` / `HERDR_ATTACH_EVENT` streams onto
 * `RemoteHostBridgeClient` binary PTY frames (`PTY_FRAME_KIND_IN` / `AUTO_IN` /
 * `OUT`) and JSON `attachControl` / `event: 'attach'` messages.
 *
 * Guarantees unique per-open remote stream IDs (so multiple Desktop windows
 * using `hs-1` never collide on a shared Bridge WS), early-frame queueing
 * before `attach` resolves, and zero-leak cleanup on sender teardown, remote
 * WS disconnect, or `dispose()`.
 */

import type {
  HerdrAttachEvent,
  HerdrAttachInfo,
  HerdrAttachOptions,
} from '../../shared/herdr.ts'
import { validateAttachControlPayload } from '../../shared/protocol/herdr-contract.ts'
import type { HerdrIpcSender } from '../herdr/ipc-dispatch.ts'
import type { RemoteHostBridgeClient } from './bridge-client.ts'
import { rewriteRemoteHerdrTerminal } from './snapshot-overlay.ts'
import type { RemoteHostId } from './types.ts'

const MAX_REMOTE_STREAM_ID_LENGTH = 120

type RemoteAttachEntry = {
  hostId: RemoteHostId
  client: RemoteHostBridgeClient
  sender: HerdrIpcSender
  localStreamId: string
  remoteStreamId: string
  localKey: string
  remoteKey: string
  ready: boolean
  closed: boolean
  earlyEvents: HerdrAttachEvent[]
}

function makeLocalKey(senderId: number, localStreamId: string): string {
  return `${senderId}:${localStreamId}`
}

function makeRemoteKey(hostId: RemoteHostId, remoteStreamId: string): string {
  return `${hostId}:${remoteStreamId}`
}

function allocateRemoteStreamId(
  seq: number,
  senderId: number,
  localStreamId: string,
): string {
  const prefix = `ra-${seq}-${senderId}-`
  const maxSuffix = Math.max(8, MAX_REMOTE_STREAM_ID_LENGTH - prefix.length)
  return `${prefix}${localStreamId.slice(0, maxSuffix)}`
}

export class RemoteAttachRegistry {
  private readonly byLocalKey = new Map<string, RemoteAttachEntry>()
  private readonly byRemoteKey = new Map<string, RemoteAttachEntry>()
  private nextSeq = 1
  private disposed = false

  get activeCount(): number {
    return this.byLocalKey.size
  }

  hasStream(senderId: number, localStreamId: string): boolean {
    return this.byLocalKey.has(makeLocalKey(senderId, localStreamId))
  }

  async open(
    hostId: RemoteHostId,
    client: RemoteHostBridgeClient,
    sender: HerdrIpcSender,
    localStreamId: string,
    remoteOpts: HerdrAttachOptions,
  ): Promise<HerdrAttachInfo> {
    if (this.disposed) {
      throw new Error('Remote attach registry is disposed.')
    }
    const localKey = makeLocalKey(sender.id, localStreamId)
    if (this.byLocalKey.has(localKey)) {
      throw new Error(`Attach stream ${localStreamId} is already open`)
    }
    const remoteStreamId = allocateRemoteStreamId(
      this.nextSeq++,
      sender.id,
      localStreamId,
    )
    const remoteKey = makeRemoteKey(hostId, remoteStreamId)

    const entry: RemoteAttachEntry = {
      hostId,
      client,
      sender,
      localStreamId,
      remoteStreamId,
      localKey,
      remoteKey,
      ready: false,
      closed: false,
      earlyEvents: [],
    }
    this.byLocalKey.set(localKey, entry)
    this.byRemoteKey.set(remoteKey, entry)

    let info: HerdrAttachInfo
    try {
      info = await client.request<HerdrAttachInfo>('herdr', {
        method: 'attach',
        streamId: remoteStreamId,
        opts: remoteOpts,
      })
    } catch (error) {
      this.removeEntry(entry)
      throw error
    }

    if (this.disposed || entry.closed || sender.isDestroyed()) {
      this.removeEntry(entry)
      this.detachRemoteBestEffort(entry)
      throw new Error('Renderer closed before attach completed')
    }

    if (entry.earlyEvents.length === 0) {
      entry.ready = true
    } else {
      queueMicrotask(() => {
        if (entry.closed || this.disposed) return
        while (entry.earlyEvents.length > 0 && !entry.closed) {
          const ev = entry.earlyEvents.shift()!
          this.deliverEvent(entry, ev)
        }
        if (!entry.closed) entry.ready = true
      })
    }

    return {
      ...info,
      streamId: localStreamId,
      terminal: rewriteRemoteHerdrTerminal(info.terminal, hostId),
    }
  }

  /**
   * Routes a `HERDR_ATTACH_CONTROL` payload if its `streamId` is owned by this
   * remote registry. Returns `true` when consumed, `false` to fall through to
   * the local `HerdrAttachRegistry`.
   */
  handleControl(senderId: number, payload: unknown): boolean {
    if (this.disposed) return false
    const control = validateAttachControlPayload(payload)
    if (!control) return false
    const entry = this.byLocalKey.get(makeLocalKey(senderId, control.streamId))
    if (!entry || entry.closed) return false

    switch (control.type) {
      case 'write':
        entry.client.sendPtyInput(
          entry.remoteStreamId,
          control.data,
          control.automatic,
        )
        return true
      case 'resize':
        entry.client.sendAttachControl({
          type: 'resize',
          streamId: entry.remoteStreamId,
          cols: control.cols,
          rows: control.rows,
        })
        return true
      case 'focus':
        entry.client.sendAttachControl({
          type: 'focus',
          streamId: entry.remoteStreamId,
          focused: control.focused,
        })
        return true
      case 'ack':
        entry.client.sendAttachControl({
          type: 'ack',
          streamId: entry.remoteStreamId,
          bytes: control.bytes,
        })
        return true
    }
  }

  /**
   * Receives incoming `client.on('attach', ...)` events (which already include
   * binary `PTY_FRAME_KIND_OUT` frames decoded as `{ type: 'data', data }` plus
   * text `resize`/`mode`/`closed` frames) and relays them to the exact sender.
   */
  handleRemoteAttachEvent(
    hostId: RemoteHostId,
    remoteStreamId: string,
    event: HerdrAttachEvent,
  ): void {
    if (this.disposed) return
    const entry = this.byRemoteKey.get(makeRemoteKey(hostId, remoteStreamId))
    if (!entry || entry.closed) return
    if (!entry.ready) {
      entry.earlyEvents.push(event)
      return
    }
    this.deliverEvent(entry, event)
  }

  async close(senderId: number, localStreamId: string): Promise<void> {
    const entry = this.byLocalKey.get(makeLocalKey(senderId, localStreamId))
    if (!entry) return
    this.removeEntry(entry)
    if (entry.client.isConnected()) {
      await entry.client
        .request('herdr', { method: 'detach', streamId: entry.remoteStreamId })
        .catch(() => {})
    }
  }

  closeSender(senderId: number): void {
    for (const entry of [...this.byLocalKey.values()]) {
      if (entry.sender.id !== senderId) continue
      this.removeEntry(entry)
      this.detachRemoteBestEffort(entry)
    }
  }

  closeHost(hostId: RemoteHostId, reason?: string): void {
    for (const entry of [...this.byLocalKey.values()]) {
      if (entry.hostId !== hostId) continue
      this.removeEntry(entry)
      if (!entry.sender.isDestroyed()) {
        entry.sender.sendEvent(entry.localStreamId, {
          type: 'closed',
          reason: {
            remoteDisconnected: true,
            hostId,
            ...(reason ? { message: reason } : {}),
          },
        })
      }
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const entries = [...this.byLocalKey.values()]
    this.byLocalKey.clear()
    this.byRemoteKey.clear()
    for (const entry of entries) {
      entry.closed = true
      entry.earlyEvents.length = 0
      this.detachRemoteBestEffort(entry)
    }
  }

  private deliverEvent(
    entry: RemoteAttachEntry,
    event: HerdrAttachEvent,
  ): void {
    if (entry.closed) return
    if (entry.sender.isDestroyed()) {
      this.removeEntry(entry)
      this.detachRemoteBestEffort(entry)
      return
    }
    if (event.type === 'closed') {
      this.removeEntry(entry)
    }
    entry.sender.sendEvent(entry.localStreamId, event)
  }

  private removeEntry(entry: RemoteAttachEntry): void {
    entry.closed = true
    entry.earlyEvents.length = 0
    if (this.byLocalKey.get(entry.localKey) === entry) {
      this.byLocalKey.delete(entry.localKey)
    }
    if (this.byRemoteKey.get(entry.remoteKey) === entry) {
      this.byRemoteKey.delete(entry.remoteKey)
    }
  }

  private detachRemoteBestEffort(entry: RemoteAttachEntry): void {
    if (!entry.client.isConnected()) return
    void entry.client
      .request('herdr', { method: 'detach', streamId: entry.remoteStreamId })
      .catch(() => {})
  }
}
