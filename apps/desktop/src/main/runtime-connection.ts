import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  connectRuntime,
  getDaemonStatus,
  stopDaemon,
  type VelaRuntime,
} from '@glows777/vela'
import { app, BrowserWindow, dialog, powerMonitor } from 'electron'
import type { Event, Request } from '../shared/bridge.ts'
import { createTranslator, type SupportedLocale } from '../shared/i18n/index.ts'
import { getMainLocale } from './i18n.ts'
import { hydrateDesktopProcessPath } from './login-shell-path.ts'
import {
  filterMainWindows,
  isNotificationHudWindow,
} from './notification-hud-model.ts'
import {
  type DaemonWorkState,
  confirmAndStopBeforeQuit as decideQuit,
  type QuitConfirmation,
} from './quit-decision.ts'

export { isDisconnectError } from './disconnect-error.ts'

export const MUTATING_REQUEST_METHODS = new Set<Request['method']>([
  'submit',
  'createSession',
  'renameSession',
  'deleteSession',
  'setSessionArchived',
  'ensureProjectHub',
  'restartMainSession',
  'openProject',
  'removeProject',
  'pinWorkspace',
  'saveModel',
  'saveLark',
  'confirmLarkGroup',
  'createRoutine',
  'editRoutine',
  'cancelRoutine',
  'saveMemory',
  'deleteMemory',
  'saveEnvironment',
  'deleteEnvironment',
  'restartEnvironment',
  'saveProjectInstructions',
  'updateProject',
  'compactSession',
  'applySessionEngine',
  'setSessionModel',
  'setSessionThinkingLevel',
  'runSessionCommand',
  'exportSession',
  'cloneSession',
  'branchAction',
  'resolveApproval',
  'openFolderInApp',
  'restartDaemon',
])

function resolveDaemonEntry(): string {
  const mainDir = dirname(fileURLToPath(import.meta.url))
  const unpackedDir = mainDir.replace(
    /app\.asar(?=[\\/]|$)/,
    'app.asar.unpacked',
  )
  const unpackedCandidate = join(unpackedDir, 'daemon.mjs')
  if (existsSync(unpackedCandidate)) return unpackedCandidate
  return join(mainDir, 'daemon.mjs')
}

function buildDaemonEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    ELECTRON_RUN_AS_NODE: '1',
  }
  const modelEnv = process.env.VELA_MODEL?.trim()
  if (modelEnv === 'mock' || modelEnv?.startsWith('faux:')) {
    env.VELA_MODEL = modelEnv
  }
  if (process.env.VELA_DESKTOP_LARK) {
    env.VELA_DESKTOP_LARK = process.env.VELA_DESKTOP_LARK
  }
  if (process.env.VELA_DESKTOP_LARK_DIR) {
    env.VELA_DESKTOP_LARK_DIR = process.env.VELA_DESKTOP_LARK_DIR
  }
  if (process.env.VELA_DESKTOP_VERIFY_DISCOVERY_TIMEOUT) {
    env.VELA_DESKTOP_VERIFY_DISCOVERY_TIMEOUT =
      process.env.VELA_DESKTOP_VERIFY_DISCOVERY_TIMEOUT
  }
  if (process.env.VELA_DIR) {
    env.VELA_DIR = process.env.VELA_DIR
  }
  return env
}

export function safeUserDataDir(agentDir: string): string {
  try {
    return app.getPath('userData')
  } catch {
    return agentDir
  }
}

export interface ManagedDaemonClient {
  runtime(): VelaRuntime
  readonly agentDir: string
  readonly disconnected: boolean
  reconnect(options?: { force?: boolean }): Promise<VelaRuntime>
  restart(): Promise<VelaRuntime>
  setSubscriptionBinder(binder: (rt: VelaRuntime) => () => void): void
  dispose(): Promise<void>
  confirmAndStopBeforeQuit(stopDaemonOnQuit: boolean): Promise<boolean>
}

const FOREGROUND_BURST_DELAYS_MS = [0, 300, 800, 1500] as const
const BACKGROUND_RETRY_BASE_MS = 3_000
const BACKGROUND_RETRY_MAX_MS = 30_000

export async function createManagedDaemonClient(
  publish: (event: Event) => void,
  onClearCaches: () => void,
  onReconnected?: (rt: VelaRuntime) => void,
  onDisconnected?: () => void,
  getLocale: () => SupportedLocale = getMainLocale,
): Promise<ManagedDaemonClient> {
  const daemonEntry = resolveDaemonEntry()
  let current!: VelaRuntime
  let disconnected = false
  let disposed = false
  let stoppingForQuit = false
  let manualRestart = false
  let reconnecting: Promise<VelaRuntime> | undefined
  let restarting: Promise<VelaRuntime> | undefined
  let backgroundTimer: ReturnType<typeof setTimeout> | undefined
  let backgroundDelayMs = BACKGROUND_RETRY_BASE_MS
  let burstTimer: ReturnType<typeof setTimeout> | undefined
  let wakeBurst: (() => void) | undefined
  let unsubBinder: (() => void) | undefined
  let bindSubscriptions: ((rt: VelaRuntime) => () => void) | undefined

  const cancelBackgroundRetry = (resetDelay = false) => {
    if (backgroundTimer !== undefined) {
      clearTimeout(backgroundTimer)
      backgroundTimer = undefined
    }
    if (resetDelay) backgroundDelayMs = BACKGROUND_RETRY_BASE_MS
  }

  const cancelBurstWait = () => {
    if (burstTimer !== undefined) {
      clearTimeout(burstTimer)
      burstTimer = undefined
    }
    wakeBurst?.()
  }

  const waitBurstDelay = (ms: number) =>
    new Promise<void>((resolve) => {
      if (ms <= 0 || disposed || stoppingForQuit) {
        resolve()
        return
      }
      wakeBurst = () => {
        wakeBurst = undefined
        resolve()
      }
      burstTimer = setTimeout(() => {
        burstTimer = undefined
        wakeBurst = undefined
        resolve()
      }, ms)
      burstTimer.unref?.()
    })

  const scheduleBackgroundRetry = () => {
    if (
      disposed ||
      stoppingForQuit ||
      manualRestart ||
      restarting ||
      reconnecting ||
      !disconnected ||
      backgroundTimer !== undefined
    ) {
      return
    }
    const delay = backgroundDelayMs
    backgroundDelayMs = Math.min(BACKGROUND_RETRY_MAX_MS, backgroundDelayMs * 2)
    backgroundTimer = setTimeout(() => {
      backgroundTimer = undefined
      if (
        disposed ||
        stoppingForQuit ||
        manualRestart ||
        restarting ||
        !disconnected
      ) {
        return
      }
      void runReconnect({ background: true }).catch(() => {})
    }, delay)
    backgroundTimer.unref?.()
  }

  const connectOnce = async (): Promise<{
    runtime: VelaRuntime
    isDisconnected: () => boolean
  }> => {
    await hydrateDesktopProcessPath()
    let instance: VelaRuntime | undefined
    let earlyDisconnect = false
    const next = await connectRuntime({
      hostEnv: process.env,
      daemonCommand: {
        command: process.execPath,
        args: [daemonEntry],
        env: buildDaemonEnv(),
      },
      onDisconnect: () => {
        if (instance === undefined || instance !== current) {
          earlyDisconnect = true
          return
        }
        if (disposed || disconnected) return
        disconnected = true
        if (stoppingForQuit) return
        onDisconnected?.()
        if (manualRestart) return
        publish({
          type: 'channel',
          channel: 'local',
          value: {
            type: 'channel_status',
            connected: false,
            error: createTranslator(getLocale())('main.daemon.reconnecting'),
          },
        })
        cancelBackgroundRetry(true)
        if (!restarting) void runReconnect().catch(() => {})
      },
    })
    instance = next
    if (earlyDisconnect) {
      await next.dispose().catch(() => {})
      throw new Error('Disconnected from Vela daemon')
    }
    await next.ready()
    if (earlyDisconnect) {
      await next.dispose().catch(() => {})
      throw new Error('Disconnected from Vela daemon')
    }
    return { runtime: next, isDisconnected: () => earlyDisconnect }
  }

  const initial = await connectOnce()
  if (initial.isDisconnected()) {
    await initial.runtime.dispose().catch(() => {})
    throw new Error('Disconnected from Vela daemon')
  }
  current = initial.runtime
  const resolvedAgentDir =
    current.agentDir ?? (await current.settings.get()).folder

  const attach = (rt: VelaRuntime) => {
    unsubBinder?.()
    unsubBinder = undefined
    if (bindSubscriptions) {
      unsubBinder = bindSubscriptions(rt)
    }
  }

  const runReconnect = (options?: {
    force?: boolean
    background?: boolean
  }): Promise<VelaRuntime> => {
    if (disposed || stoppingForQuit) {
      return Promise.reject(new Error('Desktop host is disposed'))
    }
    if (!options?.force && !disconnected) return Promise.resolve(current)
    cancelBackgroundRetry(false)
    reconnecting ??= (async () => {
      const delays: readonly number[] = options?.background
        ? [0]
        : FOREGROUND_BURST_DELAYS_MS
      let lastError: unknown
      for (const delay of delays) {
        if (disposed || stoppingForQuit) {
          throw new Error('Desktop host is disposed')
        }
        if (delay > 0) await waitBurstDelay(delay)
        if (disposed || stoppingForQuit) {
          throw new Error('Desktop host is disposed')
        }
        try {
          const connected = await connectOnce()
          if (disposed || stoppingForQuit || connected.isDisconnected()) {
            await connected.runtime.dispose().catch(() => {})
            throw new Error(
              disposed || stoppingForQuit
                ? 'Desktop host is disposed'
                : 'Disconnected from Vela daemon',
            )
          }
          const next = connected.runtime
          const prev = current
          current = next
          disconnected = false
          cancelBackgroundRetry(true)
          onClearCaches()
          attach(next)
          await prev.dispose().catch(() => {})
          if (current === next && !disconnected && !disposed) {
            publish({
              type: 'channel',
              channel: 'local',
              value: { type: 'channel_status', connected: true, reset: true },
            })
            onReconnected?.(next)
          }
          return next
        } catch (error) {
          lastError = error
        }
      }
      if (options?.force && !disconnected) {
        disconnected = true
        if (!stoppingForQuit) onDisconnected?.()
      }
      const failure =
        lastError instanceof Error ? lastError : new Error(String(lastError))
      if (!disposed && !stoppingForQuit && !options?.background) {
        publish({
          type: 'channel',
          channel: 'local',
          value: {
            type: 'channel_status',
            connected: false,
            error: createTranslator(getLocale())(
              'main.daemon.disconnectedWithError',
              { detail: failure.message },
            ),
          },
        })
      }
      throw failure
    })().finally(() => {
      cancelBurstWait()
      reconnecting = undefined
      if (disconnected) scheduleBackgroundRetry()
    })
    return reconnecting
  }

  const reconnect = (options?: { force?: boolean }): Promise<VelaRuntime> =>
    runReconnect(options)

  const onResume = () => {
    if (
      disposed ||
      stoppingForQuit ||
      manualRestart ||
      restarting ||
      !disconnected ||
      reconnecting
    ) {
      return
    }
    cancelBackgroundRetry(true)
    void runReconnect().catch(() => {})
  }
  powerMonitor.on('resume', onResume)

  const restart = (): Promise<VelaRuntime> => {
    if (disposed || stoppingForQuit) {
      return Promise.reject(new Error('Desktop host is disposed'))
    }
    restarting ??= (async () => {
      cancelBackgroundRetry(true)
      await reconnecting?.catch(() => {})
      if (disposed || stoppingForQuit) {
        throw new Error('Desktop host is disposed')
      }
      manualRestart = true
      try {
        const status = await getDaemonStatus({
          agentDir: resolvedAgentDir,
          hostEnv: process.env,
        })
        if (status.running) {
          await stopDaemon({
            agentDir: resolvedAgentDir,
            hostEnv: process.env,
          })
        }
      } finally {
        manualRestart = false
      }
      if (disposed || stoppingForQuit) {
        throw new Error('Desktop host is disposed')
      }
      disconnected = true
      return runReconnect({ force: true })
    })().finally(() => {
      restarting = undefined
      if (disconnected) scheduleBackgroundRetry()
    })
    return restarting
  }

  const dispose = async () => {
    if (disposed) return
    disposed = true
    powerMonitor.off('resume', onResume)
    cancelBackgroundRetry(false)
    cancelBurstWait()
    unsubBinder?.()
    unsubBinder = undefined
    await current.dispose().catch(() => {})
  }

  /** What the daemon is still running, read the way the confirmation needs it. */
  const inspectWork = async (): Promise<DaemonWorkState> => {
    if (disconnected) return 'unknown'
    const activeSessions = await current.sessions.list({
      includeArchived: false,
    })
    for (const s of activeSessions) {
      const st = await current.sessions.status(s.id)
      if (st.activeRunId || st.runningJobs > 0 || s.state === 'running')
        return 'active-work'
    }
    return 'idle'
  }

  const confirmAndStopBeforeQuit = (stopDaemonOnQuit: boolean) => {
    const focused = BrowserWindow.getFocusedWindow()
    const owner =
      focused && !isNotificationHudWindow(focused)
        ? focused
        : filterMainWindows(BrowserWindow.getAllWindows())[0]
    const ask = (confirmation: QuitConfirmation) => {
      const options: Electron.MessageBoxOptions = {
        type: confirmation.type,
        buttons: confirmation.buttons,
        defaultId: 0,
        cancelId: confirmation.cancelId,
        message: confirmation.message,
        detail: confirmation.detail,
      }
      return owner
        ? dialog.showMessageBox(owner, options)
        : dialog.showMessageBox(options)
    }
    const locale = getLocale()
    return decideQuit({
      stopDaemonOnQuit,
      locale,
      inspectWork,
      daemonRunning: async () =>
        (
          await getDaemonStatus({
            agentDir: resolvedAgentDir,
            hostEnv: process.env,
          })
        ).running,
      ask,
      stopDaemon: async () => {
        stoppingForQuit = true
        cancelBackgroundRetry(false)
        cancelBurstWait()
        await restarting?.catch(() => {})
        await reconnecting?.catch(() => {})
        try {
          await stopDaemon({
            agentDir: resolvedAgentDir,
            hostEnv: process.env,
          })
        } catch (error) {
          stoppingForQuit = false
          throw error
        }
      },
      dispose,
      reconnectAfterFailedStop: () => {
        if (disconnected && !disposed) void reconnect().catch(() => {})
      },
      reportStopFailure: async (error) => {
        const t = createTranslator(getLocale())
        const options: Electron.MessageBoxOptions = {
          type: 'error',
          buttons: [t('main.dialog.ok')],
          message: t('main.quit.stopFailed'),
          detail: error instanceof Error ? error.message : String(error),
        }
        await (owner
          ? dialog.showMessageBox(owner, options)
          : dialog.showMessageBox(options))
      },
    })
  }

  return {
    runtime: () => current,
    agentDir: resolvedAgentDir,
    get disconnected() {
      return disconnected
    },
    reconnect,
    restart,
    setSubscriptionBinder: (binder) => {
      bindSubscriptions = binder
      attach(current)
    },
    dispose,
    confirmAndStopBeforeQuit,
  }
}
