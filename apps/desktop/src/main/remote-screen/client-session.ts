/**
 * Electron-free Main-Process Remote Screen WebSocket proxy & session manager.
 *
 * Security invariants:
 * - Zero Bearer tokens cross into the Renderer: all `/v1/screen/ws` sockets
 *   are opened here using `RemoteHostRegistry.getCredentials(hostId)` and
 *   strictly sent via `Authorization: Bearer <token>` headers.
 * - Enforces `assertAllowedRemoteBridgeBaseUrl` + `followRedirects: false`.
 * - Enforces fail-loud Self-Mirror Guard (`serverId` match, loopback self-port,
 *   or matching local Tailscale bridge origin) before opening any socket.
 * - Never logs or persists unlock passwords; scrubs tokens & passwords from
 *   every error via `sanitizeBridgeError` / `redactScreenSecrets`.
 * - Fail-fast on non-retryable HTTP `401`/`403`/`404`/`3xx` and WS close `4001`.
 */

import { randomUUID } from 'node:crypto'
import type { ClientRequest, IncomingMessage } from 'node:http'
import WebSocket, { type RawData } from 'ws'
import {
  assertValidRemoteHostId,
  type RemoteHostId,
} from '../../shared/remote-hosts.ts'
import type {
  RemoteScreenConnectOptions,
  RemoteScreenConnectResult,
  RemoteScreenErrorCode,
  RemoteScreenEvent,
  RemoteScreenSessionState,
  RemoteScreenSystemPermissionPane,
} from '../../shared/remote-screen-bridge.ts'
import {
  decodeScreenBinaryFrame,
  parseScreenHostMessage,
  parseScreenViewerMessage,
  redactScreenSecrets,
  SCREEN_FRAME_HEADER_BYTES,
  SCREEN_FRAME_MAX_JPEG_BYTES,
  SCREEN_MAX_CLIENT_JSON_BYTES,
  type ScreenPermissionsStatus,
  type ScreenViewerMessage,
} from '../../shared/screen-protocol.ts'
import type { LocalScreenSelfMirrorInfo } from '../mobile-bridge/controller.ts'
import {
  closeWebSocketBounded,
  computeReconnectDelayMs,
  type DetachedSocketMap,
  rawDataToUint8Array,
  terminateAllDetachedSockets,
  terminateWebSocketSafe,
} from '../remote-hosts/bridge-client-frames.ts'
import type { RemoteHostRegistry } from '../remote-hosts/registry.ts'
import {
  assertAllowedRemoteBridgeBaseUrl,
  assertAllowedRemoteBridgeWebSocketUrl,
  assertValidBridgeToken,
  formatSanitizedBridgeError,
  isLoopbackHost,
  sanitizeBridgeError,
} from '../remote-hosts/url-policy.ts'
import type { ScreenHostAdapter } from './host-ipc.ts'
import { createDefaultScreenHostAdapter } from './native-host-adapter.ts'

const BRIDGE_CLOSE_TOKEN_ROTATED = 4001
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000
const DEFAULT_RECONNECT_BASE_MS = 1_000
const DEFAULT_RECONNECT_MAX_MS = 15_000
const DEFAULT_MAX_RECONNECT_ATTEMPTS = 8
const SCREEN_WS_MAX_INBOUND_BYTES =
  SCREEN_FRAME_HEADER_BYTES + SCREEN_FRAME_MAX_JPEG_BYTES + 1024

const ALLOWED_PERMISSION_SETTINGS_URLS: Readonly<
  Record<RemoteScreenSystemPermissionPane, string>
> = {
  screen_recording:
    'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  accessibility:
    'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
}

export function resolveSystemPermissionSettingsUrl(pane: unknown): string {
  if (pane !== 'screen_recording' && pane !== 'accessibility') {
    throw new TypeError(
      `Unsupported system permission settings pane: "${String(pane)}".`,
    )
  }
  return ALLOWED_PERMISSION_SETTINGS_URLS[pane]
}

const utf8Decoder = new TextDecoder('utf-8')

export class RemoteScreenClientError extends Error {
  readonly code: RemoteScreenErrorCode

  constructor(code: RemoteScreenErrorCode, message: string) {
    super(message)
    this.name = 'RemoteScreenClientError'
    this.code = code
  }
}

/** Builds a validated `ws://` or `wss://` `/v1/screen/ws` URL with zero credentials in query params. */
export function toRemoteScreenWebSocketUrl(
  baseUrl: string,
  options?: RemoteScreenConnectOptions,
): string {
  const normalizedBase = assertAllowedRemoteBridgeBaseUrl(baseUrl)
  const parsed = new URL(normalizedBase)
  parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:'
  const basePath = parsed.pathname.replace(/\/+$/, '')
  parsed.pathname = `${basePath}/v1/screen/ws`
  parsed.search = ''
  parsed.hash = ''
  parsed.searchParams.set('bin', '1')
  parsed.searchParams.set('ack', '1')
  if (
    options?.displayId !== undefined &&
    Number.isInteger(options.displayId) &&
    options.displayId >= 0
  ) {
    parsed.searchParams.set('display', String(options.displayId))
  }
  if (
    options?.windowId !== undefined &&
    Number.isInteger(options.windowId) &&
    options.windowId >= 0
  ) {
    parsed.searchParams.set('window', String(options.windowId))
  }
  if (
    options?.fit &&
    Number.isFinite(options.fit.w) &&
    Number.isFinite(options.fit.h) &&
    options.fit.w >= 1 &&
    options.fit.h >= 1
  ) {
    parsed.searchParams.set(
      'fit',
      `${Math.round(options.fit.w)}x${Math.round(options.fit.h)}`,
    )
  }
  return assertAllowedRemoteBridgeWebSocketUrl(parsed.toString())
}

function resolveUrlPort(parsed: URL): number {
  if (parsed.port) return Number.parseInt(parsed.port, 10)
  return parsed.protocol === 'https:' ? 443 : 80
}

/**
 * Fails loudly when the target Remote Host points at this local Mac's own
 * embedded Host Bridge (matching `serverId`, loopback self-port, or matching
 * Tailscale Serve origin), preventing recursive self-mirroring.
 */
export function assertNotSelfMirror(
  target: { serverId: string; baseUrl: string; name?: string },
  localInfo: LocalScreenSelfMirrorInfo | null | undefined,
): void {
  if (!localInfo) return
  const targetServerId = target.serverId.trim()
  const localServerId = localInfo.serverId.trim()
  if (targetServerId && localServerId && targetServerId === localServerId) {
    throw new RemoteScreenClientError(
      'self_mirror',
      'Cannot open Remote Screen to this Mac itself (matching Host Bridge serverId).',
    )
  }
  const parsedTarget = new URL(assertAllowedRemoteBridgeBaseUrl(target.baseUrl))
  if (
    localInfo.localPort !== null &&
    isLoopbackHost(parsedTarget.hostname) &&
    resolveUrlPort(parsedTarget) === localInfo.localPort
  ) {
    throw new RemoteScreenClientError(
      'self_mirror',
      'Cannot open Remote Screen to the local Host Bridge loopback port on this Mac.',
    )
  }
  if (localInfo.endpoint) {
    try {
      const parsedLocal = new URL(localInfo.endpoint)
      if (parsedLocal.origin === parsedTarget.origin) {
        throw new RemoteScreenClientError(
          'self_mirror',
          'Cannot open Remote Screen to this Mac’s own Tailscale Host Bridge endpoint.',
        )
      }
    } catch (error) {
      if (error instanceof RemoteScreenClientError) throw error
    }
  }
}

export type RemoteScreenClientManagerOptions = {
  registry: Pick<RemoteHostRegistry, 'getCredentials' | 'getSummary'>
  getLocalSelfMirrorInfo?: () => LocalScreenSelfMirrorInfo | null
  probeRunningBridgePermissions?: () => Promise<ScreenPermissionsStatus> | null
  createFallbackAdapter?: () => ScreenHostAdapter
  onEvent: (ownerId: number, event: RemoteScreenEvent) => void
  onError?: (context: string, error: Error) => void
  handshakeTimeoutMs?: number
  reconnectBaseDelayMs?: number
  reconnectMaxDelayMs?: number
  maxReconnectAttempts?: number
  random?: () => number
}

export type RemoteScreenClientManager = {
  connect(
    ownerId: number,
    hostId: RemoteHostId,
    options?: RemoteScreenConnectOptions,
  ): Promise<RemoteScreenConnectResult>
  disconnect(sessionId: string, ownerId?: number): Promise<void>
  disconnectOwner(ownerId: number): void
  send(
    sessionId: string,
    message: ScreenViewerMessage,
    ownerId?: number,
  ): Promise<void>
  probeLocalPermissions(): Promise<ScreenPermissionsStatus>
  getActiveSessionCount(): number
  dispose(): void
}

type ActiveScreenSession = {
  readonly sessionId: string
  readonly ownerId: number
  readonly hostId: RemoteHostId
  readonly hostName: string
  readonly wsUrl: string
  readonly token: string
  ws: WebSocket | null
  reconnectTimer: ReturnType<typeof setTimeout> | null
  reconnectAttempts: number
  closed: boolean
  fatal: boolean
}

export function createRemoteScreenClientManager(
  options: RemoteScreenClientManagerOptions,
): RemoteScreenClientManager {
  const handshakeTimeoutMs =
    options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
  const reconnectBaseDelayMs =
    options.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_MS
  const reconnectMaxDelayMs =
    options.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_MS
  const maxReconnectAttempts =
    options.maxReconnectAttempts ?? DEFAULT_MAX_RECONNECT_ATTEMPTS
  const random = options.random ?? Math.random

  const sessions = new Map<string, ActiveScreenSession>()
  const detachedSockets: DetachedSocketMap = new Map()
  let disposed = false

  const emitState = (
    session: ActiveScreenSession,
    state: RemoteScreenSessionState,
    extra?: {
      errorCode?: RemoteScreenErrorCode
      error?: string
      fatal?: boolean
    },
  ): void => {
    if (disposed) return
    options.onEvent(session.ownerId, {
      type: 'state',
      sessionId: session.sessionId,
      hostId: session.hostId,
      state,
      ...(extra?.errorCode ? { errorCode: extra.errorCode } : {}),
      ...(extra?.error ? { error: extra.error } : {}),
      ...(extra?.fatal ? { fatal: true } : {}),
    })
  }

  const reportSafeError = (
    context: string,
    err: unknown,
    secrets: readonly (string | null | undefined)[] = [],
  ): void => {
    if (disposed || !options.onError) return
    options.onError(context, sanitizeBridgeError(err, secrets))
  }

  const clearReconnectTimer = (session: ActiveScreenSession): void => {
    if (session.reconnectTimer !== null) {
      clearTimeout(session.reconnectTimer)
      session.reconnectTimer = null
    }
  }

  const teardownSessionSocket = (
    session: ActiveScreenSession,
    code: number,
    reason: string,
    immediate: boolean,
  ): void => {
    clearReconnectTimer(session)
    const sock = session.ws
    session.ws = null
    if (sock) {
      closeWebSocketBounded(sock, code, reason, immediate, detachedSockets)
    }
  }

  const failSessionFatal = (
    session: ActiveScreenSession,
    errorCode: RemoteScreenErrorCode,
    message: string,
  ): void => {
    session.fatal = true
    session.closed = true
    teardownSessionSocket(session, 1000, errorCode, true)
    sessions.delete(session.sessionId)
    emitState(session, 'error', {
      errorCode,
      error: formatSanitizedBridgeError(message, [session.token]),
      fatal: true,
    })
  }

  const scheduleReconnect = (
    session: ActiveScreenSession,
    detail: string,
  ): void => {
    if (disposed || session.closed || session.fatal) return
    if (session.reconnectAttempts >= maxReconnectAttempts) {
      failSessionFatal(
        session,
        'connection_failed',
        detail || 'Remote screen connection lost after repeated retries.',
      )
      return
    }
    const delayMs = computeReconnectDelayMs(
      session.reconnectAttempts++,
      reconnectBaseDelayMs,
      reconnectMaxDelayMs,
      random,
    )
    emitState(session, 'reconnecting', {
      errorCode: 'disconnected',
      error: detail,
    })
    session.reconnectTimer = setTimeout(() => {
      session.reconnectTimer = null
      if (!disposed && !session.closed && !session.fatal) {
        openSessionSocket(session, true)
      }
    }, delayMs)
    session.reconnectTimer.unref?.()
  }

  const handleUpgradeRejection = (
    session: ActiveScreenSession,
    statusCode: number,
  ): void => {
    if (statusCode === 401) {
      failSessionFatal(
        session,
        'auth_required',
        'Authentication failed (HTTP 401 Unauthorized). Re-authenticate this remote host in Settings.',
      )
      return
    }
    if (statusCode === 403) {
      failSessionFatal(
        session,
        'forbidden',
        'Remote screen access was rejected (HTTP 403 Forbidden).',
      )
      return
    }
    if (statusCode === 404) {
      failSessionFatal(
        session,
        'not_found',
        'Remote host does not expose /v1/screen/ws (HTTP 404). Update Vela on the remote Mac.',
      )
      return
    }
    if (statusCode >= 300 && statusCode < 400) {
      failSessionFatal(
        session,
        'policy_rejected',
        `Remote screen upgrade returned HTTP ${statusCode} redirect; redirects are disallowed.`,
      )
      return
    }
    scheduleReconnect(
      session,
      `Remote screen WebSocket upgrade failed (HTTP ${statusCode || 'error'}).`,
    )
  }

  const openSessionSocket = (
    session: ActiveScreenSession,
    isReconnect: boolean,
  ): void => {
    if (disposed || session.closed || session.fatal) return
    emitState(session, isReconnect ? 'reconnecting' : 'connecting')

    const socket = new WebSocket(session.wsUrl, {
      headers: { Authorization: `Bearer ${session.token}` },
      followRedirects: false,
      maxPayload: SCREEN_WS_MAX_INBOUND_BYTES,
      handshakeTimeout: handshakeTimeoutMs,
    })
    session.ws = socket

    let lastSocketError: string | null = null
    let handledTerminal = false

    socket.on('open', () => {
      if (session.ws !== socket || session.closed || disposed) {
        terminateWebSocketSafe(socket)
        return
      }
      session.reconnectAttempts = 0
      emitState(session, 'connected')
    })

    socket.on('message', (raw: RawData, isBinary: boolean) => {
      if (session.ws !== socket || session.closed || disposed) return
      if (isBinary) {
        try {
          const decoded = decodeScreenBinaryFrame(rawDataToUint8Array(raw))
          // Copy JPEG subarray into a standalone Uint8Array for clean structured clone over Electron IPC.
          const jpegCopy = new Uint8Array(decoded.jpeg.byteLength)
          jpegCopy.set(decoded.jpeg)
          options.onEvent(session.ownerId, {
            type: 'frame',
            sessionId: session.sessionId,
            seq: decoded.seq,
            width: decoded.width,
            height: decoded.height,
            bytes: jpegCopy,
          })
        } catch (error) {
          reportSafeError('remote-screen:decode-frame', error, [session.token])
        }
        return
      }

      const text =
        typeof raw === 'string'
          ? raw
          : utf8Decoder.decode(rawDataToUint8Array(raw))
      try {
        const message = parseScreenHostMessage(text)
        options.onEvent(session.ownerId, {
          type: 'message',
          sessionId: session.sessionId,
          message,
        })
      } catch (error) {
        reportSafeError('remote-screen:parse-host-message', error, [
          session.token,
        ])
      }
    })

    socket.on(
      'unexpected-response',
      (req: ClientRequest, res: IncomingMessage) => {
        res?.resume?.()
        res?.destroy?.()
        req?.destroy?.()
        if (session.ws !== socket || handledTerminal) {
          terminateWebSocketSafe(socket)
          return
        }
        handledTerminal = true
        session.ws = null
        terminateWebSocketSafe(socket)
        if (session.closed || disposed) return
        handleUpgradeRejection(session, res.statusCode ?? 0)
      },
    )

    socket.on('error', (error: Error) => {
      if (session.ws !== socket) return
      lastSocketError = formatSanitizedBridgeError(error, [session.token])
      reportSafeError('remote-screen:ws-error', error, [session.token])
    })

    socket.on('close', (code: number, reasonBuf: Buffer) => {
      if (session.ws !== socket || handledTerminal) return
      handledTerminal = true
      session.ws = null
      if (disposed || session.closed || session.fatal) return
      if (code === BRIDGE_CLOSE_TOKEN_ROTATED) {
        failSessionFatal(
          session,
          'auth_required',
          'Remote Host Bridge token was rotated (close 4001). Re-authenticate to reconnect.',
        )
        return
      }
      const rawReason = reasonBuf.length > 0 ? reasonBuf.toString('utf8') : ''
      const detail =
        lastSocketError ||
        (rawReason
          ? formatSanitizedBridgeError(rawReason, [session.token])
          : '') ||
        `Remote screen connection closed (code ${code}).`
      scheduleReconnect(session, detail)
    })
  }

  return {
    async connect(
      ownerId: number,
      hostId: RemoteHostId,
      connectOpts?: RemoteScreenConnectOptions,
    ): Promise<RemoteScreenConnectResult> {
      if (disposed) {
        throw new RemoteScreenClientError(
          'disconnected',
          'Remote screen manager is disposed.',
        )
      }
      const validHostId = assertValidRemoteHostId(hostId)
      const creds = await options.registry.getCredentials(validHostId)
      if (!creds) {
        throw new RemoteScreenClientError(
          'host_unknown',
          `Unknown remote host "${validHostId}".`,
        )
      }

      let token: string
      let wsUrl: string
      try {
        token = assertValidBridgeToken(creds.token)
        assertNotSelfMirror(
          {
            serverId: creds.serverId,
            baseUrl: creds.baseUrl,
            name: creds.name,
          },
          options.getLocalSelfMirrorInfo?.(),
        )
        wsUrl = toRemoteScreenWebSocketUrl(creds.baseUrl, connectOpts)
      } catch (error) {
        if (error instanceof RemoteScreenClientError) throw error
        throw new RemoteScreenClientError(
          'policy_rejected',
          formatSanitizedBridgeError(error, [creds.token]),
        )
      }

      const sessionId = `rscr-${randomUUID()}`
      const session: ActiveScreenSession = {
        sessionId,
        ownerId,
        hostId: validHostId,
        hostName: creds.name,
        wsUrl,
        token,
        ws: null,
        reconnectTimer: null,
        reconnectAttempts: 0,
        closed: false,
        fatal: false,
      }
      sessions.set(sessionId, session)
      setImmediate(() => {
        if (disposed || session.closed || sessions.get(sessionId) !== session) {
          return
        }
        try {
          openSessionSocket(session, false)
        } catch (error) {
          session.closed = true
          session.fatal = true
          sessions.delete(sessionId)
          const safeMsg = redactScreenSecrets(
            formatSanitizedBridgeError(error, [session.token]),
            [session.token],
          )
          emitState(session, 'error', {
            errorCode: 'connection_failed',
            error: safeMsg,
            fatal: true,
          })
        }
      })

      return {
        sessionId,
        hostId: validHostId,
        hostName: creds.name,
      }
    },

    async disconnect(sessionId: string, ownerId?: number): Promise<void> {
      if (typeof sessionId !== 'string' || !sessionId.trim()) return
      const session = sessions.get(sessionId)
      if (!session) return
      if (ownerId !== undefined && session.ownerId !== ownerId) {
        throw new RemoteScreenClientError(
          'forbidden',
          'Remote screen session belongs to another window.',
        )
      }
      session.closed = true
      sessions.delete(sessionId)
      teardownSessionSocket(session, 1000, 'Client disconnected', false)
      emitState(session, 'disconnected')
    },

    disconnectOwner(ownerId: number): void {
      for (const session of [...sessions.values()]) {
        if (session.ownerId !== ownerId) continue
        session.closed = true
        sessions.delete(session.sessionId)
        teardownSessionSocket(session, 1000, 'Owner window closed', true)
      }
    },

    async send(
      sessionId: string,
      rawMessage: ScreenViewerMessage,
      ownerId?: number,
    ): Promise<void> {
      if (disposed) {
        throw new RemoteScreenClientError(
          'disconnected',
          'Remote screen manager is disposed.',
        )
      }
      const session = sessions.get(sessionId)
      if (!session || session.closed) {
        throw new RemoteScreenClientError(
          'disconnected',
          'Remote screen session is not active.',
        )
      }
      if (ownerId !== undefined && session.ownerId !== ownerId) {
        throw new RemoteScreenClientError(
          'forbidden',
          'Remote screen session belongs to another window.',
        )
      }

      const rawPassword =
        rawMessage &&
        typeof rawMessage === 'object' &&
        (rawMessage as { type?: unknown }).type === 'unlock' &&
        typeof (rawMessage as { password?: unknown }).password === 'string'
          ? (rawMessage as { password: string }).password
          : undefined
      const secrets = rawPassword
        ? [session.token, rawPassword]
        : [session.token]

      let validated: ScreenViewerMessage
      try {
        validated = parseScreenViewerMessage(rawMessage)
      } catch (error) {
        const msg = redactScreenSecrets(
          formatSanitizedBridgeError(error, secrets),
          secrets,
        )
        throw new RemoteScreenClientError('invalid_message', msg)
      }

      const payload = JSON.stringify(validated)
      if (Buffer.byteLength(payload, 'utf8') > SCREEN_MAX_CLIENT_JSON_BYTES) {
        throw new RemoteScreenClientError(
          'invalid_message',
          `Remote screen message exceeded ${SCREEN_MAX_CLIENT_JSON_BYTES}-byte limit.`,
        )
      }

      const socket = session.ws
      if (!socket || socket.readyState !== WebSocket.OPEN) {
        throw new RemoteScreenClientError(
          'disconnected',
          'Remote screen WebSocket is not connected.',
        )
      }

      await new Promise<void>((resolve, reject) => {
        try {
          socket.send(payload, (error) => {
            if (!error) {
              resolve()
              return
            }
            const safeMsg = redactScreenSecrets(
              formatSanitizedBridgeError(error, secrets),
              secrets,
            )
            reject(new RemoteScreenClientError('connection_failed', safeMsg))
          })
        } catch (error) {
          const safeMsg = redactScreenSecrets(
            formatSanitizedBridgeError(error, secrets),
            secrets,
          )
          reject(new RemoteScreenClientError('connection_failed', safeMsg))
        }
      })
    },

    async probeLocalPermissions(): Promise<ScreenPermissionsStatus> {
      const runningProbe = options.probeRunningBridgePermissions?.()
      if (runningProbe) {
        return await runningProbe
      }
      const adapter =
        options.createFallbackAdapter?.() ?? createDefaultScreenHostAdapter()
      if (!adapter.probePermissions) {
        return { screenRecording: 'unknown', accessibility: 'unknown' }
      }
      try {
        return await adapter.probePermissions()
      } catch (error) {
        reportSafeError('remote-screen:probe-permissions', error)
        return { screenRecording: 'unknown', accessibility: 'unknown' }
      }
    },

    getActiveSessionCount: () => sessions.size,

    dispose(): void {
      if (disposed) return
      disposed = true
      for (const session of [...sessions.values()]) {
        session.closed = true
        teardownSessionSocket(session, 1000, 'Manager disposed', true)
      }
      sessions.clear()
      terminateAllDetachedSockets(detachedSockets)
    },
  }
}
