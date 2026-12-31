import { ipcRenderer } from 'electron'
import { WORKSPACE_PRELOAD_METHOD_SPECS } from '../shared/protocol/preload-specs.ts'
import {
  WORKSPACE_INSPECTOR_REQUEST,
  type WorkspaceInspectorBridge,
  type WorkspaceInspectorRequest,
} from '../shared/workspace-inspector.ts'
import { createContractMethodProxy } from './contract-proxy.ts'

const ask = <TResult = unknown>(
  request: WorkspaceInspectorRequest,
): Promise<TResult> =>
  ipcRenderer.invoke(WORKSPACE_INSPECTOR_REQUEST, request) as Promise<TResult>

export function createWorkspaceInspectorBridge(): WorkspaceInspectorBridge {
  return createContractMethodProxy<
    Required<WorkspaceInspectorBridge>,
    WorkspaceInspectorRequest
  >(ask, WORKSPACE_PRELOAD_METHOD_SPECS)
}
