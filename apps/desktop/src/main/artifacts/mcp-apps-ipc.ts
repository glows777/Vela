/**
 * Electron main-process IPC handler for SEP-1865 MCP Apps (`window.vela.mcpApps`).
 * Restricts invocation strictly to main Desktop frames (rejecting subframes and
 * HUD windows) and delegates validation/execution to `dispatchMcpAppsRequest`.
 */

import { BrowserWindow, ipcMain, type WebContents } from 'electron'
import { MCP_APPS_REQUEST } from '../../shared/mcp-apps.ts'
import { openExternalHttpUrl } from '../app-identity.ts'
import { isNotificationHudWindow } from '../notification-hud-model.ts'
import { createPoolMcpAppsBackend } from './mcp-apps-backend.ts'
import {
  dispatchMcpAppsRequest,
  type McpAppsBackend,
} from './mcp-apps-security.ts'
import { isArtifactPopoutWindow } from './popout-model.ts'
import type { ArtifactRegistry } from './registry.ts'

export type McpAppsIpcController = {
  dispose(): Promise<void>
}

export type McpAppsIpcOptions = {
  registry: ArtifactRegistry
  getAgentDir?: () => string | undefined
  resolveSessionCwd?: (sessionId: string) => Promise<string | undefined>
  backend?: McpAppsBackend
  openExternalUrl?: (url: string) => Promise<void>
  allowLoopbackOrigins?: readonly string[]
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

/** Registers the Electron `ipcMain` handler for SEP-1865 MCP Apps requests. */
export function setupMcpAppsIpc(
  options: McpAppsIpcOptions,
): McpAppsIpcController {
  let disposed = false
  const ownsBackend = !options.backend
  const backend =
    options.backend ??
    createPoolMcpAppsBackend({
      getAgentDir: options.getAgentDir,
    })
  const openExternalUrl = options.openExternalUrl ?? openExternalHttpUrl

  ipcMain.handle(MCP_APPS_REQUEST, (event, request: unknown) => {
    if (!isMainFrameSender(event.sender, event.senderFrame)) {
      throw new Error('Rejected MCP Apps IPC request from unauthorized frame')
    }
    return dispatchMcpAppsRequest(request, {
      registry: options.registry,
      backend,
      openExternalUrl,
      resolveSessionCwd: options.resolveSessionCwd,
      allowLoopbackOrigins: options.allowLoopbackOrigins,
    })
  })

  return {
    async dispose() {
      if (disposed) return
      disposed = true
      ipcMain.removeHandler(MCP_APPS_REQUEST)
      if (ownsBackend) {
        await backend.dispose?.().catch(() => {})
      }
    },
  }
}
