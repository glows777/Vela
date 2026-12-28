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
  saveModel: (input, options) => {
    const verify = (options as { verify?: boolean } | undefined)?.verify
    return {
      input,
      ...(verify !== undefined ? { verify } : {}),
    }
  },
  upsertProvider: ['input'],
  removeProvider: (provider, options) => {
    const removeCredential = (
      options as { removeCredential?: boolean } | undefined
    )?.removeCredential
    return {
      provider,
      ...(removeCredential !== undefined ? { removeCredential } : {}),
    }
  },
  listDrivers: [],
  setDefaultDriver: ['driver'],
  setUtilityModel: ['utilityModel'],
  listVelaModels: [],
}

function buildModelsConfigBridge(
  invoke: <TResult = unknown>(request: ModelsConfigRequest) => Promise<TResult>,
): ModelsConfigBridge {
  return createContractMethodProxy<ModelsConfigBridge, ModelsConfigRequest>(
    invoke,
    MODELS_CONFIG_PROXY_METHODS,
  )
}

export function createModelsConfigBridge(): ModelsConfigBridge {
  return buildModelsConfigBridge(ask)
}
