/**
 * Node HTTP JSON helpers and per-client WebSocket frame routing for the Host Bridge.
 */

import type { ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import type { RawData, WebSocket as WsSocket } from 'ws'
import type { HerdrIpcSender } from '../main/herdr/ipc-dispatch.ts'
import type { HerdrRuntime } from '../main/herdr/runtime.ts'
import type { HerdrAttachEvent } from '../shared/herdr.ts'
import {
  decodePtyFrame,
  encodePtyFrame,
  PTY_FRAME_KIND_AUTO_IN,
  PTY_FRAME_KIND_IN,
  PTY_FRAME_KIND_OUT,
} from './binary-pty.ts'
import {
  extractClientRequestId,
  parseBridgeClientFrame,
  toBridgeErrorPayload,
} from './protocol.ts'

const WS_OPEN = 1

export type ConnectedBridgeClient = {
  id: number
  authToken: string
  ws: WsSocket
  closed: boolean
  lastSeenMs: number
  watchedTerminals: Map<string, number>
  activeTerminal: string | null
  sender: HerdrIpcSender
}

export const UNAUTHORIZED_BODY = JSON.stringify({
  ok: false,
  error: {
    code: 'unauthorized',
    message: 'Missing or invalid Bearer token.',
  },
})

export const NOT_FOUND_BODY = JSON.stringify({
  ok: false,
  error: { code: 'invalid_request', message: 'Not found.' },
})

export const UPGRADE_FAILED_BODY = JSON.stringify({
  ok: false,
  error: { code: 'invalid_request', message: 'WebSocket upgrade failed.' },
})

export function sendJsonResponse(
  res: ServerResponse,
  status: number,
  body: string,
): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
  })
  res.end(body)
}

export function rejectUpgradeResponse(
  socket: Duplex,
  status: number,
  reason: string,
  body: string,
): void {
  const bytes = Buffer.byteLength(body, 'utf8')
  try {
    socket.write(
      `HTTP/1.1 ${status} ${reason}\r\n` +
        'Content-Type: application/json; charset=utf-8\r\n' +
        'Cache-Control: no-store\r\n' +
        'Connection: close\r\n' +
        `Content-Length: ${bytes}\r\n\r\n` +
        body,
    )
  } catch {
    // Socket may already be closed.
  } finally {
    socket.destroy()
  }
}

export function parseHttpPathname(rawUrl: string | undefined): string {
  try {
    return new URL(rawUrl ?? '/', 'http://localhost').pathname
  } catch {
    return '/'
  }
}

function rawDataToUint8Array(raw: RawData): Uint8Array {
  if (raw instanceof Uint8Array) return raw
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw)
  if (Array.isArray(raw)) return Buffer.concat(raw)
  return new Uint8Array(raw)
}

export function sendTextSafe(
  client: ConnectedBridgeClient,
  text: string,
  onError?: (context: string, error: unknown) => void,
): void {
  if (client.closed || client.ws.readyState !== WS_OPEN) return
  try {
    client.ws.send(text, (error) => {
      if (error && !client.closed) onError?.('ws:send', error)
    })
  } catch {
    // Closed socket will be torn down by the WebSocket close handler.
  }
}

function sendBinarySafe(
  client: ConnectedBridgeClient,
  bytes: Uint8Array,
  onError?: (context: string, error: unknown) => void,
): void {
  if (client.closed || client.ws.readyState !== WS_OPEN) return
  try {
    client.ws.send(bytes, { binary: true }, (error) => {
      if (error && !client.closed) onError?.('ws:send', error)
    })
  } catch {
    // Closed socket will be torn down by the WebSocket close handler.
  }
}

export function bindBridgeClientSocket(params: {
  ws: WsSocket
  clientId: number
  authToken: string
  runtime: HerdrRuntime
  clients: Map<number, ConnectedBridgeClient>
  onClientCountChange: () => void
  onRequest: (
    client: ConnectedBridgeClient,
    id: string,
    scope: 'herdr' | 'workspace' | 'bridge',
    payload: unknown,
  ) => Promise<void>
  onClose: (clientId: number) => void
  onError?: (context: string, error: unknown) => void
}): void {
  const { ws, clientId, authToken, runtime, clients, onError } = params
  const client: ConnectedBridgeClient = {
    id: clientId,
    authToken,
    ws,
    closed: false,
    lastSeenMs: Date.now(),
    watchedTerminals: new Map(),
    activeTerminal: null,
    sender: {
      id: clientId,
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
            sendBinarySafe(client, frame, onError)
          } catch (error) {
            onError?.('pty:encode', error)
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
          onError,
        )
      },
    },
  }

  clients.set(clientId, client)
  params.onClientCountChange()

  // Unconditionally push initial snapshot so clients flip to connected immediately.
  sendTextSafe(
    client,
    JSON.stringify({
      type: 'event',
      event: 'snapshot',
      data: runtime.client.getSnapshot(),
    }),
    onError,
  )

  ws.on('message', (raw: RawData, isBinary: boolean) => {
    if (client.closed) return
    client.lastSeenMs = Date.now()

    if (isBinary) {
      try {
        const frame = decodePtyFrame(rawDataToUint8Array(raw))
        if (
          frame.kind !== PTY_FRAME_KIND_IN &&
          frame.kind !== PTY_FRAME_KIND_AUTO_IN
        ) {
          onError?.(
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
        onError?.('pty:decode', error)
      }
      return
    }

    const rawText =
      typeof raw === 'string'
        ? raw
        : new TextDecoder('utf-8').decode(rawDataToUint8Array(raw))
    let parsed: ReturnType<typeof parseBridgeClientFrame>
    try {
      parsed = parseBridgeClientFrame(rawText)
    } catch (error) {
      const reqId = extractClientRequestId(rawText)
      if (reqId !== null) {
        sendTextSafe(
          client,
          JSON.stringify({
            type: 'res',
            id: reqId,
            ok: false,
            error: toBridgeErrorPayload(error),
          }),
          onError,
        )
      }
      onError?.('ws:parse', error)
      return
    }

    switch (parsed.type) {
      case 'ping':
        sendTextSafe(client, '{"type":"pong"}', onError)
        return
      case 'pong':
        return
      case 'attachControl':
        try {
          runtime.handleAttachControl(client.id, parsed.payload)
        } catch (error) {
          onError?.('ws:attachControl', error)
        }
        return
      case 'req':
        void params.onRequest(client, parsed.id, parsed.scope, parsed.payload)
        return
    }
  })

  ws.on('error', (error) => {
    onError?.('ws:socket', error)
  })

  ws.on('close', () => {
    params.onClose(clientId)
  })
}
