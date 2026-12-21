/**
 * Electron main-process IPC handler for the Desktop Workspace Inspector
 * (`window.vela.workspaceInspector`).
 */

import { WORKSPACE_INSPECTOR_REQUEST } from '../../shared/protocol/methods.ts'
import { registerContractIpcHandler } from '../contract-ipc.ts'
import { dispatchWorkspaceInspectorRequest } from './dispatch.ts'
import type { WorkspaceResolverDeps } from './resolve.ts'

export type WorkspaceInspectorIpcController = {
  dispose(): void
}

/** Registers the Electron `ipcMain` handler for Workspace Inspector requests. */
export function setupWorkspaceInspectorIpc(
  deps: WorkspaceResolverDeps,
): WorkspaceInspectorIpcController {
  return registerContractIpcHandler({
    channel: WORKSPACE_INSPECTOR_REQUEST,
    unauthorizedMessage:
      'Rejected Workspace Inspector IPC request from unauthorized frame',
    onRequest: (_sender, request) =>
      dispatchWorkspaceInspectorRequest(request, deps),
  })
}
