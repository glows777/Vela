/**
 * Electron main-process IPC bridge for `window.vela.mobileBridge`.
 * Enforces main-frame sender authorization, broadcasts live state updates to
 * visible main windows, and coordinates `HerdrIpcController.setExternalActive`.
 */

import { app, BrowserWindow, ipcMain, type WebContents } from 'electron'
import type { BridgeWorkspaceResolver } from '../../bridge/server.ts'
import {
  MOBILE_BRIDGE_REQUEST,
  MOBILE_BRIDGE_STATE,
  type MobileBridgeState,
} from '../../shared/mobile-bridge.ts'
import { isArtifactPopoutWindow } from '../artifacts/popout-model.ts'
import type { HerdrIpcController } from '../herdr/ipc.ts'
import { isRecord } from '../herdr/model.ts'
import {
  filterMainWindows,
  isNotificationHudWindow,
} from '../notification-hud-model.ts'
import type { ProjectRuntime } from '../projects/runtime.ts'
import type { UsageService } from '../usage/service.ts'
import {
  createMobileBridgeController,
  type MobileBridgeController,
  resolveMobileBridgePort,
} from './controller.ts'

export type MobileBridgeIpcController = {
  readonly controller: MobileBridgeController
  notifyWindowShown(): void
  dispose(): Promise<void>
}

function isMainFrameSender(
  sender: WebContents,
  senderFrame: WebContents['mainFrame'] | null,
): boolean {
  const win = BrowserWindow.fromWebContents(sender)
  return (
    Boolean(
      win &&
        !win.isDestroyed() &&
        !isNotificationHudWindow(win) &&
        !isArtifactPopoutWindow(win),
    ) && senderFrame === sender.mainFrame
  )
}

function isAutoStartDisabledByEnv(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env.VELA_MOBILE_BRIDGE?.trim().toLowerCase()
  return raw === 'off' || raw === '0' || raw === 'disabled'
}

function dispatchMobileBridgeRequest(
  controller: MobileBridgeController,
  request: unknown,
): Promise<unknown> {
  if (!isRecord(request) || typeof request.method !== 'string') {
    throw new TypeError('Invalid Mobile Bridge IPC request')
  }
  switch (request.method) {
    case 'getState':
      return controller.getState()
    case 'refresh':
      return controller.refresh()
    case 'setEnabled':
      if (typeof request.enabled !== 'boolean') {
        throw new TypeError('setEnabled requires a boolean enabled flag')
      }
      return controller.setEnabled(request.enabled)
    case 'enableTailscale':
      return controller.enableTailscale()
    case 'disableTailscale':
      return controller.disableTailscale()
    case 'rotateToken':
      return controller.rotateToken()
    case 'saveNotifications':
      if (!isRecord(request.patch)) {
        throw new TypeError('saveNotifications requires a patch object')
      }
      return controller.saveNotifications(request.patch)
    case 'testNotification':
      if (request.target !== 'bark' && request.target !== 'lark') {
        throw new TypeError(
          `Unsupported notification channel: ${String(request.target)}`,
        )
      }
      return controller.testNotification(request.target)
    default:
      throw new Error(`Unsupported Mobile Bridge IPC method: ${request.method}`)
  }
}

export function setupMobileBridgeIpc(options: {
  herdrController: HerdrIpcController
  projectRuntime?: ProjectRuntime
  usageService?: UsageService
  workspaceResolver: BridgeWorkspaceResolver
  userDataDir?: string
  autoStartAllowed?: boolean
  isVelaDaemonConnected?: () => boolean
  onActiveChange?: (active: boolean) => void
}): MobileBridgeIpcController {
  const autoStartAllowed =
    options.autoStartAllowed ??
    (!process.argv.includes('--vela-specimen') && !isAutoStartDisabledByEnv())

  const controller = createMobileBridgeController({
    runtime: options.herdrController.runtime,
    projectRuntime: options.projectRuntime,
    usageService: options.usageService,
    router: options.herdrController.router,
    workspaceResolver: options.workspaceResolver,
    bridgeVersion: app.getVersion(),
    userDataDir: options.userDataDir,
    port: resolveMobileBridgePort(),
    autoStartAllowed,
    isVelaDaemonConnected: options.isVelaDaemonConnected,
    onActiveChange: (active) => {
      options.herdrController.setExternalActive(active)
      options.onActiveChange?.(active)
    },
    onError: (context, error) => {
      console.error(`[mobile-bridge:${context}]`, error)
    },
  })

  let disposed = false

  const broadcast = (state: MobileBridgeState) => {
    if (disposed) return
    for (const win of filterMainWindows(BrowserWindow.getAllWindows())) {
      if (!win.isDestroyed() && win.isVisible()) {
        win.webContents.send(MOBILE_BRIDGE_STATE, state)
      }
    }
  }

  const unsubscribe = controller.subscribe(broadcast)

  ipcMain.handle(MOBILE_BRIDGE_REQUEST, (event, request: unknown) => {
    if (!isMainFrameSender(event.sender, event.senderFrame)) {
      throw new Error(
        'Rejected Mobile Bridge IPC request from unauthorized frame',
      )
    }
    return dispatchMobileBridgeRequest(controller, request)
  })

  void controller.startIfEnabled().catch((error) => {
    console.error('[mobile-bridge:startup]', error)
  })

  return {
    controller,
    notifyWindowShown() {
      if (disposed) return
      void controller.getState().then(broadcast, () => {})
    },
    async dispose() {
      if (disposed) return
      disposed = true
      unsubscribe()
      ipcMain.removeHandler(MOBILE_BRIDGE_REQUEST)
      await controller.dispose()
    },
  }
}
