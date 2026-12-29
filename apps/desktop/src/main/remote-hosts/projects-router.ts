/**
 * Electron-free multi-host `projects` IPC request router and live event
 * aggregator.
 *
 * - Strips optional `hostId` BEFORE local `HostServiceRouter` schema validation
 *   (so `ProjectSlugSchema` always sees pure `<slug>`).
 * - Routes `'local'` / omitted `hostId` to local `ProjectRuntime` and remote
 *   `hostId` to the target `RemoteHostBridgeClient` (`scope: 'projects'`).
 * - Aggregates `listProjects` across local + all connected remote hosts when no
 *   explicit `hostId` filter is specified, isolating per-host failures.
 * - Normalizes remote Bridge WS `event: 'project'` frames into canonical
 *   `ProjectsBridgeEvent` updates tagged with `hostId` and `bridge:<hostId>:`.
 * - Enforces fail-closed same-host `adoptTerminal` and local-only `deleteProject`.
 */

import type { ProjectRecord } from '../../shared/projects.ts'
import type { ProjectsBridgeEvent } from '../../shared/projects-bridge.ts'
import { BridgeRpcError } from '../../shared/protocol/methods.ts'
import {
  formatProjectKey,
  isBridgeTerminalAddress,
  isLocalProjectHostId,
  isValidRemoteHostId,
  parseBridgeTerminalAddress,
  type RemoteHostId,
} from '../../shared/remote-hosts.ts'
import { isRecord } from '../herdr/model.ts'
import {
  RemoteBridgeClientError,
  type RemoteHostBridgeClient,
} from './bridge-client.ts'
import {
  normalizeRemoteProjectBridgeEvent,
  rewriteRemoteProjectResponse,
} from './event-normalizer.ts'
import type { RemoteHostRegistry } from './registry.ts'
import { createRegistryClientBinder } from './snapshot-overlay.ts'

export type HostAwareProjectsRouterOptions = {
  registry: RemoteHostRegistry
  dispatchLocalRequest: (request: unknown) => Promise<unknown>
  subscribeLocalEvents?: (
    listener: (event: ProjectsBridgeEvent) => void,
  ) => () => void
  isMainWindowFocused?: () => boolean
  onError?: (context: string, error: Error) => void
}

export type HostAwareProjectsRouter = {
  dispatchRequest(rawRequest: unknown): Promise<unknown>
  subscribeEvents(listener: (event: ProjectsBridgeEvent) => void): () => void
  isFocusedViewingRemoteChannel(hostId: RemoteHostId, slug: string): boolean
  dispose(): void
}

export function createHostAwareProjectsRouter(
  options: HostAwareProjectsRouterOptions,
): HostAwareProjectsRouter {
  const { registry, dispatchLocalRequest } = options
  const eventListeners = new Set<(event: ProjectsBridgeEvent) => void>()
  let activeRemoteChannelKey: string | null = null
  let disposed = false

  const emitEvent = (event: ProjectsBridgeEvent): void => {
    if (disposed) return
    for (const listener of [...eventListeners]) {
      try {
        listener(event)
      } catch (error) {
        options.onError?.(
          'projects-router:listener',
          error instanceof Error ? error : new Error(String(error)),
        )
      }
    }
  }

  const clientBinder = createRegistryClientBinder(registry, {
    bind: (hostId, client) =>
      client.on('project', (rawEvent) => {
        if (disposed) return
        const currentSummary = registry.getSummary(hostId)
        emitEvent(
          normalizeRemoteProjectBridgeEvent(
            rawEvent,
            hostId,
            currentSummary?.name,
          ),
        )
      }),
    unbind: (hostId, unsubProject) => {
      unsubProject()
      if (activeRemoteChannelKey?.startsWith(`@${hostId}/`)) {
        activeRemoteChannelKey = null
      }
    },
  })

  const unsubLocalEvents = options.subscribeLocalEvents?.((event) => {
    emitEvent(event)
  })

  const requireConnectedRemoteHost = (
    hostId: string,
  ): {
    hostId: RemoteHostId
    hostName: string
    client: RemoteHostBridgeClient
  } => {
    if (!isValidRemoteHostId(hostId)) {
      throw new BridgeRpcError(
        'invalid_request',
        `Invalid remote host ID "${hostId}".`,
      )
    }
    const summary = registry.getSummary(hostId)
    if (!summary) {
      throw new BridgeRpcError(
        'invalid_request',
        `Unknown remote host "${hostId}".`,
      )
    }
    const client = registry.getClient(hostId)
    if (!client?.isConnected()) {
      throw new RemoteBridgeClientError(
        'disconnected',
        `Remote host "${summary.name}" (${hostId}) is not connected (status: ${summary.status.state}).`,
      )
    }
    return { hostId, hostName: summary.name, client }
  }

  const dispatchAggregatedListProjects = async (
    payload: Record<string, unknown>,
  ): Promise<ProjectRecord[]> => {
    clientBinder.sync()
    const localPromise = dispatchLocalRequest(payload) as Promise<
      ProjectRecord[]
    >
    const connectedRemotes = registry
      .listSummaries()
      .map((summary) => ({
        summary,
        client: registry.getClient(summary.id),
      }))
      .filter(
        (
          entry,
        ): entry is {
          summary: ReturnType<RemoteHostRegistry['listSummaries']>[number]
          client: RemoteHostBridgeClient
        } => Boolean(entry.client?.isConnected()),
      )

    const [localProjects, ...remoteResults] = await Promise.all([
      localPromise,
      ...connectedRemotes.map(async ({ summary, client }) => {
        try {
          const raw = await client.request<ProjectRecord[]>('projects', payload)
          return rewriteRemoteProjectResponse(
            'listProjects',
            raw,
            summary.id,
            summary.name,
          ) as ProjectRecord[]
        } catch (error) {
          options.onError?.(
            `projects-router:listProjects:${summary.id}`,
            error instanceof Error ? error : new Error(String(error)),
          )
          return [] as ProjectRecord[]
        }
      }),
    ])

    const aggregated: ProjectRecord[] = Array.isArray(localProjects)
      ? [...localProjects]
      : []
    for (const remoteList of remoteResults) {
      if (Array.isArray(remoteList)) aggregated.push(...remoteList)
    }
    return aggregated
  }

  const dispatchRequest = async (rawRequest: unknown): Promise<unknown> => {
    if (disposed) {
      throw new Error('Host-aware Projects router is disposed.')
    }
    if (!isRecord(rawRequest) || typeof rawRequest.method !== 'string') {
      return await dispatchLocalRequest(rawRequest)
    }
    const rawHostId = rawRequest.hostId
    if (
      rawHostId !== undefined &&
      (typeof rawHostId !== 'string' || !rawHostId.trim())
    ) {
      throw new TypeError('Projects request hostId must be a non-empty string.')
    }

    const { hostId: _strippedHostId, ...payload } = rawRequest
    const method = rawRequest.method

    // Unfiltered `listProjects` aggregates local + all connected remote hosts.
    if (method === 'listProjects' && rawHostId === undefined) {
      return await dispatchAggregatedListProjects(payload)
    }

    // Local routing (explicit `'local'` or omitted `hostId`).
    if (isLocalProjectHostId(rawHostId)) {
      if (
        method === 'adoptTerminal' &&
        typeof payload.terminalAddress === 'string' &&
        isBridgeTerminalAddress(payload.terminalAddress)
      ) {
        throw new BridgeRpcError(
          'invalid_request',
          'Cross-host terminal adoption is not allowed: cannot adopt a remote host terminal into a local project.',
        )
      }
      if (method === 'setPresenceView') {
        activeRemoteChannelKey = null
      }
      return await dispatchLocalRequest(payload)
    }

    // Remote routing.
    const targetHostId = rawHostId!
    if (method === 'deleteProject') {
      throw new BridgeRpcError(
        'unauthorized',
        "Method 'deleteProject' is restricted to local projects.",
      )
    }

    const { hostId, hostName, client } =
      requireConnectedRemoteHost(targetHostId)

    let forwardedPayload: Record<string, unknown> = payload
    if (method === 'adoptTerminal') {
      const addr =
        typeof payload.terminalAddress === 'string'
          ? payload.terminalAddress
          : ''
      const parsed = parseBridgeTerminalAddress(addr)
      if (!parsed || parsed.hostId !== hostId) {
        throw new BridgeRpcError(
          'invalid_request',
          'Cross-host terminal adoption is not allowed: terminal and project must belong to the same host.',
        )
      }
      forwardedPayload = { ...payload, terminalAddress: parsed.remoteAddress }
    }

    if (
      method === 'setPresenceView' &&
      typeof payload.projectSlug === 'string'
    ) {
      activeRemoteChannelKey =
        payload.view === 'channel'
          ? formatProjectKey(hostId, payload.projectSlug)
          : null
    }

    const remoteResult = await client.request('projects', forwardedPayload)
    return rewriteRemoteProjectResponse(method, remoteResult, hostId, hostName)
  }

  return {
    dispatchRequest,
    subscribeEvents(listener) {
      if (disposed) return () => {}
      eventListeners.add(listener)
      return () => {
        eventListeners.delete(listener)
      }
    },
    isFocusedViewingRemoteChannel(hostId: RemoteHostId, slug: string): boolean {
      if (disposed || !activeRemoteChannelKey) return false
      if (options.isMainWindowFocused && !options.isMainWindowFocused()) {
        return false
      }
      return activeRemoteChannelKey === formatProjectKey(hostId, slug)
    },
    dispose() {
      if (disposed) return
      disposed = true
      activeRemoteChannelKey = null
      clientBinder.dispose()
      unsubLocalEvents?.()
      eventListeners.clear()
    },
  }
}
