/**
 * Electron-free `models` domain registration helper for `HostServiceRouter`.
 * Backs both Electron `window.vela.modelsConfig` IPC and Host Bridge / Sidecar
 * direct `~/.vela` model/provider config operations.
 */

import { modelsRpcContract } from '../../shared/protocol/models-contract.ts'
import {
  type DirectModelsConfigOptions,
  listLocalVelaModelsDirect,
  readDirectModelsConfig,
  removeDirectProvider,
  saveDirectModelSetup,
  setDirectUtilityModel,
} from '../settings/models-direct.ts'
import {
  type HostDomainHandle,
  type HostServiceRouter,
  mapInvalidRequestToTypeError,
} from './router.ts'

type ModelsDomainDeps = {
  getOptions: () => DirectModelsConfigOptions
  onPreferencesMutated?: () => void
  onConfigMutated?: () => void
}

export function registerModelsDomain(
  router: HostServiceRouter,
  deps: ModelsDomainDeps,
  options?: { replace?: boolean },
): HostDomainHandle {
  return router.registerDomain(
    {
      contract: modelsRpcContract,
      mapValidationError: mapInvalidRequestToTypeError,
      handler: async (req) => {
        const opts = deps.getOptions()
        switch (req.method) {
          case 'getState':
            return readDirectModelsConfig(opts)
          case 'saveModel': {
            const next = await saveDirectModelSetup(opts, req.input, {
              verify: req.verify,
            })
            deps.onConfigMutated?.()
            return next
          }
          case 'removeProvider': {
            const next = removeDirectProvider(opts, req.provider, {
              removeCredential: req.removeCredential,
            })
            deps.onConfigMutated?.()
            return next
          }
          case 'setUtilityModel': {
            const next = setDirectUtilityModel(opts, req.utilityModel)
            deps.onPreferencesMutated?.()
            deps.onConfigMutated?.()
            return next
          }
          case 'listVelaModels':
            return listLocalVelaModelsDirect(opts)
        }
      },
    },
    options,
  )
}
