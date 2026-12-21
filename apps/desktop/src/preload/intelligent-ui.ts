import { ipcRenderer } from 'electron'
import {
  INTELLIGENT_UI_EVENT,
  INTELLIGENT_UI_REQUEST,
  type IntelligentUiBridge,
  type IntelligentUiRequest,
  type VelaUiEvent,
} from '../shared/intelligent-ui/types.ts'

const ask = <T>(request: IntelligentUiRequest) =>
  ipcRenderer.invoke(INTELLIGENT_UI_REQUEST, request) as Promise<T>

export function createIntelligentUiBridge(): IntelligentUiBridge {
  return {
    render: (input) => ask({ method: 'render', input }),
    dispatch: (input) => ask({ method: 'dispatch', input }),
    dispose: (instanceId) => ask({ method: 'dispose', instanceId }),
    disposeScope: (scope) => ask({ method: 'disposeScope', scope }),
    onEvent(listener) {
      const wrapped = (
        _event: Electron.IpcRendererEvent,
        payload: VelaUiEvent,
      ) => listener(payload)
      ipcRenderer.on(INTELLIGENT_UI_EVENT, wrapped)
      return () => {
        ipcRenderer.off(INTELLIGENT_UI_EVENT, wrapped)
      }
    },
  }
}
