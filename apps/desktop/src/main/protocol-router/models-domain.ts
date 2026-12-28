/**
 * Electron-free `models` domain registration helper for `HostServiceRouter`.
 * Backs both Electron `window.vela.modelsConfig` IPC and Host Bridge / Sidecar
 * direct `~/.vela` model/provider config operations.
 */

import type { ModelSetup } from '../../shared/bridge-settings.ts'
import { modelsRpcContract } from '../../shared/protocol/models-contract.ts'
import {
  type DirectModelsConfigOptions,
  listDirectDrivers,
  listLocalVelaModelsDirect,
  readDirectModelsConfig,
  removeDirectProvider,
  saveDirectModelSetup,
  setDirectDefaultDriver,
  setDirectUtilityModel,
  upsertDirectProvider,
} from '../settings/models-direct.ts'
import type { HostDomainHandle, HostServiceRouter } from './router.ts'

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
      mapValidationError: (error) =>
        error.code === 'invalid_request' ? new TypeError(error.message) : error,
      handler: async (req) => {
        const opts = deps.getOptions()
        switch (req.method) {
          case 'getState':
            return readDirectModelsConfig(opts)
          case 'saveModel': {
            const next = await saveDirectModelSetup(
              opts,
              req.input as unknown as ModelSetup,
              { verify: req.verify },
            )
            deps.onConfigMutated?.()
            return next
          }
          case 'upsertProvider': {
            const next = upsertDirectProvider(opts, req.input)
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
          case 'listDrivers':
            return listDirectDrivers(opts)
          case 'setDefaultDriver': {
            const next = setDirectDefaultDriver(opts, req.driver)
            deps.onPreferencesMutated?.()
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
