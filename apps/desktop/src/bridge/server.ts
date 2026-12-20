/**
 * Headless Bun HTTP + WebSocket Host Bridge exposing Electron-free `HerdrRuntime`
 * and `dispatchWorkspaceInspectorRequest` over Tailscale (`GET /v1/health`,
 * `GET /v1/ws`), with Bearer authentication, binary PTY framing, CREDIT flow
 * control, multi-client refcount/attach isolation, optional `vela daemon`
 * attachment, and optional Bark/Lark webhooks.
 */

import { readFileSync } from 'node:fs'
import type { ServerWebSocket } from 'bun'
import type { HerdrClientOptions } from '../main/herdr/client.ts'
import type { HerdrIpcSender } from '../main/herdr/ipc-dispatch.ts'
import { isRecord } from '../main/herdr/model.ts'
import { createHerdrRuntime, type HerdrRuntime } from '../main/herdr/runtime.ts'
import { dispatchWorkspaceInspectorRequest } from '../main/workspace-inspector/dispatch.ts'
import type { HerdrAttachEvent, HerdrSnapshot } from '../shared/herdr.ts'
import {
  type BridgeConfig,
  type BridgeConfigPathOptions,
  createBridgeConfigStore,
  resolveBindHost,
  verifyBearerHeader,
} from './auth.ts'
import {
  decodePtyFrame,
  encodePtyFrame,
  PTY_FRAME_KIND_AUTO_IN,
  PTY_FRAME_KIND_IN,
  PTY_FRAME_KIND_OUT,
} from './binary-pty.ts'
import { BridgeWebhookNotifier } from './notify-webhook.ts'
import {
  BRIDGE_DEFAULT_PORT,
  BRIDGE_MAX_JSON_BYTES,
  type BridgeHealthResponse,
  type BridgeInfo,
  BridgeRpcError,
  extractClientRequestId,
  parseBridgeClientFrame,
  toBridgeErrorPayload,
  validateNotificationSettingsPatch,
  validateTestNotificationTarget,
} from './protocol.ts'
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
    // Fall back when package.json cannot be read.
  }
  return '0.0.0'
}

type WsClientData = {
  clientId: number
  authToken: string
}

type ConnectedClient = {
  id: number
  authToken: string
  ws: ServerWebSocket<WsClientData>
  closed: boolean
  lastSeenMs: number
  watchedTerminals: Map<string, number>
  activeTerminal: string | null
  sender: HerdrIpcSender
}

export type BridgeServerOptions = {
  host?: string
  port?: number
  config?: BridgeConfig
  configOptions?: BridgeConfigPathOptions
  serverName?: string
  bridgeVersion?: string
  herdrOptions?: HerdrClientOptions
  userDataDir?: string
  enableVelaDaemon?: boolean
  velaDaemonBridge?: VelaDaemonBridge
  velaAgentDir?: string
  velaSocketPath?: string
  heartbeatIntervalMs?: number
  heartbeatTimeoutMs?: number
  fetchFn?: typeof fetch
  isHerdrFrontmost?: () => Promise<boolean>
  notificationEnv?: Record<string, string | undefined>
  onError?: (context: string, error: unknown) => void
}

export type BridgeServer = {
  readonly host: string
  readonly port: number
  readonly baseUrl: string
  readonly config: BridgeConfig
  readonly configPath: string
  readonly runtime: HerdrRuntime
  readonly connectedClientCount: () => number
  readonly isVelaDaemonConnected: () => boolean
  dispose(): Promise<void>
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  })
}

function unauthorizedResponse(): Response {
  return jsonResponse(
    {
      ok: false,
      error: {
        code: 'unauthorized',
        message: 'Missing or invalid Bearer token.',
      },
    },
    401,
  )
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
): Promise<BridgeServer> {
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

  let runtimeRef: HerdrRuntime | null = null
  const ownsVelaDaemon =
    options.velaDaemonBridge === undefined && options.enableVelaDaemon !== false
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

  const runtime = createHerdrRuntime(options.herdrOptions, {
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

  const startedAtMs = Date.now()
  const clients = new Map<number, ConnectedClient>()
  let nextClientId = 0
  let nextWatchToken = 0
  let disposed = false

  const syncConfigFromDisk = (): void => {
    const tokenChanged = configStore.syncFromDisk({
      onError: (error) => options.onError?.('config:reload', error),
    })
    if (!tokenChanged) return
    for (const client of [...clients.values()]) {
      if (client.authToken === config.token) continue
      try {
        client.ws.close(4001, 'Token rotated')
      } catch {
        // Ignore close errors on already-closed sockets.
      }
      cleanupClient(client.id)
    }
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

  const sendTextSafe = (client: ConnectedClient, text: string) => {
    if (client.closed) return
    try {
      client.ws.send(text)
    } catch {
      // Closed socket will be torn down by the WebSocket close handler.
    }
  }

  const sendBinarySafe = (client: ConnectedClient, bytes: Uint8Array) => {
    if (client.closed) return
    try {
      client.ws.send(bytes)
    } catch {
      // Closed socket will be torn down by the WebSocket close handler.
    }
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
      velaDaemonConnected: velaDaemon?.isConnected() ?? false,
      connectedClients: clients.size,
      uptimeMs: Math.max(0, Math.trunc(Date.now() - startedAtMs)),
    }
  }

  const dispatchBridgeScope = async (payload: unknown): Promise<unknown> => {
    if (!isRecord(payload) || typeof payload.method !== 'string') {
      throw new BridgeRpcError(
        'invalid_request',
        'Bridge request payload must contain a string method',
      )
    }
    switch (payload.method) {
      case 'getBridgeInfo':
        syncConfigFromDisk()
        return buildBridgeInfo()
      case 'getNotificationSettings':
        syncConfigFromDisk()
        return { ...config.notifications }
      case 'saveNotificationSettings': {
        const patch = validateNotificationSettingsPatch(payload.patch)
        return configStore.updateNotifications(patch)
      }
      case 'testNotification': {
        syncConfigFromDisk()
        const channel = validateTestNotificationTarget(payload.channel)
        return notifier.sendTest(channel)
      }
      default:
        throw new BridgeRpcError(
          'invalid_request',
          `Unsupported bridge method: ${payload.method}`,
        )
    }
  }

  const handleHerdrScope = async (
    client: ConnectedClient,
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
    client: ConnectedClient,
    id: string,
    scope: 'herdr' | 'workspace' | 'bridge',
    payload: unknown,
  ): Promise<void> => {
    syncConfigFromDisk()
    if (client.closed) return
    try {
      let data: unknown
      if (scope === 'herdr') {
        data = await handleHerdrScope(client, payload)
      } else if (scope === 'workspace') {
        data = await dispatchWorkspaceInspectorRequest(payload, {
          getHerdrClient: () => runtime.client,
        })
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
      )
    }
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
  }

  const unsubscribeSnapshot = runtime.subscribeSnapshot(
    (snapshot: HerdrSnapshot) => {
      if (disposed) return
      const liveAddresses = new Set(
        snapshot.terminals.map((terminal) => terminal.address),
      )
      let activeChanged = false
      for (const client of clients.values()) {
        for (const addr of [...client.watchedTerminals.keys()]) {
          if (!liveAddresses.has(addr)) client.watchedTerminals.delete(addr)
        }
        if (
          client.activeTerminal !== null &&
          !liveAddresses.has(client.activeTerminal)
        ) {
          client.activeTerminal = null
          activeChanged = true
        }
      }
      if (activeChanged) syncActiveTerminals()
      notifier.observeSnapshot(snapshot)

      if (clients.size === 0) return
      const wire = JSON.stringify({
        type: 'event',
        event: 'snapshot',
        data: snapshot,
      })
      for (const client of clients.values()) {
        sendTextSafe(client, wire)
      }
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
      sendTextSafe(client, wire)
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
      sendTextSafe(client, wire)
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
            client.ws.close(1001, 'Heartbeat timeout')
          } catch {
            // Ignore close errors on already-broken sockets.
          }
          cleanupClient(client.id)
          continue
        }
        sendTextSafe(client, '{"type":"ping"}')
      }
    }, heartbeatIntervalMs)
    heartbeatTimer.unref?.()
  }

  let server: ReturnType<typeof Bun.serve<WsClientData>>
  try {
    server = Bun.serve<WsClientData>({
      hostname: host,
      port: requestedPort,
      fetch(req, srv) {
        const url = new URL(req.url)
        if (req.method === 'GET' && url.pathname === '/v1/health') {
          syncConfigFromDisk()
          if (
            !verifyBearerHeader(req.headers.get('authorization'), config.token)
          ) {
            return unauthorizedResponse()
          }
          return jsonResponse(buildHealth())
        }
        if (req.method === 'GET' && url.pathname === '/v1/ws') {
          syncConfigFromDisk()
          if (
            !verifyBearerHeader(req.headers.get('authorization'), config.token)
          ) {
            return unauthorizedResponse()
          }
          const clientId = ++nextClientId
          if (
            srv.upgrade(req, { data: { clientId, authToken: config.token } })
          ) {
            return undefined
          }
          return jsonResponse(
            {
              ok: false,
              error: {
                code: 'invalid_request',
                message: 'WebSocket upgrade failed.',
              },
            },
            400,
          )
        }
        return jsonResponse(
          {
            ok: false,
            error: { code: 'invalid_request', message: 'Not found.' },
          },
          404,
        )
      },
      websocket: {
        maxPayloadLength: BRIDGE_MAX_JSON_BYTES,
        open(ws) {
          const id = ws.data.clientId
          const client: ConnectedClient = {
            id,
            authToken: ws.data.authToken,
            ws,
            closed: false,
            lastSeenMs: Date.now(),
            watchedTerminals: new Map(),
            activeTerminal: null,
            sender: {
              id,
              isDestroyed: () => client.closed,
              sendEvent: (streamId: string, event: HerdrAttachEvent) => {
                if (client.closed) return
                if (event.type === 'data') {
                  try {
                    const frame = encodePtyFrame({
                      kind: PTY_FRAME_KIND_OUT,
                      streamId,
                      payload: event.data,
                    })
                    sendBinarySafe(client, frame)
                  } catch (error) {
                    options.onError?.('pty:encode', error)
                  }
                  return
                }
                sendTextSafe(
                  client,
                  JSON.stringify({
                    type: 'event',
                    event: 'attach',
                    streamId,
                    data: event,
                  }),
                )
              },
            },
          }
          clients.set(id, client)
          // Unconditionally push initial snapshot so clients flip to connected immediately.
          sendTextSafe(
            client,
            JSON.stringify({
              type: 'event',
              event: 'snapshot',
              data: runtime.client.getSnapshot(),
            }),
          )
        },
        message(ws, raw) {
          const client = clients.get(ws.data.clientId)
          if (!client || client.closed) return
          client.lastSeenMs = Date.now()

          if (typeof raw !== 'string') {
            try {
              const bytes =
                raw instanceof Uint8Array ? raw : new Uint8Array(raw)
              const frame = decodePtyFrame(bytes)
              if (
                frame.kind !== PTY_FRAME_KIND_IN &&
                frame.kind !== PTY_FRAME_KIND_AUTO_IN
              ) {
                options.onError?.(
                  'pty:direction',
                  new Error(
                    `Rejected unexpected client binary frame kind 0x${frame.kind.toString(16)}`,
                  ),
                )
                return
              }
              runtime.handleAttachControl(client.id, {
                type: 'write',
                streamId: frame.streamId,
                data: frame.payload,
                automatic: frame.kind === PTY_FRAME_KIND_AUTO_IN,
              })
            } catch (error) {
              options.onError?.('pty:decode', error)
            }
            return
          }

          let parsed: ReturnType<typeof parseBridgeClientFrame>
          try {
            parsed = parseBridgeClientFrame(raw)
          } catch (error) {
            const reqId = extractClientRequestId(raw)
            if (reqId !== null) {
              sendTextSafe(
                client,
                JSON.stringify({
                  type: 'res',
                  id: reqId,
                  ok: false,
                  error: toBridgeErrorPayload(error),
                }),
              )
            }
            options.onError?.('ws:parse', error)
            return
          }

          switch (parsed.type) {
            case 'ping':
              sendTextSafe(client, '{"type":"pong"}')
              return
            case 'pong':
              return
            case 'attachControl':
              try {
                runtime.handleAttachControl(client.id, parsed.payload)
              } catch (error) {
                options.onError?.('ws:attachControl', error)
              }
              return
            case 'req':
              void handleClientRequest(
                client,
                parsed.id,
                parsed.scope,
                parsed.payload,
              )
              return
          }
        },
        close(ws) {
          cleanupClient(ws.data.clientId)
        },
      },
    })
  } catch (error) {
    if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer)
    unsubscribeSnapshot()
    unsubscribeTranscript()
    unsubscribeLivePreview()
    notifier.dispose()
    runtime.dispose()
    if (velaDaemon && ownsVelaDaemon) {
      await velaDaemon.dispose().catch(() => {})
    }
    throw error
  }

  const actualPort = server.port ?? requestedPort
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
    isVelaDaemonConnected: () => velaDaemon?.isConnected() ?? false,
    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      if (heartbeatTimer !== undefined) {
        clearInterval(heartbeatTimer)
        heartbeatTimer = undefined
      }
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
      server.stop(true)
      notifier.dispose()
      runtime.dispose()
      if (velaDaemon && ownsVelaDaemon) {
        await velaDaemon.dispose().catch(() => {})
      }
    },
  }
}
