import { ipcRenderer } from 'electron'
import {
  INTEGRATIONS_REQUEST,
  type IntegrationsBridge,
  type IntegrationsRequest,
} from '../shared/integrations.ts'

const ask = <T>(request: IntegrationsRequest) =>
  ipcRenderer.invoke(INTEGRATIONS_REQUEST, request) as Promise<T>

export function createIntegrationsBridge(): IntegrationsBridge {
  return {
    getBadge: () => ask({ method: 'getBadge' }),
    getSnapshot: () => ask({ method: 'getSnapshot' }),
    manageSkill: (target, action) =>
      ask({ method: 'manageSkill', target, action }),
    manageHook: (id, action) => ask({ method: 'manageHook', id, action }),
    manageOpenArtifacts: (id, action) =>
      ask({ method: 'manageOpenArtifacts', id, action }),
    manageCliLauncher: (action) => ask({ method: 'manageCliLauncher', action }),
    updateAll: () => ask({ method: 'updateAll' }),
  }
}
