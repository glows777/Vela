/**
 * Optional read-only adapter from the Vela Host Bridge to a running local
 * `vela daemon` (`~/.vela/vela-ipc.sock`). Never auto-starts the daemon;
 * smoothly degrades when `vela daemon` is absent so the other 4 engines and
 * remote `vela` terminals stay unaffected.
 */

import {
  type ConnectRuntimeOptions,
  connectRuntime,
  type StreamDeltaEvent,
  type VelaRuntime,
} from '@glows777/vela'
import type { LocalVelaCandidatesLister } from '../main/herdr/binding.ts'
import type { VelaSessionTitleFetcher } from '../main/herdr/session-titles.ts'
import type { VelaMessagesFetcher } from '../main/herdr/transcript-service.ts'
import { isStandaloneVelaChangeEvent } from '../main/runtime-events.ts'
import {
  deleteLocalVelaSideSession,
  fetchDesktopSessionTitle,
  fetchLocalVelaSessionMessages,
  listLocalVelaCandidates,
  listLocalVelaModels,
} from '../main/runtime-listing.ts'
import type { HerdrModelChoice } from '../shared/herdr-model.ts'

const DEFAULT_PROBE_TIMEOUT_MS = 1_500
const DEFAULT_RETRY_INTERVAL_MS = 15_000

const EMPTY_CLIENT_IDS = {
  getForMessage: () => undefined,
}

export type VelaDaemonBridgeOptions = {
  agentDir?: string
  socketPath?: string
  hostEnv?: Record<string, string | undefined>
  probeTimeoutMs?: number
  retryIntervalMs?: number
  onSessionChanged?: (sessionId: string) => void
  onStreamDelta?: (delta: StreamDeltaEvent) => void
  connectFn?: (options: ConnectRuntimeOptions) => Promise<VelaRuntime>
}

export type VelaDaemonBridge = {
  start(): Promise<void>
  isConnected(): boolean
  readonly agentDir: string | undefined
  readonly fetchVelaMessages: VelaMessagesFetcher
  readonly fetchVelaSessionTitle: VelaSessionTitleFetcher
  readonly listVelaCandidates: LocalVelaCandidatesLister
  readonly listLocalVelaModels: () => Promise<HerdrModelChoice[]>
  readonly deleteLocalVelaSideSession: (
    id: string,
    parentSessionId: string,
  ) => Promise<boolean>
  dispose(): Promise<void>
}

export function createVelaDaemonBridge(
  options: VelaDaemonBridgeOptions = {},
): VelaDaemonBridge {
  const connect = options.connectFn ?? connectRuntime
  const probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
  const retryIntervalMs = options.retryIntervalMs ?? DEFAULT_RETRY_INTERVAL_MS

  let current: VelaRuntime | null = null
  let unsubs: Array<() => void> = []
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let connecting: Promise<void> | undefined
  let disposed = false

  const clearRetry = () => {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer)
      retryTimer = undefined
    }
  }

  const detachCurrent = () => {
    for (const unsub of unsubs.splice(0)) {
      try {
        unsub()
      } catch {
        // Ignore teardown errors from an already-closed daemon client.
      }
    }
    current = null
  }

  const scheduleRetry = () => {
    if (disposed || current !== null || retryTimer !== undefined) return
    if (retryIntervalMs <= 0) return
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      if (disposed || current !== null) return
      void tryConnect()
    }, retryIntervalMs)
    retryTimer.unref?.()
  }

  const tryConnect = (): Promise<void> => {
    if (disposed || current !== null) return Promise.resolve()
    connecting ??= (async () => {
      clearRetry()
      let candidate: VelaRuntime | undefined
      try {
        candidate = await connect({
          autoStart: false,
          agentDir: options.agentDir,
          socketPath: options.socketPath,
          hostEnv: options.hostEnv ?? process.env,
          timeoutMs: probeTimeoutMs,
          onDisconnect: () => {
            if (current !== candidate) return
            detachCurrent()
            scheduleRetry()
          },
        })
        await candidate.ready()
        if (disposed) {
          await candidate.dispose().catch(() => {})
          return
        }
        current = candidate
        const rt = candidate
        unsubs = [
          rt.events.subscribe((event) => {
            if (disposed || current !== rt) return
            if (isStandaloneVelaChangeEvent(event)) {
              options.onSessionChanged?.(event.sessionId)
            }
          }),
          rt.events.subscribeDeltas((delta) => {
            if (disposed || current !== rt) return
            options.onStreamDelta?.(delta)
          }),
        ]
      } catch {
        if (candidate) {
          await candidate.dispose().catch(() => {})
        }
        scheduleRetry()
      }
    })().finally(() => {
      connecting = undefined
    })
    return connecting
  }

  const requireConnected = (): VelaRuntime => {
    if (!current) {
      throw new Error('Local Vela daemon is not running')
    }
    return current
  }

  return {
    async start(): Promise<void> {
      await tryConnect()
    },
    isConnected(): boolean {
      return !disposed && current !== null
    },
    get agentDir(): string | undefined {
      return current?.agentDir ?? options.agentDir
    },
    async fetchVelaMessages(input) {
      return fetchLocalVelaSessionMessages(
        requireConnected(),
        input,
        EMPTY_CLIENT_IDS,
      )
    },
    async fetchVelaSessionTitle(sessionId) {
      const rt = current
      if (!rt) return undefined
      return fetchDesktopSessionTitle(rt, sessionId).catch(() => undefined)
    },
    async listVelaCandidates(cwd, limit) {
      const rt = current
      if (!rt) return []
      return listLocalVelaCandidates(rt, cwd, limit).catch(() => [])
    },
    async listLocalVelaModels() {
      const rt = current
      if (!rt) return []
      return listLocalVelaModels(rt).catch(() => [])
    },
    async deleteLocalVelaSideSession(id, parentSessionId) {
      const rt = current
      if (!rt) return false
      return deleteLocalVelaSideSession(rt, id, parentSessionId).catch(
        () => false,
      )
    },
    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      clearRetry()
      const rt = current
      detachCurrent()
      if (rt) {
        await rt.dispose().catch(() => {})
      }
    },
  }
}
