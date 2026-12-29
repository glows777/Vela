/**
 * Electron-free `bridge:<hostId>:` virtualization proxy for Herdr IPC,
 * Workspace Inspector (`request.target`), binary PTY attach/control,
 * `vela.project`-only `HerdrSnapshot` overlay, and remote live event fan-out.
 */

import type { Message } from '../../shared/bridge-messages.ts'
import type {
  HerdrAttachOptions,
  HerdrLivePreview,
  HerdrReplySuggestionsState,
  HerdrSnapshot,
  HerdrStepSummaryUpdate,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import { PROJECT_LABEL_KEY } from '../../shared/projects.ts'
import {
  isBridgeTerminalAddress,
  parseBridgeTerminalAddress,
  type RemoteHostId,
} from '../../shared/remote-hosts.ts'
import type { HerdrIpcSender } from '../herdr/ipc-dispatch.ts'
import { isRecord } from '../herdr/model.ts'
import type { HerdrRuntime } from '../herdr/runtime.ts'
import { RemoteAttachRegistry } from './attach-proxy.ts'
import {
  RemoteBridgeClientError,
  type RemoteHostBridgeClient,
} from './bridge-client.ts'
import type { RemoteHostRegistry } from './registry.ts'
import {
  createRegistryClientBinder,
  overlayRemoteProjectSnapshot,
  prefixRemoteTerminalAddress,
  type RemoteHostSnapshotEntry,
  rewriteRemoteHerdrResponse,
} from './snapshot-overlay.ts'

export type RemoteHerdrProxyOptions = {
  registry: RemoteHostRegistry
  onError?: (context: string, error: Error) => void
}

export type RemoteHerdrProxy = Pick<
  HerdrRuntime,
  | 'subscribeTranscript'
  | 'subscribeLivePreview'
  | 'subscribeReplySuggestions'
  | 'subscribeStepSummary'
> & {
  readonly attachRegistry: RemoteAttachRegistry
  overlaySnapshot(localSnapshot: HerdrSnapshot): HerdrSnapshot
  interceptHerdrRequest(
    sender: HerdrIpcSender,
    request: unknown,
    dispatchLocal: (req: unknown) => Promise<unknown>,
  ): Promise<unknown>
  handleAttachControl(senderId: number, payload: unknown): boolean
  interceptWorkspaceRequest(
    request: unknown,
    dispatchLocal: (req: unknown) => Promise<unknown>,
  ): Promise<unknown>
  closeSender(senderId: number): void
  subscribeOverlayChanged(listener: () => void): () => void
  dispose(): void
}

type BoundRemoteState = {
  wasConnected: boolean
  hadProjectTerminals: boolean
  unsubs: Array<() => void>
}

function hasProjectTerminals(snapshot: HerdrSnapshot | null): boolean {
  if (!snapshot) return false
  return snapshot.terminals.some((t) =>
    Boolean(t.labels[PROJECT_LABEL_KEY]?.trim()),
  )
}

export function createRemoteHerdrProxy(
  options: RemoteHerdrProxyOptions,
): RemoteHerdrProxy {
  const { registry } = options
  const attachRegistry = new RemoteAttachRegistry()

  const overlayListeners = new Set<() => void>()
  const transcriptListeners = new Set<
    (state: HerdrTranscriptState<Message>) => void
  >()
  const livePreviewListeners = new Set<(preview: HerdrLivePreview) => void>()
  const replySuggestionListeners = new Set<
    (state: HerdrReplySuggestionsState) => void
  >()
  const stepSummaryListeners = new Set<
    (update: HerdrStepSummaryUpdate) => void
  >()

  // Per-sender watch/presence/side-chat tracking for clean disconnect & reconnect.
  const watchedBySender = new Map<number, Map<RemoteHostId, Set<string>>>()
  const activeRemoteBySender = new Map<
    number,
    { hostId: RemoteHostId; remoteAddress: string }
  >()
  const draftsBySender = new Map<number, Map<RemoteHostId, Set<string>>>()
  const sideChatHostByRequestId = new Map<string, RemoteHostId>()
  const sideChatHostByThread = new Map<string, RemoteHostId>()

  let disposed = false

  const emitError = (context: string, error: unknown): void => {
    if (disposed || !options.onError) return
    options.onError(
      context,
      error instanceof Error ? error : new Error(String(error)),
    )
  }

  const notifyOverlayChanged = (): void => {
    if (disposed) return
    for (const listener of [...overlayListeners]) {
      try {
        listener()
      } catch (error) {
        emitError('herdr-proxy:overlay', error)
      }
    }
  }

  const isAnySenderWatching = (
    hostId: RemoteHostId,
    remoteAddr: string,
  ): boolean => {
    for (const byHost of watchedBySender.values()) {
      if (byHost.get(hostId)?.has(remoteAddr)) return true
    }
    return false
  }

  const collectLatestActiveForHost = (hostId: RemoteHostId): string | null => {
    let latest: string | null = null
    for (const active of activeRemoteBySender.values()) {
      if (active.hostId === hostId) latest = active.remoteAddress
    }
    return latest
  }

  const collectDraftsForHost = (hostId: RemoteHostId): string[] => {
    const out = new Set<string>()
    for (const byHost of draftsBySender.values()) {
      const set = byHost.get(hostId)
      if (!set) continue
      for (const addr of set) out.add(addr)
    }
    return [...out]
  }

  const collectWatchedForHost = (hostId: RemoteHostId): string[] => {
    const out = new Set<string>()
    for (const byHost of watchedBySender.values()) {
      const set = byHost.get(hostId)
      if (!set) continue
      for (const addr of set) out.add(addr)
    }
    return [...out]
  }

  const clearHostSideChats = (hostId: RemoteHostId): void => {
    for (const [reqId, mapped] of [...sideChatHostByRequestId.entries()]) {
      if (mapped === hostId) sideChatHostByRequestId.delete(reqId)
    }
    for (const [thread, mapped] of [...sideChatHostByThread.entries()]) {
      if (mapped === hostId) sideChatHostByThread.delete(thread)
    }
  }

  const forwardPrefixedEvent = <T extends { terminal: string }>(
    hostId: RemoteHostId,
    label: string,
    listeners: Set<(payload: T) => void>,
    payload: T,
  ): void => {
    if (disposed) return
    const prefixed: T = {
      ...payload,
      terminal: prefixRemoteTerminalAddress(hostId, payload.terminal),
    }
    for (const listener of [...listeners]) {
      try {
        listener(prefixed)
      } catch (error) {
        emitError(`herdr-proxy:${label}`, error)
      }
    }
  }

  const subscribeSet = <T>(listeners: Set<T>, listener: T): (() => void) => {
    if (disposed) return () => {}
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  const clientBinder = createRegistryClientBinder<BoundRemoteState>(registry, {
    bind: (hostId, client) => {
      const entry: BoundRemoteState = {
        wasConnected: client.isConnected(),
        hadProjectTerminals:
          client.isConnected() && hasProjectTerminals(client.getSnapshot()),
        unsubs: [],
      }

      entry.unsubs.push(
        client.on('snapshot', (snapshot) => {
          if (disposed) return
          const nowHas = hasProjectTerminals(snapshot)
          if (nowHas || entry.hadProjectTerminals) {
            entry.hadProjectTerminals = nowHas
            notifyOverlayChanged()
          }
        }),
        client.on('status', (status) => {
          if (disposed) return
          const nowConnected = status.state === 'connected'
          if (entry.wasConnected && !nowConnected) {
            entry.wasConnected = false
            attachRegistry.closeHost(
              hostId,
              status.error ?? 'Remote host disconnected',
            )
            clearHostSideChats(hostId)
            if (entry.hadProjectTerminals) {
              entry.hadProjectTerminals = false
              notifyOverlayChanged()
            }
          } else if (!entry.wasConnected && nowConnected) {
            entry.wasConnected = true
            for (const remoteAddr of collectWatchedForHost(hostId)) {
              void client
                .request('herdr', {
                  method: 'getTranscript',
                  terminal: remoteAddr,
                  watch: true,
                })
                .catch((err) => emitError(`herdr-proxy:rewatch:${hostId}`, err))
            }
            const drafts = collectDraftsForHost(hostId)
            if (drafts.length > 0) {
              void client
                .request('herdr', {
                  method: 'setDraftTerminals',
                  terminals: drafts,
                })
                .catch((err) => emitError(`herdr-proxy:redraft:${hostId}`, err))
            }
            const activeAddr = collectLatestActiveForHost(hostId)
            if (activeAddr !== null) {
              void client
                .request('herdr', {
                  method: 'setActiveTerminal',
                  terminal: activeAddr,
                })
                .catch((err) =>
                  emitError(`herdr-proxy:reactive:${hostId}`, err),
                )
            }
            if (hasProjectTerminals(client.getSnapshot())) {
              entry.hadProjectTerminals = true
              notifyOverlayChanged()
            }
          }
        }),
        client.on('attach', ({ streamId, event }) => {
          attachRegistry.handleRemoteAttachEvent(hostId, streamId, event)
        }),
        client.on('transcript', (state) =>
          forwardPrefixedEvent(
            hostId,
            'transcript',
            transcriptListeners,
            state,
          ),
        ),
        client.on('livePreview', (preview) =>
          forwardPrefixedEvent(
            hostId,
            'livePreview',
            livePreviewListeners,
            preview,
          ),
        ),
        client.on('replySuggestions', (state) =>
          forwardPrefixedEvent(
            hostId,
            'replySuggestions',
            replySuggestionListeners,
            state,
          ),
        ),
        client.on('stepSummary', (update) =>
          forwardPrefixedEvent(
            hostId,
            'stepSummary',
            stepSummaryListeners,
            update,
          ),
        ),
      )

      if (entry.hadProjectTerminals) notifyOverlayChanged()
      return entry
    },
    unbind: (hostId, entry, reason) => {
      for (const unsub of entry.unsubs) unsub()
      attachRegistry.closeHost(hostId, reason)
      clearHostSideChats(hostId)
      for (const byHost of watchedBySender.values()) byHost.delete(hostId)
      for (const [senderId, active] of [...activeRemoteBySender.entries()]) {
        if (active.hostId === hostId) activeRemoteBySender.delete(senderId)
      }
      for (const byHost of draftsBySender.values()) {
        byHost.delete(hostId)
      }
      if (entry.hadProjectTerminals) notifyOverlayChanged()
    },
  })

  const resolveRegisteredBridgeAddress = (
    rawAddress: unknown,
  ): { hostId: RemoteHostId; remoteAddress: string } | null => {
    if (typeof rawAddress !== 'string') return null
    const parsed = parseBridgeTerminalAddress(rawAddress)
    if (!parsed || !registry.hasHost(parsed.hostId)) return null
    return parsed
  }

  const requireConnectedClient = (
    hostId: RemoteHostId,
  ): RemoteHostBridgeClient => {
    clientBinder.sync()
    const summary = registry.getSummary(hostId)
    const client = registry.getClient(hostId)
    if (!client?.isConnected()) {
      throw new RemoteBridgeClientError(
        'disconnected',
        `Remote host "${summary?.name ?? hostId}" (${hostId}) is not connected.`,
      )
    }
    return client
  }

  const trackWatch = (
    senderId: number,
    hostId: RemoteHostId,
    remoteAddress: string,
  ): void => {
    let byHost = watchedBySender.get(senderId)
    if (!byHost) {
      byHost = new Map()
      watchedBySender.set(senderId, byHost)
    }
    let set = byHost.get(hostId)
    if (!set) {
      set = new Set()
      byHost.set(hostId, set)
    }
    set.add(remoteAddress)
  }

  const untrackWatch = (
    senderId: number,
    hostId: RemoteHostId,
    remoteAddress: string,
  ): boolean => {
    const byHost = watchedBySender.get(senderId)
    const set = byHost?.get(hostId)
    if (!set) return false
    const removed = set.delete(remoteAddress)
    if (set.size === 0) byHost?.delete(hostId)
    if (byHost && byHost.size === 0) watchedBySender.delete(senderId)
    return removed
  }

  const overlaySnapshot = (localSnapshot: HerdrSnapshot): HerdrSnapshot => {
    if (disposed) return localSnapshot
    clientBinder.sync()
    const remoteEntries: RemoteHostSnapshotEntry[] = []
    for (const summary of registry.listSummaries()) {
      const client = registry.getClient(summary.id)
      if (!client?.isConnected()) continue
      const snap = client.getSnapshot()
      if (!snap) continue
      remoteEntries.push({ hostId: summary.id, snapshot: snap })
    }
    return overlayRemoteProjectSnapshot(localSnapshot, remoteEntries)
  }

  const interceptHerdrRequest = async (
    sender: HerdrIpcSender,
    request: unknown,
    dispatchLocal: (req: unknown) => Promise<unknown>,
  ): Promise<unknown> => {
    if (disposed) {
      return await dispatchLocal(request)
    }
    if (!isRecord(request) || typeof request.method !== 'string') {
      return await dispatchLocal(request)
    }
    const method = request.method

    if (method === 'getSnapshot') {
      const localSnap = (await dispatchLocal(request)) as HerdrSnapshot
      return overlaySnapshot(localSnap)
    }

    if (
      method === 'openInHerdr' &&
      typeof request.terminal === 'string' &&
      isBridgeTerminalAddress(request.terminal)
    ) {
      throw new Error(
        'Cannot open a remote host bridge terminal in local Herdr.app',
      )
    }

    if (
      method === 'attach' &&
      typeof request.streamId === 'string' &&
      isRecord(request.opts)
    ) {
      const target = resolveRegisteredBridgeAddress(request.opts.terminal)
      if (target) {
        const client = requireConnectedClient(target.hostId)
        return await attachRegistry.open(
          target.hostId,
          client,
          sender,
          request.streamId,
          {
            ...(request.opts as unknown as HerdrAttachOptions),
            terminal: target.remoteAddress,
          },
        )
      }
      return await dispatchLocal(request)
    }

    if (
      method === 'detach' &&
      typeof request.streamId === 'string' &&
      attachRegistry.hasStream(sender.id, request.streamId)
    ) {
      await attachRegistry.close(sender.id, request.streamId)
      return undefined
    }

    if (method === 'setActiveTerminal') {
      const prevActive = activeRemoteBySender.get(sender.id) ?? null
      const prevHost = prevActive?.hostId ?? null
      const target = resolveRegisteredBridgeAddress(request.terminal)
      if (target) {
        activeRemoteBySender.delete(sender.id)
        activeRemoteBySender.set(sender.id, {
          hostId: target.hostId,
          remoteAddress: target.remoteAddress,
        })
        await dispatchLocal({ method: 'setActiveTerminal', terminal: null })
        if (prevHost && prevHost !== target.hostId) {
          const prevClient = registry.getClient(prevHost)
          if (prevClient?.isConnected()) {
            void prevClient
              .request('herdr', {
                method: 'setActiveTerminal',
                terminal: collectLatestActiveForHost(prevHost),
              })
              .catch(() => {})
          }
        }
        const nextClient = registry.getClient(target.hostId)
        if (nextClient?.isConnected()) {
          await nextClient
            .request('herdr', {
              method: 'setActiveTerminal',
              terminal: target.remoteAddress,
            })
            .catch(() => {})
        }
        return undefined
      }
      if (prevHost) {
        activeRemoteBySender.delete(sender.id)
        const prevClient = registry.getClient(prevHost)
        if (prevClient?.isConnected()) {
          void prevClient
            .request('herdr', {
              method: 'setActiveTerminal',
              terminal: collectLatestActiveForHost(prevHost),
            })
            .catch(() => {})
        }
      }
      return await dispatchLocal(request)
    }

    if (method === 'setDraftTerminals' && Array.isArray(request.terminals)) {
      const localTerminals: unknown[] = []
      const remoteByHost = new Map<RemoteHostId, Set<string>>()
      for (const item of request.terminals) {
        const target = resolveRegisteredBridgeAddress(item)
        if (!target) {
          localTerminals.push(item)
          continue
        }
        let set = remoteByHost.get(target.hostId)
        if (!set) {
          set = new Set()
          remoteByHost.set(target.hostId, set)
        }
        set.add(target.remoteAddress)
      }
      const prevHosts = new Set(draftsBySender.get(sender.id)?.keys() ?? [])
      if (remoteByHost.size > 0) {
        draftsBySender.set(sender.id, remoteByHost)
      } else {
        draftsBySender.delete(sender.id)
      }
      const affectedRemoteHosts = new Set<RemoteHostId>([
        ...prevHosts,
        ...remoteByHost.keys(),
      ])
      await Promise.all([
        dispatchLocal({
          method: 'setDraftTerminals',
          terminals: localTerminals,
        }),
        ...[...affectedRemoteHosts].map(async (hostId) => {
          const client = registry.getClient(hostId)
          if (!client?.isConnected()) return
          const terminals = collectDraftsForHost(hostId)
          await client
            .request('herdr', { method: 'setDraftTerminals', terminals })
            .catch(() => {})
        }),
      ])
      return undefined
    }

    if (
      method === 'cancelSideChat' &&
      isRecord(request.input) &&
      typeof request.input.requestId === 'string'
    ) {
      const hostId = sideChatHostByRequestId.get(request.input.requestId)
      if (hostId) {
        sideChatHostByRequestId.delete(request.input.requestId)
        const client = registry.getClient(hostId)
        if (client?.isConnected()) {
          await client.request('herdr', request)
        }
        return undefined
      }
    }

    if (
      method === 'closeSideChat' &&
      isRecord(request.input) &&
      typeof request.input.thread === 'string'
    ) {
      const hostId = sideChatHostByThread.get(request.input.thread)
      if (hostId) {
        sideChatHostByThread.delete(request.input.thread)
        const client = registry.getClient(hostId)
        if (client?.isConnected()) {
          await client.request('herdr', request)
        }
        return undefined
      }
    }

    // Top-level `terminal` or `address`
    const topTerminal = resolveRegisteredBridgeAddress(request.terminal)
    if (topTerminal) {
      if (method === 'unwatchTranscript') {
        untrackWatch(sender.id, topTerminal.hostId, topTerminal.remoteAddress)
        if (
          !isAnySenderWatching(topTerminal.hostId, topTerminal.remoteAddress)
        ) {
          const client = registry.getClient(topTerminal.hostId)
          if (client?.isConnected()) {
            await client
              .request('herdr', {
                ...request,
                terminal: topTerminal.remoteAddress,
              })
              .catch(() => {})
          }
        }
        return undefined
      }
      const client = requireConnectedClient(topTerminal.hostId)
      const isWatch = method === 'getTranscript' && request.watch === true
      if (isWatch) {
        trackWatch(sender.id, topTerminal.hostId, topTerminal.remoteAddress)
      }
      try {
        const result = await client.request('herdr', {
          ...request,
          terminal: topTerminal.remoteAddress,
        })
        return rewriteRemoteHerdrResponse(method, result, topTerminal.hostId)
      } catch (error) {
        if (isWatch) {
          untrackWatch(sender.id, topTerminal.hostId, topTerminal.remoteAddress)
        }
        throw error
      }
    }

    const topAddress = resolveRegisteredBridgeAddress(request.address)
    if (topAddress) {
      const client = requireConnectedClient(topAddress.hostId)
      const result = await client.request('herdr', {
        ...request,
        address: topAddress.remoteAddress,
      })
      return rewriteRemoteHerdrResponse(method, result, topAddress.hostId)
    }

    // Nested `input.terminal` (resolveApproval, askSideChat, applyModelChange,
    // queues, rewind/branch, scheduled send, snooze, permission mode, getSubagentTranscript)
    if (isRecord(request.input)) {
      const nested = resolveRegisteredBridgeAddress(request.input.terminal)
      if (nested) {
        const client = requireConnectedClient(nested.hostId)
        const forwarded = {
          ...request,
          input: { ...request.input, terminal: nested.remoteAddress },
        }
        const sideChatRequestId =
          method === 'askSideChat' &&
          typeof request.input.requestId === 'string'
            ? request.input.requestId
            : null
        if (sideChatRequestId) {
          sideChatHostByRequestId.set(sideChatRequestId, nested.hostId)
        }
        try {
          const result = await client.request('herdr', forwarded)
          if (
            method === 'askSideChat' &&
            isRecord(result) &&
            result.ok === true &&
            typeof result.thread === 'string'
          ) {
            sideChatHostByThread.set(result.thread, nested.hostId)
          }
          return rewriteRemoteHerdrResponse(method, result, nested.hostId)
        } finally {
          if (sideChatRequestId) {
            sideChatHostByRequestId.delete(sideChatRequestId)
          }
        }
      }
    }

    return await dispatchLocal(request)
  }

  const interceptWorkspaceRequest = async (
    request: unknown,
    dispatchLocal: (req: unknown) => Promise<unknown>,
  ): Promise<unknown> => {
    if (
      !disposed &&
      isRecord(request) &&
      isRecord(request.target) &&
      request.target.kind === 'herdr'
    ) {
      const parsed = resolveRegisteredBridgeAddress(request.target.address)
      if (parsed) {
        const client = requireConnectedClient(parsed.hostId)
        return await client.request('workspace', {
          ...request,
          target: { ...request.target, address: parsed.remoteAddress },
        })
      }
    }
    return await dispatchLocal(request)
  }

  const closeSender = (senderId: number): void => {
    attachRegistry.closeSender(senderId)

    const watched = watchedBySender.get(senderId)
    if (watched) {
      watchedBySender.delete(senderId)
      for (const [hostId, addrs] of watched) {
        const client = registry.getClient(hostId)
        if (!client?.isConnected()) continue
        for (const remoteAddr of addrs) {
          if (!isAnySenderWatching(hostId, remoteAddr)) {
            void client
              .request('herdr', {
                method: 'unwatchTranscript',
                terminal: remoteAddr,
              })
              .catch(() => {})
          }
        }
      }
    }

    const prevActive = activeRemoteBySender.get(senderId)
    if (prevActive) {
      activeRemoteBySender.delete(senderId)
      const client = registry.getClient(prevActive.hostId)
      if (client?.isConnected()) {
        void client
          .request('herdr', {
            method: 'setActiveTerminal',
            terminal: collectLatestActiveForHost(prevActive.hostId),
          })
          .catch(() => {})
      }
    }

    const prevDrafts = draftsBySender.get(senderId)
    if (prevDrafts) {
      draftsBySender.delete(senderId)
      for (const hostId of prevDrafts.keys()) {
        const client = registry.getClient(hostId)
        if (client?.isConnected()) {
          const remaining = collectDraftsForHost(hostId)
          void client
            .request('herdr', {
              method: 'setDraftTerminals',
              terminals: remaining,
            })
            .catch(() => {})
        }
      }
    }
  }

  return {
    attachRegistry,
    overlaySnapshot,
    interceptHerdrRequest,
    handleAttachControl: (senderId, payload) =>
      attachRegistry.handleControl(senderId, payload),
    interceptWorkspaceRequest,
    closeSender,
    subscribeOverlayChanged: (listener) =>
      subscribeSet(overlayListeners, listener),
    subscribeTranscript: (listener) =>
      subscribeSet(transcriptListeners, listener),
    subscribeLivePreview: (listener) =>
      subscribeSet(livePreviewListeners, listener),
    subscribeReplySuggestions: (listener) =>
      subscribeSet(replySuggestionListeners, listener),
    subscribeStepSummary: (listener) =>
      subscribeSet(stepSummaryListeners, listener),
    dispose() {
      if (disposed) return
      disposed = true
      clientBinder.dispose()
      attachRegistry.dispose()
      watchedBySender.clear()
      activeRemoteBySender.clear()
      draftsBySender.clear()
      sideChatHostByRequestId.clear()
      sideChatHostByThread.clear()
      overlayListeners.clear()
      transcriptListeners.clear()
      livePreviewListeners.clear()
      replySuggestionListeners.clear()
      stepSummaryListeners.clear()
    },
  }
}
