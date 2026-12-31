/**
 * Electron-free `bridge:<hostId>:` virtualization proxy for Herdr IPC,
 * Workspace Inspector (`request.target`), binary PTY attach/control,
 * `vela.project`-only `HerdrSnapshot` overlay, and remote live event fan-out.
 *
 * Stateless `by-terminal` and `local-only` requests route automatically from
 * `herdrRpcContract` / `workspaceRpcContract` metadata via `contract-router.ts`;
 * only genuinely stateful/streaming/overlay methods live in the compile-time
 * exhaustive `Record<HerdrCustomRoutingMethod, TerminalCustomHandler>` table.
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
  type HerdrCustomRoutingMethod,
  herdrRpcContract,
} from '../../shared/protocol/herdr-contract.ts'
import { workspaceRpcContract } from '../../shared/protocol/workspace-contract.ts'
import type { RemoteHostId } from '../../shared/remote-hosts.ts'
import type { HerdrIpcSender } from '../herdr/ipc-dispatch.ts'
import { isRecord } from '../herdr/model.ts'
import type { HerdrRuntime } from '../herdr/runtime.ts'
import { RemoteAttachRegistry } from './attach-proxy.ts'
import {
  dispatchTerminalContractRequest,
  requireConnectedRemoteHost,
  resolveBridgeAddressTarget,
  type TerminalCustomHandler,
} from './contract-router.ts'
import { RemoteHerdrSenderState } from './herdr-sender-state.ts'
import type { RemoteHostRegistry } from './registry.ts'
import {
  applyHerdrResponseRewrite,
  createRegistryClientBinder,
  overlayRemoteProjectSnapshot,
  prefixRemoteTerminalAddress,
  type RemoteHostSnapshotEntry,
} from './snapshot-overlay.ts'

export type RemoteHerdrProxyOptions = {
  registry: RemoteHostRegistry
  onError?: (context: string, error: Error) => void
  reconnectRetryBaseMs?: number
  reconnectRetryMaxMs?: number
  reconnectRetryMaxAttempts?: number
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

type PendingHostReplay = {
  watched: Set<string>
  drafts: boolean
  active: boolean
  inFlight: boolean
  attempts: number
  timer: ReturnType<typeof setTimeout> | null
}

type BoundRemoteState = {
  wasConnected: boolean
  hadProjectTerminals: boolean
  unsubs: Array<() => void>
  replay: PendingHostReplay
}

const DEFAULT_REPLAY_RETRY_BASE_MS = 500
const DEFAULT_REPLAY_RETRY_MAX_MS = 8_000
const DEFAULT_REPLAY_RETRY_MAX_ATTEMPTS = 5

function hasProjectTerminals(snapshot: HerdrSnapshot | null): boolean {
  return Boolean(
    snapshot?.terminals.some((t) =>
      Boolean(t.labels[PROJECT_LABEL_KEY]?.trim()),
    ) ||
      (snapshot?.sleeping && Object.keys(snapshot.sleeping).length > 0),
  )
}

export function createRemoteHerdrProxy(
  options: RemoteHerdrProxyOptions,
): RemoteHerdrProxy {
  const { registry } = options
  const retryBaseMs = Math.max(
    10,
    options.reconnectRetryBaseMs ?? DEFAULT_REPLAY_RETRY_BASE_MS,
  )
  const retryMaxMs = Math.max(
    retryBaseMs,
    options.reconnectRetryMaxMs ?? DEFAULT_REPLAY_RETRY_MAX_MS,
  )
  const retryMaxAttempts = Math.max(
    1,
    Math.trunc(
      options.reconnectRetryMaxAttempts ?? DEFAULT_REPLAY_RETRY_MAX_ATTEMPTS,
    ),
  )
  const attachRegistry = new RemoteAttachRegistry()
  const senderState = new RemoteHerdrSenderState()
  const hostEntries = new Map<RemoteHostId, BoundRemoteState>()

  const listeners = {
    overlay: new Set<() => void>(),
    transcript: new Set<(state: HerdrTranscriptState<Message>) => void>(),
    livePreview: new Set<(preview: HerdrLivePreview) => void>(),
    replySuggestions: new Set<(state: HerdrReplySuggestionsState) => void>(),
    stepSummary: new Set<(update: HerdrStepSummaryUpdate) => void>(),
  }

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
    for (const listener of [...listeners.overlay]) {
      try {
        listener()
      } catch (error) {
        emitError('herdr-proxy:overlay', error)
      }
    }
  }

  const bindPrefixed =
    <T extends { terminal: string }>(
      hostId: RemoteHostId,
      label: string,
      targetSet: Set<(payload: T) => void>,
    ) =>
    (payload: T): void => {
      if (disposed) return
      const prefixed: T = {
        ...payload,
        terminal: prefixRemoteTerminalAddress(hostId, payload.terminal),
      }
      for (const listener of [...targetSet]) {
        try {
          listener(prefixed)
        } catch (error) {
          emitError(`herdr-proxy:${label}`, error)
        }
      }
    }

  const subscribeSet = <T>(set: Set<T>, listener: T): (() => void) => {
    if (disposed) return () => {}
    set.add(listener)
    return () => {
      set.delete(listener)
    }
  }

  const sendBestEffort = (
    hostId: RemoteHostId,
    payload: Record<string, unknown>,
    errorContext?: string,
  ): Promise<void> => {
    const client = registry.getClient(hostId)
    if (!client?.isConnected()) return Promise.resolve()
    return client
      .request('herdr', payload)
      .then(() => {})
      .catch((error) => {
        if (errorContext) emitError(errorContext, error)
      })
  }

  const syncHostActive = (hostId: RemoteHostId): void => {
    void sendBestEffort(hostId, {
      method: 'setActiveTerminal',
      terminal: senderState.getLatestActiveForHost(hostId),
    })
  }

  const clearHostReplayTimer = (replay: PendingHostReplay): void => {
    if (replay.timer !== null) {
      clearTimeout(replay.timer)
      replay.timer = null
    }
  }

  const resetHostReplay = (replay: PendingHostReplay): void => {
    clearHostReplayTimer(replay)
    replay.watched.clear()
    replay.drafts = false
    replay.active = false
    replay.attempts = 0
  }

  const hasPendingReplay = (replay: PendingHostReplay): boolean =>
    replay.watched.size > 0 || replay.drafts || replay.active

  const emitPrefixedTranscript = (
    hostId: RemoteHostId,
    state: HerdrTranscriptState<Message>,
  ): void => {
    bindPrefixed(hostId, 'transcript', listeners.transcript)(state)
  }

  const flushHostReplay = async (hostId: RemoteHostId): Promise<void> => {
    const entry = hostEntries.get(hostId)
    if (!entry || disposed) return
    const { replay } = entry
    if (replay.inFlight || !hasPendingReplay(replay)) return
    const client = registry.getClient(hostId)
    if (!client?.isConnected()) return

    replay.inFlight = true
    replay.attempts += 1
    clearHostReplayTimer(replay)

    try {
      const currentWatched = new Set(senderState.getWatchedForHost(hostId))
      for (const addr of [...replay.watched]) {
        if (!currentWatched.has(addr)) replay.watched.delete(addr)
      }

      const tasks: Promise<void>[] = []

      for (const remoteAddr of [...replay.watched]) {
        tasks.push(
          client
            .request<HerdrTranscriptState<Message>>('herdr', {
              method: 'getTranscript',
              terminal: remoteAddr,
              watch: true,
            })
            .then((state) => {
              if (disposed || hostEntries.get(hostId) !== entry) return
              if (state && typeof state === 'object' && !state.error) {
                replay.watched.delete(remoteAddr)
                emitPrefixedTranscript(hostId, state)
              }
            })
            .catch((error) => {
              emitError(`herdr-proxy:rewatch:${hostId}`, error)
            }),
        )
      }

      if (replay.drafts) {
        const drafts = senderState.getDraftsForHost(hostId)
        if (drafts.length === 0) {
          replay.drafts = false
        } else {
          tasks.push(
            client
              .request('herdr', {
                method: 'setDraftTerminals',
                terminals: drafts,
              })
              .then(() => {
                if (hostEntries.get(hostId) === entry) replay.drafts = false
              })
              .catch((error) => {
                emitError(`herdr-proxy:redraft:${hostId}`, error)
              }),
          )
        }
      }

      if (replay.active) {
        const activeAddr = senderState.getLatestActiveForHost(hostId)
        if (activeAddr === null) {
          replay.active = false
        } else {
          tasks.push(
            client
              .request('herdr', {
                method: 'setActiveTerminal',
                terminal: activeAddr,
              })
              .then(() => {
                if (hostEntries.get(hostId) === entry) replay.active = false
              })
              .catch((error) => {
                emitError(`herdr-proxy:reactive:${hostId}`, error)
              }),
          )
        }
      }

      await Promise.all(tasks)
    } finally {
      replay.inFlight = false
    }

    if (disposed || hostEntries.get(hostId) !== entry) return
    if (!hasPendingReplay(replay)) {
      replay.attempts = 0
      return
    }
    const stillClient = registry.getClient(hostId)
    if (!stillClient?.isConnected() || replay.attempts >= retryMaxAttempts) {
      return
    }
    const delayMs = Math.min(
      retryMaxMs,
      retryBaseMs * 2 ** (replay.attempts - 1),
    )
    clearHostReplayTimer(replay)
    replay.timer = setTimeout(() => {
      replay.timer = null
      void flushHostReplay(hostId)
    }, delayMs)
    replay.timer.unref?.()
  }

  const replayHostState = (hostId: RemoteHostId): void => {
    const entry = hostEntries.get(hostId)
    if (!entry) return
    const { replay } = entry
    clearHostReplayTimer(replay)
    replay.attempts = 0
    for (const remoteAddr of senderState.getWatchedForHost(hostId)) {
      replay.watched.add(remoteAddr)
    }
    replay.drafts = senderState.getDraftsForHost(hostId).length > 0
    replay.active = senderState.getLatestActiveForHost(hostId) !== null
    void flushHostReplay(hostId)
  }

  const clientBinder = createRegistryClientBinder<BoundRemoteState>(registry, {
    bind: (hostId, client) => {
      const entry: BoundRemoteState = {
        wasConnected: client.isConnected(),
        hadProjectTerminals:
          client.isConnected() && hasProjectTerminals(client.getSnapshot()),
        unsubs: [],
        replay: {
          watched: new Set(),
          drafts: false,
          active: false,
          inFlight: false,
          attempts: 0,
          timer: null,
        },
      }
      hostEntries.set(hostId, entry)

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
            clearHostReplayTimer(entry.replay)
            attachRegistry.closeHost(
              hostId,
              status.error ?? 'Remote host disconnected',
            )
            senderState.clearSideChatsForHost(hostId)
            if (entry.hadProjectTerminals) {
              entry.hadProjectTerminals = false
              notifyOverlayChanged()
            }
          } else if (!entry.wasConnected && nowConnected) {
            entry.wasConnected = true
            replayHostState(hostId)
            if (hasProjectTerminals(client.getSnapshot())) {
              entry.hadProjectTerminals = true
              notifyOverlayChanged()
            }
          }
        }),
        client.on('attach', ({ streamId, event }) => {
          attachRegistry.handleRemoteAttachEvent(hostId, streamId, event)
        }),
        client.on(
          'transcript',
          bindPrefixed(hostId, 'transcript', listeners.transcript),
        ),
        client.on(
          'livePreview',
          bindPrefixed(hostId, 'livePreview', listeners.livePreview),
        ),
        client.on(
          'replySuggestions',
          bindPrefixed(hostId, 'replySuggestions', listeners.replySuggestions),
        ),
        client.on(
          'stepSummary',
          bindPrefixed(hostId, 'stepSummary', listeners.stepSummary),
        ),
      )

      if (entry.hadProjectTerminals) notifyOverlayChanged()
      return entry
    },
    unbind: (hostId, entry, reason) => {
      resetHostReplay(entry.replay)
      hostEntries.delete(hostId)
      for (const unsub of entry.unsubs) unsub()
      attachRegistry.closeHost(hostId, reason)
      senderState.unbindHost(hostId)
      if (entry.hadProjectTerminals) notifyOverlayChanged()
    },
  })

  const overlaySnapshot = (localSnapshot: HerdrSnapshot): HerdrSnapshot => {
    if (disposed) return localSnapshot
    clientBinder.sync()
    const remoteEntries: RemoteHostSnapshotEntry[] = []
    for (const summary of registry.listSummaries()) {
      const client = registry.getClient(summary.id)
      const snap = client?.isConnected() ? client.getSnapshot() : null
      if (snap) remoteEntries.push({ hostId: summary.id, snapshot: snap })
    }
    return overlayRemoteProjectSnapshot(localSnapshot, remoteEntries)
  }

  const forwardTrackedSideChat = async (
    map: Map<string, RemoteHostId>,
    keyField: 'requestId' | 'thread',
    request: Record<string, unknown>,
    dispatchLocal: (req: unknown) => Promise<unknown>,
  ): Promise<unknown> => {
    const key =
      isRecord(request.input) && typeof request.input[keyField] === 'string'
        ? (request.input[keyField] as string)
        : null
    const hostId = key ? map.get(key) : undefined
    if (!hostId) return await dispatchLocal(request)
    map.delete(key!)
    const client = registry.getClient(hostId)
    if (client?.isConnected()) await client.request('herdr', request)
    return undefined
  }

  const resolveConnectedTarget = (rawAddress: unknown) => {
    const target = resolveBridgeAddressTarget(registry, rawAddress)
    if (!target) return null
    const { client } = requireConnectedRemoteHost(
      registry,
      target.hostId,
      clientBinder.sync,
    )
    return { ...target, client }
  }

  const customHandlers: Readonly<
    Record<HerdrCustomRoutingMethod, TerminalCustomHandler<HerdrIpcSender>>
  > = {
    getSnapshot: async (req, local) =>
      overlaySnapshot((await local(req)) as HerdrSnapshot),

    attach: async (req, local, sender) => {
      if (typeof req.streamId !== 'string' || !isRecord(req.opts))
        return await local(req)
      const resolved = resolveConnectedTarget(req.opts.terminal)
      if (!resolved) return await local(req)
      return await attachRegistry.open(
        resolved.hostId,
        resolved.client,
        sender,
        req.streamId,
        {
          ...(req.opts as unknown as HerdrAttachOptions),
          terminal: resolved.remoteAddress,
        },
      )
    },

    detach: async (req, local, sender) => {
      if (
        typeof req.streamId === 'string' &&
        attachRegistry.hasStream(sender.id, req.streamId)
      ) {
        await attachRegistry.close(sender.id, req.streamId)
        return undefined
      }
      return await local(req)
    },

    setActiveTerminal: async (req, local, sender) => {
      const target = resolveBridgeAddressTarget(registry, req.terminal)
      const prevHost = senderState.setActive(sender.id, target)
      if (target) {
        await local({ method: 'setActiveTerminal', terminal: null })
        if (prevHost && prevHost !== target.hostId) syncHostActive(prevHost)
        await sendBestEffort(target.hostId, {
          method: 'setActiveTerminal',
          terminal: target.remoteAddress,
        })
        return undefined
      }
      if (prevHost) syncHostActive(prevHost)
      return await local(req)
    },

    setDraftTerminals: async (req, local, sender) => {
      if (!Array.isArray(req.terminals)) return await local(req)
      const { localTerminals, affectedHosts } = senderState.updateDrafts(
        sender.id,
        req.terminals,
        (hostId) => registry.hasHost(hostId),
      )
      await Promise.all([
        local({ method: 'setDraftTerminals', terminals: localTerminals }),
        ...affectedHosts.map((hostId) =>
          sendBestEffort(hostId, {
            method: 'setDraftTerminals',
            terminals: senderState.getDraftsForHost(hostId),
          }),
        ),
      ])
      return undefined
    },

    getTranscript: async (req, local, sender) => {
      const resolved = resolveConnectedTarget(req.terminal)
      if (!resolved) return await local(req)
      const isWatch = req.watch === true
      const { hostId, remoteAddress, client } = resolved
      if (isWatch) senderState.trackWatch(sender.id, hostId, remoteAddress)
      try {
        const res = await client.request('herdr', {
          ...req,
          terminal: remoteAddress,
        })
        return applyHerdrResponseRewrite('terminal-field', res, hostId)
      } catch (error) {
        if (isWatch) senderState.untrackWatch(sender.id, hostId, remoteAddress)
        throw error
      }
    },

    unwatchTranscript: async (req, local, sender) => {
      const target = resolveBridgeAddressTarget(registry, req.terminal)
      if (!target) return await local(req)
      const { hostId, remoteAddress } = target
      if (!senderState.untrackWatch(sender.id, hostId, remoteAddress)) {
        hostEntries.get(hostId)?.replay.watched.delete(remoteAddress)
        await sendBestEffort(hostId, { ...req, terminal: remoteAddress })
      }
      return undefined
    },

    askSideChat: async (req, local) => {
      if (!isRecord(req.input)) return await local(req)
      const resolved = resolveConnectedTarget(req.input.terminal)
      if (!resolved) return await local(req)
      const reqId =
        typeof req.input.requestId === 'string' ? req.input.requestId : null
      if (reqId) senderState.sideChatByRequestId.set(reqId, resolved.hostId)
      try {
        const result = await resolved.client.request('herdr', {
          ...req,
          input: { ...req.input, terminal: resolved.remoteAddress },
        })
        if (
          isRecord(result) &&
          result.ok === true &&
          typeof result.thread === 'string'
        ) {
          senderState.sideChatByThread.set(result.thread, resolved.hostId)
        }
        return result
      } finally {
        if (reqId) senderState.sideChatByRequestId.delete(reqId)
      }
    },

    cancelSideChat: (req, local) =>
      forwardTrackedSideChat(
        senderState.sideChatByRequestId,
        'requestId',
        req,
        local,
      ),

    closeSideChat: (req, local) =>
      forwardTrackedSideChat(
        senderState.sideChatByThread,
        'thread',
        req,
        local,
      ),
  }

  const closeSender = (senderId: number): void => {
    attachRegistry.closeSender(senderId)
    const { unwatchTargets, affectedActiveHost, affectedDraftHosts } =
      senderState.closeSender(senderId)
    for (const { hostId, remoteAddress } of unwatchTargets) {
      void sendBestEffort(hostId, {
        method: 'unwatchTranscript',
        terminal: remoteAddress,
      })
    }
    if (affectedActiveHost) syncHostActive(affectedActiveHost)
    for (const hostId of affectedDraftHosts) {
      void sendBestEffort(hostId, {
        method: 'setDraftTerminals',
        terminals: senderState.getDraftsForHost(hostId),
      })
    }
  }

  return {
    attachRegistry,
    overlaySnapshot,
    interceptHerdrRequest: async (sender, request, dispatchLocal) => {
      if (disposed) return await dispatchLocal(request)
      return await dispatchTerminalContractRequest({
        contract: herdrRpcContract,
        scope: 'herdr',
        registry,
        syncBinder: clientBinder.sync,
        request,
        dispatchLocal,
        context: sender,
        rewriteResponse: applyHerdrResponseRewrite,
        customHandlers,
      })
    },
    handleAttachControl: (senderId, payload) =>
      attachRegistry.handleControl(senderId, payload),
    interceptWorkspaceRequest: async (request, dispatchLocal) => {
      if (disposed) return await dispatchLocal(request)
      return await dispatchTerminalContractRequest({
        contract: workspaceRpcContract,
        scope: 'workspace',
        registry,
        syncBinder: clientBinder.sync,
        request,
        dispatchLocal,
        customHandlers: {},
      })
    },
    closeSender,
    subscribeOverlayChanged: (fn) => subscribeSet(listeners.overlay, fn),
    subscribeTranscript: (fn) => subscribeSet(listeners.transcript, fn),
    subscribeLivePreview: (fn) => subscribeSet(listeners.livePreview, fn),
    subscribeReplySuggestions: (fn) =>
      subscribeSet(listeners.replySuggestions, fn),
    subscribeStepSummary: (fn) => subscribeSet(listeners.stepSummary, fn),
    dispose() {
      if (disposed) return
      disposed = true
      for (const entry of hostEntries.values()) resetHostReplay(entry.replay)
      hostEntries.clear()
      clientBinder.dispose()
      attachRegistry.dispose()
      senderState.clear()
      for (const set of Object.values(listeners)) set.clear()
    },
  }
}
