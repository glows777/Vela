import { ipcRenderer } from 'electron'
import {
  INTEGRATIONS_REQUEST,
  type IntegrationsBridge,
  type IntegrationsRequest,
} from '../shared/integrations.ts'
import { INTEGRATIONS_PRELOAD_METHOD_SPECS } from '../shared/protocol/preload-specs.ts'
import { createContractMethodProxy } from './contract-proxy.ts'

const ask = <TResult = unknown>(
  request: IntegrationsRequest,
): Promise<TResult> =>
  ipcRenderer.invoke(INTEGRATIONS_REQUEST, request) as Promise<TResult>

export function createIntegrationsBridge(): IntegrationsBridge {
  return createContractMethodProxy<IntegrationsBridge, IntegrationsRequest>(
    ask,
    INTEGRATIONS_PRELOAD_METHOD_SPECS,
  )
}
