/**
 * Electron main-process IPC handler for the Desktop Workspace Inspector
 * (`window.vela.workspaceInspector`).
 */

import { BrowserWindow, ipcMain, type WebContents } from 'electron'
import { WORKSPACE_INSPECTOR_REQUEST } from '../../shared/workspace-inspector.ts'
import { isNotificationHudWindow } from '../notification-hud-model.ts'
import { dispatchWorkspaceInspectorRequest } from './dispatch.ts'
import type { WorkspaceResolverDeps } from './resolve.ts'

export type WorkspaceInspectorIpcController = {
  dispose(): void
}

function isMainFrameSender(
  sender: WebContents,
  senderFrame: WebContents['mainFrame'] | null,
): boolean {
  const win = BrowserWindow.fromWebContents(sender)
  return (
    Boolean(win && !win.isDestroyed() && !isNotificationHudWindow(win)) &&
    senderFrame === sender.mainFrame
  )
}

/** Registers the Electron `ipcMain` handler for Workspace Inspector requests. */
export function setupWorkspaceInspectorIpc(
  deps: WorkspaceResolverDeps,
): WorkspaceInspectorIpcController {
  let disposed = false

  ipcMain.handle(WORKSPACE_INSPECTOR_REQUEST, (event, request: unknown) => {
    if (!isMainFrameSender(event.sender, event.senderFrame)) {
      throw new Error(
        'Rejected Workspace Inspector IPC request from unauthorized frame',
      )
    }
    return dispatchWorkspaceInspectorRequest(request, deps)
  })

  return {
    dispose() {
      if (disposed) return
      disposed = true
      ipcMain.removeHandler(WORKSPACE_INSPECTOR_REQUEST)
    },
  }
}
