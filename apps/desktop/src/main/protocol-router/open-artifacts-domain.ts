/**
 * Electron-free `openArtifacts` domain registration helper for `HostServiceRouter`.
 *
 * Exposes pure Open Artifacts client/session/catalog/daemon control methods
 * (`exposure: 'bridge'`). Host-local agent installer mutations run directly
 * through `integrations/service.ts` in-process.
 */

import type { OpenArtifactsClientBridge } from '../../shared/open-artifacts.ts'
import { openArtifactsRpcContract } from '../../shared/protocol/open-artifacts-contract.ts'
import { dispatchOpenArtifactsRequest } from '../artifacts/open-artifacts-security.ts'
import {
  type HostDomainHandle,
  type HostServiceRouter,
  mapInvalidRequestToTypeError,
} from './router.ts'

type OpenArtifactsDomainDeps =
  | { readonly client: OpenArtifactsClientBridge }
  | {
      readonly getClient: () =>
        | OpenArtifactsClientBridge
        | Promise<OpenArtifactsClientBridge>
    }

export function registerOpenArtifactsDomain(
  router: HostServiceRouter,
  deps: OpenArtifactsDomainDeps,
  options?: { replace?: boolean },
): HostDomainHandle {
  return router.registerDomain(
    {
      contract: openArtifactsRpcContract,
      mapValidationError: mapInvalidRequestToTypeError,
      handler: async (req) => {
        const client = 'client' in deps ? deps.client : await deps.getClient()
        return await dispatchOpenArtifactsRequest(client, req, true)
      },
    },
    options,
  )
}
