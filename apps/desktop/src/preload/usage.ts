import { ipcRenderer } from 'electron'
import { USAGE_PRELOAD_METHOD_SPECS } from '../shared/protocol/preload-specs.ts'
import {
  USAGE_REQUEST,
  type UsageBridge,
  type UsageRequest,
} from '../shared/usage.ts'
import { createContractMethodProxy } from './contract-proxy.ts'

const ask = <TResult = unknown>(request: UsageRequest): Promise<TResult> =>
  ipcRenderer.invoke(USAGE_REQUEST, request) as Promise<TResult>

export function createUsageBridge(): UsageBridge {
  return createContractMethodProxy<UsageBridge, UsageRequest>(
    ask,
    USAGE_PRELOAD_METHOD_SPECS,
  )
}
