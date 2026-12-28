/**
 * Mounts Host Bridge domains (`herdr`, `workspace`, `bridge`, `ui`, `projects`)
 * onto the shared Electron-free `HostServiceRouter` and routes authenticated
 * Bridge WebSocket requests with `caller: 'bridge'` exposure enforcement.
 */

import { isRecord } from '../main/herdr/model.ts'
import type { HerdrRuntime } from '../main/herdr/runtime.ts'
import { registerProjectsDomain } from '../main/projects/router-domain.ts'
import type { ProjectRuntime } from '../main/projects/runtime.ts'
import {
  type BridgeDomainHandlers,
  createHostServiceRouter,
  type HostDomainHandle,
  type HostServiceRouter,
  registerBridgeDomain,
  registerHerdrDomain,
  registerUiDomain,
  registerWorkspaceDomain,
  type WorkspaceResolverSource,
} from '../main/protocol-router/index.ts'
import { registerUsageDomain } from '../main/usage/router-domain.ts'
import type { UsageService } from '../main/usage/service.ts'
import type { BridgeUiCompiler } from './intelligent-ui.ts'
import {
  type BridgeRequestScope,
  BridgeRpcError,
  toBridgeErrorPayload,
} from './protocol.ts'
import { type ConnectedBridgeClient, sendTextSafe } from './server-ws.ts'

export type BridgeRouterSession = {
  readonly router: HostServiceRouter
  handleClientRequest(
    client: ConnectedBridgeClient,
    id: string,
    scope: BridgeRequestScope,
    payload: unknown,
  ): Promise<void>
  dispose(): void
}

export function mountBridgeRouterSession(params: {
  router?: HostServiceRouter
  runtime: HerdrRuntime
  projectRuntime?: ProjectRuntime
  usageService?: UsageService
  workspaceResolver: WorkspaceResolverSource
  bridgeHandlers: BridgeDomainHandlers
  uiCompiler: BridgeUiCompiler
  syncConfigFromDisk: () => void
  syncActiveTerminals: () => void
  onError?: (context: string, error: unknown) => void
}): BridgeRouterSession {
  const {
    runtime,
    projectRuntime,
    usageService,
    workspaceResolver,
    bridgeHandlers,
    uiCompiler,
    syncConfigFromDisk,
    syncActiveTerminals,
    onError,
  } = params
  const router = params.router ?? createHostServiceRouter()
  const ownedHandles: HostDomainHandle[] = []

  if (!router.hasDomain('herdr')) {
    ownedHandles.push(registerHerdrDomain(router, runtime))
  }
  if (!router.hasDomain('workspace')) {
    ownedHandles.push(registerWorkspaceDomain(router, workspaceResolver))
  }
  if (projectRuntime && !router.hasDomain('projects')) {
    ownedHandles.push(registerProjectsDomain(router, projectRuntime))
  }
  if (usageService && !router.hasDomain('usage')) {
    ownedHandles.push(registerUsageDomain(router, usageService))
  }
  ownedHandles.push(
    registerBridgeDomain(router, bridgeHandlers, { replace: true }),
  )
  ownedHandles.push(registerUiDomain(router, uiCompiler, { replace: true }))

  let nextWatchToken = 0

  const dispatchHerdrWithBookkeeping = async (
    client: ConnectedBridgeClient,
    payload: unknown,
  ): Promise<unknown> => {
    const method =
      isRecord(payload) && typeof payload.method === 'string'
        ? payload.method
        : null
    const terminal =
      isRecord(payload) && typeof payload.terminal === 'string'
        ? payload.terminal
        : null
    const isWatch =
      method === 'getTranscript' &&
      terminal !== null &&
      isRecord(payload) &&
      payload.watch === true

    let registrationToken: number | undefined
    if (isWatch && !client.closed && !client.watchedTerminals.has(terminal)) {
      registrationToken = ++nextWatchToken
      client.watchedTerminals.set(terminal, registrationToken)
    }

    try {
      const result = await router.dispatch('herdr', payload, {
        caller: 'bridge',
        sender: client.sender,
      })
      if (!client.closed) {
        if (method === 'unwatchTranscript' && terminal !== null) {
          client.watchedTerminals.delete(terminal)
        } else if (method === 'setActiveTerminal' && isRecord(payload)) {
          client.activeTerminal =
            typeof payload.terminal === 'string' ? payload.terminal : null
          syncActiveTerminals()
        }
      }
      return result
    } catch (error) {
      if (
        isWatch &&
        registrationToken !== undefined &&
        client.watchedTerminals.get(terminal) === registrationToken
      ) {
        client.watchedTerminals.delete(terminal)
      }
      throw error
    }
  }

  return {
    router,
    async handleClientRequest(client, id, scope, payload) {
      syncConfigFromDisk()
      if (client.closed) return
      try {
        if (scope === 'projects' && !router.hasDomain('projects')) {
          throw new BridgeRpcError(
            'not_configured',
            'Projects runtime is not attached to this Host Bridge.',
          )
        }
        const data =
          scope === 'herdr'
            ? await dispatchHerdrWithBookkeeping(client, payload)
            : await router.dispatch(scope, payload, {
                caller: 'bridge',
                sender: client.sender,
              })
        if (client.closed) return
        sendTextSafe(
          client,
          JSON.stringify({
            type: 'res',
            id,
            ok: true,
            data: data === undefined ? null : data,
          }),
          onError,
        )
      } catch (error) {
        if (client.closed) return
        sendTextSafe(
          client,
          JSON.stringify({
            type: 'res',
            id,
            ok: false,
            error: toBridgeErrorPayload(error),
          }),
          onError,
        )
      }
    },
    dispose() {
      for (const handle of ownedHandles.splice(0)) {
        handle.dispose()
      }
    },
  }
}
