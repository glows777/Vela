/**
 * Host Bridge mount for Remote Screen Control:
 * - `GET /v1/screen/ws`: WebSocket signaling, host control, pulse watchdog, and
 *   compact binary JPEG fallback frames (`[0x01][seq][w][h][jpeg]`)
 * - `GET /v1/screen/diag`: Zero-secret diagnostic JSON snapshot
 *
 * Security invariants:
 * - Enforces existing 256-bit `Authorization: Bearer` header verification
 * - Explicitly rejects missing/wrong tokens AND any query-string token (`?token=...`) with 401
 * - Rejects browser `Origin` requests with 403
 * - Never echoes unlock passwords in parse errors or error callbacks
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { type RawData, WebSocketServer, type WebSocket as WsSocket } from 'ws'
import {
  createScreenHostSupervisor,
  type ScreenHostSupervisor,
  type ScreenHostSupervisorOptions,
  type ScreenViewerTransport,
} from '../main/remote-screen/supervisor.ts'
import {
  hasDisallowedQueryToken,
  parseScreenViewerMessage,
  parseScreenWsConnectParams,
  redactScreenSecrets,
  SCREEN_MAX_CLIENT_JSON_BYTES,
  type ScreenHostMessage,
} from '../shared/screen-protocol.ts'
import { verifyBearerHeader } from './auth.ts'
import {
  closeWebSocketServerBounded,
  rejectUpgradeResponse,
  scheduleSocketTerminateFallback,
  sendJsonResponse,
  UNAUTHORIZED_BODY,
} from './server-ws.ts'

const WS_OPEN = 1

const FORBIDDEN_ORIGIN_BODY = JSON.stringify({
  error: 'Browser Origin requests are not allowed',
})

const QUERY_TOKEN_REJECTED_BODY = JSON.stringify({
  ok: false,
  error: {
    code: 'unauthorized',
    message:
      'Credentials in URL query parameters are not allowed; use Authorization: Bearer header.',
  },
})

type ConnectedScreenViewer = {
  id: string
  authToken: string
  ws: WsSocket
  closed: boolean
}

export type BridgeScreenMount = {
  readonly supervisor: ScreenHostSupervisor
  authorizeHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    authToken: string,
  ): boolean
  handleDiagHttpRequest(req: IncomingMessage, res: ServerResponse): void
  handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    authToken: string,
  ): void
  disconnectStaleClients(currentToken: string): void
  dispose(): Promise<void>
}

function rawDataToText(raw: RawData): string {
  if (typeof raw === 'string') return raw
  if (raw instanceof Uint8Array) return Buffer.from(raw).toString('utf8')
  if (raw instanceof ArrayBuffer) {
    return Buffer.from(new Uint8Array(raw)).toString('utf8')
  }
  return Buffer.concat(raw).toString('utf8')
}

export function createBridgeScreenMount(options: {
  supervisor?: ScreenHostSupervisor
  supervisorOptions?: ScreenHostSupervisorOptions
  isDisposed: () => boolean
  onError?: (context: string, error: unknown) => void
}): BridgeScreenMount {
  const ownsSupervisor = options.supervisor === undefined
  const supervisor =
    options.supervisor ??
    createScreenHostSupervisor({
      ...options.supervisorOptions,
      onError: (ctx, err) => {
        options.supervisorOptions?.onError?.(ctx, err)
        options.onError?.(`screen:${ctx}`, err)
      },
    })

  // `ws` maxPayload caps inbound client -> server frames only; outbound binary JPEG frames are unaffected.
  const screenWss = new WebSocketServer({
    noServer: true,
    maxPayload: SCREEN_MAX_CLIENT_JSON_BYTES,
  })
  screenWss.on('error', (error) => {
    options.onError?.('screen:ws:server', error)
  })

  const viewers = new Map<string, ConnectedScreenViewer>()
  const terminateTimers = new Set<ReturnType<typeof setTimeout>>()
  let nextViewerSeq = 0
  let disposed = false

  const sendSafeJson = (
    viewer: ConnectedScreenViewer,
    message: ScreenHostMessage,
  ): void => {
    if (viewer.closed || viewer.ws.readyState !== WS_OPEN) return
    try {
      viewer.ws.send(JSON.stringify(message), (error) => {
        if (error && !viewer.closed) {
          options.onError?.('screen:ws:send', error)
        }
      })
    } catch {
      // Closed socket will be torn down by the close listener.
    }
  }

  const sendSafeBinary = (
    viewer: ConnectedScreenViewer,
    bytes: Uint8Array,
  ): void => {
    if (viewer.closed || viewer.ws.readyState !== WS_OPEN) return
    try {
      viewer.ws.send(bytes, { binary: true }, (error) => {
        if (error && !viewer.closed) {
          options.onError?.('screen:ws:sendBinary', error)
        }
      })
    } catch {
      // Closed socket will be torn down by the close listener.
    }
  }

  const cleanupViewer = (viewerId: string): void => {
    const viewer = viewers.get(viewerId)
    if (!viewer) return
    viewer.closed = true
    viewers.delete(viewerId)
    void supervisor.detachViewer(viewerId).catch((error) => {
      options.onError?.('screen:detach', error)
    })
  }

  return {
    supervisor,

    authorizeHttpRequest(
      req: IncomingMessage,
      res: ServerResponse,
      authToken: string,
    ): boolean {
      if (req.headers.origin) {
        sendJsonResponse(res, 403, FORBIDDEN_ORIGIN_BODY)
        return false
      }
      if (hasDisallowedQueryToken(req.url)) {
        sendJsonResponse(res, 401, QUERY_TOKEN_REJECTED_BODY)
        return false
      }
      if (!verifyBearerHeader(req.headers.authorization, authToken)) {
        sendJsonResponse(res, 401, UNAUTHORIZED_BODY)
        return false
      }
      return true
    },

    handleDiagHttpRequest(_req: IncomingMessage, res: ServerResponse): void {
      const diag = supervisor.getDiagSnapshot()
      sendJsonResponse(res, 200, JSON.stringify(diag))
    },

    handleUpgrade(
      req: IncomingMessage,
      socket: Duplex,
      head: Buffer,
      authToken: string,
    ): void {
      if (req.headers.origin) {
        rejectUpgradeResponse(socket, 403, 'Forbidden', FORBIDDEN_ORIGIN_BODY)
        return
      }
      if (hasDisallowedQueryToken(req.url)) {
        rejectUpgradeResponse(
          socket,
          401,
          'Unauthorized',
          QUERY_TOKEN_REJECTED_BODY,
        )
        return
      }
      if (!verifyBearerHeader(req.headers.authorization, authToken)) {
        rejectUpgradeResponse(socket, 401, 'Unauthorized', UNAUTHORIZED_BODY)
        return
      }

      const connectParams = parseScreenWsConnectParams(req.url)
      screenWss.handleUpgrade(req, socket, head, (ws) => {
        if (disposed || options.isDisposed()) {
          try {
            ws.close(1001, 'Bridge shutting down')
          } catch {
            // Ignore close errors during shutdown race.
          }
          return
        }

        const viewerId = `screen-v${++nextViewerSeq}`
        const connected: ConnectedScreenViewer = {
          id: viewerId,
          authToken,
          ws,
          closed: false,
        }
        viewers.set(viewerId, connected)

        const transport: ScreenViewerTransport = {
          id: viewerId,
          connectParams,
          sendJson: (message) => sendSafeJson(connected, message),
          sendBinary: (bytes) => sendSafeBinary(connected, bytes),
          close: (code, reason) => {
            if (connected.closed) return
            try {
              ws.close(code, reason)
            } catch {
              // Ignore close errors on already-closed sockets.
            }
          },
        }

        ws.on('message', (raw: RawData, isBinary: boolean) => {
          if (connected.closed) return
          if (isBinary) {
            options.onError?.(
              'screen:ws:binary',
              new Error('Unexpected binary frame from screen viewer'),
            )
            return
          }
          const text = rawDataToText(raw)
          if (Buffer.byteLength(text, 'utf8') > SCREEN_MAX_CLIENT_JSON_BYTES) {
            options.onError?.(
              'screen:ws:size',
              new RangeError(
                `Viewer JSON frame exceeded ${SCREEN_MAX_CLIENT_JSON_BYTES} bytes`,
              ),
            )
            return
          }
          let parsed: ReturnType<typeof parseScreenViewerMessage>
          try {
            parsed = parseScreenViewerMessage(text)
          } catch (error) {
            const rawDetail =
              error instanceof Error ? error.message : String(error)
            // Never log raw text in case it was a malformed unlock payload.
            const safeDetail = redactScreenSecrets(rawDetail, [authToken])
            options.onError?.('screen:ws:parse', new Error(safeDetail))
            return
          }
          void supervisor
            .handleViewerMessage(viewerId, parsed)
            .catch((error) => {
              const rawDetail =
                error instanceof Error ? error.message : String(error)
              const secrets =
                parsed.type === 'unlock'
                  ? [parsed.password, authToken]
                  : [authToken]
              options.onError?.(
                'screen:ws:dispatch',
                new Error(redactScreenSecrets(rawDetail, secrets)),
              )
            })
        })

        ws.on('error', (error) => {
          options.onError?.('screen:ws:socket', error)
        })

        ws.on('close', () => {
          cleanupViewer(viewerId)
        })

        void supervisor.attachViewer(transport).catch((error) => {
          options.onError?.('screen:attach', error)
          cleanupViewer(viewerId)
          try {
            ws.close(1011, 'Failed to attach screen viewer')
          } catch {
            // Ignore close errors.
          }
        })
      })
    },

    disconnectStaleClients(currentToken: string): void {
      for (const viewer of [...viewers.values()]) {
        if (viewer.authToken === currentToken) continue
        try {
          viewer.ws.close(4001, 'Token rotated')
        } catch {
          // Ignore close errors on already-closed sockets.
        }
        scheduleSocketTerminateFallback(viewer.ws, terminateTimers)
        cleanupViewer(viewer.id)
      }
    },

    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      for (const timer of terminateTimers) clearTimeout(timer)
      terminateTimers.clear()
      const activeIds = [...viewers.keys()]
      for (const viewer of [...viewers.values()]) {
        viewer.closed = true
        try {
          viewer.ws.close(1001, 'Bridge shutting down')
        } catch {
          // Ignore close errors during shutdown.
        }
      }
      viewers.clear()
      await closeWebSocketServerBounded(screenWss)
      if (ownsSupervisor) {
        await supervisor.dispose()
      } else {
        await Promise.all(activeIds.map((id) => supervisor.detachViewer(id)))
      }
    },
  }
}
