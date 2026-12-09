import type { RuntimeSettingsState, VelaRuntime } from '@glows777/vela'
import { app, BrowserWindow } from 'electron'
import type { Event, Request, SettingsState } from '../shared/bridge.ts'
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
])

export interface DesktopTrayHost {
  refresh(rt?: VelaRuntime): Promise<void>
  markDisconnected(): void
  refreshMenu(): void
  dispose(): void
}

/** Coordinates the Electron menu-bar Tray lifecycle, Lark toggle, and live snapshot refreshes. */
export async function startDesktopTrayHost(options: {
  getRuntime: () => VelaRuntime
  getPinnedWorkspaces: () => readonly string[]
  isDisposed: () => boolean
  isDisconnected: () => boolean
  isWindowVisible: () => boolean
  withPreferences: (state: RuntimeSettingsState) => SettingsState
  publish: (event: Event) => void
  revealAndPublish: (postEvent?: Event) => void
  revealAndNavigate: (sessionId?: string, channel?: string) => void
}): Promise<DesktopTrayHost> {
  let controller: DesktopTrayController | undefined
  let refreshSeq = 0

  const surfaceTrayError = (cause: unknown) => {
    console.error('Desktop tray refresh failed:', cause)
    if (isDisconnectError(cause)) return
    const msg = cause instanceof Error ? cause.message : String(cause)
    options.publish({
      type: 'error',
      channel: 'local',
      value: {
        code: 'tray_refresh_failed',
        message: `Could not refresh menu bar status: ${msg}`,
      },
    })
  }

  const refresh = async (targetRt?: VelaRuntime) => {
    if (options.isDisposed() || options.isDisconnected()) return
    const rt = targetRt ?? options.getRuntime()
    const seq = ++refreshSeq
    try {
      const snapshot = await fetchDesktopTraySnapshot(
        rt,
        options.getPinnedWorkspaces(),
      )
      if (!options.isDisposed() && seq === refreshSeq) {
        controller?.update(snapshot)
      }
    } catch (cause) {
      if (!options.isDisposed() && seq === refreshSeq) {
        surfaceTrayError(cause)
      }
    }
  }

  if (app.isReady() && process.env.VELA_DESKTOP_DISABLE_TRAY !== '1') {
    const initialSnapshot = await fetchDesktopTraySnapshot(
      options.getRuntime(),
      options.getPinnedWorkspaces(),
    ).catch((cause) => {
      surfaceTrayError(cause)
      return buildTraySnapshot({
        sessions: [],
        larkEnabled: false,
        larkConnected: false,
      })
    })

    controller = createDesktopTray({
      initialSnapshot,
      isWindowVisible: options.isWindowVisible,
      onShowOrHideWindow: () => {
        if (options.isWindowVisible()) {
          for (const win of BrowserWindow.getAllWindows()) {
            if (!win.isDestroyed() && win.isVisible()) win.hide()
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
  }

  return {
    refresh,
    markDisconnected: () => {
      if (options.isDisposed()) return
      refreshSeq += 1
      controller?.update(
        buildTraySnapshot({
          sessions: [],
          larkEnabled: false,
          larkConnected: false,
          disconnected: true,
        }),
      )
    },
    refreshMenu: () => controller?.refreshMenu(),
    dispose: () => controller?.dispose(),
  }
}
