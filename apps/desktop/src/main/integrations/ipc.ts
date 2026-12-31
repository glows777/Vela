/**
 * Electron main-process IPC registration for `window.vela.integrations`.
 *
 * Strictly restricted to primary Desktop main frames (rejects subframes,
 * notification HUD windows, and artifact popout windows) and never exposed
 * over the remote Mobile Bridge.
 */

import { app } from 'electron'
import { INTEGRATIONS_REQUEST } from '../../shared/integrations.ts'
import { getAppInfo } from '../app-identity.ts'
import { registerContractIpcHandler } from '../contract-ipc.ts'
import { loadHerdrSettings } from '../herdr/preferences.ts'
import {
  createHostServiceRouter,
  type HostServiceRouter,
} from '../protocol-router/index.ts'
import { registerIntegrationsDomain } from '../protocol-router/integrations-domain.ts'
import { handleTerminal } from '../terminal-request.ts'
import {
  IntegrationsService,
  type IntegrationsServiceOptions,
} from './service.ts'

export type IntegrationsIpcController = {
  readonly service: IntegrationsService
  dispose(): void
}

export type SetupIntegrationsIpcOptions = Pick<
  IntegrationsServiceOptions,
  | 'home'
  | 'env'
  | 'velaAgentDir'
  | 'userDataDir'
  | 'openArtifactsHome'
  | 'openArtifactsRuntimeVersion'
  | 'openArtifactsAgents'
  | 'getInjectHostContext'
  | 'runTerminalAction'
> & {
  router?: HostServiceRouter
}

export function setupIntegrationsIpc(
  options: SetupIntegrationsIpcOptions = {},
): IntegrationsIpcController {
  const service = new IntegrationsService({
    home: options.home,
    env: options.env,
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    appVersion: getAppInfo().version,
    velaAgentDir: options.velaAgentDir,
    userDataDir: options.userDataDir,
    openArtifactsHome: options.openArtifactsHome,
    openArtifactsRuntimeVersion: options.openArtifactsRuntimeVersion,
    openArtifactsAgents: options.openArtifactsAgents,
    getInjectHostContext:
      options.getInjectHostContext !== undefined
        ? options.getInjectHostContext
        : options.userDataDir
          ? () => loadHerdrSettings(options.userDataDir).injectHostContext
          : null,
    runTerminalAction:
      options.runTerminalAction !== undefined
        ? options.runTerminalAction
        : handleTerminal,
  })

  const router = options.router ?? createHostServiceRouter()
  const domain = registerIntegrationsDomain(router, service)
  let disposed = false

  const handler = registerContractIpcHandler({
    channel: INTEGRATIONS_REQUEST,
    unauthorizedMessage:
      'Rejected Local Integrations IPC request from unauthorized frame',
    onRequest: (_sender, request) => {
      if (disposed) {
        throw new Error('Local Integrations IPC controller is shutting down')
      }
      return router.dispatch('integrations', request, {
        caller: 'local-electron-only',
      })
    },
  })

  return {
    service,
    dispose() {
      if (disposed) return
      disposed = true
      handler.dispose()
      domain.dispose()
    },
  }
}
