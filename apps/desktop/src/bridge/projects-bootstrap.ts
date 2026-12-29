/**
 * Headless `ProjectRuntime` bootstrap for standalone Host Bridge (`bun run bridge`)
 * cleanly respecting the single-controller PID lock (`.projects-controller.lock`)
 * so Electron Desktop and headless Bridge never dual-write project state.
 */

import {
  getHerdrApproval,
  resolveHerdrApproval,
} from '../main/herdr/approval-service.ts'
import { readPendingApprovalToolCalls } from '../main/herdr/approval-subagent-calls.ts'
import type { HerdrRuntime } from '../main/herdr/runtime.ts'
import {
  attachProjectsPastSessionsBridge,
  type ProjectsPastSessionsBridge,
} from '../main/projects/past-sessions-bridge.ts'
import {
  type ProjectRpcSocketServerHandle,
  startProjectsRpcSocketServer,
} from '../main/projects/rpc-server.ts'
import {
  ProjectRuntime,
  type ProjectRuntimeHerdrHost,
} from '../main/projects/runtime.ts'
import { ProjectsControllerLockError } from '../main/projects/socket-lock.ts'
import type { HostServiceRouter } from '../main/protocol-router/router.ts'
import { isLoopbackHost } from '../main/remote-hosts/url-policy.ts'

function createProjectRuntimeHerdrHost(
  runtime: HerdrRuntime,
): ProjectRuntimeHerdrHost {
  const readPendingCalls = (address: string) =>
    readPendingApprovalToolCalls(runtime.transcriptService, address)
  return {
    client: runtime.client,
    worktreeService: runtime.worktreeService,
    transcriptService: runtime.transcriptService,
    sleepService: runtime.sleepService,
    clientPresence: runtime.clientPresence,
    approval: {
      getApproval: (address, opts) =>
        getHerdrApproval(runtime.client, address, {
          ...(opts?.probeUnreported ? { probeUnreported: true } : {}),
          readPendingCalls,
        }),
      resolveApproval: (input) =>
        resolveHerdrApproval(runtime.client, input, { readPendingCalls }),
    },
    setProjectTerminalReplacer: (replacer) =>
      runtime.setProjectTerminalReplacer(replacer),
    subscribeSnapshot: (listener) => runtime.subscribeSnapshot(listener),
  }
}

export type BridgeProjectBootstrapResult = {
  readonly projectRuntime?: ProjectRuntime
  readonly ownsProjectRuntime: boolean
  readonly lockContentionError?: ProjectsControllerLockError
  startLocalSocket(router: HostServiceRouter): Promise<void>
  setBaseUrl(baseUrl: string): void
  getSocketPath(): string | null
  dispose(): Promise<void>
}

function toReachableProjectsRpcUrl(baseUrl: string): string | null {
  const trimmed = baseUrl.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (isLoopbackHost(parsed.hostname)) return null
  } catch {
    return null
  }
  return `${trimmed.replace(/\/+$/, '')}/v1/projects/rpc`
}

export async function bootstrapBridgeProjectRuntime(options: {
  runtime: HerdrRuntime
  providedProjectRuntime?: ProjectRuntime
  enableProjects?: boolean
  enableProjectsSocket?: boolean
  velaAgentDir?: string
  controllerOwner?: string
  onError?: (context: string, error: unknown) => void
}): Promise<BridgeProjectBootstrapResult> {
  if (options.providedProjectRuntime) {
    const provided = options.providedProjectRuntime
    let appliedRpcUrl: string | null = null
    let disposed = false
    return {
      projectRuntime: provided,
      ownsProjectRuntime: false,
      async startLocalSocket() {},
      setBaseUrl(baseUrl: string): void {
        if (disposed) return
        const nextUrl = toReachableProjectsRpcUrl(baseUrl)
        if (nextUrl === null) {
          if (
            appliedRpcUrl !== null &&
            provided.getRemoteApiBaseUrl() === appliedRpcUrl
          ) {
            provided.setRemoteApiBaseUrl(null)
          }
          appliedRpcUrl = null
          return
        }
        appliedRpcUrl = nextUrl
        provided.setRemoteApiBaseUrl(nextUrl)
      },
      getSocketPath: () => null,
      async dispose(): Promise<void> {
        if (disposed) return
        disposed = true
        if (
          appliedRpcUrl !== null &&
          provided.getRemoteApiBaseUrl() === appliedRpcUrl
        ) {
          provided.setRemoteApiBaseUrl(null)
        }
        appliedRpcUrl = null
      },
    }
  }

  if (options.enableProjects !== true) {
    return {
      projectRuntime: undefined,
      ownsProjectRuntime: false,
      async startLocalSocket() {},
      setBaseUrl() {},
      getSocketPath: () => null,
      async dispose() {},
    }
  }

  const projectRuntime = new ProjectRuntime({
    herdr: createProjectRuntimeHerdrHost(options.runtime),
    paths: options.velaAgentDir
      ? { agentDir: options.velaAgentDir }
      : undefined,
    controllerOwner: options.controllerOwner?.trim() || 'bridge',
    getDefaultBypassPermissions: () =>
      options.runtime.getSettings().bypassPermissionsByDefault,
    onError: (error) => options.onError?.('projects:runtime', error),
  })

  try {
    await projectRuntime.start()
  } catch (error) {
    await projectRuntime.dispose().catch(() => {})
    if (error instanceof ProjectsControllerLockError) {
      options.onError?.('projects:lock', error)
      return {
        projectRuntime: undefined,
        ownsProjectRuntime: false,
        lockContentionError: error,
        async startLocalSocket() {},
        setBaseUrl() {},
        getSocketPath: () => null,
        async dispose() {},
      }
    }
    throw error
  }

  let socketServer: ProjectRpcSocketServerHandle | null = null
  let pastSessionsBridge: ProjectsPastSessionsBridge | null =
    attachProjectsPastSessionsBridge(projectRuntime, options.runtime)
  void pastSessionsBridge.refresh()
  let disposed = false

  return {
    projectRuntime,
    ownsProjectRuntime: true,
    async startLocalSocket(router: HostServiceRouter): Promise<void> {
      if (disposed || options.enableProjectsSocket === false) return
      socketServer = await startProjectsRpcSocketServer({
        runtime: projectRuntime,
        router,
        onError: (error) => options.onError?.('projects:socket', error),
      })
    },
    setBaseUrl(baseUrl: string): void {
      if (disposed) return
      projectRuntime.setRemoteApiBaseUrl(toReachableProjectsRpcUrl(baseUrl))
    },
    getSocketPath: () => socketServer?.socketPath ?? null,
    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      pastSessionsBridge?.dispose()
      pastSessionsBridge = null
      if (socketServer) {
        const handle = socketServer
        socketServer = null
        await handle.close().catch(() => {})
      }
      await projectRuntime.dispose().catch(() => {})
    },
  }
}
