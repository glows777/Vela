/**
 * Electron main-process IPC handler for Desktop Artifacts (`window.vela.artifacts`).
 * Restricts IPC invocation strictly to main Desktop frames (rejecting subframes
 * and HUD windows) and delegates validation/execution to `dispatchArtifactsRequest`.
 */

import { BrowserWindow, ipcMain, type WebContents } from 'electron'
import { ARTIFACTS_REQUEST } from '../../shared/artifacts.ts'
import { isNotificationHudWindow } from '../notification-hud-model.ts'
import {
  type ArtifactsDispatchDeps,
  dispatchArtifactsRequest,
} from './dispatch.ts'
import { isArtifactPopoutWindow } from './popout-model.ts'

export type ArtifactsIpcController = {
  dispose(): void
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

/** Registers the Electron `ipcMain` handler for Artifacts requests. */
export function setupArtifactsIpc(
  deps: ArtifactsDispatchDeps,
): ArtifactsIpcController {
  let disposed = false

  ipcMain.handle(ARTIFACTS_REQUEST, (event, request: unknown) => {
    if (!isMainFrameSender(event.sender, event.senderFrame)) {
      throw new Error('Rejected Artifacts IPC request from unauthorized frame')
    }
    const senderWindow =
      BrowserWindow.fromWebContents(event.sender) ?? undefined
    return dispatchArtifactsRequest(request, deps, { senderWindow })
  })

  return {
    dispose() {
      if (disposed) return
      disposed = true
      ipcMain.removeHandler(ARTIFACTS_REQUEST)
    },
  }
}
