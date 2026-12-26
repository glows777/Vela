/**
 * Node HTTP server, `/v1/health` + `/v1/ws` upgrade routing, and optional
 * headless `HerdrRuntime` + `vela daemon` bootstrap for the Host Bridge.
 */

import { readFileSync } from 'node:fs'
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import type { Duplex } from 'node:stream'
import type { WebSocketServer } from 'ws'
import type { HerdrClientOptions } from '../main/herdr/client.ts'
import { createHerdrRuntime, type HerdrRuntime } from '../main/herdr/runtime.ts'
import { handleProjectsRpcHttpRequest } from '../main/projects/rpc-http.ts'
import type { ProjectRuntime } from '../main/projects/runtime.ts'
import { verifyBearerHeader } from './auth.ts'
import type { BridgeHealthResponse } from './protocol.ts'
import type { BridgeRouterSession } from './server-router.ts'
import {
  bindBridgeClientSocket,
  type ConnectedBridgeClient,
  NOT_FOUND_BODY,
  parseHttpPathname,
  parseHttpWantsDelta,
  rejectUpgradeResponse,
  sendJsonResponse,
  UNAUTHORIZED_BODY,
  UPGRADE_FAILED_BODY,
} from './server-ws.ts'
import {
  createVelaDaemonBridge,
  type VelaDaemonBridge,
} from './vela-daemon-bridge.ts'

export function readDesktopPackageVersion(): string {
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

export async function bootstrapBridgeRuntime(options: {
  runtime?: HerdrRuntime
  herdrOptions?: HerdrClientOptions
  userDataDir?: string
  enableVelaDaemon?: boolean
  velaDaemonBridge?: VelaDaemonBridge
  velaAgentDir?: string
  velaSocketPath?: string
}): Promise<{
  runtime: HerdrRuntime
  ownsRuntime: boolean
  velaDaemon?: VelaDaemonBridge
  ownsVelaDaemon: boolean
}> {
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
  return { runtime, ownsRuntime, velaDaemon, ownsVelaDaemon }
}

export function createBridgeHttpServer(params: {
  wss: WebSocketServer
  runtime: HerdrRuntime
  projectRuntime?: ProjectRuntime
  clients: Map<number, ConnectedBridgeClient>
  routerSession: BridgeRouterSession
  isDisposed: () => boolean
  getToken: () => string
  syncConfigFromDisk: () => void
  buildHealth: () => BridgeHealthResponse
  allocateClientId: () => number
  onClientCountChange: () => void
  onClose: (clientId: number) => void
  onError?: (context: string, error: unknown) => void
}): Server {
  const {
    wss,
    runtime,
    projectRuntime,
    clients,
    routerSession,
    isDisposed,
    getToken,
    syncConfigFromDisk,
    buildHealth,
    allocateClientId,
    onClientCountChange,
    onClose,
    onError,
  } = params

  const httpServer = createServer(
    (req: IncomingMessage, res: ServerResponse) => {
      const pathname = parseHttpPathname(req.url)
      if (req.method === 'GET' && pathname === '/v1/health') {
        syncConfigFromDisk()
        if (!verifyBearerHeader(req.headers.authorization, getToken())) {
          sendJsonResponse(res, 401, UNAUTHORIZED_BODY)
          return
        }
        sendJsonResponse(res, 200, JSON.stringify(buildHealth()))
        return
      }
      if (req.method === 'GET' && pathname === '/v1/ws') {
        syncConfigFromDisk()
        if (!verifyBearerHeader(req.headers.authorization, getToken())) {
          sendJsonResponse(res, 401, UNAUTHORIZED_BODY)
          return
        }
        sendJsonResponse(res, 400, UPGRADE_FAILED_BODY)
        return
      }
      if (req.method === 'POST' && pathname === '/v1/projects/rpc') {
        void handleProjectsRpcHttpRequest({
          req,
          res,
          router: routerSession.router,
          runtime: projectRuntime,
        }).catch((error) => {
          onError?.('http:projects-rpc', error)
          if (!res.headersSent) {
            sendJsonResponse(
              res,
              500,
              JSON.stringify({
                ok: false,
                error: {
                  code: 'internal_error',
                  message: 'Internal projects RPC error.',
                },
              }),
            )
          }
        })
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
      const authToken = getToken()
      if (!verifyBearerHeader(req.headers.authorization, authToken)) {
        rejectUpgradeResponse(socket, 401, 'Unauthorized', UNAUTHORIZED_BODY)
        return
      }
      const clientId = allocateClientId()
      const wantsDelta = parseHttpWantsDelta(req.url)
      wss.handleUpgrade(req, socket, head, (ws) => {
        if (isDisposed()) {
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
          onClientCountChange,
          onRequest: routerSession.handleClientRequest,
          onClose,
          onError,
        })
      })
    },
  )

  return httpServer
}

export function listenHttpServer(
  httpServer: Server,
  port: number,
  host: string,
): Promise<void> {
  return new Promise<void>((resolveListen, rejectListen) => {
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
    httpServer.listen(port, host)
  })
}
