import { ipcRenderer } from 'electron'
import {
  OPEN_ARTIFACTS_EVENT,
  OPEN_ARTIFACTS_REQUEST,
  type OpenArtifactsBridge,
  type OpenArtifactsClientBridge,
  type OpenArtifactsEvent,
  type OpenArtifactsRequest,
} from '../shared/open-artifacts.ts'
import {
  createContractMethodProxy,
  createIpcEventSubscriber,
} from './contract-proxy.ts'

const ask = <TResult = unknown>(
  request: OpenArtifactsRequest,
): Promise<TResult> =>
  ipcRenderer.invoke(OPEN_ARTIFACTS_REQUEST, request) as Promise<TResult>

export function createOpenArtifactsBridge(): OpenArtifactsBridge {
  return {
    ...createContractMethodProxy<
      OpenArtifactsClientBridge,
      OpenArtifactsRequest
    >(ask, {
      getStatus: [],
      listArtifacts: ['filter'],
      view: ['url'],
      sendShellCommand: ['view', 'command'],
      getContext: ['url', 'caller'],
      reconnect: ['options'],
      attachSession: ['caller', 'meta'],
      detachSession: ['caller'],
      setSessionStatus: ['caller', 'status'],
      setTheme: ['theme'],
    }),
    onEvent: createIpcEventSubscriber<OpenArtifactsEvent>(
      ipcRenderer,
      OPEN_ARTIFACTS_EVENT,
    ),
  }
}
