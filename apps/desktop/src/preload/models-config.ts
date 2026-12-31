import { ipcRenderer } from 'electron'
import {
  MODELS_CONFIG_REQUEST,
  type ModelsConfigBridge,
  type ModelsConfigRequest,
} from '../shared/models-config.ts'
import {
  type ContractMethodSpec,
  createContractMethodProxy,
} from './contract-proxy.ts'

const ask = <TResult = unknown>(
  request: ModelsConfigRequest,
): Promise<TResult> =>
  ipcRenderer.invoke(MODELS_CONFIG_REQUEST, request) as Promise<TResult>

const MODELS_CONFIG_PROXY_METHODS: Readonly<
  Record<
    keyof ModelsConfigBridge & ModelsConfigRequest['method'],
    ContractMethodSpec
  >
> = {
  getState: [],
  saveModel: { args: ['input'], pickFromLast: ['verify'] },
  upsertProvider: ['input'],
  removeProvider: { args: ['provider'], pickFromLast: ['removeCredential'] },
  listDrivers: [],
  setDefaultDriver: ['driver'],
  setUtilityModel: ['utilityModel'],
  listVelaModels: [],
}

export function createModelsConfigBridge(): ModelsConfigBridge {
  return createContractMethodProxy<ModelsConfigBridge, ModelsConfigRequest>(
    ask,
    MODELS_CONFIG_PROXY_METHODS,
  )
}
