/**
 * Node `node:http` + `ws` Host Bridge exposing the Electron-free
 * `HostServiceRouter` (`herdr`, `workspace`, `bridge`, `ui`, `projects`)
 * over Tailscale (`GET /v1/health`, `GET /v1/ws`, `POST /v1/projects/mcp`),
 * shared by both Electron main (embedded) and the standalone CLI.
 */

import type { AddressInfo } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { WebSocketServer } from 'ws'
import type { HerdrClientOptions } from '../main/herdr/client.ts'
import type { HerdrRuntime } from '../main/herdr/runtime.ts'
import { createHerdrNotificationPreviewResolver } from '../main/herdr/snooze-wiring.ts'
import type { ProjectRuntime } from '../main/projects/runtime.ts'
import type { HostServiceRouter } from '../main/protocol-router/index.ts'
import type {
  ScreenHostSupervisor,
  ScreenHostSupervisorOptions,
} from '../main/remote-screen/supervisor.ts'
import { createUsageService, type UsageService } from '../main/usage/service.ts'
import type { WorkspaceResolverDeps } from '../main/workspace-inspector/resolve.ts'
import {
  type BridgeConfig,
  type BridgeConfigPathOptions,
  createBridgeConfigStore,
  resolveBindHost,
} from './auth.ts'
import { createBridgeUiCompiler } from './intelligent-ui.ts'
import {
  BridgeWebhookNotifier,
  runBridgeTestNotificationCall,
} from './notify-webhook.ts'
import { bootstrapBridgeProjectRuntime } from './projects-bootstrap.ts'
import {
  BRIDGE_DEFAULT_PORT,
  BRIDGE_MAX_JSON_BYTES,
  type BridgeHealthResponse,
  type BridgeInfo,
  type BridgeNotificationChannel,
  type BridgeNotificationSettings,
  type BridgeNotificationSettingsPatch,
  sanitizeNotificationSettingsForWire,
  validateNotificationSettingsPatch,
} from './protocol.ts'
import { createBridgeScreenMount } from './screen-ws.ts'
import {
  attachBridgeRuntimeEvents,
  startBridgeHeartbeat,
} from './server-events.ts'
import {
  bootstrapBridgeRuntime,
  createBridgeHttpServer,
  listenHttpServer,
  readDesktopPackageVersion,
} from './server-http.ts'
import { mountBridgeRouterSession } from './server-router.ts'
import {
  type ConnectedBridgeClient,
  closeBridgeServersBounded,
  scheduleSocketTerminateFallback,
} from './server-ws.ts'

const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 65_000

export type BridgeWorkspaceResolver =
  | WorkspaceResolverDeps
  | (() => WorkspaceResolverDeps)

export type BridgeServerOptions = {
  host?: string
  port?: number
  config?: BridgeConfig
  configOptions?: BridgeConfigPathOptions
  serverName?: string
  bridgeVersion?: string
  runtime?: HerdrRuntime
  /** Optional `ProjectRuntime` mounted on `HostServiceRouter` + `POST /v1/projects/mcp`. */
  projectRuntime?: ProjectRuntime
  /** Optional shared `UsageService` mounted on `HostServiceRouter` (`scope: 'usage'`). */
  usageService?: UsageService
  /** Start an owned headless `ProjectRuntime` alongside `HerdrRuntime` (respecting the PID lock). */
  enableProjects?: boolean
  /** Controller owner label written to `.projects-controller.lock` (default `'bridge'`). */
  projectsControllerOwner?: string
  /** Optional shared `HostServiceRouter` instance (reused by Electron main + Bridge). */
  router?: HostServiceRouter
  workspaceResolver?: BridgeWorkspaceResolver
  herdrOptions?: HerdrClientOptions
  userDataDir?: string
  isVelaDaemonConnected?: () => boolean
  velaAgentDir?: string
  heartbeatIntervalMs?: number
  heartbeatTimeoutMs?: number
  fetchFn?: typeof fetch
  isHerdrFrontmost?: () => Promise<boolean>
  notificationEnv?: Record<string, string | undefined>
  onClientCountChange?: (count: number) => void
  onError?: (context: string, error: unknown) => void
  screenSupervisor?: ScreenHostSupervisor
  screenHost?: ScreenHostSupervisorOptions
}

export type BridgeServerHandle = {
  readonly host: string
  readonly port: number
  readonly baseUrl: string
  readonly config: BridgeConfig
  readonly configPath: string
  readonly runtime: HerdrRuntime
  readonly projectRuntime: ProjectRuntime | null
  readonly router: HostServiceRouter
  readonly screenSupervisor: ScreenHostSupervisor
  readonly isVelaDaemonConnected: () => boolean
  readonly isProjectsEnabled: () => boolean
  getClientCount(): number
  getToken(): string
  getServerIdentity(): { serverId: string; serverName: string }
  rotateToken(): { token: string }
  getNotificationSettings(): BridgeNotificationSettings
  saveNotificationSettings(
    patch: BridgeNotificationSettingsPatch,
  ): BridgeNotificationSettings
  sendTestNotification(
    target: BridgeNotificationChannel,
  ): Promise<{ ok: boolean; error?: string }>
  dispose(): Promise<void>
}

function assertPort(port: number | undefined): number {
  const value = port ?? BRIDGE_DEFAULT_PORT
  if (!Number.isInteger(value) || value < 0 || value > 65_535) {
    throw new RangeError(`Invalid bridge port: ${String(port)}`)
  }
  return value
}

export async function createBridgeServer(
  options: BridgeServerOptions = {},
): Promise<BridgeServerHandle> {
  const host = resolveBindHost(options.host)
  const requestedPort = assertPort(options.port)
  const bridgeVersion = options.bridgeVersion ?? readDesktopPackageVersion()
  const heartbeatIntervalMs =
    options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS
  const heartbeatTimeoutMs =
    options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS

  const configStore = createBridgeConfigStore({
    initialConfig: options.config,
    configOptions: options.configOptions,
    serverName: options.serverName,
  })
  const { config, configPath } = configStore

  const { runtime, ownsRuntime } = await bootstrapBridgeRuntime(options)

  let projectBootstrap: Awaited<
    ReturnType<typeof bootstrapBridgeProjectRuntime>
  >
  try {
    projectBootstrap = await bootstrapBridgeProjectRuntime({
      runtime,
      providedProjectRuntime: options.projectRuntime,
      enableProjects: options.enableProjects,
      velaAgentDir: options.velaAgentDir,
      controllerOwner: options.projectsControllerOwner,
      onError: options.onError,
    })
  } catch (error) {
    if (ownsRuntime) runtime.dispose()
    throw error
  }
  const projectRuntime = projectBootstrap.projectRuntime

  const resolvedVelaAgentDir = resolve(
    options.velaAgentDir?.trim() ||
      (options.herdrOptions?.home
        ? join(options.herdrOptions.home, '.vela')
        : undefined) ||
      process.env.VELA_AGENT_DIR?.trim() ||
      join(homedir(), '.vela'),
  )
  const resolvedUserDataDir =
    options.userDataDir !== undefined
      ? options.userDataDir
      : configPath.trim()
        ? dirname(resolve(configPath.trim()))
        : resolvedVelaAgentDir

  const needsOwnedUsage =
    !options.usageService && !options.router?.hasDomain('usage')
  const ownedUsageService = needsOwnedUsage
    ? createUsageService({
        userDataDir: resolvedUserDataDir,
        homeDir: options.herdrOptions?.home,
        velaAgentDir: resolvedVelaAgentDir,
        herdrRuntime: runtime,
        getProjectRuntime: () => projectRuntime,
      })
    : undefined
  const usageService = options.usageService ?? ownedUsageService

  const workspaceResolver: BridgeWorkspaceResolver =
    options.workspaceResolver ??
    (() => ({ getHerdrClient: () => runtime.client }))

  const notifier = new BridgeWebhookNotifier({
    serverName: () => config.serverName,
    getNotificationSettings: () => config.notifications,
    getHerdrSettings: () => runtime.getSettings(),
    fetchFn: options.fetchFn,
    isHerdrFrontmost: options.isHerdrFrontmost,
    isTerminalSnoozed: (address) => runtime.snoozeService.isSnoozed(address),
    awaitSnoozeCheck: (address) =>
      runtime.snoozeService.awaitPendingEvaluation(address),
    isTerminalActiveSubagents: (address) =>
      runtime.activeSubagentsService.hasActiveSubagents(address),
    awaitActiveSubagentsCheck: (address) =>
      runtime.activeSubagentsService.checkHasActiveSubagentsFresh(address),
    resolvePreview: createHerdrNotificationPreviewResolver(
      runtime.client,
      runtime.transcriptService,
    ),
    env: options.notificationEnv,
    onDeliveryError: (channel, error) => {
      options.onError?.(`webhook:${channel}`, error)
    },
  })

  const uiCompiler = createBridgeUiCompiler()
  const startedAtMs = Date.now()
  const clients = new Map<number, ConnectedBridgeClient>()
  const pendingTerminateTimers = new Set<ReturnType<typeof setTimeout>>()
  // Negative IDs (-1, -2, ...) guarantee zero collision with positive Electron WebContents.id.
  let nextClientId = 0
  let disposed = false

  const checkVelaDaemonConnected = (): boolean =>
    options.isVelaDaemonConnected?.() ?? false

  const notifyClientCount = () => {
    options.onClientCountChange?.(clients.size)
  }

  const syncActiveTerminals = () => {
    const active: string[] = []
    for (const client of clients.values()) {
      if (!client.closed && client.activeTerminal !== null) {
        active.push(client.activeTerminal)
      }
    }
    notifier.setActiveTerminals(active)
  }

  const cleanupClient = (clientId: number) => {
    const client = clients.get(clientId)
    if (!client) return
    client.closed = true
    clients.delete(clientId)
    client.watchedTerminals.clear()
    client.watchedInteractions.clear()
    client.watchedSubagents.clear()
    const hadActive = client.activeTerminal !== null
    client.activeTerminal = null
    if (hadActive) syncActiveTerminals()
    runtime.disconnectClient(clientId)
    notifyClientCount()
  }

  const screenMount = createBridgeScreenMount({
    supervisor: options.screenSupervisor,
    supervisorOptions: options.screenHost,
    isDisposed: () => disposed,
    onError: options.onError,
  })

  const disconnectStaleClients = (): void => {
    for (const client of [...clients.values()]) {
      if (client.authToken === config.token) continue
      const ws = client.ws
      try {
        ws.close(4001, 'Token rotated')
      } catch {
        // Ignore close errors on already-closed sockets.
      }
      scheduleSocketTerminateFallback(ws, pendingTerminateTimers)
      cleanupClient(client.id)
    }
    screenMount.disconnectStaleClients(config.token)
  }

  const syncConfigFromDisk = (): void => {
    const tokenChanged = configStore.syncFromDisk({
      onError: (error) => options.onError?.('config:reload', error),
    })
    if (tokenChanged) disconnectStaleClients()
  }

  const buildHealth = (): BridgeHealthResponse => {
    const snap = runtime.client.getSnapshot()
    return {
      ok: true,
      bridgeVersion,
      serverId: config.serverId,
      serverName: config.serverName,
      coreVersion: snap.version,
      coreName: snap.coreName,
      connection: snap.connection,
    }
  }

  const buildBridgeInfo = (): BridgeInfo => {
    const snap = runtime.client.getSnapshot()
    return {
      bridgeVersion,
      serverId: config.serverId,
      serverName: config.serverName,
      coreVersion: snap.version,
      coreName: snap.coreName,
      connection: snap.connection,
      velaDaemonConnected: checkVelaDaemonConnected(),
      connectedClients: clients.size,
      uptimeMs: Math.max(0, Math.trunc(Date.now() - startedAtMs)),
    }
  }

  const routerSession = mountBridgeRouterSession({
    router: options.router,
    runtime,
    projectRuntime,
    usageService,
    workspaceResolver,
    uiCompiler,
    velaAgentDir: resolvedVelaAgentDir,
    userDataDir: resolvedUserDataDir,
    env: options.notificationEnv,
    syncConfigFromDisk,
    syncActiveTerminals,
    onError: options.onError,
    bridgeHandlers: {
      getBridgeInfo: () => {
        syncConfigFromDisk()
        return buildBridgeInfo()
      },
      getNotificationSettings: () => {
        syncConfigFromDisk()
        return sanitizeNotificationSettingsForWire(config.notifications)
      },
      saveNotificationSettings: (patch) =>
        sanitizeNotificationSettingsForWire(
          configStore.updateNotifications(patch),
        ),
      testNotification: (channel) => {
        syncConfigFromDisk()
        return notifier.sendTest(channel ?? 'all')
      },
    },
  })

  const runtimeEvents = attachBridgeRuntimeEvents({
    runtime,
    projectRuntime,
    clients,
    notifier,
    isDisposed: () => disposed,
    syncActiveTerminals,
    onError: options.onError,
  })

  const heartbeat = startBridgeHeartbeat({
    intervalMs: heartbeatIntervalMs,
    timeoutMs: heartbeatTimeoutMs,
    clients,
    isDisposed: () => disposed,
    syncConfigFromDisk,
    cleanupClient,
    onError: options.onError,
  })

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: BRIDGE_MAX_JSON_BYTES,
  })
  wss.on('error', (error) => {
    options.onError?.('ws:server', error)
  })

  const httpServer = createBridgeHttpServer({
    wss,
    screenMount,
    runtime,
    projectRuntime,
    projectMcpPorts: projectRuntime?.getMcpPorts(),
    clients,
    routerSession,
    isDisposed: () => disposed,
    getToken: () => config.token,
    syncConfigFromDisk,
    buildHealth,
    allocateClientId: () => --nextClientId,
    onClientCountChange: notifyClientCount,
    onClose: cleanupClient,
    onError: options.onError,
  })

  try {
    await listenHttpServer(httpServer, requestedPort, host)
  } catch (error) {
    disposed = true
    heartbeat.dispose()
    runtimeEvents.dispose()
    await routerSession.dispose()
    await screenMount.dispose()
    try {
      wss.close()
    } catch {
      // Ignore cleanup errors on failed bind.
    }
    try {
      httpServer.close()
    } catch {
      // Ignore cleanup errors on failed bind.
    }
    notifier.dispose()
    ownedUsageService?.dispose()
    await projectBootstrap.dispose()
    if (ownsRuntime) runtime.dispose()
    throw error
  }

  httpServer.on('error', (error) => {
    options.onError?.('http:server', error)
  })

  const address = httpServer.address() as AddressInfo | null
  const actualPort = address?.port ?? requestedPort
  const hostForUrl = host.includes(':') ? `[${host}]` : host
  const baseUrl = `http://${hostForUrl}:${actualPort}`
  projectBootstrap.setBaseUrl(baseUrl)

  return {
    host,
    port: actualPort,
    baseUrl,
    config,
    configPath,
    runtime,
    projectRuntime: projectRuntime ?? null,
    router: routerSession.router,
    screenSupervisor: screenMount.supervisor,
    isVelaDaemonConnected: checkVelaDaemonConnected,
    isProjectsEnabled: () => routerSession.router.hasDomain('projects'),
    getClientCount: () => clients.size,
    getToken: () => {
      syncConfigFromDisk()
      return config.token
    },
    getServerIdentity: () => {
      syncConfigFromDisk()
      return { serverId: config.serverId, serverName: config.serverName }
    },
    rotateToken: () => {
      const updated = configStore.rotateToken()
      disconnectStaleClients()
      return { token: updated.token }
    },
    getNotificationSettings: () => {
      syncConfigFromDisk()
      return { ...config.notifications }
    },
    saveNotificationSettings: (patch: BridgeNotificationSettingsPatch) => {
      const validated = validateNotificationSettingsPatch(patch)
      return configStore.updateNotifications(validated)
    },
    sendTestNotification(
      target: BridgeNotificationChannel,
    ): Promise<{ ok: boolean; error?: string }> {
      syncConfigFromDisk()
      return runBridgeTestNotificationCall(() => notifier.sendTest(target))
    },
    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      heartbeat.dispose()
      for (const timer of pendingTerminateTimers) clearTimeout(timer)
      pendingTerminateTimers.clear()
      runtimeEvents.dispose()
      await routerSession.dispose()
      for (const client of [...clients.values()]) {
        try {
          client.ws.close(1001, 'Bridge shutting down')
        } catch {
          // Ignore close errors during shutdown.
        }
        cleanupClient(client.id)
      }
      await screenMount.dispose()
      await closeBridgeServersBounded(httpServer, wss)
      notifier.dispose()
      ownedUsageService?.dispose()
      await projectBootstrap.dispose()
      if (ownsRuntime) runtime.dispose()
    },
  }
}
