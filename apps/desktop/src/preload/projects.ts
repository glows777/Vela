import { ipcRenderer } from 'electron'
import {
  PROJECTS_EVENT,
  PROJECTS_REQUEST,
  type ProjectsBridge,
  type ProjectsBridgeEvent,
  type ProjectsRequest,
  type ProjectsRpcBridge,
} from '../shared/projects-bridge.ts'
import { PROJECTS_PRELOAD_METHOD_SPECS } from '../shared/protocol/preload-specs.ts'
import {
  createContractMethodProxy,
  createIpcEventSubscriber,
} from './contract-proxy.ts'

const ask = <TResult = unknown>(request: ProjectsRequest): Promise<TResult> =>
  ipcRenderer.invoke(PROJECTS_REQUEST, request) as Promise<TResult>

export function createProjectsBridge(): ProjectsBridge {
  return {
    ...createContractMethodProxy<ProjectsRpcBridge, ProjectsRequest>(
      ask,
      PROJECTS_PRELOAD_METHOD_SPECS,
    ),
    onEvent: createIpcEventSubscriber<ProjectsBridgeEvent>(
      ipcRenderer,
      PROJECTS_EVENT,
    ),
  }
}
