/**
 * Wire error classes, event maps, RPC pending-request tracker, socket teardown
 * helper, and inbound JSON/binary frame decoding for `RemoteHostBridgeClient`.
 * Strictly Electron-free.
 */

import { randomUUID } from 'node:crypto'
import WebSocket, { type RawData } from 'ws'
import { decodePtyFrame, PTY_FRAME_KIND_OUT } from '../../bridge/binary-pty.ts'
import {
  type BridgeErrorPayload,
  type BridgeRequestScope,
  BridgeRpcError,
} from '../../bridge/protocol.ts'
import type {
  HerdrAttachEvent,
  HerdrInteractionState,
  HerdrLivePreview,
  HerdrReplySuggestionsState,
  HerdrSnapshot,
  HerdrStepSummaryUpdate,
  HerdrTranscriptState,
  SkillSuggestionUpdate,
} from '../../shared/herdr.ts'
import type {
  createSnapshotDeltaReceiver,
  HerdrSnapshotDelta,
} from '../../shared/herdr-snapshot-delta.ts'
import type { BridgeErrorCode } from '../../shared/protocol/methods.ts'
import type { ProjectBridgeEvent } from '../../shared/protocol/projects-wire-results.ts'
import { isRecord } from '../herdr/model.ts'
import type { RemoteHostStatus } from './types.ts'
import { formatSanitizedBridgeError } from './url-policy.ts'

const FALLBACK_RPC_ERROR_TEXT = 'Remote Host Bridge RPC failed.'
const CLOSE_GRACE_MS = 250
const PROJECTS_NOT_CONFIGURED_HINT =
  'Remote Host Bridge does not have Projects enabled (check for .projects-controller.lock contention with another Vela process or --no-projects).'

export type RemoteBridgeClientErrorCode =
  | 'disconnected'
  | 'unauthorized'
  | 'redirect_disallowed'
  | 'timeout'
  | 'aborted'
  | 'protocol_error'
  | 'disposed'

export type RemoteBridgeRequestOptions = {
  timeoutMs?: number
  signal?: AbortSignal
  waitForReconnect?: boolean
  sendWaitMs?: number
}

export type RemoteHostBridgeClientOptions = {
  hostId?: import('./types.ts').RemoteHostId
  baseUrl: string
  token: string
  autoReconnect?: boolean
  rpcTimeoutMs?: number
  sendWaitMs?: number
  handshakeTimeoutMs?: number
  heartbeatIntervalMs?: number
  readTimeoutMs?: number
  reconnectBaseDelayMs?: number
  reconnectMaxDelayMs?: number
  now?: () => number
  random?: () => number
  onError?: (context: string, error: Error) => void
}

const RECONNECT_WAITABLE_METHODS: Readonly<
  Record<string, ReadonlySet<string>>
> = {
  herdr: new Set(['send', 'queueSend', 'put']),
  projects: new Set(['sendMessage', 'submitProjectDecision']),
}

/**
 * Only user send/upload RPCs wait across a brief `reconnecting` window; read
 * probes and health checks still fail fast with `disconnected`.
 */
export function isReconnectWaitableRequest(
  scope: BridgeRequestScope,
  payload: Record<string, unknown>,
): boolean {
  const method = typeof payload.method === 'string' ? payload.method : ''
  return Boolean(RECONNECT_WAITABLE_METHODS[scope]?.has(method))
}

export function resolveBridgeRequestConfig(
  scope: BridgeRequestScope,
  payload: Record<string, unknown>,
  timeoutOrOptions: number | RemoteBridgeRequestOptions,
  defaults: { rpcTimeoutMs: number; sendWaitMs: number },
): {
  timeoutMs: number
  waitMs: number
  shouldWait: boolean
  signal?: AbortSignal
} {
  const opts =
    typeof timeoutOrOptions === 'number'
      ? { timeoutMs: timeoutOrOptions }
      : timeoutOrOptions
  const timeoutMs = opts.timeoutMs ?? defaults.rpcTimeoutMs
  const waitMs = opts.sendWaitMs ?? defaults.sendWaitMs
  const shouldWait =
    (opts.waitForReconnect ?? isReconnectWaitableRequest(scope, payload)) &&
    waitMs > 0
  return { timeoutMs, waitMs, shouldWait, signal: opts.signal }
}

type SendWaitEntry = {
  resolve: () => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
  signal?: AbortSignal
  onAbort?: () => void
}

/** Bounded, AbortSignal-cancellable queue for sends issued during transient reconnects. */
export class ReconnectSendWaitQueue {
  private readonly waiters = new Set<SendWaitEntry>()

  wait(options: { waitMs: number; signal?: AbortSignal }): Promise<void> {
    if (options.signal?.aborted) {
      return Promise.reject(
        new RemoteBridgeClientError(
          'aborted',
          'Send cancelled while waiting for reconnect.',
        ),
      )
    }
    const effectiveWaitMs = Math.max(10, Math.trunc(options.waitMs))
    return new Promise<void>((resolve, reject) => {
      const entry: SendWaitEntry = {
        resolve: () => {
          this.detach(entry)
          resolve()
        },
        reject: (err) => {
          this.detach(entry)
          reject(err)
        },
        timer: setTimeout(() => {
          entry.reject(
            new RemoteBridgeClientError(
              'disconnected',
              `Remote Host Bridge did not reconnect within ${effectiveWaitMs}ms.`,
            ),
          )
        }, effectiveWaitMs),
        signal: options.signal,
      }
      entry.timer.unref?.()
      if (options.signal) {
        const onAbort = () => {
          entry.reject(
            new RemoteBridgeClientError(
              'aborted',
              'Send cancelled while waiting for reconnect.',
            ),
          )
        }
        entry.onAbort = onAbort
        options.signal.addEventListener('abort', onAbort, { once: true })
      }
      this.waiters.add(entry)
    })
  }

  resolveAll(): void {
    for (const entry of [...this.waiters]) entry.resolve()
  }

  rejectAll(error: Error): void {
    for (const entry of [...this.waiters]) entry.reject(error)
  }

  private detach(entry: SendWaitEntry): void {
    if (!this.waiters.delete(entry)) return
    clearTimeout(entry.timer)
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener('abort', entry.onAbort)
    }
  }
}

export class RemoteBridgeClientError extends Error {
  readonly code: RemoteBridgeClientErrorCode

  constructor(code: RemoteBridgeClientErrorCode, message: string) {
    super(message)
    this.name = 'RemoteBridgeClientError'
    this.code = code
  }
}

export class RemoteBridgeRpcError extends BridgeRpcError {
  readonly status?: number
  readonly conflictCode?: string
  readonly p2pCode?: string
  readonly reason?: string

  constructor(payload: BridgeErrorPayload, knownSecret?: string) {
    super(
      payload.code,
      formatSanitizedBridgeError(payload.message, [knownSecret]),
    )
    this.name = 'RemoteBridgeRpcError'
    this.status = payload.status
    this.conflictCode = payload.conflictCode
    this.p2pCode = payload.p2pCode
    this.reason = payload.reason
  }
}

export type RemoteBridgeEventMap = {
  status: RemoteHostStatus
  snapshot: HerdrSnapshot
  project: ProjectBridgeEvent
  transcript: HerdrTranscriptState
  livePreview: HerdrLivePreview
  replySuggestions: HerdrReplySuggestionsState
  stepSummary: HerdrStepSummaryUpdate
  skillSuggestion: SkillSuggestionUpdate
  interaction: HerdrInteractionState
  attach: { streamId: string; event: HerdrAttachEvent }
  pty: { streamId: string; data: Uint8Array }
}

export type RemoteBridgeEventKey = keyof RemoteBridgeEventMap

export function rawDataToUint8Array(raw: RawData): Uint8Array {
  if (raw instanceof Uint8Array) return raw
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw)
  if (Array.isArray(raw)) return Buffer.concat(raw)
  return new Uint8Array(raw)
}

function parseBridgeErrorPayload(raw: unknown): BridgeErrorPayload {
  if (!isRecord(raw)) {
    return { code: 'internal_error', message: FALLBACK_RPC_ERROR_TEXT }
  }
  const code: BridgeErrorCode =
    raw.code === 'unauthorized' ||
    raw.code === 'invalid_request' ||
    raw.code === 'not_configured' ||
    raw.code === 'herdr_error' ||
    raw.code === 'internal_error'
      ? raw.code
      : 'internal_error'
  const text =
    typeof raw.message === 'string' && raw.message.trim()
      ? raw.message
      : FALLBACK_RPC_ERROR_TEXT
  return {
    code,
    message: text,
    ...(typeof raw.status === 'number' ? { status: raw.status } : {}),
    ...(typeof raw.conflictCode === 'string'
      ? { conflictCode: raw.conflictCode }
      : {}),
    ...(typeof raw.p2pCode === 'string' ? { p2pCode: raw.p2pCode } : {}),
    ...(typeof raw.reason === 'string' ? { reason: raw.reason } : {}),
  }
}

export function computeReconnectDelayMs(
  attempt: number,
  baseMs: number,
  maxMs: number,
  random: () => number,
): number {
  const expDelay = Math.min(maxMs, baseMs * 2 ** Math.min(attempt, 10))
  const jitter = 0.75 + random() * 0.5
  return Math.max(10, Math.min(maxMs, Math.round(expDelay * jitter)))
}

export function decodeServerPtyBinary(raw: RawData): {
  streamId: string
  payload: Uint8Array
} {
  const frame = decodePtyFrame(rawDataToUint8Array(raw))
  if (frame.kind !== PTY_FRAME_KIND_OUT) {
    throw new Error(
      `Rejected unexpected server PTY frame kind 0x${frame.kind.toString(16)}`,
    )
  }
  return { streamId: frame.streamId, payload: frame.payload }
}

export function terminateWebSocketSafe(socket: WebSocket): void {
  if (socket.readyState === WebSocket.CLOSED) return
  try {
    socket.terminate()
  } catch {
    // Socket already destroyed.
  }
}

export type DetachedSocketMap = Map<WebSocket, ReturnType<typeof setTimeout>>

export function closeWebSocketBounded(
  socket: WebSocket,
  code: number,
  reason: string,
  immediate: boolean,
  detachedSockets: DetachedSocketMap,
): void {
  socket.removeAllListeners()
  socket.on('error', () => {})
  if (immediate || socket.readyState !== WebSocket.OPEN) {
    terminateWebSocketSafe(socket)
    return
  }
  try {
    socket.close(code, reason)
  } catch {
    terminateWebSocketSafe(socket)
    return
  }
  const timer = setTimeout(() => {
    detachedSockets.delete(socket)
    terminateWebSocketSafe(socket)
  }, CLOSE_GRACE_MS)
  timer.unref?.()
  detachedSockets.set(socket, timer)
  socket.once('close', () => {
    const tracked = detachedSockets.get(socket)
    if (tracked === timer) {
      detachedSockets.delete(socket)
      clearTimeout(timer)
    }
  })
}

export function terminateAllDetachedSockets(
  detachedSockets: DetachedSocketMap,
): void {
  for (const [socket, timer] of [...detachedSockets.entries()]) {
    clearTimeout(timer)
    detachedSockets.delete(socket)
    terminateWebSocketSafe(socket)
  }
}

type PendingRpcEntry = {
  scope: BridgeRequestScope
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export class PendingRpcTracker {
  private readonly pending = new Map<string, PendingRpcEntry>()

  send<T>(params: {
    socket: WebSocket
    scope: BridgeRequestScope
    payload: Record<string, unknown>
    timeoutMs: number
    getSecret: () => string
  }): Promise<T> {
    const id = randomUUID()
    const effectiveTimeout = Math.max(50, Math.trunc(params.timeoutMs))
    const frame = JSON.stringify({
      type: 'req',
      id,
      scope: params.scope,
      payload: params.payload,
    })

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return
        reject(
          new RemoteBridgeClientError(
            'timeout',
            `Remote Host Bridge RPC "${params.scope}" timed out after ${effectiveTimeout}ms.`,
          ),
        )
      }, effectiveTimeout)
      timer.unref?.()

      this.pending.set(id, {
        scope: params.scope,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      })

      const failSend = (sendErr: unknown) => {
        const entry = this.pending.get(id)
        if (!entry) return
        this.pending.delete(id)
        clearTimeout(entry.timer)
        entry.reject(
          new RemoteBridgeClientError(
            'disconnected',
            formatSanitizedBridgeError(sendErr, [params.getSecret()]),
          ),
        )
      }

      try {
        params.socket.send(frame, (sendErr) => {
          if (sendErr) failSend(sendErr)
        })
      } catch (sendErr) {
        failSend(sendErr)
      }
    })
  }

  handleResponse(
    frame: Record<string, unknown>,
    options: {
      token: string
      onProjectsOk: () => void
      onProjectsNotConfigured: (payload: BridgeErrorPayload) => void
    },
  ): void {
    const id = typeof frame.id === 'string' ? frame.id : null
    if (!id) return
    const entry = this.pending.get(id)
    if (!entry) return
    this.pending.delete(id)
    clearTimeout(entry.timer)

    if (frame.ok === true) {
      if (entry.scope === 'projects') options.onProjectsOk()
      entry.resolve(frame.data)
      return
    }
    const errPayload = parseBridgeErrorPayload(frame.error)
    if (entry.scope === 'projects' && errPayload.code === 'not_configured') {
      options.onProjectsNotConfigured(errPayload)
    }
    entry.reject(new RemoteBridgeRpcError(errPayload, options.token))
  }

  rejectAll(error: Error): void {
    if (this.pending.size === 0) return
    const entries = [...this.pending.values()]
    this.pending.clear()
    for (const entry of entries) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
  }
}

function dispatchBridgeServerEvent(
  frame: Record<string, unknown>,
  snapshotReceiver: ReturnType<typeof createSnapshotDeltaReceiver>,
  emit: <K extends RemoteBridgeEventKey>(
    event: K,
    payload: RemoteBridgeEventMap[K],
  ) => void,
): void {
  const event = typeof frame.event === 'string' ? frame.event : null
  if (!event) return

  switch (event) {
    case 'snapshot': {
      if (!isRecord(frame.data)) return
      const snapshot = frame.data as unknown as HerdrSnapshot
      if (typeof frame.seq === 'number') {
        snapshotReceiver.onFrame({ seq: frame.seq, kind: 'full', snapshot })
      } else {
        snapshotReceiver.onLegacyFullSnapshot(snapshot)
      }
      return
    }
    case 'snapshot_delta': {
      if (typeof frame.seq !== 'number' || !isRecord(frame.data)) return
      snapshotReceiver.onFrame({
        seq: frame.seq,
        kind: 'delta',
        delta: frame.data as unknown as HerdrSnapshotDelta,
      })
      return
    }
    case 'project':
      if (isRecord(frame.data)) {
        emit('project', frame.data as unknown as ProjectBridgeEvent)
      }
      return
    case 'transcript':
      if (isRecord(frame.data)) {
        emit('transcript', frame.data as unknown as HerdrTranscriptState)
      }
      return
    case 'livePreview':
      if (isRecord(frame.data)) {
        emit('livePreview', frame.data as unknown as HerdrLivePreview)
      }
      return
    case 'replySuggestions':
      if (isRecord(frame.data)) {
        emit(
          'replySuggestions',
          frame.data as unknown as HerdrReplySuggestionsState,
        )
      }
      return
    case 'stepSummary':
      if (isRecord(frame.data)) {
        emit('stepSummary', frame.data as unknown as HerdrStepSummaryUpdate)
      }
      return
    case 'skillSuggestion':
      if (
        isRecord(frame.data) &&
        typeof frame.data.terminal === 'string' &&
        frame.data.terminal.trim().length > 0 &&
        isRecord(frame.data.suggestion) &&
        typeof frame.data.suggestion.terminal === 'string' &&
        frame.data.suggestion.terminal.trim().length > 0
      ) {
        emit('skillSuggestion', frame.data as unknown as SkillSuggestionUpdate)
      }
      return
    case 'interaction':
      if (isRecord(frame.data)) {
        emit('interaction', frame.data as unknown as HerdrInteractionState)
      }
      return
    case 'attach':
      if (typeof frame.streamId === 'string' && isRecord(frame.data)) {
        emit('attach', {
          streamId: frame.streamId,
          event: frame.data as unknown as HerdrAttachEvent,
        })
      }
      return
  }
}

export function dispatchBridgeTextFrame(
  text: string,
  ctx: {
    token: string
    pendingRpcs: PendingRpcTracker
    snapshotReceiver: ReturnType<typeof createSnapshotDeltaReceiver>
    sendPong: () => void
    onPong: () => void
    onProjectsOk: () => void
    onProjectsError: (hint: string) => void
    emit: <K extends RemoteBridgeEventKey>(
      event: K,
      payload: RemoteBridgeEventMap[K],
    ) => void
    reportError: (context: string, err: unknown) => void
  },
): void {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (err) {
    ctx.reportError('ws:json', err)
    return
  }
  if (!isRecord(parsed) || typeof parsed.type !== 'string') return
  if (parsed.type === 'ping') {
    ctx.sendPong()
    return
  }
  if (parsed.type === 'pong') {
    ctx.onPong()
    return
  }
  if (parsed.type === 'res') {
    ctx.pendingRpcs.handleResponse(parsed, {
      token: ctx.token,
      onProjectsOk: ctx.onProjectsOk,
      onProjectsNotConfigured: (errPayload) => {
        const sanitized = formatSanitizedBridgeError(errPayload.message, [
          ctx.token,
        ])
        const hint = sanitized
          ? `${sanitized} ${PROJECTS_NOT_CONFIGURED_HINT}`
          : PROJECTS_NOT_CONFIGURED_HINT
        ctx.onProjectsError(hint)
      },
    })
    return
  }
  if (parsed.type === 'event') {
    dispatchBridgeServerEvent(parsed, ctx.snapshotReceiver, ctx.emit)
  }
}
