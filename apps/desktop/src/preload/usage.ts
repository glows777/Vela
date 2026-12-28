import { ipcRenderer } from 'electron'
import {
  USAGE_REQUEST,
  type UsageBridge,
  type UsageRequest,
} from '../shared/usage.ts'
import {
  type ContractMethodSpec,
  createContractMethodProxy,
} from './contract-proxy.ts'

const ask = <TResult = unknown>(request: UsageRequest): Promise<TResult> =>
  ipcRenderer.invoke(USAGE_REQUEST, request) as Promise<TResult>

const forwardParams: ContractMethodSpec = (params) =>
  params && typeof params === 'object' && !Array.isArray(params)
    ? (params as Record<string, unknown>)
    : {}

const USAGE_PROXY_METHODS: Readonly<
  Record<keyof UsageBridge & UsageRequest['method'], ContractMethodSpec>
> = {
  getStats: forwardParams,
  getQuotas: forwardParams,
  refresh: forwardParams,
  getPreferences: [],
  setIncludedEngines: ['includedEngines'],
}

export function createUsageBridge(): UsageBridge {
  return createContractMethodProxy<UsageBridge, UsageRequest>(
    ask,
    USAGE_PROXY_METHODS,
  )
}
