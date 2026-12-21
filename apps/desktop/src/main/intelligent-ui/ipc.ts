/**
 * Electron main-process IPC bridge for Vela Intelligent UI (`window.vela.intelligentUi`).
 *
 * Restricts IPC invocation strictly to main Desktop frames (rejecting subframes,
 * HUD windows, and artifact popouts), delegates payload validation/execution to
 * `dispatchIntelligentUiRequest`, and broadcasts timer-driven sandbox updates to
 * live main windows.
 */

import { BrowserWindow, ipcMain, type WebContents } from 'electron'
import {
  INTELLIGENT_UI_EVENT,
  INTELLIGENT_UI_REQUEST,
  type VelaUiEvent,
} from '../../shared/intelligent-ui/types.ts'
import { isArtifactPopoutWindow } from '../artifacts/popout-model.ts'
import {
  filterMainWindows,
  isNotificationHudWindow,
} from '../notification-hud-model.ts'
import {
  createIntelligentUiPool,
  dispatchIntelligentUiRequest,
  type IntelligentUiPool,
  type IntelligentUiPoolOptions,
} from './pool.ts'

export type IntelligentUiIpcController = {
  readonly pool: IntelligentUiPool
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

/** Registers Electron `ipcMain` handlers for Intelligent UI and forwards sandbox updates. */
export function setupIntelligentUiIpc(
  options: IntelligentUiPoolOptions = {},
): IntelligentUiIpcController {
  const pool = createIntelligentUiPool(options)
  let disposed = false

  const broadcast = (event: VelaUiEvent) => {
    if (disposed) return
    for (const win of filterMainWindows(BrowserWindow.getAllWindows())) {
      if (!win.isDestroyed()) {
        win.webContents.send(INTELLIGENT_UI_EVENT, event)
      }
    }
  }

  const unsubscribe = pool.subscribe(broadcast)

  ipcMain.handle(INTELLIGENT_UI_REQUEST, (event, request: unknown) => {
    if (!isMainFrameSender(event.sender, event.senderFrame)) {
      throw new Error(
        'Rejected Intelligent UI IPC request from unauthorized frame',
      )
    }
    return dispatchIntelligentUiRequest(pool, request)
  })

  return {
    pool,
    async dispose() {
      if (disposed) return
      disposed = true
      unsubscribe()
      ipcMain.removeHandler(INTELLIGENT_UI_REQUEST)
      await pool.dispose()
    },
  }
}
