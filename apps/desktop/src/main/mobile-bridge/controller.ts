/**
 * Electron-free lifecycle controller for the embedded Desktop Mobile Host Bridge.
 * Shares Desktop's live `HerdrRuntime` and workspace resolver, persists the
 * opt-in `mobileBridgeEnabled` preference, manages Tailscale Serve HTTPS,
 * rotates tokens, and reads/writes shared `~/.vela/mobile-bridge.json` settings.
 */

import {
  type BridgeConfigPathOptions,
  createBridgeConfigStore,
  defaultBridgeServerName,
  readBridgeConfigIfPresent,
  rotateBridgeToken,
} from '../../bridge/auth.ts'
import {
  runBridgeTestNotificationCall,
  sendBridgeTestNotification,
} from '../../bridge/notify-webhook.ts'
import { buildPairingUri } from '../../bridge/pair-model.ts'
import {
  BRIDGE_DEFAULT_HOST,
  BRIDGE_DEFAULT_PORT,
  type BridgeNotificationChannel,
  type BridgeNotificationSettings,
  DEFAULT_BRIDGE_NOTIFICATION_SETTINGS,
  validateNotificationSettingsPatch,
} from '../../bridge/protocol.ts'
import { encodeQrMatrix } from '../../bridge/qr.ts'
import {
  type BridgeServerHandle,
  type BridgeWorkspaceResolver,
  createBridgeServer,
} from '../../bridge/server.ts'
import type { DesktopPreferences } from '../../shared/bridge.ts'
import type {
  MobileBridgeApi,
  MobileBridgeErrorCode,
  MobileBridgeNotificationPatch,
  MobileBridgeNotificationState,
  MobileBridgeState,
  MobileBridgeStatus,
  MobileBridgeTailscaleState,
  MobileBridgeTestResult,
} from '../../shared/mobile-bridge.ts'
import type { ScreenPermissionsStatus } from '../../shared/screen-protocol.ts'
import type { HerdrRuntime } from '../herdr/runtime.ts'
import { loadPreferences, savePreferences } from '../preferences.ts'
import type { ProjectRuntime } from '../projects/runtime.ts'
import type { HostServiceRouter } from '../protocol-router/index.ts'
import { isLoopbackHost } from '../remote-hosts/url-policy.ts'
import type { UsageService } from '../usage/service.ts'
import {
  DEFAULT_TAILSCALE_HTTPS_PORT,
  disableTailscaleServe,
  enableTailscaleServe,
  inspectTailscaleServe,
} from './tailscale.ts'

export type MobileBridgeControllerOptions = {
  runtime: HerdrRuntime
  projectRuntime?: ProjectRuntime
  usageService?: UsageService
  router?: HostServiceRouter
  workspaceResolver: BridgeWorkspaceResolver
  bridgeVersion: string
  userDataDir?: string
  configOptions?: BridgeConfigPathOptions
  host?: string
  port?: number
  httpsPort?: number
  autoStartAllowed?: boolean
  isVelaDaemonConnected?: () => boolean
  loadPreferences?: (userDataDir?: string) => DesktopPreferences
  savePreferences?: (
    patch: Partial<DesktopPreferences>,
    userDataDir?: string,
  ) => DesktopPreferences
  onActiveChange?: (active: boolean) => void
  onError?: (context: string, error: unknown) => void
  tailscale?: {
    inspect?: (port: number) => Promise<MobileBridgeTailscaleState>
    enable?: (
      port: number,
      httpsPort?: number,
    ) => Promise<MobileBridgeTailscaleState>
    disable?: (
      port: number,
      httpsPort?: number,
    ) => Promise<MobileBridgeTailscaleState>
  }
  fetchFn?: typeof fetch
  isHerdrFrontmost?: () => Promise<boolean>
  notificationEnv?: Record<string, string | undefined>
}

export type LocalScreenSelfMirrorInfo = {
  serverId: string
  localPort: number | null
  endpoint: string | null
}

export type MobileBridgeController = Omit<MobileBridgeApi, 'onState'> & {
  startIfEnabled(): Promise<void>
  setScreenRelockEnabled(enabled: boolean): void
  probeLocalScreenPermissions(): Promise<ScreenPermissionsStatus> | null
  getLocalScreenSelfMirrorInfo(): LocalScreenSelfMirrorInfo
  subscribe(listener: (state: MobileBridgeState) => void): () => void
  dispose(): Promise<void>
}

function toNotificationState(
  settings: BridgeNotificationSettings,
): MobileBridgeNotificationState {
  return {
    barkEnabled: settings.barkEnabled,
    barkUrl: settings.barkUrl ?? '',
    barkGroup: settings.barkGroup ?? 'Vela',
    larkEnabled: settings.larkEnabled,
    larkWebhookUrl: settings.larkWebhookUrl ?? '',
    larkHasSecret: Boolean(settings.larkWebhookSecret?.trim()),
    notifyOnBlocked: settings.notifyOnBlocked,
    notifyOnTurnComplete: settings.notifyOnTurnComplete,
  }
}

function isAddrInUseError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as NodeJS.ErrnoException).code === 'EADDRINUSE'
  )
}

function formatBindAddress(host: string, port: number): string {
  const hostText = host.includes(':') ? `[${host}]` : host
  return `${hostText}:${port}`
}

/**
 * Resolves the embedded Mobile Bridge port from `VELA_MOBILE_BRIDGE_PORT` when
 * set to a valid integer in `1..65535`, falling back to `4747`.
 */
export function resolveMobileBridgePort(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.VELA_MOBILE_BRIDGE_PORT?.trim()
  if (!raw || !/^\d+$/.test(raw)) return BRIDGE_DEFAULT_PORT
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65_535) {
    return BRIDGE_DEFAULT_PORT
  }
  return parsed
}

export function createMobileBridgeController(
  options: MobileBridgeControllerOptions,
): MobileBridgeController {
  const host = options.host ?? BRIDGE_DEFAULT_HOST
  const configuredPort = options.port ?? BRIDGE_DEFAULT_PORT
  const httpsPort = options.httpsPort ?? DEFAULT_TAILSCALE_HTTPS_PORT
  const readPrefs = options.loadPreferences ?? loadPreferences
  const writePrefs = options.savePreferences ?? savePreferences

  const inspectTs =
    options.tailscale?.inspect ??
    ((port: number) => inspectTailscaleServe(port, { httpsPort }))
  const enableTs =
    options.tailscale?.enable ??
    ((port: number, targetHttpsPort = httpsPort) =>
      enableTailscaleServe(port, targetHttpsPort))
  const disableTs =
    options.tailscale?.disable ??
    ((port: number, targetHttpsPort = httpsPort) =>
      disableTailscaleServe(port, targetHttpsPort))

  let enabled = readPrefs(options.userDataDir).mobileBridgeEnabled === true
  let screenRelockEnabled =
    readPrefs(options.userDataDir).remoteScreenAutoRelock !== false
  let status: MobileBridgeStatus = 'stopped'
  let errorCode: MobileBridgeErrorCode | undefined
  let errorMessage: string | undefined
  let server: BridgeServerHandle | null = null
  let tailscaleInspected = false
  let tailscaleState: MobileBridgeTailscaleState = {
    status: 'not_configured',
    httpsUrl: null,
    httpsPort,
    canDisable: false,
  }
  let disposed = false

  const normalizeTailscaleState = (
    next: MobileBridgeTailscaleState,
  ): MobileBridgeTailscaleState => ({
    ...next,
    canDisable:
      next.status === 'connected' &&
      next.httpsPort === httpsPort &&
      next.httpsPort !== 443,
  })
  let queue: Promise<unknown> = Promise.resolve()
  const listeners = new Set<(state: MobileBridgeState) => void>()

  const runExclusive = <T>(task: () => Promise<T>): Promise<T> => {
    const next = queue.then(task, task)
    queue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  const activePort = (): number => server?.port ?? configuredPort

  const readConfigSummary = (): {
    serverId: string
    serverName: string
    token: string | null
    notifications: BridgeNotificationSettings
  } => {
    if (server) {
      const identity = server.getServerIdentity()
      return {
        serverId: identity.serverId,
        serverName: identity.serverName,
        token: server.getToken(),
        notifications: server.getNotificationSettings(),
      }
    }
    try {
      const disk = readBridgeConfigIfPresent(options.configOptions)
      if (disk) {
        return {
          serverId: disk.config.serverId,
          serverName: disk.config.serverName,
          token: null,
          notifications: disk.config.notifications,
        }
      }
    } catch (error) {
      options.onError?.('config:read', error)
    }
    return {
      serverId: '',
      serverName: defaultBridgeServerName(),
      token: null,
      notifications: { ...DEFAULT_BRIDGE_NOTIFICATION_SETTINGS },
    }
  }

  const buildState = (): MobileBridgeState => {
    const port = activePort()
    const summary = readConfigSummary()
    const running = status === 'running' && server !== null
    const endpoint =
      tailscaleState.status === 'connected' ? tailscaleState.httpsUrl : null
    const endpointVia = endpoint ? ('tailscale-serve' as const) : null

    let pairingUri: string | null = null
    let qrMatrix: boolean[][] | null = null
    if (running && endpoint && summary.token) {
      try {
        pairingUri = buildPairingUri({
          baseUrl: endpoint,
          token: summary.token,
          name: summary.serverName,
        })
        qrMatrix = encodeQrMatrix(pairingUri)
      } catch (error) {
        options.onError?.('pair:qr', error)
        qrMatrix = null
      }
    }

    return {
      enabled,
      status,
      ...(errorCode ? { errorCode } : {}),
      ...(errorMessage ? { errorMessage } : {}),
      localBindAddress: formatBindAddress(server?.host ?? host, port),
      port,
      serverId: summary.serverId,
      serverName: summary.serverName,
      connectedClients: server?.getClientCount() ?? 0,
      endpoint,
      endpointVia,
      pairingUri,
      qrMatrix,
      token: running ? summary.token : null,
      tailscale: { ...tailscaleState },
      notifications: toNotificationState(summary.notifications),
    }
  }

  const emitState = (): MobileBridgeState => {
    const snapshot = buildState()
    if (!disposed) {
      for (const listener of listeners) {
        listener(snapshot)
      }
    }
    return snapshot
  }

  const syncProjectRemoteApiBaseUrl = (): void => {
    if (!options.projectRuntime) return
    if (disposed || status !== 'running' || !server) {
      options.projectRuntime.setRemoteApiBaseUrl(null)
      return
    }
    const preferredBase =
      tailscaleState.status === 'connected' && tailscaleState.httpsUrl
        ? tailscaleState.httpsUrl
        : !isLoopbackHost(server.host)
          ? server.baseUrl
          : null
    options.projectRuntime.setRemoteApiBaseUrl(
      preferredBase ? preferredBase.replace(/\/+$/, '') : null,
    )
  }

  const refreshTailscaleLocked = async (): Promise<void> => {
    tailscaleState = normalizeTailscaleState(await inspectTs(activePort()))
    tailscaleInspected = true
    syncProjectRemoteApiBaseUrl()
  }

  const stopServerLocked = async (): Promise<void> => {
    const current = server
    server = null
    status = 'stopped'
    errorCode = undefined
    errorMessage = undefined
    syncProjectRemoteApiBaseUrl()
    options.onActiveChange?.(false)
    if (current) {
      await current.dispose()
    }
  }

  const startServerLocked = async (): Promise<void> => {
    if (disposed || server) return
    status = 'starting'
    errorCode = undefined
    errorMessage = undefined
    emitState()

    try {
      const handle = await createBridgeServer({
        host,
        port: configuredPort,
        bridgeVersion: options.bridgeVersion,
        runtime: options.runtime,
        projectRuntime: options.projectRuntime,
        usageService: options.usageService,
        router: options.router,
        workspaceResolver: options.workspaceResolver,
        configOptions: options.configOptions,
        isVelaDaemonConnected: options.isVelaDaemonConnected,
        fetchFn: options.fetchFn,
        isHerdrFrontmost: options.isHerdrFrontmost,
        notificationEnv: options.notificationEnv,
        onClientCountChange: () => {
          if (!disposed) emitState()
        },
        onError: options.onError,
        screenHost: {
          relockEnabled: screenRelockEnabled,
        },
      })

      if (disposed) {
        await handle.dispose()
        return
      }

      server = handle
      handle.screenSupervisor.setRelockEnabled(screenRelockEnabled)
      status = 'running'
      errorCode = undefined
      errorMessage = undefined
      syncProjectRemoteApiBaseUrl()
      options.onActiveChange?.(true)
    } catch (error) {
      server = null
      status = 'error'
      options.onActiveChange?.(false)
      if (isAddrInUseError(error)) {
        errorCode = 'port_in_use'
        errorMessage = `Port ${formatBindAddress(host, configuredPort)} is already bound by an external Bridge process (such as bun run bridge or launchd). Stop that process to manage Mobile Bridge directly from Vela Desktop.`
      } else {
        errorCode = 'start_failed'
        errorMessage =
          error instanceof Error
            ? error.message
            : `Could not start Mobile Bridge: ${String(error)}`
      }
      options.onError?.('server:start', error)
    }

    await refreshTailscaleLocked()
  }

  return {
    async startIfEnabled(): Promise<void> {
      await runExclusive(async () => {
        if (disposed || options.autoStartAllowed === false || !enabled) return
        await startServerLocked()
        emitState()
      })
    },

    getState(): Promise<MobileBridgeState> {
      return runExclusive(async () => {
        if (!tailscaleInspected && !disposed) {
          await refreshTailscaleLocked()
        }
        return buildState()
      })
    },

    refresh(): Promise<MobileBridgeState> {
      return runExclusive(async () => {
        if (disposed) return buildState()
        if (enabled && !server) {
          await startServerLocked()
        } else {
          await refreshTailscaleLocked()
        }
        return emitState()
      })
    },

    setEnabled(nextEnabled: boolean): Promise<MobileBridgeState> {
      return runExclusive(async () => {
        if (disposed) return buildState()
        writePrefs({ mobileBridgeEnabled: nextEnabled }, options.userDataDir)
        enabled = nextEnabled
        if (nextEnabled) {
          if (!server) {
            await startServerLocked()
          } else {
            await refreshTailscaleLocked()
          }
        } else {
          await stopServerLocked()
          if (!tailscaleInspected) {
            await refreshTailscaleLocked()
          }
        }
        return emitState()
      })
    },

    enableTailscale(): Promise<MobileBridgeState> {
      return runExclusive(async () => {
        if (disposed) return buildState()
        try {
          tailscaleState = normalizeTailscaleState(
            await enableTs(activePort(), httpsPort),
          )
          tailscaleInspected = true
          syncProjectRemoteApiBaseUrl()
          return emitState()
        } catch (error) {
          await refreshTailscaleLocked()
          emitState()
          throw error
        }
      })
    },

    disableTailscale(): Promise<MobileBridgeState> {
      return runExclusive(async () => {
        if (disposed) return buildState()
        await refreshTailscaleLocked()
        if (
          tailscaleState.status === 'connected' &&
          tailscaleState.httpsPort !== httpsPort
        ) {
          emitState()
          throw new Error(
            `Cannot disable externally managed Tailscale HTTPS listener on port :${tailscaleState.httpsPort}. Manage it directly with tailscale serve.`,
          )
        }
        try {
          tailscaleState = normalizeTailscaleState(
            await disableTs(activePort(), httpsPort),
          )
          tailscaleInspected = true
          syncProjectRemoteApiBaseUrl()
        } catch (error) {
          await refreshTailscaleLocked()
          emitState()
          throw error
        }
        if (tailscaleState.status === 'connected') {
          emitState()
          throw new Error(
            `Tailscale Serve listener on port :${tailscaleState.httpsPort} is still active after disabling :${httpsPort}.`,
          )
        }
        return emitState()
      })
    },

    rotateToken(): Promise<MobileBridgeState> {
      return runExclusive(async () => {
        if (disposed) return buildState()
        if (server) {
          server.rotateToken()
        } else {
          rotateBridgeToken(options.configOptions)
        }
        return emitState()
      })
    },

    saveNotifications(
      patch: MobileBridgeNotificationPatch,
    ): Promise<MobileBridgeState> {
      return runExclusive(async () => {
        if (disposed) return buildState()
        const validated = validateNotificationSettingsPatch(patch)
        if (server) {
          server.saveNotificationSettings(validated)
        } else {
          const store = createBridgeConfigStore({
            configOptions: options.configOptions,
          })
          store.updateNotifications(validated)
        }
        return emitState()
      })
    },

    testNotification(
      target: BridgeNotificationChannel,
    ): Promise<MobileBridgeTestResult> {
      return runExclusive(async () => {
        if (target !== 'bark' && target !== 'lark') {
          throw new TypeError(
            `Unsupported notification channel: ${String(target)}`,
          )
        }
        if (server) {
          return server.sendTestNotification(target)
        }
        const summary = readConfigSummary()
        return runBridgeTestNotificationCall(() =>
          sendBridgeTestNotification(
            target,
            summary.notifications,
            summary.serverName,
            { fetchFn: options.fetchFn },
          ),
        )
      })
    },

    subscribe(listener: (state: MobileBridgeState) => void): () => void {
      if (disposed) return () => {}
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    setScreenRelockEnabled(nextRelock: boolean): void {
      screenRelockEnabled = nextRelock
      server?.screenSupervisor.setRelockEnabled(nextRelock)
    },

    probeLocalScreenPermissions(): Promise<ScreenPermissionsStatus> | null {
      if (disposed || !server) return null
      return server.screenSupervisor.probePermissions()
    },

    getLocalScreenSelfMirrorInfo(): LocalScreenSelfMirrorInfo {
      const summary = readConfigSummary()
      const endpoint =
        tailscaleState.status === 'connected' ? tailscaleState.httpsUrl : null
      return {
        serverId: summary.serverId,
        localPort: server ? server.port : null,
        endpoint,
      }
    },

    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      listeners.clear()
      await runExclusive(async () => {
        await stopServerLocked()
      })
    },
  }
}
