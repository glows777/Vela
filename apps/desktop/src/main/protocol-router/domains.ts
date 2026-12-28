/**
 * Domain registration helpers mounting permanent single-core host contracts
 * (`herdr`, `workspace`, `bridge`, `ui`) onto a shared Electron-free
 * `HostServiceRouter`.
 */

import {
  type BridgeContractRequest,
  bridgeRpcContract,
} from '../../shared/protocol/bridge-contract.ts'
import { herdrRpcContract } from '../../shared/protocol/herdr-contract.ts'
import {
  type UiContractRequest,
  uiRpcContract,
} from '../../shared/protocol/ui-contract.ts'
import { workspaceRpcContract } from '../../shared/protocol/workspace-contract.ts'
import {
  type HerdrIpcSender,
  mapHerdrValidationError,
} from '../herdr/ipc-dispatch.ts'
import type { HerdrRuntime } from '../herdr/runtime.ts'
import type { IntelligentUiPool } from '../intelligent-ui/pool.ts'
import { dispatchValidatedWorkspaceInspectorRequest } from '../workspace-inspector/dispatch.ts'
import type { WorkspaceResolverDeps } from '../workspace-inspector/resolve.ts'
import type { HostDomainHandle, HostServiceRouter } from './router.ts'

const PASSIVE_HERDR_SENDER: HerdrIpcSender = {
  id: 0,
  isDestroyed: () => false,
  sendEvent: () => {},
}

export type WorkspaceResolverSource =
  | WorkspaceResolverDeps
  | (() => WorkspaceResolverDeps)

export type BridgeDomainHandlers = {
  getBridgeInfo(): unknown | Promise<unknown>
  getNotificationSettings(): unknown | Promise<unknown>
  saveNotificationSettings(
    patch: Extract<
      BridgeContractRequest,
      { method: 'saveNotificationSettings' }
    >['patch'],
  ): unknown | Promise<unknown>
  testNotification(
    channel: Extract<
      BridgeContractRequest,
      { method: 'testNotification' }
    >['channel'],
  ): unknown | Promise<unknown>
}

export function registerHerdrDomain(
  router: HostServiceRouter,
  runtime: HerdrRuntime,
  options?: { replace?: boolean },
): HostDomainHandle {
  return router.registerDomain(
    {
      contract: herdrRpcContract,
      mapValidationError: mapHerdrValidationError,
      handler: (req, ctx) => {
        const sender =
          (ctx.sender as HerdrIpcSender | undefined) ?? PASSIVE_HERDR_SENDER
        if (req.method === 'attach' && sender === PASSIVE_HERDR_SENDER) {
          throw new Error('Herdr attach requires a live client sender')
        }
        return runtime.handleValidatedRequest(sender, req)
      },
    },
    options,
  )
}

export function registerWorkspaceDomain(
  router: HostServiceRouter,
  workspaceResolver: WorkspaceResolverSource,
  options?: { replace?: boolean },
): HostDomainHandle {
  const resolveDeps = (): WorkspaceResolverDeps =>
    typeof workspaceResolver === 'function'
      ? workspaceResolver()
      : workspaceResolver
  return router.registerDomain(
    {
      contract: workspaceRpcContract,
      handler: (req) =>
        dispatchValidatedWorkspaceInspectorRequest(req, resolveDeps()),
    },
    options,
  )
}

export function registerBridgeDomain(
  router: HostServiceRouter,
  handlers: BridgeDomainHandlers,
  options?: { replace?: boolean },
): HostDomainHandle {
  return router.registerDomain(
    {
      contract: bridgeRpcContract,
      handler: (req) => {
        switch (req.method) {
          case 'getBridgeInfo':
            return handlers.getBridgeInfo()
          case 'getNotificationSettings':
            return handlers.getNotificationSettings()
          case 'saveNotificationSettings':
            return handlers.saveNotificationSettings(req.patch)
          case 'testNotification':
            return handlers.testNotification(req.channel)
        }
      },
    },
    options,
  )
}

type UiDomainCompiler = {
  dispatchValidated(
    req: Extract<UiContractRequest, { method: 'compile' }>,
  ): unknown | Promise<unknown>
}

type UiDomainDeps =
  | UiDomainCompiler
  | {
      readonly compiler: UiDomainCompiler
      readonly pool?: IntelligentUiPool
    }

export function registerUiDomain(
  router: HostServiceRouter,
  deps: UiDomainDeps,
  options?: { replace?: boolean },
): HostDomainHandle {
  const compiler = 'compiler' in deps ? deps.compiler : deps
  const pool = 'compiler' in deps ? deps.pool : undefined
  return router.registerDomain(
    {
      contract: uiRpcContract,
      handler: (req) => {
        if (req.method === 'compile') {
          return compiler.dispatchValidated(req)
        }
        if (!pool) {
          throw new Error('Intelligent UI sandbox pool is not attached')
        }
        switch (req.method) {
          case 'render':
            return pool.render(req.input)
          case 'dispatch':
            return pool.dispatch(req.input)
          case 'dispose':
            return pool.disposeInstance(req.instanceId)
          case 'disposeScope':
            return pool.disposeScope(req.scope)
        }
      },
    },
    options,
  )
}
