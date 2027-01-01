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
  type ScreenHostMessage,
  type ScreenPermissionsStatus,
  type ScreenViewerMessage,
} from '../../shared/screen-protocol.ts'
import type {
  ScreenCodecNegotiationPlan,
  ScreenVideoLimits,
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
