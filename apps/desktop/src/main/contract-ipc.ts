/**
 * Shared Electron `ipcMain` registration helper for contract-driven host IPC channels.
 */

import { BrowserWindow, ipcMain, type WebContents } from 'electron'
import { isArtifactPopoutWindow } from './artifacts/popout-model.ts'
import { isNotificationHudWindow } from './notification-hud-model.ts'

export function isAuthorizedMainFrameSender(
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

export function registerContractIpcHandler(options: {
  channel: string
  unauthorizedMessage: string
  onRequest: (sender: WebContents, request: unknown) => Promise<unknown>
}): { dispose(): void } {
  let disposed = false

  ipcMain.handle(options.channel, (event, request: unknown) => {
    if (!isAuthorizedMainFrameSender(event.sender, event.senderFrame)) {
      throw new Error(options.unauthorizedMessage)
    }
    return options.onRequest(event.sender, request)
  })

  return {
    dispose() {
      if (disposed) return
      disposed = true
      ipcMain.removeHandler(options.channel)
    },
  }
}
