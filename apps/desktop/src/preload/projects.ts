import { ipcRenderer } from 'electron'
import {
  PROJECTS_EVENT,
  PROJECTS_METHODS,
  PROJECTS_REQUEST,
  type ProjectsBridge,
  type ProjectsBridgeEvent,
  type ProjectsRequest,
  type ProjectsRpcBridge,
} from '../shared/projects-bridge.ts'
import {
  type ContractMethodSpec,
  createContractMethodProxy,
  createIpcEventSubscriber,
  forwardParamsObject,
} from './contract-proxy.ts'

const ask = <TResult = unknown>(request: ProjectsRequest): Promise<TResult> =>
  ipcRenderer.invoke(PROJECTS_REQUEST, request) as Promise<TResult>

const PROJECTS_PROXY_METHODS = Object.fromEntries(
  PROJECTS_METHODS.map((method) => [method, forwardParamsObject]),
) as Readonly<
  Record<
    keyof ProjectsRpcBridge & ProjectsRequest['method'],
    ContractMethodSpec
  >
>

export function createProjectsBridge(): ProjectsBridge {
  return {
    ...createContractMethodProxy<ProjectsRpcBridge, ProjectsRequest>(
      ask,
      PROJECTS_PROXY_METHODS,
    ),
    onEvent: createIpcEventSubscriber<ProjectsBridgeEvent>(
      ipcRenderer,
      PROJECTS_EVENT,
    ),
  }
}
