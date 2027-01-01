/**
 * Node HTTP server, `/v1/health` + `/v1/ws` upgrade routing, and headless
 * `HerdrRuntime` bootstrap (with direct read-only `vela.db` + `~/.vela` models
 * — zero `vela daemon` dependency) for the Host Bridge.
 */

import { readFileSync } from 'node:fs'
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import type { WebSocketServer } from 'ws'
import type { HerdrClientOptions } from '../main/herdr/client.ts'
import { createHerdrRuntime, type HerdrRuntime } from '../main/herdr/runtime.ts'
import { createDirectHerdrVelaAdapters } from '../main/herdr/vela-direct-read.ts'
import { resizeRasterImageThumbnail } from '../main/image-data.ts'
import {
  handleProjectsMcpBridgeHttpRequest,
  type ProjectMcpRuntimePorts,
} from '../main/projects/mcp-server.ts'
import type { ProjectRuntime } from '../main/projects/runtime.ts'
import { listLocalVelaModelsDirect } from '../main/settings/models-direct.ts'
import { verifyBearerHeader } from './auth.ts'
import type { BridgeHealthResponse } from './protocol.ts'
import type { BridgeScreenMount } from './screen-ws.ts'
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

const FORBIDDEN_ORIGIN_BODY = JSON.stringify({
  error: 'Browser Origin requests are not allowed',
})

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
  velaAgentDir?: string
}): Promise<{
  runtime: HerdrRuntime
  ownsRuntime: boolean
}> {
  const ownsRuntime = options.runtime === undefined
  if (!ownsRuntime) {
    return { runtime: options.runtime!, ownsRuntime: false }
  }
  const agentDir =
    options.velaAgentDir?.trim() ||
    process.env.VELA_AGENT_DIR?.trim() ||
    join(homedir(), '.vela')
  const adapters = createDirectHerdrVelaAdapters({
    getAgentDir: () => agentDir,
    listLocalVelaModels: async () =>
      listLocalVelaModelsDirect({
        agentDir,
        userDataDir: options.userDataDir,
      }),
  })
  const runtime = createHerdrRuntime(options.herdrOptions, {
    ...adapters,
    userDataDir: options.userDataDir,
    velaAgentDir: agentDir,
    resizeAttachmentImage: resizeRasterImageThumbnail,
  })
  return { runtime, ownsRuntime: true }
}

export function createBridgeHttpServer(params: {
  wss: WebSocketServer
  screenMount?: BridgeScreenMount
  runtime: HerdrRuntime
  projectRuntime?: ProjectRuntime
  projectMcpPorts?: ProjectMcpRuntimePorts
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
    screenMount,
    runtime,
    projectRuntime,
    projectMcpPorts,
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

  const authorizeBridgeHttpRequest = (
    req: IncomingMessage,
    res: ServerResponse,
  ): boolean => {
    if (req.headers.origin) {
      sendJsonResponse(res, 403, FORBIDDEN_ORIGIN_BODY)
      return false
    }
    syncConfigFromDisk()
    if (!verifyBearerHeader(req.headers.authorization, getToken())) {
      sendJsonResponse(res, 401, UNAUTHORIZED_BODY)
      return false
    }
    return true
  }

  const httpServer = createServer(
    (req: IncomingMessage, res: ServerResponse) => {
      const pathname = parseHttpPathname(req.url)
      if (req.method === 'GET' && pathname === '/v1/health') {
        if (!authorizeBridgeHttpRequest(req, res)) return
        sendJsonResponse(res, 200, JSON.stringify(buildHealth()))
        return
      }
      if (req.method === 'GET' && pathname === '/v1/ws') {
        if (!authorizeBridgeHttpRequest(req, res)) return
        sendJsonResponse(res, 400, UPGRADE_FAILED_BODY)
        return
      }
      if (
        req.method === 'GET' &&
        pathname === '/v1/screen/diag' &&
        screenMount
      ) {
        syncConfigFromDisk()
        if (!screenMount.authorizeHttpRequest(req, res, getToken())) return
        screenMount.handleDiagHttpRequest(req, res)
        return
      }
      if (req.method === 'GET' && pathname === '/v1/screen/ws' && screenMount) {
        syncConfigFromDisk()
        if (!screenMount.authorizeHttpRequest(req, res, getToken())) return
        sendJsonResponse(res, 400, UPGRADE_FAILED_BODY)
        return
      }
      if (pathname === '/v1/projects/mcp') {
        void handleProjectsMcpBridgeHttpRequest({
          req,
          res,
          rpcAuth: projectRuntime?.rpcAuth,
          ports: projectMcpPorts,
        }).catch((error) => {
          onError?.('http:projects-mcp', error)
          if (!res.headersSent) {
            sendJsonResponse(
              res,
              500,
              JSON.stringify({
                jsonrpc: '2.0',
                id: null,
                error: {
                  code: -32603,
                  message: 'Internal projects MCP error.',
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
      if (req.method === 'GET' && pathname === '/v1/screen/ws' && screenMount) {
        syncConfigFromDisk()
        screenMount.handleUpgrade(req, socket, head, getToken())
        return
      }
      if (req.method !== 'GET' || pathname !== '/v1/ws') {
        rejectUpgradeResponse(socket, 404, 'Not Found', NOT_FOUND_BODY)
        return
      }
      if (req.headers.origin) {
        rejectUpgradeResponse(socket, 403, 'Forbidden', FORBIDDEN_ORIGIN_BODY)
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
