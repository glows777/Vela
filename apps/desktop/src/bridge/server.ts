/**
 * Node `node:http` + `ws` Host Bridge exposing Electron-free `HerdrRuntime` and
 * `dispatchWorkspaceInspectorRequest` over Tailscale (`GET /v1/health`,
 * `GET /v1/ws`), shared by both Electron main (embedded) and the standalone CLI.
 * Supports Bearer authentication, binary PTY framing + CREDIT flow control,
 * multi-client refcount/attach isolation, optional `vela daemon` attachment,
 * and optional Bark/Lark webhooks.
 */

import { readFileSync } from 'node:fs'
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { WebSocketServer } from 'ws'
import type { HerdrClientOptions } from '../main/herdr/client.ts'
import { isRecord } from '../main/herdr/model.ts'
import { createHerdrRuntime, type HerdrRuntime } from '../main/herdr/runtime.ts'
import { dispatchWorkspaceInspectorRequest } from '../main/workspace-inspector/dispatch.ts'
import type { WorkspaceResolverDeps } from '../main/workspace-inspector/resolve.ts'
import type { HerdrSnapshot } from '../shared/herdr.ts'
import { diffHerdrSnapshot } from '../shared/herdr-snapshot-delta.ts'
import { bridgeRpcContract } from '../shared/protocol/bridge-contract.ts'
import { parseContractRequest } from '../shared/protocol/contract.ts'
import {
  type BridgeConfig,
  type BridgeConfigPathOptions,
  createBridgeConfigStore,
  resolveBindHost,
  verifyBearerHeader,
} from './auth.ts'
import { createBridgeUiCompiler } from './intelligent-ui.ts'
import { BridgeWebhookNotifier } from './notify-webhook.ts'
import {
  BRIDGE_DEFAULT_PORT,
  BRIDGE_MAX_JSON_BYTES,
  type BridgeHealthResponse,
  type BridgeInfo,
  type BridgeNotificationChannel,
  type BridgeNotificationSettings,
  type BridgeNotificationSettingsPatch,
  type BridgeRequestScope,
  sanitizeNotificationSettingsForWire,
  toBridgeErrorPayload,
  validateNotificationSettingsPatch,
} from './protocol.ts'
import {
  bindBridgeClientSocket,
  type ConnectedBridgeClient,
  closeBridgeServersBounded,
  NOT_FOUND_BODY,
  parseHttpPathname,
  parseHttpWantsDelta,
  rejectUpgradeResponse,
  scheduleSocketTerminateFallback,
  sendJsonResponse,
  sendTextSafe,
  UNAUTHORIZED_BODY,
  UPGRADE_FAILED_BODY,
} from './server-ws.ts'
import {
  createVelaDaemonBridge,
  type VelaDaemonBridge,
} from './vela-daemon-bridge.ts'

const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 65_000

function readDesktopPackageVersion(): string {
  try {
    const raw = readFileSync(
      new URL('../../package.json', import.meta.url),
      'utf8',
    )
    const parsed = JSON.parse(raw) as { version?: unknown }
    if (typeof parsed.version === 'string' && parsed.version.trim()) {
      return parsed.version.trim()
    }
  } catch {
    // Fall back when package.json cannot be read (e.g., packaged ASAR bundle).
  }
  return '0.0.0'
}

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
  workspaceResolver?: BridgeWorkspaceResolver
  herdrOptions?: HerdrClientOptions
  userDataDir?: string
  enableVelaDaemon?: boolean
  isVelaDaemonConnected?: () => boolean
  velaDaemonBridge?: VelaDaemonBridge
  velaAgentDir?: string
  velaSocketPath?: string
  heartbeatIntervalMs?: number
  heartbeatTimeoutMs?: number
  fetchFn?: typeof fetch
  isHerdrFrontmost?: () => Promise<boolean>
  notificationEnv?: Record<string, string | undefined>
  onClientCountChange?: (count: number) => void
  onError?: (context: string, error: unknown) => void
}

export type BridgeServerHandle = {
  readonly host: string
  readonly port: number
  readonly baseUrl: string
  readonly config: BridgeConfig
  readonly configPath: string
  readonly runtime: HerdrRuntime
  readonly connectedClientCount: () => number
  readonly isVelaDaemonConnected: () => boolean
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

export type BridgeServer = BridgeServerHandle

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

  const ownsRuntime = options.runtime === undefined
  let runtimeRef: HerdrRuntime | null = options.runtime ?? null
  const ownsVelaDaemon =
    ownsRuntime &&
    options.velaDaemonBridge === undefined &&
    options.enableVelaDaemon !== false
  const velaDaemon: VelaDaemonBridge | undefined =
    options.velaDaemonBridge ??
    (ownsVelaDaemon
      ? createVelaDaemonBridge({
          agentDir: options.velaAgentDir,
          socketPath: options.velaSocketPath,
          onSessionChanged: (sessionId) =>
            runtimeRef?.notifyVelaSessionChanged(sessionId),
          onStreamDelta: (delta) => runtimeRef?.notifyVelaStreamDelta(delta),
        })
      : undefined)

  if (velaDaemon && ownsVelaDaemon) {
    await velaDaemon.start()
  }

  const runtime =
    options.runtime ??
    createHerdrRuntime(options.herdrOptions, {
      userDataDir: options.userDataDir,
      velaAgentDir: velaDaemon?.agentDir ?? options.velaAgentDir,
      fetchVelaMessages: velaDaemon
        ? (input) => velaDaemon.fetchVelaMessages(input)
        : undefined,
      fetchVelaSessionTitle: velaDaemon
        ? (sessionId) => velaDaemon.fetchVelaSessionTitle(sessionId)
        : undefined,
      listVelaCandidates: velaDaemon
        ? (cwd, limit) => velaDaemon.listVelaCandidates(cwd, limit)
        : undefined,
      listLocalVelaModels: velaDaemon
        ? () => velaDaemon.listLocalVelaModels()
        : undefined,
      deleteLocalVelaSideSession: velaDaemon
        ? (id, parentId) => velaDaemon.deleteLocalVelaSideSession(id, parentId)
        : undefined,
    })
  runtimeRef = runtime

  const resolveWorkspaceDeps = (): WorkspaceResolverDeps => {
    if (!options.workspaceResolver) {
      return { getHerdrClient: () => runtime.client }
    }
    return typeof options.workspaceResolver === 'function'
      ? options.workspaceResolver()
      : options.workspaceResolver
  }

  const notifier = new BridgeWebhookNotifier({
    serverName: () => config.serverName,
    getNotificationSettings: () => config.notifications,
    getHerdrSettings: () => runtime.getSettings(),
    fetchFn: options.fetchFn,
    isHerdrFrontmost: options.isHerdrFrontmost,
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
  let nextWatchToken = 0
  let disposed = false

  const checkVelaDaemonConnected = (): boolean =>
    options.isVelaDaemonConnected?.() ?? velaDaemon?.isConnected() ?? false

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
    const hadActive = client.activeTerminal !== null
    client.activeTerminal = null
    if (hadActive) syncActiveTerminals()
    runtime.disconnectClient(clientId)
    notifyClientCount()
  }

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

  const dispatchBridgeScope = async (payload: unknown): Promise<unknown> => {
    const req = parseContractRequest(bridgeRpcContract, payload)
    switch (req.method) {
      case 'getBridgeInfo':
        syncConfigFromDisk()
        return buildBridgeInfo()
      case 'getNotificationSettings':
        syncConfigFromDisk()
        return sanitizeNotificationSettingsForWire(config.notifications)
      case 'saveNotificationSettings':
        return sanitizeNotificationSettingsForWire(
          configStore.updateNotifications(req.patch),
        )
      case 'testNotification': {
        syncConfigFromDisk()
        return notifier.sendTest(req.channel ?? 'all')
      }
    }
  }

  const handleHerdrScope = async (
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
      const result = await runtime.handleRequest(client.sender, payload)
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

  const handleClientRequest = async (
    client: ConnectedBridgeClient,
    id: string,
    scope: BridgeRequestScope,
    payload: unknown,
  ): Promise<void> => {
    syncConfigFromDisk()
    if (client.closed) return
    try {
      let data: unknown
      if (scope === 'herdr') {
        data = await handleHerdrScope(client, payload)
      } else if (scope === 'workspace') {
        data = await dispatchWorkspaceInspectorRequest(
          payload,
          resolveWorkspaceDeps(),
        )
      } else if (scope === 'ui') {
        data = uiCompiler.dispatch(payload)
      } else {
        data = await dispatchBridgeScope(payload)
      }
      if (client.closed) return
      sendTextSafe(
        client,
        JSON.stringify({
          type: 'res',
          id,
          ok: true,
          data: data === undefined ? null : data,
        }),
        options.onError,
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
        options.onError,
      )
    }
  }

  let lastFullBroadcastSnapshot: HerdrSnapshot | null = null
  const unsubscribeSnapshot = runtime.subscribeSnapshot(
    (snapshot: HerdrSnapshot) => {
      if (disposed) return
      if (snapshot.connection === 'connected') {
        const liveAddresses = new Set(
          snapshot.terminals.map((terminal) => terminal.address),
        )
        let activeChanged = false
        for (const client of clients.values()) {
          for (const addr of [...client.watchedTerminals.keys()]) {
            if (
              !liveAddresses.has(addr) &&
              !runtime.transcriptService.hasPendingMissGrace(addr)
            ) {
              client.watchedTerminals.delete(addr)
            }
          }
          if (
            client.activeTerminal !== null &&
            !liveAddresses.has(client.activeTerminal) &&
            !runtime.transcriptService.hasPendingMissGrace(
              client.activeTerminal,
            )
          ) {
            client.activeTerminal = null
            activeChanged = true
          }
        }
        if (activeChanged) syncActiveTerminals()
      }
      notifier.observeSnapshot(snapshot)

      if (clients.size === 0) {
        lastFullBroadcastSnapshot = snapshot
        return
      }
      const changedFromLastFull =
        lastFullBroadcastSnapshot === null ||
        diffHerdrSnapshot(lastFullBroadcastSnapshot, snapshot) !== null
      let fullWire: string | undefined
      for (const client of clients.values()) {
        if (client.wantsDelta) {
          client.snapshotSender.push(snapshot)
          continue
        }
        if (!changedFromLastFull) continue
        fullWire ??= JSON.stringify({
          type: 'event',
          event: 'snapshot',
          data: snapshot,
        })
        sendTextSafe(client, fullWire, options.onError)
      }
      lastFullBroadcastSnapshot = snapshot
    },
  )

  const unsubscribeTranscript = runtime.subscribeTranscript((state) => {
    if (disposed || clients.size === 0) return
    let wire: string | undefined
    for (const client of clients.values()) {
      if (!client.watchedTerminals.has(state.terminal)) continue
      wire ??= JSON.stringify({
        type: 'event',
        event: 'transcript',
        data: state,
      })
      sendTextSafe(client, wire, options.onError)
    }
  })

  const unsubscribeLivePreview = runtime.subscribeLivePreview((preview) => {
    if (disposed || clients.size === 0) return
    let wire: string | undefined
    for (const client of clients.values()) {
      if (!client.watchedTerminals.has(preview.terminal)) continue
      wire ??= JSON.stringify({
        type: 'event',
        event: 'livePreview',
        data: preview,
      })
      sendTextSafe(client, wire, options.onError)
    }
  })

  // Seed baseline with initial snapshot so existing blocked prompts never spam on start.
  notifier.observeSnapshot(runtime.client.getSnapshot())

  let heartbeatTimer: ReturnType<typeof setInterval> | undefined
  if (heartbeatIntervalMs > 0) {
    heartbeatTimer = setInterval(() => {
      if (disposed) return
      syncConfigFromDisk()
      const now = Date.now()
      for (const client of [...clients.values()]) {
        if (now - client.lastSeenMs > heartbeatTimeoutMs) {
          try {
            client.ws.terminate()
          } catch {
            // Ignore terminate errors on already-broken sockets.
          }
          cleanupClient(client.id)
          continue
        }
        sendTextSafe(client, '{"type":"ping"}', options.onError)
      }
    }, heartbeatIntervalMs)
    heartbeatTimer.unref?.()
  }

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: BRIDGE_MAX_JSON_BYTES,
  })
  wss.on('error', (error) => {
    options.onError?.('ws:server', error)
  })

  const httpServer = createServer(
    (req: IncomingMessage, res: ServerResponse) => {
      const pathname = parseHttpPathname(req.url)
      if (req.method === 'GET' && pathname === '/v1/health') {
        syncConfigFromDisk()
        if (!verifyBearerHeader(req.headers.authorization, config.token)) {
          sendJsonResponse(res, 401, UNAUTHORIZED_BODY)
          return
        }
        sendJsonResponse(res, 200, JSON.stringify(buildHealth()))
        return
      }
      if (req.method === 'GET' && pathname === '/v1/ws') {
        syncConfigFromDisk()
        if (!verifyBearerHeader(req.headers.authorization, config.token)) {
          sendJsonResponse(res, 401, UNAUTHORIZED_BODY)
          return
        }
        sendJsonResponse(res, 400, UPGRADE_FAILED_BODY)
        return
      }
      sendJsonResponse(res, 404, NOT_FOUND_BODY)
    },
  )

  httpServer.on(
    'upgrade',
    (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      const pathname = parseHttpPathname(req.url)
      if (req.method !== 'GET' || pathname !== '/v1/ws') {
        rejectUpgradeResponse(socket, 404, 'Not Found', NOT_FOUND_BODY)
        return
      }
      syncConfigFromDisk()
      if (!verifyBearerHeader(req.headers.authorization, config.token)) {
        rejectUpgradeResponse(socket, 401, 'Unauthorized', UNAUTHORIZED_BODY)
        return
      }
      const clientId = --nextClientId
      const authToken = config.token
      const wantsDelta = parseHttpWantsDelta(req.url)
      wss.handleUpgrade(req, socket, head, (ws) => {
        if (disposed) {
          try {
            ws.close(1001, 'Bridge shutting down')
          } catch {
            // Ignore close errors during shutdown race.
          }
          return
        }
        bindBridgeClientSocket({
          ws,
          clientId,
          authToken,
          wantsDelta,
          runtime,
          clients,
          onClientCountChange: notifyClientCount,
          onRequest: handleClientRequest,
          onClose: cleanupClient,
          onError: options.onError,
        })
      })
    },
  )

  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (err: Error) => {
        httpServer.off('listening', onListening)
        rejectListen(err)
      }
      const onListening = () => {
        httpServer.off('error', onError)
        resolveListen()
      }
      httpServer.once('error', onError)
      httpServer.once('listening', onListening)
      httpServer.listen(requestedPort, host)
    })
  } catch (error) {
    disposed = true
    if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = undefined
    }
    unsubscribeSnapshot()
    unsubscribeTranscript()
    unsubscribeLivePreview()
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
    if (ownsRuntime) {
      runtime.dispose()
    }
    if (velaDaemon && ownsVelaDaemon) {
      await velaDaemon.dispose().catch(() => {})
    }
    throw error
  }

  httpServer.on('error', (error) => {
    options.onError?.('http:server', error)
  })

  const address = httpServer.address() as AddressInfo | null
  const actualPort = address?.port ?? requestedPort
  const hostForUrl = host.includes(':') ? `[${host}]` : host
  const baseUrl = `http://${hostForUrl}:${actualPort}`

  return {
    host,
    port: actualPort,
    baseUrl,
    config,
    configPath,
    runtime,
    connectedClientCount: () => clients.size,
    isVelaDaemonConnected: checkVelaDaemonConnected,
    getClientCount: () => clients.size,
    getToken: () => {
      syncConfigFromDisk()
      return config.token
    },
    getServerIdentity: () => {
      syncConfigFromDisk()
      return {
        serverId: config.serverId,
        serverName: config.serverName,
      }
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
    async sendTestNotification(
      target: BridgeNotificationChannel,
    ): Promise<{ ok: boolean; error?: string }> {
      syncConfigFromDisk()
      try {
        const result = await notifier.sendTest(target)
        if (result.ok) return { ok: true }
        return {
          ok: false,
          error:
            result.errors.map((entry) => entry.message).join('; ') ||
            'Test notification failed.',
        }
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    },
    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      if (heartbeatTimer !== undefined) {
        clearInterval(heartbeatTimer)
        heartbeatTimer = undefined
      }
      for (const timer of pendingTerminateTimers) {
        clearTimeout(timer)
      }
      pendingTerminateTimers.clear()
      unsubscribeSnapshot()
      unsubscribeTranscript()
      unsubscribeLivePreview()
      for (const client of [...clients.values()]) {
        try {
          client.ws.close(1001, 'Bridge shutting down')
        } catch {
          // Ignore close errors during shutdown.
        }
        cleanupClient(client.id)
      }
      await closeBridgeServersBounded(httpServer, wss)
      notifier.dispose()
      if (ownsRuntime) {
        runtime.dispose()
      }
      if (velaDaemon && ownsVelaDaemon) {
        await velaDaemon.dispose().catch(() => {})
      }
    },
  }
}
