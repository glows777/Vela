import { ipcRenderer } from 'electron'
import {
  MODELS_CONFIG_REQUEST,
  type ModelsConfigBridge,
  type ModelsConfigRequest,
} from '../shared/models-config.ts'
import { MODELS_CONFIG_PRELOAD_METHOD_SPECS } from '../shared/protocol/preload-specs.ts'
import { createContractMethodProxy } from './contract-proxy.ts'

const ask = <TResult = unknown>(
  request: ModelsConfigRequest,
): Promise<TResult> =>
  ipcRenderer.invoke(MODELS_CONFIG_REQUEST, request) as Promise<TResult>

export function createModelsConfigBridge(): ModelsConfigBridge {
  return createContractMethodProxy<ModelsConfigBridge, ModelsConfigRequest>(
    ask,
    MODELS_CONFIG_PRELOAD_METHOD_SPECS,
  )
}
