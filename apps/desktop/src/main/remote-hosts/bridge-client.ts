/**
 * Electron-free WebSocket + Binary PTY client for connecting to a remote
 * `Vela Host Bridge` (`GET /v1/ws?delta=1` with `Authorization: Bearer <token>`).
 *
 * Enforces fail-closed URL policy (`https://` or Tailscale `100.64.0.0/10` /
 * loopback), `followRedirects: false`, typed RPC, binary PTY frames (`0x01`/`0x02`/`0x03`),
 * delta snapshot reconstruction, 15s heartbeat ping, 45s read timeout, bounded
 * exponential backoff reconnect (1s -> 30s with jitter), immediate retry halt on
 * `401 Unauthorized` / WS close `4001` (`'auth_required'`), and zero leaks on `dispose()`.
 */

import type { ClientRequest, IncomingMessage } from 'node:http'
import WebSocket, { type RawData } from 'ws'
import {
  encodePtyFrame,
  PTY_FRAME_KIND_AUTO_IN,
  PTY_FRAME_KIND_IN,
} from '../../bridge/binary-pty.ts'
import {
  BRIDGE_MAX_JSON_BYTES,
  type BridgeRequestScope,
} from '../../bridge/protocol.ts'
import type { HerdrAttachControl, HerdrSnapshot } from '../../shared/herdr.ts'
import { createSnapshotDeltaReceiver } from '../../shared/herdr-snapshot-delta.ts'
import {
  closeWebSocketBounded,
  computeReconnectDelayMs,
  type DetachedSocketMap,
  decodeServerPtyBinary,
  dispatchBridgeTextFrame,
  PendingRpcTracker,
  ReconnectSendWaitQueue,
  RemoteBridgeClientError,
  type RemoteBridgeClientErrorCode,
  type RemoteBridgeEventKey,
  type RemoteBridgeEventMap,
  type RemoteBridgeRequestOptions,
  RemoteBridgeRpcError,
  type RemoteHostBridgeClientOptions,
  rawDataToUint8Array,
  resolveBridgeRequestConfig,
  terminateAllDetachedSockets,
  terminateWebSocketSafe,
} from './bridge-client-frames.ts'
import {
  createDefaultRemoteHostStatus,
  type RemoteHostId,
  type RemoteHostStatus,
} from './types.ts'
import {
  assertAllowedRemoteBridgeBaseUrl,
  assertValidBridgeToken,
  formatSanitizedBridgeError,
  toBridgeWebSocketUrl,
} from './url-policy.ts'

export {
  RemoteBridgeClientError,
  type RemoteBridgeEventMap,
  type RemoteBridgeRequestOptions,
  RemoteBridgeRpcError,
  type RemoteHostBridgeClientOptions,
}

const DEFAULT_RPC_TIMEOUT_MS = 30_000
const DEFAULT_SEND_WAIT_MS = 5_000
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000
const DEFAULT_READ_TIMEOUT_MS = 45_000
const DEFAULT_RECONNECT_BASE_MS = 1_000
const DEFAULT_RECONNECT_MAX_MS = 30_000
const BRIDGE_CLOSE_TOKEN_ROTATED = 4001

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8')

type ListenerSetMap = {
  [K in RemoteBridgeEventKey]: Set<(payload: RemoteBridgeEventMap[K]) => void>
}

type ConnectWaiter = {
  resolve: () => void
  reject: (reason: Error) => void
}

function clientError(
  code: RemoteBridgeClientErrorCode,
  message: string,
): RemoteBridgeClientError {
  return new RemoteBridgeClientError(code, message)
}

export class RemoteHostBridgeClient {
  readonly hostId?: RemoteHostId

  private baseUrl: string
  private token: string
  private readonly autoReconnect: boolean
  private readonly rpcTimeoutMs: number
  private readonly sendWaitMs: number
  private readonly handshakeTimeoutMs: number
  private readonly heartbeatIntervalMs: number
  private readonly readTimeoutMs: number
  private readonly reconnectBaseDelayMs: number
  private readonly reconnectMaxDelayMs: number
  private readonly now: () => number
  private readonly random: () => number
  private readonly onError?: (context: string, error: Error) => void

  private readonly listeners: ListenerSetMap = {
    status: new Set(),
    snapshot: new Set(),
    project: new Set(),
    transcript: new Set(),
    livePreview: new Set(),
    replySuggestions: new Set(),
    stepSummary: new Set(),
    skillSuggestion: new Set(),
    interaction: new Set(),
    attach: new Set(),
    pty: new Set(),
  }

  private readonly pendingRpcs = new PendingRpcTracker()
  private readonly sendWaitQueue = new ReconnectSendWaitQueue()
  private readonly connectWaiters: ConnectWaiter[] = []
  private readonly detachedSockets: DetachedSocketMap = new Map()
  private readonly snapshotReceiver: ReturnType<
    typeof createSnapshotDeltaReceiver
  >

  private ws: WebSocket | null = null
  private latestSnapshot: HerdrSnapshot | null = null
  private status: RemoteHostStatus = createDefaultRemoteHostStatus()
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private readTimeoutTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private pendingPingSentMs: number | null = null
  private pendingCloseError: string | null = null
  private reconnectAttempts = 0
  private manualDisconnect = false
  private authBlocked = false
  private redirectBlocked = false
  private disposed = false

  constructor(options: RemoteHostBridgeClientOptions) {
    this.hostId = options.hostId
    this.baseUrl = assertAllowedRemoteBridgeBaseUrl(options.baseUrl)
    this.token = assertValidBridgeToken(options.token)
    this.autoReconnect = options.autoReconnect !== false
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS
    this.sendWaitMs = Math.max(0, options.sendWaitMs ?? DEFAULT_SEND_WAIT_MS)
    this.handshakeTimeoutMs =
      options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
    this.heartbeatIntervalMs =
      options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS
    this.readTimeoutMs = options.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS
    this.reconnectBaseDelayMs =
      options.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_MS
    this.reconnectMaxDelayMs =
      options.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_MS
    this.now = options.now ?? Date.now
    this.random = options.random ?? Math.random
    this.onError = options.onError

    this.snapshotReceiver = createSnapshotDeltaReceiver({
      fetchFull: () =>
        this.request<HerdrSnapshot>('herdr', { method: 'getSnapshot' }),
      onSnapshot: (snapshot) => {
        if (this.disposed) return
        this.latestSnapshot = snapshot
        if (snapshot.version !== this.status.coreVersion) {
          this.setStatus({ ...this.status, coreVersion: snapshot.version })
        }
        this.emit('snapshot', snapshot)
      },
    })
  }

  getBaseUrl(): string {
    return this.baseUrl
  }

  getStatus(): RemoteHostStatus {
    return { ...this.status }
  }

  getSnapshot(): HerdrSnapshot | null {
    return this.latestSnapshot
  }

  isConnected(): boolean {
    return (
      !this.disposed &&
      this.ws !== null &&
      this.ws.readyState === WebSocket.OPEN
    )
  }

  on<K extends RemoteBridgeEventKey>(
    event: K,
    listener: (payload: RemoteBridgeEventMap[K]) => void,
  ): () => void {
    if (this.disposed) return () => {}
    this.listeners[event].add(listener)
    return () => {
      this.listeners[event].delete(listener)
    }
  }

  connect(): Promise<void> {
    if (this.disposed) {
      return Promise.reject(
        clientError('disposed', 'Remote Host Bridge client is disposed.'),
      )
    }
    if (this.isConnected()) return Promise.resolve()
    this.manualDisconnect = false
    this.authBlocked = false
    this.redirectBlocked = false
    this.clearReconnectTimer()

    return new Promise<void>((resolve, reject) => {
      this.connectWaiters.push({ resolve, reject })
      if (this.ws && this.ws.readyState === WebSocket.CLOSING) {
        this.teardownSocket(1000, 'Reconnecting', false)
      }
      if (!this.ws || this.ws.readyState === WebSocket.CLOSED) {
        this.openSocket(false)
      }
    })
  }

  reconnect(): Promise<void> {
    if (this.disposed) {
      return Promise.reject(
        clientError('disposed', 'Remote Host Bridge client is disposed.'),
      )
    }
    this.teardownSocket(1000, 'Reconnecting', false)
    this.reconnectAttempts = 0
    return this.connect()
  }

  disconnect(): void {
    if (this.disposed) return
    this.manualDisconnect = true
    this.clearReconnectTimer()
    this.teardownSocket(1000, 'Client disconnected', false)
    const err = clientError(
      'disconnected',
      'Remote Host Bridge client disconnected.',
    )
    this.sendWaitQueue.rejectAll(err)
    this.rejectConnectWaiters(err)
    this.setStatus({
      ...this.status,
      state: 'disconnected',
      latencyMs: null,
      error: undefined,
    })
  }

  updateToken(
    newToken: string,
    options?: { baseUrl?: string; reconnect?: boolean },
  ): Promise<void> | void {
    if (this.disposed) {
      throw clientError('disposed', 'Remote Host Bridge client is disposed.')
    }
    const prevToken = this.token
    const prevBaseUrl = this.baseUrl
    const nextToken = assertValidBridgeToken(newToken)
    const nextBaseUrl =
      options?.baseUrl !== undefined
        ? assertAllowedRemoteBridgeBaseUrl(options.baseUrl)
        : prevBaseUrl
    this.token = nextToken
    this.baseUrl = nextBaseUrl
    this.authBlocked = false
    this.redirectBlocked = false
    this.reconnectAttempts = 0

    if (options?.reconnect) return this.reconnect()

    const endpointOrTokenChanged =
      nextBaseUrl !== prevBaseUrl || nextToken !== prevToken
    const hasActiveSocket =
      this.ws !== null && this.ws.readyState !== WebSocket.CLOSED
    const hasPendingReconnect =
      this.reconnectTimer !== null || this.status.state === 'reconnecting'

    if (endpointOrTokenChanged && (hasActiveSocket || hasPendingReconnect)) {
      this.clearReconnectTimer()
      this.teardownSocket(1000, 'Credentials updated', false)
      if (!this.manualDisconnect) {
        this.openSocket(false)
      }
      return
    }
    if (this.status.state === 'auth_required') {
      this.setStatus({
        ...this.status,
        state: 'disconnected',
        error: undefined,
      })
    }
  }

  cancelPendingSendWaits(reason = 'Send cancelled.'): void {
    this.sendWaitQueue.rejectAll(clientError('aborted', reason))
  }

  async request<T = unknown>(
    scope: BridgeRequestScope,
    payload: Record<string, unknown>,
    timeoutOrOptions: number | RemoteBridgeRequestOptions = this.rpcTimeoutMs,
  ): Promise<T> {
    this.assertRequestAllowed()
    const { timeoutMs, waitMs, shouldWait, signal } =
      resolveBridgeRequestConfig(scope, payload, timeoutOrOptions, {
        rpcTimeoutMs: this.rpcTimeoutMs,
        sendWaitMs: this.sendWaitMs,
      })
    if (
      (!this.ws || this.ws.readyState !== WebSocket.OPEN) &&
      shouldWait &&
      this.status.state === 'reconnecting'
    ) {
      await this.sendWaitQueue.wait({
        waitMs: Math.min(waitMs, timeoutMs),
        signal,
      })
    }
    if (signal?.aborted) {
      throw clientError('aborted', 'Remote Host Bridge request aborted.')
    }
    this.assertRequestAllowed()
    const socket = this.ws
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      throw clientError('disconnected', 'Remote Host Bridge is not connected.')
    }
    return await this.pendingRpcs.send<T>({
      socket,
      scope,
      payload,
      timeoutMs,
      getSecret: () => this.token,
    })
  }

  private assertRequestAllowed(): void {
    if (this.disposed) {
      throw clientError('disposed', 'Remote Host Bridge client is disposed.')
    }
    if (this.authBlocked) {
      throw clientError(
        'unauthorized',
        'Remote Host Bridge requires re-authentication.',
      )
    }
  }

  sendAttachControl(
    payload: HerdrAttachControl | Record<string, unknown>,
  ): boolean {
    if (!this.isConnected() || !this.ws) return false
    return this.sendTextSafe(
      this.ws,
      JSON.stringify({ type: 'attachControl', payload }),
    )
  }

  sendPtyInput(
    streamId: string,
    data: Uint8Array | string,
    automatic = false,
  ): boolean {
    const payload = typeof data === 'string' ? utf8Encoder.encode(data) : data
    const wire = encodePtyFrame({
      kind: automatic ? PTY_FRAME_KIND_AUTO_IN : PTY_FRAME_KIND_IN,
      streamId,
      payload,
    })
    if (!this.isConnected() || !this.ws) return false
    try {
      this.ws.send(wire, { binary: true }, (err) => {
        if (err && !this.disposed) this.reportError('ws:pty-send', err)
      })
      return true
    } catch (err) {
      this.reportError('ws:pty-send', err)
      return false
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.manualDisconnect = true
    this.clearReconnectTimer()
    this.clearConnectionTimers()
    this.teardownSocket(1000, 'Client disposed', true)
    terminateAllDetachedSockets(this.detachedSockets)
    this.snapshotReceiver.reset()
    this.latestSnapshot = null
    const disposedErr = clientError(
      'disposed',
      'Remote Host Bridge client disposed.',
    )
    this.sendWaitQueue.rejectAll(disposedErr)
    this.rejectConnectWaiters(disposedErr)
    for (const key of Object.keys(this.listeners) as RemoteBridgeEventKey[]) {
      this.listeners[key].clear()
    }
  }

  private emit<K extends RemoteBridgeEventKey>(
    event: K,
    payload: RemoteBridgeEventMap[K],
  ): void {
    for (const listener of [...this.listeners[event]]) {
      try {
        listener(payload)
      } catch (err) {
        this.reportError(`listener:${event}`, err)
      }
    }
  }

  private setStatus(next: RemoteHostStatus): void {
    this.status = { ...next }
    if (!this.disposed) this.emit('status', this.getStatus())
  }

  private reportError(context: string, err: unknown): void {
    if (this.disposed || !this.onError) return
    const sanitized = new Error(formatSanitizedBridgeError(err, [this.token]))
    if (err instanceof Error) sanitized.name = err.name
    this.onError(context, sanitized)
  }

  private openSocket(isReconnect: boolean): void {
    if (this.disposed || this.authBlocked || this.redirectBlocked) return
    const wsUrl = toBridgeWebSocketUrl(this.baseUrl, { delta: true })

    this.setStatus({
      ...this.status,
      state: isReconnect ? 'reconnecting' : 'connecting',
      latencyMs: null,
      error: isReconnect ? this.status.error : undefined,
    })

    const socket = new WebSocket(wsUrl, {
      headers: { Authorization: `Bearer ${this.token}` },
      followRedirects: false,
      maxPayload: BRIDGE_MAX_JSON_BYTES,
      handshakeTimeout: this.handshakeTimeoutMs,
    })
    this.ws = socket

    let lastSocketError: string | null = null
    let handledTerminal = false

    socket.on('open', () => {
      if (this.ws !== socket || this.disposed) {
        terminateWebSocketSafe(socket)
        return
      }
      this.reconnectAttempts = 0
      this.pendingPingSentMs = null
      this.pendingCloseError = null
      this.snapshotReceiver.reset()
      this.startHeartbeatAndWatchdog(socket)
      this.setStatus({
        ...this.status,
        state: 'connected',
        lastConnectedAt: this.now(),
        error: undefined,
      })
      for (const waiter of this.connectWaiters.splice(0)) waiter.resolve()
      this.sendWaitQueue.resolveAll()
    })

    socket.on('message', (raw: RawData, isBinary: boolean) => {
      if (this.ws !== socket || this.disposed) return
      this.armReadTimeout(socket)
      if (isBinary) {
        this.handleBinaryFrame(raw)
        return
      }
      const text =
        typeof raw === 'string'
          ? raw
          : utf8Decoder.decode(rawDataToUint8Array(raw))
      this.handleTextFrame(socket, text)
    })

    socket.on('pong', () => {
      if (this.ws === socket && !this.disposed) this.armReadTimeout(socket)
    })

    socket.on(
      'unexpected-response',
      (req: ClientRequest, res: IncomingMessage) => {
        res?.resume?.()
        res?.destroy?.()
        req?.destroy?.()
        if (this.ws !== socket || handledTerminal) {
          terminateWebSocketSafe(socket)
          return
        }
        handledTerminal = true
        this.ws = null
        this.clearConnectionTimers()
        terminateWebSocketSafe(socket)
        this.handleUpgradeRejection(res.statusCode ?? 0)
      },
    )

    socket.on('error', (err: Error) => {
      if (this.ws !== socket) return
      lastSocketError = formatSanitizedBridgeError(err, [this.token])
      this.reportError('ws:socket', err)
    })

    socket.on('close', (code: number, reasonBuf: Buffer) => {
      if (this.ws !== socket || handledTerminal) return
      handledTerminal = true
      this.ws = null
      this.clearConnectionTimers()
      this.snapshotReceiver.reset()
      if (this.disposed || this.manualDisconnect) return
      if (code === BRIDGE_CLOSE_TOKEN_ROTATED) {
        this.enterAuthRequired(
          'Remote Host Bridge token was rotated (close 4001). Re-authenticate to reconnect.',
        )
        return
      }
      const rawReason = reasonBuf.length > 0 ? reasonBuf.toString('utf8') : ''
      const closeOverride = this.pendingCloseError
      this.pendingCloseError = null
      const detail =
        closeOverride ||
        lastSocketError ||
        (rawReason
          ? formatSanitizedBridgeError(rawReason, [this.token])
          : '') ||
        `Remote Host Bridge connection closed (code ${code}).`
      this.handleRecoverableDisconnect(clientError('disconnected', detail))
    })
  }

  private handleUpgradeRejection(statusCode: number): void {
    if (statusCode === 401) {
      this.enterAuthRequired(
        'Authentication failed (HTTP 401 Unauthorized). Re-authenticate with the remote Host Bridge.',
      )
      return
    }
    if (statusCode >= 300 && statusCode < 400) {
      this.redirectBlocked = true
      const err = clientError(
        'redirect_disallowed',
        `Remote Host Bridge returned HTTP ${statusCode} redirect; redirects are disallowed.`,
      )
      this.pendingRpcs.rejectAll(err)
      this.sendWaitQueue.rejectAll(err)
      this.rejectConnectWaiters(err)
      this.setStatus({
        ...this.status,
        state: 'error',
        latencyMs: null,
        error: err.message,
      })
      return
    }
    this.handleRecoverableDisconnect(
      clientError(
        'disconnected',
        `Remote Host Bridge WebSocket upgrade rejected with HTTP ${statusCode || 'error'}.`,
      ),
    )
  }

  private enterAuthRequired(message: string): void {
    this.authBlocked = true
    this.clearReconnectTimer()
    const err = clientError('unauthorized', message)
    this.pendingRpcs.rejectAll(err)
    this.sendWaitQueue.rejectAll(err)
    this.rejectConnectWaiters(err)
    this.setStatus({
      ...this.status,
      state: 'auth_required',
      latencyMs: null,
      error: message,
    })
  }

  private handleRecoverableDisconnect(error: RemoteBridgeClientError): void {
    this.pendingRpcs.rejectAll(error)
    this.rejectConnectWaiters(error)
    if (
      !this.disposed &&
      !this.manualDisconnect &&
      !this.authBlocked &&
      !this.redirectBlocked &&
      this.autoReconnect
    ) {
      this.setStatus({
        ...this.status,
        state: 'reconnecting',
        latencyMs: null,
        error: error.message,
      })
      this.scheduleReconnect()
      return
    }
    this.sendWaitQueue.rejectAll(error)
    this.setStatus({
      ...this.status,
      state: 'disconnected',
      latencyMs: null,
      error: error.message,
    })
  }

  private scheduleReconnect(): void {
    if (
      this.disposed ||
      this.manualDisconnect ||
      this.authBlocked ||
      this.redirectBlocked ||
      this.reconnectTimer !== null
    ) {
      return
    }
    const delayMs = computeReconnectDelayMs(
      this.reconnectAttempts++,
      this.reconnectBaseDelayMs,
      this.reconnectMaxDelayMs,
      this.random,
    )
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (!this.disposed && !this.manualDisconnect && !this.authBlocked) {
        this.openSocket(true)
      }
    }, delayMs)
    this.reconnectTimer.unref?.()
  }

  private startHeartbeatAndWatchdog(socket: WebSocket): void {
    this.clearConnectionTimers()
    this.armReadTimeout(socket)
    if (this.heartbeatIntervalMs > 0) {
      this.heartbeatTimer = setInterval(() => {
        if (this.ws !== socket || this.disposed) return
        if (socket.readyState !== WebSocket.OPEN) return
        this.pendingPingSentMs = this.now()
        this.sendTextSafe(socket, '{"type":"ping"}')
      }, this.heartbeatIntervalMs)
      this.heartbeatTimer.unref?.()
    }
  }

  private armReadTimeout(socket: WebSocket): void {
    if (this.readTimeoutTimer !== null) {
      clearTimeout(this.readTimeoutTimer)
      this.readTimeoutTimer = null
    }
    if (this.readTimeoutMs <= 0 || this.disposed || this.ws !== socket) return
    this.readTimeoutTimer = setTimeout(() => {
      this.readTimeoutTimer = null
      if (this.ws !== socket || this.disposed) return
      const err = clientError(
        'timeout',
        `Remote Host Bridge read timeout after ${this.readTimeoutMs}ms.`,
      )
      this.pendingCloseError = err.message
      this.reportError('ws:read-timeout', err)
      terminateWebSocketSafe(socket)
    }, this.readTimeoutMs)
    this.readTimeoutTimer.unref?.()
  }

  private handleBinaryFrame(raw: RawData): void {
    try {
      const decoded = decodeServerPtyBinary(raw)
      this.emit('pty', { streamId: decoded.streamId, data: decoded.payload })
      this.emit('attach', {
        streamId: decoded.streamId,
        event: { type: 'data', data: decoded.payload },
      })
    } catch (err) {
      this.reportError('pty:decode', err)
    }
  }

  private handleTextFrame(socket: WebSocket, text: string): void {
    dispatchBridgeTextFrame(text, {
      token: this.token,
      pendingRpcs: this.pendingRpcs,
      snapshotReceiver: this.snapshotReceiver,
      sendPong: () => {
        this.sendTextSafe(socket, '{"type":"pong"}')
      },
      onPong: () => {
        if (this.pendingPingSentMs === null) return
        const latencyMs = Math.max(
          0,
          Math.round(this.now() - this.pendingPingSentMs),
        )
        this.pendingPingSentMs = null
        if (this.status.latencyMs !== latencyMs) {
          this.setStatus({ ...this.status, latencyMs })
        }
      },
      onProjectsOk: () => {
        if (this.status.projectsError) {
          this.setStatus({ ...this.status, projectsError: undefined })
        }
      },
      onProjectsError: (hint) => {
        if (this.status.projectsError !== hint) {
          this.setStatus({ ...this.status, projectsError: hint })
        }
      },
      emit: (event, payload) => this.emit(event, payload),
      reportError: (context, err) => this.reportError(context, err),
    })
  }

  private sendTextSafe(socket: WebSocket, text: string): boolean {
    if (this.disposed || socket.readyState !== WebSocket.OPEN) return false
    try {
      socket.send(text, (err) => {
        if (err && !this.disposed) this.reportError('ws:send', err)
      })
      return true
    } catch (err) {
      this.reportError('ws:send', err)
      return false
    }
  }

  private teardownSocket(
    code: number,
    reason: string,
    immediate: boolean,
  ): void {
    const socket = this.ws
    this.ws = null
    this.clearConnectionTimers()
    this.snapshotReceiver.reset()
    this.pendingRpcs.rejectAll(
      clientError(this.disposed ? 'disposed' : 'disconnected', reason),
    )
    if (socket) {
      closeWebSocketBounded(
        socket,
        code,
        reason,
        immediate,
        this.detachedSockets,
      )
    }
  }

  private clearConnectionTimers(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    if (this.readTimeoutTimer !== null) {
      clearTimeout(this.readTimeoutTimer)
      this.readTimeoutTimer = null
    }
    this.pendingPingSentMs = null
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  private rejectConnectWaiters(error: Error): void {
    for (const waiter of this.connectWaiters.splice(0)) waiter.reject(error)
  }
}
