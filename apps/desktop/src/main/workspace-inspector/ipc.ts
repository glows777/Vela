/**
 * Electron main-process IPC handler for the Desktop Workspace Inspector
 * (`window.vela.workspaceInspector`), routed through `HostServiceRouter`
 * with `caller: 'local-electron-only'`.
 */

import { WORKSPACE_INSPECTOR_REQUEST } from '../../shared/protocol/methods.ts'
import { registerContractIpcHandler } from '../contract-ipc.ts'
import {
  createHostServiceRouter,
  type HostServiceRouter,
  registerWorkspaceDomain,
  type WorkspaceResolverSource,
} from '../protocol-router/index.ts'

export type WorkspaceInspectorIpcController = {
  dispose(): void
}

/** Registers the Electron `ipcMain` handler for Workspace Inspector requests. */
export function setupWorkspaceInspectorIpc(
  deps: WorkspaceResolverSource,
  options?: { router?: HostServiceRouter },
): WorkspaceInspectorIpcController {
  const router = options?.router ?? createHostServiceRouter()
  const domain = registerWorkspaceDomain(router, deps)
  const handler = registerContractIpcHandler({
    channel: WORKSPACE_INSPECTOR_REQUEST,
    unauthorizedMessage:
      'Rejected Workspace Inspector IPC request from unauthorized frame',
    onRequest: (_sender, request) =>
      router.dispatch('workspace', request, {
        caller: 'local-electron-only',
      }),
  })
  return {
    dispose() {
      handler.dispose()
      domain.dispose()
    },
  }
}
