import { ipcRenderer } from 'electron'
import {
  USAGE_REQUEST,
  type UsageBridge,
  type UsageRequest,
} from '../shared/usage.ts'
import {
  type ContractMethodSpec,
  createContractMethodProxy,
  forwardParamsObject,
} from './contract-proxy.ts'

const ask = <TResult = unknown>(request: UsageRequest): Promise<TResult> =>
  ipcRenderer.invoke(USAGE_REQUEST, request) as Promise<TResult>

const USAGE_PROXY_METHODS: Readonly<
  Record<keyof UsageBridge & UsageRequest['method'], ContractMethodSpec>
> = {
  getStats: forwardParamsObject,
  getQuotas: forwardParamsObject,
  refresh: forwardParamsObject,
  getPreferences: [],
  setIncludedEngines: ['includedEngines'],
}

export function createUsageBridge(): UsageBridge {
  return createContractMethodProxy<UsageBridge, UsageRequest>(
    ask,
    USAGE_PROXY_METHODS,
  )
}
