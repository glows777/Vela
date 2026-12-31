/**
 * Electron main-process IPC handler for SEP-1865 MCP Apps (`window.vela.mcpApps`).
 * Restricts invocation strictly to main Desktop frames (rejecting subframes,
 * HUD windows, and artifact popouts) and delegates to `dispatchMcpAppsRequest`.
 */

import { MCP_APPS_REQUEST } from '../../shared/mcp-apps.ts'
import { openExternalHttpUrl } from '../app-identity.ts'
import { registerContractIpcHandler } from '../contract-ipc.ts'
import { createPoolMcpAppsBackend } from './mcp-apps-backend.ts'
import {
  dispatchMcpAppsRequest,
  type McpAppsBackend,
} from './mcp-apps-security.ts'
import type { ArtifactRegistry } from './registry.ts'

export type McpAppsIpcController = {
  dispose(): Promise<void>
}

export type McpAppsIpcOptions = {
  registry: ArtifactRegistry
  getAgentDir?: () => string | undefined
  backend?: McpAppsBackend
  openExternalUrl?: (url: string) => Promise<void>
  allowLoopbackOrigins?: readonly string[]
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

  const handler = registerContractIpcHandler({
    channel: MCP_APPS_REQUEST,
    unauthorizedMessage:
      'Rejected MCP Apps IPC request from unauthorized frame',
    onRequest: (_sender, request) =>
      dispatchMcpAppsRequest(request, {
        registry: options.registry,
        backend,
        openExternalUrl,
        allowLoopbackOrigins: options.allowLoopbackOrigins,
      }),
  })

  return {
    async dispose() {
      if (disposed) return
      disposed = true
      handler.dispose()
      if (ownsBackend) {
        await backend.dispose?.().catch(() => {})
      }
    },
  }
}
