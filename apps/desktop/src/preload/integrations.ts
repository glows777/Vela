import { ipcRenderer } from 'electron'
import {
  INTEGRATIONS_REQUEST,
  type IntegrationsBridge,
  type IntegrationsRequest,
} from '../shared/integrations.ts'
import {
  type ContractMethodSpec,
  createContractMethodProxy,
} from './contract-proxy.ts'

const ask = <TResult = unknown>(
  request: IntegrationsRequest,
): Promise<TResult> =>
  ipcRenderer.invoke(INTEGRATIONS_REQUEST, request) as Promise<TResult>

const INTEGRATIONS_PROXY_METHODS: Readonly<
  Record<
    keyof IntegrationsBridge & IntegrationsRequest['method'],
    ContractMethodSpec
  >
> = {
  getBadge: [],
  getSnapshot: [],
  manageSkill: ['target', 'action', 'skillId'],
  installMissingSkill: ['skillId'],
  manageHook: ['id', 'action'],
  manageOpenArtifacts: ['id', 'action'],
  installMissingOpenArtifacts: [],
  manageCliLauncher: ['action'],
  updateAll: [],
}

export function createIntegrationsBridge(): IntegrationsBridge {
  return createContractMethodProxy<IntegrationsBridge, IntegrationsRequest>(
    ask,
    INTEGRATIONS_PROXY_METHODS,
  )
}
