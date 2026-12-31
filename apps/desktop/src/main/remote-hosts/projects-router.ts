/**
 * Electron-free multi-host `projects` IPC request router and live event
 * aggregator.
 *
 * Delegates `by-project-key` and `local-only` routing directly to
 * `projectsRpcContract` metadata via `contract-router.ts` (supporting both
 * `hostId` and composite `@<hostId>/<slug>` keys), and binds stateful/aggregate
 * operations (`listProjects`, `adoptTerminal`, `setPresenceView`) to a
 * compile-time exhaustive `Record<ProjectsCustomRoutingMethod, ProjectCustomHandler>`.
 */

import type { ProjectRecord } from '../../shared/projects.ts'
import type { ProjectsBridgeEvent } from '../../shared/projects-bridge.ts'
import { BridgeRpcError } from '../../shared/protocol/methods.ts'
import {
  type ProjectsCustomRoutingMethod,
  projectsRpcContract,
} from '../../shared/protocol/projects-contract.ts'
import {
  formatProjectKey,
  isBridgeTerminalAddress,
  parseBridgeTerminalAddress,
  type RemoteHostId,
} from '../../shared/remote-hosts.ts'
import type { RemoteHostBridgeClient } from './bridge-client.ts'
import {
  dispatchProjectsContractRequest,
  type ProjectCustomHandler,
  requireConnectedRemoteHost,
} from './contract-router.ts'
import {
  applyProjectResponseRewrite,
  normalizeRemoteProjectBridgeEvent,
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

  const dispatchAggregatedListProjects = async (
    payload: Record<string, unknown>,
  ): Promise<ProjectRecord[]> => {
    clientBinder.sync()
    const localPromise = dispatchLocalRequest(payload) as Promise<
      ProjectRecord[]
    >
    const connected: Array<{
      id: RemoteHostId
      name: string
      client: RemoteHostBridgeClient
    }> = []
    for (const summary of registry.listSummaries()) {
      const client = registry.getClient(summary.id)
      if (client?.isConnected()) {
        connected.push({ id: summary.id, name: summary.name, client })
      }
    }

    const [localProjects, ...remoteResults] = await Promise.all([
      localPromise,
      ...connected.map(async ({ id, name, client }) => {
        try {
          const raw = await client.request<ProjectRecord[]>('projects', payload)
          return applyProjectResponseRewrite(
            'project-list',
            raw,
            id,
            name,
          ) as ProjectRecord[]
        } catch (error) {
          options.onError?.(
            `projects-router:listProjects:${id}`,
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

  const customHandlers: Readonly<
    Record<ProjectsCustomRoutingMethod, ProjectCustomHandler>
  > = {
    listProjects: async ({ rawHostId, effectiveHostId, payload }, local) => {
      if (rawHostId === undefined) {
        return await dispatchAggregatedListProjects(payload)
      }
      if (effectiveHostId === null) return await local(payload)
      const { hostId, hostName, client } = requireConnectedRemoteHost(
        registry,
        effectiveHostId,
        clientBinder.sync,
      )
      const raw = await client.request('projects', payload)
      return applyProjectResponseRewrite('project-list', raw, hostId, hostName)
    },

    adoptTerminal: async ({ effectiveHostId, payload }, local) => {
      if (effectiveHostId === null) {
        if (
          typeof payload.terminalAddress === 'string' &&
          isBridgeTerminalAddress(payload.terminalAddress)
        ) {
          throw new BridgeRpcError(
            'invalid_request',
            'Cross-host terminal adoption is not allowed: cannot adopt a remote host terminal into a local project.',
          )
        }
        return await local(payload)
      }
      const { hostId, hostName, client } = requireConnectedRemoteHost(
        registry,
        effectiveHostId,
        clientBinder.sync,
      )
      const addr =
        typeof payload.terminalAddress === 'string'
          ? payload.terminalAddress
          : ''
      const parsed = parseBridgeTerminalAddress(addr)
      if (
        !parsed ||
        parsed.hostId !== hostId ||
        isBridgeTerminalAddress(parsed.remoteAddress)
      ) {
        throw new BridgeRpcError(
          'invalid_request',
          'Cross-host terminal adoption is not allowed: terminal and project must belong to the same host.',
        )
      }
      const remoteResult = await client.request('projects', {
        ...payload,
        terminalAddress: parsed.remoteAddress,
      })
      return applyProjectResponseRewrite(
        'launch-like',
        remoteResult,
        hostId,
        hostName,
      )
    },

    setPresenceView: async ({ effectiveHostId, payload }, local) => {
      if (effectiveHostId === null) {
        activeRemoteChannelKey = null
        return await local(payload)
      }
      const { hostId, hostName, client } = requireConnectedRemoteHost(
        registry,
        effectiveHostId,
        clientBinder.sync,
      )
      if (typeof payload.projectSlug === 'string') {
        activeRemoteChannelKey =
          payload.view === 'channel'
            ? formatProjectKey(hostId, payload.projectSlug)
            : null
      }
      const remoteResult = await client.request('projects', payload)
      return applyProjectResponseRewrite('none', remoteResult, hostId, hostName)
    },
  }

  return {
    dispatchRequest: async (rawRequest: unknown): Promise<unknown> => {
      if (disposed) {
        throw new Error('Host-aware Projects router is disposed.')
      }
      return await dispatchProjectsContractRequest({
        contract: projectsRpcContract,
        registry,
        syncBinder: clientBinder.sync,
        rawRequest,
        dispatchLocal: dispatchLocalRequest,
        rewriteResponse: applyProjectResponseRewrite,
        customHandlers,
      })
    },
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
