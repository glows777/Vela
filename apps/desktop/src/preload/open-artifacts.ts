import { ipcRenderer } from 'electron'
import {
  OPEN_ARTIFACTS_EVENT,
  OPEN_ARTIFACTS_REQUEST,
  type OpenArtifactsBridge,
  type OpenArtifactsEvent,
  type OpenArtifactsRequest,
} from '../shared/open-artifacts.ts'

const ask = <T>(request: OpenArtifactsRequest) =>
  ipcRenderer.invoke(OPEN_ARTIFACTS_REQUEST, request) as Promise<T>

export function createOpenArtifactsBridge(): OpenArtifactsBridge {
  return {
    getStatus: () => ask({ method: 'getStatus' }),
    listArtifacts: (filter) =>
      ask(
        filter !== undefined
          ? { method: 'listArtifacts', filter }
          : { method: 'listArtifacts' },
      ),
    view: (url) => ask({ method: 'view', url }),
    sendShellCommand: (view, command) =>
      ask({ method: 'sendShellCommand', view, command }),
    getContext: (url, caller) =>
      ask(
        caller !== undefined
          ? { method: 'getContext', url, caller }
          : { method: 'getContext', url },
      ),
    reconnect: (options) =>
      ask(
        options !== undefined
          ? { method: 'reconnect', options }
          : { method: 'reconnect' },
      ),
    attachSession: (caller, meta) =>
      ask(
        meta !== undefined
          ? { method: 'attachSession', caller, meta }
          : { method: 'attachSession', caller },
      ),
    detachSession: (caller) => ask({ method: 'detachSession', caller }),
    setSessionStatus: (caller, status) =>
      ask({ method: 'setSessionStatus', caller, status }),
    setTheme: (theme) => ask({ method: 'setTheme', theme }),
    listAgentIntegrations: () => ask({ method: 'listAgentIntegrations' }),
    manageAgentIntegration: (id, action) =>
      ask({ method: 'manageAgentIntegration', id, action }),
    onEvent(listener) {
      const wrapped = (
        _event: Electron.IpcRendererEvent,
        payload: OpenArtifactsEvent,
      ) => listener(payload)
      ipcRenderer.on(OPEN_ARTIFACTS_EVENT, wrapped)
      return () => {
        ipcRenderer.off(OPEN_ARTIFACTS_EVENT, wrapped)
      }
    },
  }
}
