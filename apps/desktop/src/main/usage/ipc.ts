/**
 * Electron main-process IPC wiring for `window.vela.usage`.
 * Mounts `UsageService` on the shared `HostServiceRouter` and forwards
 * authorized main-frame IPC calls through `router.dispatch('usage', ...)`.
 */

import { USAGE_REQUEST } from '../../shared/protocol/methods.ts'
import { registerContractIpcHandler } from '../contract-ipc.ts'
import type { HerdrRuntime } from '../herdr/runtime.ts'
import type { ProjectRuntime } from '../projects/runtime.ts'
import type { HostServiceRouter } from '../protocol-router/router.ts'
import { registerUsageDomain } from './router-domain.ts'
import { createUsageService, type UsageService } from './service.ts'

export type UsageIpcController = {
  readonly service: UsageService
  dispose(): void
}

export function setupUsageIpc(options: {
  router: HostServiceRouter
  herdrRuntime: HerdrRuntime
  getProjectRuntime: () => ProjectRuntime | undefined
  agentDir: string
  userDataDir: string
}): UsageIpcController {
  const service = createUsageService({
    userDataDir: options.userDataDir,
    velaAgentDir: options.agentDir,
    herdrRuntime: options.herdrRuntime,
    getProjectRuntime: options.getProjectRuntime,
  })

  const domainHandle = registerUsageDomain(options.router, service, {
    replace: true,
  })

  const ipcHandle = registerContractIpcHandler({
    channel: USAGE_REQUEST,
    unauthorizedMessage: 'Rejected Usage IPC request from unauthorized frame',
    onRequest: (_sender, request) =>
      options.router.dispatch('usage', request, {
        caller: 'local-electron-only',
      }),
  })

  let disposed = false
  return {
    service,
    dispose() {
      if (disposed) return
      disposed = true
      ipcHandle.dispose()
      domainHandle.dispose()
      service.dispose()
    },
  }
}
