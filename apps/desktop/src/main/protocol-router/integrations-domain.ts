/**
 * Local-electron-only `integrations` domain registration helper and pure
 * request dispatcher for `HostServiceRouter`. Kept decoupled from
 * `IntegrationsService` / internal CLI hooks so headless Bridge modules and
 * tests never pull in Electron or internal CLI dependencies.
 */

import type {
  IntegrationsBridge,
  IntegrationsRequest,
} from '../../shared/integrations.ts'
import { integrationsRpcContract } from '../../shared/protocol/integrations-contract.ts'
import {
  type HostDomainHandle,
  type HostServiceRouter,
  mapInvalidRequestToTypeError,
} from './router.ts'

/** Dispatches an already Zod-validated request against an `IntegrationsBridge`. */
function dispatchValidatedIntegrationsRequest(
  bridge: IntegrationsBridge,
  valid: IntegrationsRequest,
): Promise<unknown> {
  switch (valid.method) {
    case 'getBadge':
      return bridge.getBadge()
    case 'getSnapshot':
      return bridge.getSnapshot()
    case 'manageSkill':
      return bridge.manageSkill(valid.target, valid.action, valid.skillId)
    case 'installMissingSkill':
      return bridge.installMissingSkill(valid.skillId)
    case 'manageHook':
      return bridge.manageHook(valid.id, valid.action)
    case 'manageSafetyGuard':
      return bridge.manageSafetyGuard(valid.target, valid.action)
    case 'setSafetyGuardRepoTrust':
      return bridge.setSafetyGuardRepoTrust(valid.repoPath, valid.trusted)
    case 'getHarnessDiagnostics':
      return bridge.getHarnessDiagnostics()
    case 'manageOpenArtifacts':
      return bridge.manageOpenArtifacts(valid.id, valid.action)
    case 'installMissingOpenArtifacts':
      return bridge.installMissingOpenArtifacts()
    case 'manageCliLauncher':
      return bridge.manageCliLauncher(valid.action)
    case 'updateAll':
      return bridge.updateAll()
  }
}

export function registerIntegrationsDomain(
  router: HostServiceRouter,
  service: IntegrationsBridge,
  options?: { replace?: boolean },
): HostDomainHandle {
  return router.registerDomain(
    {
      contract: integrationsRpcContract,
      mapValidationError: mapInvalidRequestToTypeError,
      handler: (req) => dispatchValidatedIntegrationsRequest(service, req),
    },
    options,
  )
}
