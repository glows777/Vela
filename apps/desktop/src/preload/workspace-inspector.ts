import { ipcRenderer } from 'electron'
import {
  WORKSPACE_INSPECTOR_REQUEST,
  type WorkspaceInspectorBridge,
  type WorkspaceInspectorRequest,
} from '../shared/workspace-inspector.ts'
import {
  type ContractMethodSpec,
  createContractMethodProxy,
} from './contract-proxy.ts'

const ask = <TResult = unknown>(
  request: WorkspaceInspectorRequest,
): Promise<TResult> =>
  ipcRenderer.invoke(WORKSPACE_INSPECTOR_REQUEST, request) as Promise<TResult>

const WORKSPACE_INSPECTOR_PROXY_METHODS: Readonly<
  Record<
    keyof Required<WorkspaceInspectorBridge> &
      WorkspaceInspectorRequest['method'],
    ContractMethodSpec
  >
> = {
  gitStatus: ['target'],
  gitDiff: ['target', 'options'],
  gitBranchDiff: ['target', 'options'],
  stage: ['target', 'paths'],
  unstage: ['target', 'paths'],
  discard: ['target', 'path', 'untracked'],
  commit: (target, message, options) => {
    const stageAll = (options as { stageAll?: boolean } | undefined)?.stageAll
    return {
      target,
      message,
      ...(stageAll !== undefined ? { stageAll } : {}),
    }
  },
  push: ['target'],
  gitLog: ['target', 'limit'],
  gitCommitDetail: ['target', 'sha'],
  gitCommitDiff: ['target', 'sha', 'path'],
  listDir: ['target', 'dir'],
  searchFiles: ['target', 'query'],
  readFile: ['target', 'path'],
}

export function createWorkspaceInspectorBridge(): WorkspaceInspectorBridge {
  return createContractMethodProxy<
    Required<WorkspaceInspectorBridge>,
    WorkspaceInspectorRequest
  >(ask, WORKSPACE_INSPECTOR_PROXY_METHODS)
}
