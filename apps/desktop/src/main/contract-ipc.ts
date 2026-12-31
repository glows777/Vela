/**
 * Shared Electron `ipcMain` registration helper for contract-driven host IPC channels.
 */

import { BrowserWindow, ipcMain, type WebContents } from 'electron'
import { isArtifactPopoutWindow } from './artifacts/popout-model.ts'
import {
  filterMainWindows,
  isNotificationHudWindow,
} from './notification-hud-model.ts'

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

/** Sends an IPC event payload to every live main Desktop window (excluding HUDs and popouts). */
export function broadcastToMainWindows(
  channel: string,
  ...args: unknown[]
): void {
  for (const win of filterMainWindows(BrowserWindow.getAllWindows())) {
    if (!win.isDestroyed()) win.webContents.send(channel, ...args)
  }
}

/**
 * Delivers a navigation/action IPC payload to a targeted window once loaded,
 * falling back to broadcasting across all live main windows when unavailable.
 */
export function sendToWindowOrMainWindows(
  win: BrowserWindow | undefined,
  channel: string,
  payload: unknown,
): void {
  if (win && !win.isDestroyed()) {
    const deliver = () => {
      if (!win.isDestroyed()) win.webContents.send(channel, payload)
    }
    if (win.webContents.isLoading()) {
      win.webContents.once('did-finish-load', deliver)
    } else {
      deliver()
    }
    return
  }
  broadcastToMainWindows(channel, payload)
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
