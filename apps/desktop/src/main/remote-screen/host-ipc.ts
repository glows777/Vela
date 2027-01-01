/**
 * Local IPC endpoint allocation (`0700` Unix Domain Socket <= 103-byte `sun_path`
 * or loopback + ephemeral 256-bit token), reference-counted transient secret
 * scrubbing, session telemetry state, and pluggable `ScreenHostAdapter` contract.
 */

import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  decodeScreenBinaryFrame,
  encodeScreenBinaryFrame,
  redactScreenSecrets,
  type ScreenCodecId,
  type ScreenDiagSnapshot,
  type ScreenHostMessage,
  type ScreenHostState,
  type ScreenMode,
  type ScreenPermissionsStatus,
  type ScreenPrivacyState,
  type ScreenQualityPreset,
  type ScreenViewerMessage,
  type ScreenViewSize,
  type ScreenWsConnectParams,
} from '../../shared/screen-protocol.ts'
import {
  createFrameBackpressureQueue,
  type FrameBackpressureQueue,
} from './frame-backpressure.ts'
import type { ScreenPrivacySelfProofResult } from './privacy-policy.ts'
import {
  buildRegisteredVideoCodecProfiles,
  type CodecFallbackTracker,
  computeScreenVideoLimits,
  createCodecFallbackTracker,
  HEVC_444_FALLBACK_TIMEOUT_MS,
  negotiateVideoCodecPlan,
  type ScreenCodecNegotiationPlan,
  type ScreenCodecProfile,
  type ScreenVideoLimits,
} from './video-limits.ts'

const EPHEMERAL_TOKEN_BYTES = 32
const SECRET_SCRUB_TTL_MS = 10_000
/** macOS `sockaddr_un.sun_path` is 104 bytes including NUL terminator. */
const MAX_UNIX_SOCKET_PATH_BYTES = 103

export type ScreenHostIpcConfig = {
  transport: 'unix' | 'loopback'
  socketDir?: string
  socketPath?: string
  host?: string
  ephemeralToken: string
}

export type ScreenHostCommandMeta = {
  limits?: ScreenVideoLimits
  codecPlan?: ScreenCodecNegotiationPlan
  channel?: 'motion' | 'input'
  privacyHeartbeat?: boolean
}

export type ScreenHostAdapterCallbacks = {
  onMessage(message: ScreenHostMessage | unknown, targetViewerId?: string): void
  onBinaryFrame(wireFrame: Uint8Array): void
  onError(error: Error): void
  onExit(code: number | null, signal: string | null): void
}

export type ScreenHostAdapter = {
  start(
    ipc: ScreenHostIpcConfig,
    callbacks: ScreenHostAdapterCallbacks,
  ): Promise<void>
  sendCommand(
    viewerId: string,
    message: ScreenViewerMessage,
    meta?: ScreenHostCommandMeta,
  ): Promise<void> | void
  probePermissions?(): Promise<ScreenPermissionsStatus>
  stop(): Promise<void>
}

export type ScreenViewerTransport = {
  readonly id: string
  readonly connectParams: ScreenWsConnectParams
  sendJson(message: ScreenHostMessage): void
  sendBinary(bytes: Uint8Array): void
  close(code?: number, reason?: string): void
}

type ScreenPermissionProbe = () => Promise<ScreenPermissionsStatus>

export type ScreenHostSupervisorOptions = {
  adapter?: ScreenHostAdapter
  permissionProbe?: ScreenPermissionProbe
  ipcTransport?: 'unix' | 'loopback'
  runtimeDir?: string
  hostSupportsHevc?: boolean
  hostSupportsHevc444?: boolean
  relockEnabled?: boolean
  relockSettings?: unknown
  relockGraceMs?: number
  privacyTtlMs?: number
  pulseIntervalMs?: number
  stallTimeoutMs?: number
  nowFn?: () => number
  onError?: (context: string, error: Error) => void
}

export type ScreenHostSupervisor = {
  attachViewer(viewer: ScreenViewerTransport): Promise<void>
  detachViewer(viewerId: string): Promise<void>
  handleViewerMessage(
    viewerId: string,
    message: ScreenViewerMessage,
  ): Promise<void>
  completePrivacySelfProof(proof: ScreenPrivacySelfProofResult): {
    passed: boolean
    reason?: string
  }
  recordPrivacyHeartbeat(): boolean
  handleLocalPrivacyEscape(): void
  setRelockEnabled(enabled: boolean): void
  probePermissions(): Promise<ScreenPermissionsStatus>
  getActiveViewerCount(): number
  getActiveIpcConfig(): ScreenHostIpcConfig | null
  getDiagSnapshot(): ScreenDiagSnapshot
  dispose(): Promise<void>
}

export type ViewerRecord = {
  transport: ScreenViewerTransport
  backpressure: FrameBackpressureQueue
  audio?: boolean
  view?: ScreenViewSize
  quality?: ScreenQualityPreset
  background: boolean
  rtcActive: boolean
  codecTracker: CodecFallbackTracker | null
  releaseUnlockSecret: (() => void) | null
  sentStatus: boolean
  sentWindows: boolean
  ready: boolean
  readyPromise: Promise<boolean>
  resolveReady: (ok: boolean) => void
}

export function createViewerRecord(
  transport: ScreenViewerTransport,
): ViewerRecord {
  let resolveReady!: (ok: boolean) => void
  const readyPromise = new Promise<boolean>((resolve) => {
    resolveReady = resolve
  })
  return {
    transport,
    backpressure: createFrameBackpressureQueue({
      ackRequired: transport.connectParams.ack,
    }),
    view: transport.connectParams.fit,
    background: false,
    rtcActive: false,
    codecTracker: null,
    releaseUnlockSecret: null,
    sentStatus: false,
    sentWindows: false,
    ready: false,
    readyPromise,
    resolveReady,
  }
}

export function prepareViewerRtcStart(params: {
  record: ViewerRecord
  message: Extract<ScreenViewerMessage, { type: 'rtc_start' }>
  metrics: ScreenSessionMetrics
  hostSupportsHevc: boolean
  hostSupportsHevc444: boolean
  nowFn: () => number
}): ScreenHostCommandMeta {
  const { record, message, metrics } = params
  if (message.audio !== undefined) record.audio = message.audio
  if (message.view) record.view = message.view
  if (message.quality) record.quality = message.quality
  record.rtcActive = true
  const limits = computeScreenVideoLimits(
    metrics.srcWidth,
    metrics.srcHeight,
    record.view,
    record.quality,
    record.background,
  )
  const codecPlan = negotiateVideoCodecPlan({
    hostSupportsHevc: params.hostSupportsHevc,
    hostSupportsHevc444: params.hostSupportsHevc444,
    viewerCodecs: message.codecs,
    viewerHevc444: message.hevc444,
  })
  record.codecTracker = createCodecFallbackTracker(codecPlan, params.nowFn)
  metrics.activeCodec = codecPlan.selected.codec
  return { limits, codecPlan }
}

export function prepareViewerRtcQuality(params: {
  record: ViewerRecord
  message: Extract<ScreenViewerMessage, { type: 'rtc_quality' }>
  metrics: ScreenSessionMetrics
}): ScreenHostCommandMeta {
  const { record, message, metrics } = params
  if (message.view) record.view = message.view
  if (message.quality) record.quality = message.quality
  if (message.background !== undefined) record.background = message.background
  if (message.framesDecoded !== undefined) {
    record.codecTracker?.recordDecodedFrames(message.framesDecoded)
  }
  return {
    limits: computeScreenVideoLimits(
      metrics.srcWidth,
      metrics.srcHeight,
      record.view,
      record.quality,
      record.background,
    ),
  }
}

export function buildCodecFallbackDispatch(params: {
  record: ViewerRecord
  nextProfile: ScreenCodecProfile
  srcWidth: number
  srcHeight: number
  hostSupportsHevc: boolean
  hostSupportsHevc444: boolean
}): {
  message: Extract<ScreenViewerMessage, { type: 'rtc_start' }>
  meta: ScreenHostCommandMeta
} {
  const limits = computeScreenVideoLimits(
    params.srcWidth,
    params.srcHeight,
    params.record.view,
    params.record.quality,
    params.record.background,
  )
  const codecPlan: ScreenCodecNegotiationPlan = {
    selected: params.nextProfile,
    fallbacks: [],
    hevc444FallbackTimeoutMs: HEVC_444_FALLBACK_TIMEOUT_MS,
    registeredProfiles: buildRegisteredVideoCodecProfiles({
      hostSupportsHevc: params.hostSupportsHevc,
      hostSupportsHevc444: params.hostSupportsHevc444,
    }),
  }
  return {
    message: {
      type: 'rtc_start',
      ...(params.record.audio !== undefined
        ? { audio: params.record.audio }
        : {}),
      view: params.record.view,
      quality: params.record.quality,
      codecs: [params.nextProfile.codec],
      hevc444: false,
    },
    meta: { limits, codecPlan },
  }
}

type TransientSecretScrubber = {
  track(secret: string): () => void
  scrub(text: string, extra?: string): string
  dispose(): void
}

/** Reference-counted transient secret scrubber so concurrent identical secrets stay protected. */
export function createTransientSecretScrubber(): TransientSecretScrubber {
  const counts = new Map<string, number>()
  const timers = new Set<ReturnType<typeof setTimeout>>()

  return {
    track(secret: string): () => void {
      if (!secret) return () => {}
      counts.set(secret, (counts.get(secret) ?? 0) + 1)
      let released = false
      const release = () => {
        if (released) return
        released = true
        if (timers.delete(timer)) clearTimeout(timer)
        const next = (counts.get(secret) ?? 1) - 1
        if (next <= 0) counts.delete(secret)
        else counts.set(secret, next)
      }
      const timer = setTimeout(release, SECRET_SCRUB_TTL_MS)
      timer.unref?.()
      timers.add(timer)
      return release
    },
    scrub(text: string, extra?: string): string {
      if (counts.size === 0 && !extra) return text
      const list = extra ? [...counts.keys(), extra] : counts.keys()
      return redactScreenSecrets(text, list)
    },
    dispose(): void {
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      counts.clear()
    },
  }
}

export type ScreenSessionMetrics = {
  mode: ScreenMode
  locked: boolean
  srcWidth: number
  srcHeight: number
  activeCodec: ScreenCodecId | null
  fps: number
  bitrateKbps: number
  rttMs: number | null
  lastFrameAtMs: number | null
  lastHostPulseAtMs: number | null
  sessionStartedAtMs: number | null
  totalFramesReceived: number
  cumulativeDroppedFrames: number
  pulseSeq: number
  stalled: boolean
  lastError: string | undefined
  lastStatus: Extract<ScreenHostMessage, { type: 'status' }> | null
  lastWindows: Extract<ScreenHostMessage, { type: 'windows' }> | null
  permissions: ScreenPermissionsStatus
  resetOnHostStop(): void
  toDiagSnapshot(params: {
    hostState: ScreenHostState
    activeViewers: number
    privacyState: ScreenPrivacyState
    relockArmed: boolean
    nowMs: number
    scrub: (text: string) => string
  }): ScreenDiagSnapshot
}

export function fanoutBinaryFrame(params: {
  wireFrame: Uint8Array
  viewers: ReadonlyMap<string, ViewerRecord>
  metrics: ScreenSessionMetrics
  nowMs: number
  onDecodeError: (error: unknown) => void
  onSendError: (error: unknown) => void
}): void {
  let decoded: ReturnType<typeof decodeScreenBinaryFrame>
  try {
    decoded = decodeScreenBinaryFrame(params.wireFrame)
  } catch (error) {
    params.onDecodeError(error)
    return
  }
  params.metrics.lastFrameAtMs = params.nowMs
  params.metrics.totalFramesReceived =
    (params.metrics.totalFramesReceived + 1) >>> 0
  params.metrics.stalled = false
  if (!params.metrics.activeCodec) params.metrics.activeCodec = 'jpeg'

  for (const record of params.viewers.values()) {
    if (!record.transport.connectParams.binary) continue
    const before = record.backpressure.getStats().droppedFrames
    const toSend = record.backpressure.enqueue(decoded)
    const after = record.backpressure.getStats().droppedFrames
    if (after > before) {
      params.metrics.cumulativeDroppedFrames += after - before
    }
    if (toSend) {
      try {
        record.transport.sendBinary(encodeScreenBinaryFrame(toSend))
      } catch (error) {
        params.onSendError(error)
      }
    }
  }
}

export function applyHostRtcStats(params: {
  message: Extract<ScreenHostMessage, { type: 'rtc_stats' }>
  metrics: ScreenSessionMetrics
  viewers: ReadonlyMap<string, ViewerRecord>
  targetViewerId?: string
  nowMs: number
  stallTimeoutMs: number
}): void {
  const { message, metrics } = params
  metrics.activeCodec = message.codec
  metrics.fps = message.fps
  metrics.bitrateKbps = message.kbps
  metrics.rttMs = message.rttMs ?? metrics.rttMs
  const hasLiveFrames =
    message.fps > 0 ||
    (message.framesDecoded !== undefined && message.framesDecoded > 0)
  if (hasLiveFrames) {
    const age = Math.max(0, message.captureAgeMs)
    metrics.lastFrameAtMs = Math.max(0, params.nowMs - age)
    if (age < params.stallTimeoutMs) metrics.stalled = false
  }
  if (message.framesDecoded !== undefined && message.framesDecoded > 0) {
    const targets = params.targetViewerId
      ? [params.viewers.get(params.targetViewerId)].filter(Boolean)
      : [...params.viewers.values()]
    for (const viewer of targets) {
      viewer?.codecTracker?.recordDecodedFrames(message.framesDecoded)
    }
  }
}

export function applyHostStatusDimensions(
  message: Extract<ScreenHostMessage, { type: 'status' }>,
  metrics: ScreenSessionMetrics,
): void {
  metrics.mode = message.mode
  if (message.width > 0 && message.height > 0) {
    const scale =
      Number.isFinite(message.scale) && message.scale > 0 ? message.scale : 1
    metrics.srcWidth = Math.round(message.width * scale)
    metrics.srcHeight = Math.round(message.height * scale)
  }
}

export function handleHostRtcState(
  viewers: ReadonlyMap<string, ViewerRecord>,
  targetViewerId: string | undefined,
  message: Extract<ScreenHostMessage, { type: 'rtc' }>,
  nowMs: number,
): void {
  const list = targetViewerId
    ? [viewers.get(targetViewerId)]
    : [...viewers.values()]
  for (const rec of list) {
    if (!rec) continue
    if (
      message.state === 'failed' ||
      message.state === 'closed' ||
      message.state === 'fallback_jpeg'
    ) {
      rec.rtcActive = false
      rec.codecTracker = null
    } else if (message.state === 'reconnecting') {
      rec.codecTracker?.resetConnected()
    } else if (message.state === 'connected') {
      if (message.codec !== undefined && message.codec !== 'h265_444') {
        rec.codecTracker = null
      } else {
        rec.codecTracker?.markConnected(nowMs)
      }
    }
  }
}

export function releaseViewerUnlockSecrets(
  viewers: ReadonlyMap<string, ViewerRecord>,
  targetViewerId: string | undefined,
): void {
  const list = targetViewerId
    ? [viewers.get(targetViewerId)]
    : [...viewers.values()]
  for (const rec of list) {
    if (!rec) continue
    rec.releaseUnlockSecret?.()
    rec.releaseUnlockSecret = null
  }
}

export function stopViewerRtcOnDetach(params: {
  record: ViewerRecord
  hostState: ScreenHostState
  remainingViewers: number
  pendingRelock: boolean
  adapter: ScreenHostAdapter
  onError: (context: string, error: unknown) => void
}): Promise<void> | undefined {
  if (
    !params.record.rtcActive ||
    (params.hostState !== 'running' && params.hostState !== 'degraded') ||
    (params.remainingViewers === 0 && !params.pendingRelock)
  ) {
    return undefined
  }
  params.record.rtcActive = false
  return Promise.resolve(
    params.adapter.sendCommand(params.record.transport.id, {
      type: 'rtc_stop',
      reason: 'viewer_disconnected',
    }),
  ).catch((error) => params.onError('viewer:rtcStop', error))
}

export function shouldEmitFallbackPulse(
  metrics: ScreenSessionMetrics,
  nowMs: number,
  pulseIntervalMs: number,
): boolean {
  return (
    metrics.lastHostPulseAtMs === null ||
    nowMs - metrics.lastHostPulseAtMs >= pulseIntervalMs * 2
  )
}

export function applyHostPulse(
  message: Extract<ScreenHostMessage, { type: 'pulse' }>,
  metrics: ScreenSessionMetrics,
  nowMs: number,
  stallTimeoutMs: number,
): Extract<ScreenHostMessage, { type: 'pulse' }> {
  metrics.lastHostPulseAtMs = nowMs
  const nextSeq =
    message.seq <= metrics.pulseSeq ? (metrics.pulseSeq + 1) >>> 0 : message.seq
  metrics.pulseSeq = nextSeq
  metrics.totalFramesReceived = Math.max(
    metrics.totalFramesReceived,
    message.frames,
  )
  const age = Math.max(0, message.captureAgeMs)
  if (message.frames > 0 && age < stallTimeoutMs) {
    metrics.lastFrameAtMs = Math.max(0, nowMs - age)
    metrics.stalled = false
  }
  return nextSeq === message.seq ? message : { ...message, seq: nextSeq }
}

export function createScreenSessionMetrics(): ScreenSessionMetrics {
  const state: ScreenSessionMetrics = {
    mode: 'display',
    locked: false,
    srcWidth: 1920,
    srcHeight: 1080,
    activeCodec: null,
    fps: 0,
    bitrateKbps: 0,
    rttMs: null,
    lastFrameAtMs: null,
    lastHostPulseAtMs: null,
    sessionStartedAtMs: null,
    totalFramesReceived: 0,
    cumulativeDroppedFrames: 0,
    pulseSeq: 0,
    stalled: false,
    lastError: undefined,
    lastStatus: null,
    lastWindows: null,
    permissions: { screenRecording: 'unknown', accessibility: 'unknown' },
    resetOnHostStop(): void {
      state.activeCodec = null
      state.fps = 0
      state.bitrateKbps = 0
      state.rttMs = null
      state.stalled = false
      state.lastFrameAtMs = null
      state.lastHostPulseAtMs = null
      state.sessionStartedAtMs = null
      state.pulseSeq = 0
      state.lastStatus = null
      state.lastWindows = null
    },
    toDiagSnapshot(params): ScreenDiagSnapshot {
      const captureAgeMs =
        state.lastFrameAtMs !== null
          ? Math.max(0, params.nowMs - state.lastFrameAtMs)
          : null
      return {
        ok: true,
        hostState: params.hostState,
        activeViewers: params.activeViewers,
        mode: state.mode,
        locked: state.locked,
        codec: state.activeCodec,
        fps: state.fps,
        bitrateKbps: state.bitrateKbps,
        rttMs: state.rttMs,
        captureAgeMs,
        privacyState: params.privacyState,
        relockArmed: params.relockArmed,
        permissions: { ...state.permissions },
        droppedFrames: state.cumulativeDroppedFrames,
        pulseSeq: state.pulseSeq,
        stalled: state.stalled,
        ...(state.lastError
          ? { lastError: params.scrub(state.lastError) }
          : {}),
      }
    },
  }
  return state
}

function buildShortUnixPaths(baseDir: string): {
  socketDir: string
  socketPath: string
} {
  const dirName = `vs-${process.pid.toString(36)}-${randomBytes(4).toString('hex')}`
  const socketDir = join(baseDir, dirName)
  return { socketDir, socketPath: join(socketDir, 'h.sock') }
}

/**
 * Allocates a `0700` Unix Domain Socket path guaranteed to satisfy macOS's
 * 103-byte `sockaddr_un.sun_path` ceiling (falling back to `/tmp` when the
 * requested `runtimeDir` / `tmpdir()` exceeds the limit).
 */
export function allocateScreenHostIpcConfig(
  transport: 'unix' | 'loopback',
  runtimeDir?: string,
): ScreenHostIpcConfig {
  const ephemeralToken = randomBytes(EPHEMERAL_TOKEN_BYTES).toString('hex')
  if (transport === 'loopback') {
    return { transport: 'loopback', host: '127.0.0.1', ephemeralToken }
  }
  const preferredBase = runtimeDir ?? tmpdir()
  let candidate = buildShortUnixPaths(preferredBase)
  if (
    Buffer.byteLength(candidate.socketPath, 'utf8') > MAX_UNIX_SOCKET_PATH_BYTES
  ) {
    candidate = buildShortUnixPaths('/tmp')
  }
  const pathBytes = Buffer.byteLength(candidate.socketPath, 'utf8')
  if (pathBytes > MAX_UNIX_SOCKET_PATH_BYTES) {
    throw new RangeError(
      `Unix domain socket path is ${pathBytes} bytes, exceeding ${MAX_UNIX_SOCKET_PATH_BYTES}-byte sockaddr_un limit`,
    )
  }
  mkdirSync(candidate.socketDir, { recursive: true, mode: 0o700 })
  chmodSync(candidate.socketDir, 0o700)
  return {
    transport: 'unix',
    socketDir: candidate.socketDir,
    socketPath: candidate.socketPath,
    ephemeralToken,
  }
}

export function cleanupScreenHostIpcConfig(
  ipc: ScreenHostIpcConfig | null,
): void {
  if (!ipc?.socketDir) return
  try {
    rmSync(ipc.socketDir, { recursive: true, force: true })
  } catch {
    // Ignore cleanup errors when temp dir was already removed.
  }
}

export function createUnavailableScreenHostAdapter(): ScreenHostAdapter {
  let cbs: ScreenHostAdapterCallbacks | null = null
  return {
    async start(_ipc, callbacks) {
      cbs = callbacks
      callbacks.onMessage({
        type: 'status',
        displayId: 0,
        width: 0,
        height: 0,
        scale: 1,
        mode: 'display',
        locked: false,
        displays: [],
        windows: false,
        phoneDisplay: { active: false, supported: false },
        privacyScreen: {
          state: 'unsupported',
          supported: false,
          reason: 'native_host_unavailable',
        },
        audio: false,
        codecs: ['jpeg'],
        error: 'Native vela-screen-host binary is not installed in this build.',
      })
    },
    sendCommand(viewerId, message) {
      if (!cbs || message.type !== 'unlock') return
      cbs.onMessage(
        {
          type: 'unlock_result',
          status: 'error',
          message: 'native_host_unavailable',
        },
        viewerId,
      )
    },
    async stop() {
      cbs = null
    },
  }
}
