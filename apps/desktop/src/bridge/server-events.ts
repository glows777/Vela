/**
 * Runtime event fan-out (snapshot/delta, transcript, live preview), stale client
 * subscription pruning, and WebSocket heartbeat loop for the Host Bridge.
 */

import type { HerdrRuntime } from '../main/herdr/runtime.ts'
import type { HerdrSnapshot } from '../shared/herdr.ts'
import { diffHerdrSnapshot } from '../shared/herdr-snapshot-delta.ts'
import type { BridgeWebhookNotifier } from './notify-webhook.ts'
import { type ConnectedBridgeClient, sendTextSafe } from './server-ws.ts'

export function attachBridgeRuntimeEvents(params: {
  runtime: HerdrRuntime
  clients: Map<number, ConnectedBridgeClient>
  notifier: BridgeWebhookNotifier
  isDisposed: () => boolean
  syncActiveTerminals: () => void
  onError?: (context: string, error: unknown) => void
}): { dispose(): void } {
  const {
    runtime,
    clients,
    notifier,
    isDisposed,
    syncActiveTerminals,
    onError,
  } = params
  let lastFullBroadcastSnapshot: HerdrSnapshot | null = null

  const unsubscribeSnapshot = runtime.subscribeSnapshot(
    (snapshot: HerdrSnapshot) => {
      if (isDisposed()) return
      if (snapshot.connection === 'connected') {
        const liveAddresses = new Set(
          snapshot.terminals.map((terminal) => terminal.address),
        )
        let activeChanged = false
        for (const client of clients.values()) {
          for (const addr of [...client.watchedTerminals.keys()]) {
            if (
              !liveAddresses.has(addr) &&
              !runtime.transcriptService.hasPendingMissGrace(addr)
            ) {
              client.watchedTerminals.delete(addr)
            }
          }
          if (
            client.activeTerminal !== null &&
            !liveAddresses.has(client.activeTerminal) &&
            !runtime.transcriptService.hasPendingMissGrace(
              client.activeTerminal,
            )
          ) {
            client.activeTerminal = null
            activeChanged = true
          }
        }
        if (activeChanged) syncActiveTerminals()
      }
      notifier.observeSnapshot(snapshot)

      if (clients.size === 0) {
        lastFullBroadcastSnapshot = snapshot
        return
      }
      const changedFromLastFull =
        lastFullBroadcastSnapshot === null ||
        diffHerdrSnapshot(lastFullBroadcastSnapshot, snapshot) !== null
      let fullWire: string | undefined
      for (const client of clients.values()) {
        if (client.wantsDelta) {
          client.snapshotSender.push(snapshot)
          continue
        }
        if (!changedFromLastFull) continue
        fullWire ??= JSON.stringify({
          type: 'event',
          event: 'snapshot',
          data: snapshot,
        })
        sendTextSafe(client, fullWire, onError)
      }
      lastFullBroadcastSnapshot = snapshot
    },
  )

  const unsubscribeTranscript = runtime.subscribeTranscript((state) => {
    if (isDisposed() || clients.size === 0) return
    let wire: string | undefined
    for (const client of clients.values()) {
      if (!client.watchedTerminals.has(state.terminal)) continue
      wire ??= JSON.stringify({
        type: 'event',
        event: 'transcript',
        data: state,
      })
      sendTextSafe(client, wire, onError)
    }
  })

  const unsubscribeLivePreview = runtime.subscribeLivePreview((preview) => {
    if (isDisposed() || clients.size === 0) return
    let wire: string | undefined
    for (const client of clients.values()) {
      if (!client.watchedTerminals.has(preview.terminal)) continue
      wire ??= JSON.stringify({
        type: 'event',
        event: 'livePreview',
        data: preview,
      })
      sendTextSafe(client, wire, onError)
    }
  })

  // Seed baseline with initial snapshot so existing blocked prompts never spam on start.
  notifier.observeSnapshot(runtime.client.getSnapshot())

  return {
    dispose() {
      unsubscribeSnapshot()
      unsubscribeTranscript()
      unsubscribeLivePreview()
    },
  }
}

export function startBridgeHeartbeat(params: {
  intervalMs: number
  timeoutMs: number
  clients: Map<number, ConnectedBridgeClient>
  isDisposed: () => boolean
  syncConfigFromDisk: () => void
  cleanupClient: (clientId: number) => void
  onError?: (context: string, error: unknown) => void
}): { dispose(): void } {
  const {
    intervalMs,
    timeoutMs,
    clients,
    isDisposed,
    syncConfigFromDisk,
    cleanupClient,
    onError,
  } = params
  let timer: ReturnType<typeof setInterval> | undefined
  if (intervalMs > 0) {
    timer = setInterval(() => {
      if (isDisposed()) return
      syncConfigFromDisk()
      const now = Date.now()
      for (const client of [...clients.values()]) {
        if (now - client.lastSeenMs > timeoutMs) {
          try {
            client.ws.terminate()
          } catch {
            // Ignore terminate errors on already-broken sockets.
          }
          cleanupClient(client.id)
          continue
        }
        sendTextSafe(client, '{"type":"ping"}', onError)
      }
    }, intervalMs)
    timer.unref?.()
  }
  return {
    dispose() {
      if (timer !== undefined) {
        clearInterval(timer)
        timer = undefined
      }
    },
  }
}
