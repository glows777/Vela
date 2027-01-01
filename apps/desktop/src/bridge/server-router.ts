/**
 * Mounts Host Bridge domains (`herdr`, `workspace`, `bridge`, `ui`, `projects`)
 * onto the shared Electron-free `HostServiceRouter` and routes authenticated
 * Bridge WebSocket requests with `caller: 'bridge'` exposure enforcement.
 */

import { OpenArtifactsClient } from '../main/artifacts/open-artifacts-client.ts'
import { createArtifactRegistry } from '../main/artifacts/registry.ts'
import { createArtifactWorkspaceProxy } from '../main/artifacts/workspace-proxy.ts'
import { isRecord } from '../main/herdr/model.ts'
import type { HerdrRuntime } from '../main/herdr/runtime.ts'
import { registerProjectsDomain } from '../main/projects/router-domain.ts'
import type { ProjectRuntime } from '../main/projects/runtime.ts'
import {
  type BridgeDomainHandlers,
  createHeadlessArtifactTextReader,
  createHostServiceRouter,
  type HostDomainHandle,
  type HostServiceRouter,
  registerArtifactsDomain,
  registerBridgeDomain,
  registerHerdrDomain,
  registerModelsDomain,
  registerOpenArtifactsDomain,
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
  dispose(): Promise<void>
}

export function mountBridgeRouterSession(params: {
  router?: HostServiceRouter
  runtime: HerdrRuntime
  projectRuntime?: ProjectRuntime
  usageService?: UsageService
  workspaceResolver: WorkspaceResolverSource
  bridgeHandlers: BridgeDomainHandlers
  uiCompiler: BridgeUiCompiler
  velaAgentDir?: string
  userDataDir?: string
  env?: Record<string, string | undefined>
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
    velaAgentDir,
    userDataDir,
    env,
    syncConfigFromDisk,
    syncActiveTerminals,
    onError,
  } = params
  const router = params.router ?? createHostServiceRouter()
  const ownedHandles: HostDomainHandle[] = []
  const ownedCleanups: Array<() => void | Promise<void>> = []
  let disposed = false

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
  if (velaAgentDir && !router.hasDomain('models')) {
    ownedHandles.push(
      registerModelsDomain(router, {
        getOptions: () => ({
          agentDir: velaAgentDir,
          userDataDir,
          env,
        }),
      }),
    )
  }
  if (!router.hasDomain('artifacts')) {
    const resolveWorkspace = () =>
      typeof workspaceResolver === 'function'
        ? workspaceResolver()
        : workspaceResolver
    const registry = createArtifactRegistry()
    const workspaceProxy = createArtifactWorkspaceProxy(resolveWorkspace)
    ownedCleanups.push(() => registry.dispose())
    ownedHandles.push(
      registerArtifactsDomain(router, {
        registry,
        getWorkspaceResolver: resolveWorkspace,
        readText: createHeadlessArtifactTextReader(registry, workspaceProxy),
      }),
    )
  }
  if (!router.hasDomain('openArtifacts')) {
    let oaClient: OpenArtifactsClient | null = null
    let oaClientPromise: Promise<OpenArtifactsClient> | null = null
    const getOrInitOpenArtifactsClient = (): Promise<OpenArtifactsClient> => {
      if (disposed) {
        return Promise.reject(
          new BridgeRpcError(
            'internal_error',
            'Bridge router session is disposed',
          ),
        )
      }
      if (oaClient) return Promise.resolve(oaClient)
      if (!oaClientPromise) {
        oaClientPromise = (async () => {
          const client = new OpenArtifactsClient({
            autoStart: false,
            env: env ?? process.env,
          })
          try {
            if (disposed) {
              throw new BridgeRpcError(
                'internal_error',
                'Bridge router session is disposed',
              )
            }
            // Connect lazily on the first `openArtifacts.*` RPC request so
            // standalone Bridge cold start skips unused OpenArtifactsClient probing.
            await client.start()
            if (disposed) {
              throw new BridgeRpcError(
                'internal_error',
                'Bridge router session is disposed',
              )
            }
            oaClient = client
            return client
          } catch (error) {
            await client.dispose()
            throw error
          }
        })().catch((error) => {
          oaClientPromise = null
          throw error
        })
      }
      return oaClientPromise
    }
    ownedCleanups.push(async () => {
      const pending = oaClientPromise
      if (pending) {
        try {
          await pending
        } catch {
          // Ignore initialization errors during disposal.
        }
      }
      const client = oaClient
      oaClient = null
      oaClientPromise = null
      if (client) await client.dispose()
    })
    ownedHandles.push(
      registerOpenArtifactsDomain(router, {
        getClient: getOrInitOpenArtifactsClient,
      }),
    )
  }
  ownedHandles.push(
    registerBridgeDomain(router, bridgeHandlers, { replace: true }),
  )
  if (!router.hasDomain('ui')) {
    ownedHandles.push(registerUiDomain(router, uiCompiler))
  }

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
    const isInteractionWatch =
      method === 'watchInteraction' && terminal !== null
    const subagentWatchTarget =
      method === 'watchSubagent' &&
      isRecord(payload) &&
      isRecord(payload.input) &&
      typeof payload.input.terminal === 'string' &&
      typeof payload.input.subagentId === 'string'
        ? {
            terminal: payload.input.terminal,
            subagentId: payload.input.subagentId,
          }
        : null

    let registrationToken: number | undefined
    if (isWatch && !client.closed && !client.watchedTerminals.has(terminal)) {
      registrationToken = ++nextWatchToken
      client.watchedTerminals.set(terminal, registrationToken)
    }
    let interactionToken: number | undefined
    if (
      isInteractionWatch &&
      !client.closed &&
      !client.watchedInteractions.has(terminal)
    ) {
      interactionToken = ++nextWatchToken
      client.watchedInteractions.set(terminal, interactionToken)
    }
    let addedSubagentWatch = false
    if (subagentWatchTarget && !client.closed) {
      let ids = client.watchedSubagents.get(subagentWatchTarget.terminal)
      if (!ids) {
        ids = new Set()
        client.watchedSubagents.set(subagentWatchTarget.terminal, ids)
      }
      if (!ids.has(subagentWatchTarget.subagentId)) {
        ids.add(subagentWatchTarget.subagentId)
        addedSubagentWatch = true
      }
    }

    try {
      const result = await router.dispatch('herdr', payload, {
        caller: 'bridge',
        sender: client.sender,
      })
      if (!client.closed) {
        if (method === 'unwatchTranscript' && terminal !== null) {
          client.watchedTerminals.delete(terminal)
        } else if (method === 'unwatchInteraction' && terminal !== null) {
          client.watchedInteractions.delete(terminal)
        } else if (method === 'unwatchSubagent' && terminal !== null) {
          const subId =
            isRecord(payload) && typeof payload.subagentId === 'string'
              ? payload.subagentId
              : undefined
          if (subId === undefined) {
            client.watchedSubagents.delete(terminal)
          } else {
            const ids = client.watchedSubagents.get(terminal)
            if (ids) {
              ids.delete(subId)
              if (ids.size === 0) client.watchedSubagents.delete(terminal)
            }
          }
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
      if (
        isInteractionWatch &&
        interactionToken !== undefined &&
        client.watchedInteractions.get(terminal) === interactionToken
      ) {
        client.watchedInteractions.delete(terminal)
      }
      if (addedSubagentWatch && subagentWatchTarget) {
        const ids = client.watchedSubagents.get(subagentWatchTarget.terminal)
        if (ids) {
          ids.delete(subagentWatchTarget.subagentId)
          if (ids.size === 0) {
            client.watchedSubagents.delete(subagentWatchTarget.terminal)
          }
        }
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
    async dispose() {
      disposed = true
      for (const handle of ownedHandles.splice(0)) {
        handle.dispose()
      }
      for (const cleanup of ownedCleanups.splice(0)) {
        await cleanup()
      }
    },
  }
}
