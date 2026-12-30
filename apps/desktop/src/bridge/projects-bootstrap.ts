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
  ProjectRuntime,
  type ProjectRuntimeHerdrHost,
} from '../main/projects/runtime.ts'
import { ProjectsControllerLockError } from '../main/projects/socket-lock.ts'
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
  setBaseUrl(baseUrl: string): void
  dispose(): Promise<void>
}

function toReachableBridgeBaseUrl(baseUrl: string): string | null {
  const trimmed = baseUrl.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (isLoopbackHost(parsed.hostname)) return null
  } catch {
    return null
  }
  return trimmed.replace(/\/+$/, '')
}

export async function bootstrapBridgeProjectRuntime(options: {
  runtime: HerdrRuntime
  providedProjectRuntime?: ProjectRuntime
  enableProjects?: boolean
  velaAgentDir?: string
  controllerOwner?: string
  onError?: (context: string, error: unknown) => void
}): Promise<BridgeProjectBootstrapResult> {
  if (options.providedProjectRuntime) {
    const provided = options.providedProjectRuntime
    let appliedBaseUrl: string | null = null
    let disposed = false
    return {
      projectRuntime: provided,
      ownsProjectRuntime: false,
      setBaseUrl(baseUrl: string): void {
        if (disposed) return
        const nextUrl = toReachableBridgeBaseUrl(baseUrl)
        if (nextUrl === null) {
          if (
            appliedBaseUrl !== null &&
            provided.getRemoteApiBaseUrl() === appliedBaseUrl
          ) {
            provided.setRemoteApiBaseUrl(null)
          }
          appliedBaseUrl = null
          return
        }
        appliedBaseUrl = nextUrl
        provided.setRemoteApiBaseUrl(nextUrl)
      },
      async dispose(): Promise<void> {
        if (disposed) return
        disposed = true
        if (
          appliedBaseUrl !== null &&
          provided.getRemoteApiBaseUrl() === appliedBaseUrl
        ) {
          provided.setRemoteApiBaseUrl(null)
        }
        appliedBaseUrl = null
      },
    }
  }

  if (options.enableProjects !== true) {
    return {
      projectRuntime: undefined,
      ownsProjectRuntime: false,
      setBaseUrl() {},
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
        setBaseUrl() {},
        async dispose() {},
      }
    }
    throw error
  }

  let pastSessionsBridge: ProjectsPastSessionsBridge | null =
    attachProjectsPastSessionsBridge(projectRuntime, options.runtime)
  void pastSessionsBridge.refresh()
  let disposed = false

  return {
    projectRuntime,
    ownsProjectRuntime: true,
    setBaseUrl(baseUrl: string): void {
      if (disposed) return
      projectRuntime.setRemoteApiBaseUrl(toReachableBridgeBaseUrl(baseUrl))
    },
    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      pastSessionsBridge?.dispose()
      pastSessionsBridge = null
      await projectRuntime.dispose().catch(() => {})
    },
  }
}
