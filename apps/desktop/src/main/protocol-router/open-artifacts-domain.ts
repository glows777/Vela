/**
 * Electron-free `openArtifacts` domain registration helper for `HostServiceRouter`.
 *
 * Exposes pure Open Artifacts client/session/catalog/daemon control methods
 * (`exposure: 'bridge'`) while restricting host-local agent installer mutations
 * (`listAgentIntegrations`, `manageAgentIntegration`) to `local-electron-only`.
 */

import type {
  OpenArtifactsAgentBridge,
  OpenArtifactsClientBridge,
} from '../../shared/open-artifacts.ts'
import { openArtifactsRpcContract } from '../../shared/protocol/open-artifacts-contract.ts'
import { dispatchOpenArtifactsRequest } from '../artifacts/open-artifacts-security.ts'
import type { HostDomainHandle, HostServiceRouter } from './router.ts'

type OpenArtifactsDomainDeps = {
  readonly client: OpenArtifactsClientBridge
  readonly agents?: OpenArtifactsAgentBridge
}

export function registerOpenArtifactsDomain(
  router: HostServiceRouter,
  deps: OpenArtifactsDomainDeps,
  options?: { replace?: boolean },
): HostDomainHandle {
  return router.registerDomain(
    {
      contract: openArtifactsRpcContract,
      mapValidationError: (error) =>
        error.code === 'invalid_request' ? new TypeError(error.message) : error,
      handler: (req) =>
        dispatchOpenArtifactsRequest(deps.client, req, deps.agents),
    },
    options,
  )
}
