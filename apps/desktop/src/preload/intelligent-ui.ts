import { ipcRenderer } from 'electron'
import {
  INTELLIGENT_UI_EVENT,
  INTELLIGENT_UI_REQUEST,
  type IntelligentUiBridge,
  type IntelligentUiRequest,
  type VelaUiEvent,
} from '../shared/intelligent-ui/types.ts'
import { UI_PRELOAD_METHOD_SPECS } from '../shared/protocol/preload-specs.ts'
import {
  createContractMethodProxy,
  createIpcEventSubscriber,
} from './contract-proxy.ts'

const ask = <TResult = unknown>(
  request: IntelligentUiRequest,
): Promise<TResult> =>
  ipcRenderer.invoke(INTELLIGENT_UI_REQUEST, request) as Promise<TResult>

export function createIntelligentUiBridge(): IntelligentUiBridge {
  return {
    ...createContractMethodProxy<
      Omit<IntelligentUiBridge, 'onEvent'>,
      IntelligentUiRequest
    >(ask, UI_PRELOAD_METHOD_SPECS),
    onEvent: createIpcEventSubscriber<VelaUiEvent>(
      ipcRenderer,
      INTELLIGENT_UI_EVENT,
    ),
  }
}
