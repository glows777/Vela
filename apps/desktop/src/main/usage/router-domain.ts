/**
 * Mounts the `'usage'` domain (`usageRpcContract`) onto the shared
 * Electron-free `HostServiceRouter`.
 */

import {
  type UsageContractRequest,
  usageRpcContract,
} from '../../shared/protocol/usage-contract.ts'
import type {
  HostDomainHandle,
  HostServiceRouter,
} from '../protocol-router/router.ts'
import type { UsageService } from './service.ts'

async function dispatchUsageRequest(
  service: UsageService,
  req: UsageContractRequest,
): Promise<unknown> {
  switch (req.method) {
    case 'getStats':
      return await service.getStats({
        ...(req.period !== undefined ? { period: req.period } : {}),
        ...(req.date !== undefined ? { date: req.date } : {}),
        ...(req.engine !== undefined ? { engine: req.engine } : {}),
        ...(req.host !== undefined ? { host: req.host } : {}),
        ...(req.model !== undefined ? { model: req.model } : {}),
      })
    case 'getQuotas':
      return await service.getQuotas(
        req.force !== undefined ? { force: req.force } : undefined,
      )
    case 'refresh':
      return await service.refresh({
        ...(req.includeRemote !== undefined
          ? { includeRemote: req.includeRemote }
          : {}),
        ...(req.forceRemote !== undefined
          ? { forceRemote: req.forceRemote }
          : {}),
      })
    case 'getPreferences':
      return service.getPreferences()
    case 'setIncludedEngines':
      return service.setIncludedEngines(req.includedEngines)
  }
}

export function registerUsageDomain(
  router: HostServiceRouter,
  service: UsageService,
  options?: { replace?: boolean },
): HostDomainHandle {
  return router.registerDomain(
    {
      contract: usageRpcContract,
      mapValidationError: (error) =>
        error.code === 'invalid_request' ? new TypeError(error.message) : error,
      handler: (req) => dispatchUsageRequest(service, req),
    },
    options,
  )
}
