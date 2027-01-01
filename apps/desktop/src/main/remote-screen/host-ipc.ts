/**
 * Local IPC endpoint allocation (`0700` Unix Domain Socket or loopback + ephemeral
 * 256-bit token), transient secret scrubbing, and pluggable `ScreenHostAdapter`
 * contract for `ScreenHostSupervisor`.
 */

import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  redactScreenSecrets,
  type ScreenDiagSnapshot,
  type ScreenHostMessage,
  type ScreenPermissionsStatus,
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
  HEVC_444_FALLBACK_TIMEOUT_MS,
  type ScreenCodecNegotiationPlan,
  type ScreenCodecProfile,
  type ScreenVideoLimits,
} from './video-limits.ts'

const EPHEMERAL_TOKEN_BYTES = 32
const SECRET_SCRUB_TTL_MS = 10_000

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
  view?: ScreenViewSize
  quality?: ScreenQualityPreset
  background: boolean
  codecTracker: CodecFallbackTracker | null
  releaseUnlockSecret: (() => void) | null
  sentStatus: boolean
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
    codecTracker: null,
    releaseUnlockSecret: null,
    sentStatus: false,
    ready: false,
    readyPromise,
    resolveReady,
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
      view: params.record.view,
      quality: params.record.quality,
      codecs: [params.nextProfile.codec],
      hevc444: false,
    },
    meta: { limits, codecPlan },
  }
}

export type TransientSecretScrubber = {
  track(secret: string): () => void
  scrub(text: string, extra?: string): string
  dispose(): void
}

export function createTransientSecretScrubber(): TransientSecretScrubber {
  const active = new Set<string>()
  const timers = new Set<ReturnType<typeof setTimeout>>()

  return {
    track(secret: string): () => void {
      if (!secret) return () => {}
      active.add(secret)
      const timer = setTimeout(() => {
        timers.delete(timer)
        active.delete(secret)
      }, SECRET_SCRUB_TTL_MS)
      timer.unref?.()
      timers.add(timer)
      return () => {
        if (timers.delete(timer)) clearTimeout(timer)
        active.delete(secret)
      }
    },
    scrub(text: string, extra?: string): string {
      if (active.size === 0 && !extra) return text
      const list = extra ? [...active, extra] : active
      return redactScreenSecrets(text, list)
    },
    dispose(): void {
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      active.clear()
    },
  }
}

export function allocateScreenHostIpcConfig(
  transport: 'unix' | 'loopback',
  runtimeDir?: string,
): ScreenHostIpcConfig {
  const ephemeralToken = randomBytes(EPHEMERAL_TOKEN_BYTES).toString('hex')
  if (transport === 'loopback') {
    return { transport: 'loopback', host: '127.0.0.1', ephemeralToken }
  }
  const baseDir = runtimeDir ?? tmpdir()
  const suffix = randomBytes(6).toString('hex')
  const socketDir = join(baseDir, `vela-screen-${process.pid}-${suffix}`)
  mkdirSync(socketDir, { recursive: true, mode: 0o700 })
  chmodSync(socketDir, 0o700)
  return {
    transport: 'unix',
    socketDir,
    socketPath: join(socketDir, 'host.sock'),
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
