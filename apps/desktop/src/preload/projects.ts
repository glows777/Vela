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
} from './contract-proxy.ts'

const ask = <TResult = unknown>(request: ProjectsRequest): Promise<TResult> =>
  ipcRenderer.invoke(PROJECTS_REQUEST, request) as Promise<TResult>

const forwardParams: ContractMethodSpec = (params) =>
  params && typeof params === 'object' && !Array.isArray(params)
    ? (params as Record<string, unknown>)
    : {}

const PROJECTS_PROXY_METHODS = Object.fromEntries(
  PROJECTS_METHODS.map((method) => [method, forwardParams]),
) as Readonly<
  Record<
    keyof ProjectsRpcBridge & ProjectsRequest['method'],
    ContractMethodSpec
  >
>

/**
 * Pure factory for `window.vela.projects` using H3's `createContractMethodProxy`
 * (zero hand-written per-method forwarding glue, zero runtime `zod`).
 */
function buildProjectsBridge(
  invoke: <TResult = unknown>(request: ProjectsRequest) => Promise<TResult>,
  subscribeEvent: (
    listener: (event: ProjectsBridgeEvent) => void,
  ) => () => void,
): ProjectsBridge {
  return {
    ...createContractMethodProxy<ProjectsRpcBridge, ProjectsRequest>(
      invoke,
      PROJECTS_PROXY_METHODS,
    ),
    onEvent: subscribeEvent,
  }
}

export function createProjectsBridge(): ProjectsBridge {
  return buildProjectsBridge(ask, (listener) => {
    const wrapped = (
      _event: Electron.IpcRendererEvent,
      payload: ProjectsBridgeEvent,
    ) => {
      listener(payload)
    }
    ipcRenderer.on(PROJECTS_EVENT, wrapped)
    return () => {
      ipcRenderer.off(PROJECTS_EVENT, wrapped)
    }
  })
}
