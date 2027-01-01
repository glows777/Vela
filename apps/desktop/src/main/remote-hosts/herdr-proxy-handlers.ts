/**
 * Custom-routed Herdr RPC handler table for `createRemoteHerdrProxy`
 * (compile-time exhaustive against `HerdrCustomRoutingMethod`).
 * Strictly Electron-free.
 */

import type {
  HerdrAttachOptions,
  HerdrSnapshot,
  HerdrWatchSubagentInput,
} from '../../shared/herdr.ts'
import type { HerdrCustomRoutingMethod } from '../../shared/protocol/herdr-contract.ts'
import type { RemoteHostId } from '../../shared/remote-hosts.ts'
import type { HerdrIpcSender } from '../herdr/ipc-dispatch.ts'
import { isRecord } from '../herdr/model.ts'
import type { RemoteAttachRegistry } from './attach-proxy.ts'
import type { RemoteHostBridgeClient } from './bridge-client.ts'
import {
  resolveBridgeAddressTarget,
  type TerminalCustomHandler,
} from './contract-router.ts'
import type { RemoteHerdrSenderState } from './herdr-sender-state.ts'
import type { RemoteHostRegistry } from './registry.ts'
import { applyHerdrResponseRewrite } from './snapshot-overlay.ts'

export type RemoteHerdrCustomHandlerDeps = {
  registry: RemoteHostRegistry
  attachRegistry: RemoteAttachRegistry
  senderState: RemoteHerdrSenderState
  overlaySnapshot: (localSnapshot: HerdrSnapshot) => HerdrSnapshot
  resolveConnectedTarget: (rawAddress: unknown) => {
    hostId: RemoteHostId
    remoteAddress: string
    client: RemoteHostBridgeClient
  } | null
  sendBestEffort: (
    hostId: RemoteHostId,
    payload: Record<string, unknown>,
    errorContext?: string,
  ) => Promise<void>
  syncHostActive: (hostId: RemoteHostId) => void
  dropReplayWatch: (hostId: RemoteHostId, remoteAddr: string) => void
  dropReplayInteraction: (hostId: RemoteHostId, remoteAddr: string) => void
  dropReplaySubagent: (
    hostId: RemoteHostId,
    remoteAddr: string,
    subagentId?: string,
  ) => void
}

export function createRemoteHerdrCustomHandlers(
  deps: RemoteHerdrCustomHandlerDeps,
): Readonly<
  Record<HerdrCustomRoutingMethod, TerminalCustomHandler<HerdrIpcSender>>
> {
  const {
    registry,
    attachRegistry,
    senderState,
    overlaySnapshot,
    resolveConnectedTarget,
    sendBestEffort,
    syncHostActive,
    dropReplayWatch,
    dropReplayInteraction,
    dropReplaySubagent,
  } = deps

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

  return {
    getSnapshot: async (req, local) =>
      overlaySnapshot((await local(req)) as HerdrSnapshot),

    attach: async (req, local, sender) => {
      if (typeof req.streamId !== 'string' || !isRecord(req.opts)) {
        return await local(req)
      }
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
        dropReplayWatch(hostId, remoteAddress)
        await sendBestEffort(hostId, { ...req, terminal: remoteAddress })
      }
      return undefined
    },

    watchInteraction: async (req, local, sender) => {
      const resolved = resolveConnectedTarget(req.terminal)
      if (!resolved) return await local(req)
      const { hostId, remoteAddress, client } = resolved
      const prevSenderProbe = senderState.getSenderInteractionProbe(
        sender.id,
        hostId,
        remoteAddress,
      )
      const { probeUnreported: mergedProbe } =
        senderState.trackInteractionWatch(
          sender.id,
          hostId,
          remoteAddress,
          req.probeUnreported === true,
        )
      try {
        const res = await client.request('herdr', {
          ...req,
          terminal: remoteAddress,
          probeUnreported: mergedProbe,
        })
        return applyHerdrResponseRewrite('interaction-state', res, hostId)
      } catch (error) {
        if (prevSenderProbe === undefined) {
          senderState.untrackInteractionWatch(sender.id, hostId, remoteAddress)
        } else {
          senderState.trackInteractionWatch(
            sender.id,
            hostId,
            remoteAddress,
            prevSenderProbe,
          )
        }
        throw error
      }
    },

    unwatchInteraction: async (req, local, sender) => {
      const target = resolveBridgeAddressTarget(registry, req.terminal)
      if (!target) return await local(req)
      const { hostId, remoteAddress } = target
      const remaining = senderState.untrackInteractionWatch(
        sender.id,
        hostId,
        remoteAddress,
      )
      if (!remaining.stillWatched) {
        dropReplayInteraction(hostId, remoteAddress)
        await sendBestEffort(hostId, { ...req, terminal: remoteAddress })
      } else if (remaining.probeChanged) {
        await sendBestEffort(hostId, {
          method: 'watchInteraction',
          terminal: remoteAddress,
          probeUnreported: remaining.probeUnreported,
        })
      }
      return undefined
    },

    watchSubagent: async (req, local, sender) => {
      if (!isRecord(req.input)) return await local(req)
      const resolved = resolveConnectedTarget(req.input.terminal)
      if (!resolved) return await local(req)
      const { hostId, remoteAddress, client } = resolved
      let remoteChildTerminal: string | undefined
      if (typeof req.input.childTerminal === 'string') {
        const childTarget = resolveBridgeAddressTarget(
          registry,
          req.input.childTerminal,
        )
        remoteChildTerminal =
          childTarget && childTarget.hostId === hostId
            ? childTarget.remoteAddress
            : req.input.childTerminal
      }
      const forwardedInput: HerdrWatchSubagentInput = {
        ...(req.input as unknown as HerdrWatchSubagentInput),
        terminal: remoteAddress,
        ...(remoteChildTerminal !== undefined
          ? { childTerminal: remoteChildTerminal }
          : {}),
      }
      senderState.trackSubagentWatch(sender.id, hostId, forwardedInput)
      try {
        const res = await client.request('herdr', {
          ...req,
          input: forwardedInput,
        })
        return applyHerdrResponseRewrite('subagent-detail', res, hostId)
      } catch (error) {
        senderState.untrackSubagentWatch(
          sender.id,
          hostId,
          remoteAddress,
          forwardedInput.subagentId,
        )
        throw error
      }
    },

    unwatchSubagent: async (req, local, sender) => {
      const target = resolveBridgeAddressTarget(registry, req.terminal)
      if (!target) return await local(req)
      const { hostId, remoteAddress } = target
      const subagentId =
        typeof req.subagentId === 'string' ? req.subagentId : undefined
      const toUnwatch = senderState.untrackSubagentWatch(
        sender.id,
        hostId,
        remoteAddress,
        subagentId,
      )
      for (const item of toUnwatch) {
        dropReplaySubagent(hostId, item.remoteAddress, item.subagentId)
        await sendBestEffort(hostId, {
          method: 'unwatchSubagent',
          terminal: item.remoteAddress,
          subagentId: item.subagentId,
        })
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
}
