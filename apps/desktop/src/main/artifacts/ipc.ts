/**
 * Electron main-process IPC handler for Desktop Artifacts (`window.vela.artifacts`).
 * Restricts IPC invocation strictly to main Desktop frames (rejecting subframes,
 * HUD windows, and artifact popouts) and dispatches through `HostServiceRouter`.
 */

import { BrowserWindow, ipcMain, type WebContents } from 'electron'
import { ARTIFACTS_REQUEST } from '../../shared/artifacts.ts'
import { isNotificationHudWindow } from '../notification-hud-model.ts'
import {
  createHostServiceRouter,
  type HostServiceRouter,
  registerArtifactsDomain,
} from '../protocol-router/index.ts'
import type { ArtifactsDispatchDeps } from './dispatch.ts'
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

/** Registers the Electron `ipcMain` handler for Artifacts requests on `HostServiceRouter`. */
export function setupArtifactsIpc(
  deps: ArtifactsDispatchDeps,
  options?: { router?: HostServiceRouter },
): ArtifactsIpcController {
  const router = options?.router ?? createHostServiceRouter()
  const artifactsDomain = registerArtifactsDomain(router, deps, {
    replace: true,
  })
  let disposed = false

  ipcMain.handle(ARTIFACTS_REQUEST, (event, request: unknown) => {
    if (!isMainFrameSender(event.sender, event.senderFrame)) {
      throw new Error('Rejected Artifacts IPC request from unauthorized frame')
    }
    const senderWindow =
      BrowserWindow.fromWebContents(event.sender) ?? undefined
    return router.dispatch('artifacts', request, {
      caller: 'local-electron-only',
      sender: senderWindow,
    })
  })

  return {
    dispose() {
      if (disposed) return
      disposed = true
      ipcMain.removeHandler(ARTIFACTS_REQUEST)
      artifactsDomain.dispose()
    },
  }
}
