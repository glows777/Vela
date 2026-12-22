import type { RuntimeSettingsState, VelaRuntime } from '@glows777/vela'
import { app, BrowserWindow } from 'electron'
import type { Event, Request, SettingsState } from '../shared/bridge.ts'
import {
  createTranslator,
  DEFAULT_LOCALE,
  type SupportedLocale,
} from '../shared/i18n/index.ts'
import { filterMainWindows } from './notification-hud-model.ts'
import { isDisconnectError } from './runtime-connection.ts'
import { fetchDesktopTraySnapshot } from './runtime-listing.ts'
import { createDesktopTray, type DesktopTrayController } from './tray.ts'
import { buildTraySnapshot } from './tray-model.ts'

export const TRAY_REFRESH_METHODS = new Set<Request['method']>([
  'saveLark',
  'resolveApproval',
  'deleteSession',
  'removeProject',
  'setSessionArchived',
  'renameSession',
  'createSession',
  'cloneSession',
  'pinWorkspace',
  'restartMainSession',
])

export interface DesktopTrayHost {
  refresh(rt?: VelaRuntime): Promise<void>
  markDisconnected(): void
  refreshMenu(): void
  onLocaleChanged(): void
  dispose(): void
}

const DEFAULT_REFRESH_DEBOUNCE_MS = 250

/** Coordinates the Electron menu-bar Tray lifecycle, Lark toggle, and live snapshot refreshes. */
export async function startDesktopTrayHost(options: {
  getRuntime: () => VelaRuntime
  getPinnedWorkspaces: () => readonly string[]
  getLiveSeq?: () => number | undefined
  getLocale?: () => SupportedLocale
  onLarkSaved?: () => void
  debounceMs?: number
  isDisposed: () => boolean
  isDisconnected: () => boolean
  isWindowVisible: () => boolean
  withPreferences: (state: RuntimeSettingsState) => SettingsState
  publish: (event: Event) => void
  revealAndPublish: (postEvent?: Event) => void
  revealAndNavigate: (sessionId?: string, channel?: string) => void
}): Promise<DesktopTrayHost> {
  const currentLocale = (): SupportedLocale =>
    options.getLocale?.() ?? DEFAULT_LOCALE
  const debounceMs = Math.max(
    0,
    options.debounceMs ?? DEFAULT_REFRESH_DEBOUNCE_MS,
  )
  let controller: DesktopTrayController | undefined
  let disposed = false
  let refreshSeq = 0
  let inFlight: Promise<void> | undefined
  let dirty = false
  let pendingRt: VelaRuntime | undefined
  let debounceTimer: ReturnType<typeof setTimeout> | undefined
  const pendingWaiters: Array<() => void> = []
  let activeWaiters: Array<() => void> = []

  const isInactive = () =>
    disposed || options.isDisposed() || options.isDisconnected()

  const flushWaiters = (waiters: Array<() => void>) => {
    for (const resolve of waiters) resolve()
  }

  const clearPendingTimer = () => {
    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer)
      debounceTimer = undefined
    }
  }

  const resetPending = () => {
    clearPendingTimer()
    dirty = false
    pendingRt = undefined
    inFlight = undefined
    flushWaiters(activeWaiters.splice(0))
    flushWaiters(pendingWaiters.splice(0))
  }

  const surfaceTrayError = (cause: unknown) => {
    console.error('Desktop tray refresh failed:', cause)
    if (isDisconnectError(cause)) return
    const msg = cause instanceof Error ? cause.message : String(cause)
    const t = createTranslator(currentLocale())
    options.publish({
      type: 'error',
      channel: 'local',
      value: {
        code: 'tray_refresh_failed',
        message: t('main.tray.refreshFailed', { detail: msg }),
      },
    })
  }

  const scheduleDebounce = () => {
    clearPendingTimer()
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined
      void runFlush()
    }, debounceMs)
    debounceTimer.unref?.()
  }

  const runFlush = (): Promise<void> => {
    if (!controller || isInactive()) {
      resetPending()
      return Promise.resolve()
    }
    const batchWaiters = pendingWaiters.splice(0)
    activeWaiters = batchWaiters
    const targetRt = pendingRt
    pendingRt = undefined
    dirty = false
    const rt = targetRt ?? options.getRuntime()
    const seq = ++refreshSeq
    const work = (async () => {
      try {
        const snapshot = await fetchDesktopTraySnapshot(
          rt,
          options.getPinnedWorkspaces(),
          options.getLiveSeq?.(),
          currentLocale(),
        )
        if (!disposed && !options.isDisposed() && seq === refreshSeq) {
          controller?.update(snapshot)
        }
      } catch (cause) {
        if (!disposed && !options.isDisposed() && seq === refreshSeq) {
          surfaceTrayError(cause)
        }
      }
    })().finally(() => {
      if (inFlight === work) {
        inFlight = undefined
        activeWaiters = []
      }
      flushWaiters(batchWaiters.splice(0))
      if (seq === refreshSeq) {
        if (dirty && controller && !isInactive()) {
          if (debounceMs > 0) scheduleDebounce()
          else void runFlush()
        } else if (dirty) {
          resetPending()
        }
      }
    })
    inFlight = work
    return work
  }

  const refresh = (targetRt?: VelaRuntime): Promise<void> => {
    if (!controller || isInactive()) return Promise.resolve()
    pendingRt = targetRt
    return new Promise<void>((resolve) => {
      pendingWaiters.push(resolve)
      if (inFlight) {
        dirty = true
        return
      }
      if (debounceMs > 0) {
        scheduleDebounce()
        return
      }
      void runFlush()
    })
  }

  if (app.isReady() && process.env.VELA_DESKTOP_DISABLE_TRAY !== '1') {
    const initialSnapshot = buildTraySnapshot({
      sessions: [],
      larkEnabled: false,
      larkConnected: false,
      locale: currentLocale(),
    })

    controller = createDesktopTray({
      initialSnapshot,
      isWindowVisible: options.isWindowVisible,
      getLocale: currentLocale,
      onShowOrHideWindow: () => {
        if (options.isWindowVisible()) {
          for (const win of filterMainWindows(BrowserWindow.getAllWindows())) {
            if (win.isVisible()) win.hide()
          }
          controller?.refreshMenu()
          return
        }
        options.revealAndNavigate()
      },
      onNavigateSession: (sessionId, channel) => {
        options.revealAndNavigate(sessionId, channel)
      },
      onToggleLark: (nextEnabled) => {
        const rt = options.getRuntime()
        void rt.settings
          .saveLark({ enabled: nextEnabled })
          .then((nextState) => {
            options.onLarkSaved?.()
            options.publish({
              type: 'settings',
              value: options.withPreferences(nextState),
            })
            return refresh(rt)
          })
          .catch((cause) => {
            controller?.refreshMenu()
            options.revealAndPublish({
              type: 'error',
              channel: 'lark',
              value: {
                code: 'lark_toggle_failed',
                message: cause instanceof Error ? cause.message : String(cause),
              },
            })
          })
      },
      onQuit: () => app.quit(),
    })
    void runFlush()
  }

  const markDisconnected = () => {
    if (disposed || options.isDisposed()) return
    refreshSeq += 1
    resetPending()
    controller?.update(
      buildTraySnapshot({
        sessions: [],
        larkEnabled: false,
        larkConnected: false,
        disconnected: true,
        locale: currentLocale(),
      }),
    )
  }

  return {
    refresh,
    markDisconnected,
    refreshMenu: () => controller?.refreshMenu(),
    onLocaleChanged: () => {
      if (disposed || options.isDisposed()) return
      if (options.isDisconnected()) {
        markDisconnected()
        return
      }
      controller?.refreshMenu()
      void refresh().catch(() => {})
    },
    dispose: () => {
      disposed = true
      refreshSeq += 1
      resetPending()
      controller?.dispose()
    },
  }
}
