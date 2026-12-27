/**
 * Electron-free unified single-core `HostServiceRouter`.
 *
 * Mounts declarative Zod v4 domain contracts (`herdr`, `workspace`, `bridge`,
 * `ui`, `integrations`, and future `projects`) onto one shared router instance
 * consumed identically by:
 * - Electron `ipcMain` (`caller: 'local-electron-only'`),
 * - Mobile Bridge HTTP/WS (`caller: 'bridge'`), and
 * - Scoped project-token / `projects.sock` / CLI RPC (`caller: 'project-token'`).
 *
 * Enforces per-method `exposure` gates loudly BEFORE parameter validation or
 * handler invocation so forbidden local-only or over-privileged endpoints fail
 * immediately with `BridgeRpcError('unauthorized', ...)`.
 */

import {
  type InferContractParamsUnion,
  parseContractRequest,
  type RpcContract,
  type RpcMethodMap,
  resolveContractMethodSpec,
} from '../../shared/protocol/contract.ts'
import {
  BridgeRpcError,
  isExposureAllowed,
  LOCAL_ONLY_HOST_SCOPES,
  type RpcCallerContext,
  type RpcMethodExposure,
} from '../../shared/protocol/methods.ts'

type HostServiceAuthorizeHook = (input: {
  readonly scope: string
  readonly method: string
  readonly exposure: RpcMethodExposure
  readonly request: Record<string, unknown>
}) => void | Promise<void>

type HostServiceCallerContext<TSender = unknown> = {
  readonly caller: RpcCallerContext
  readonly sender?: TSender
  /** Optional bound project identifier for `project-token` callers (C3/D1). */
  readonly projectId?: string
  /** Optional per-request authorization hook (e.g. project token ACL check). */
  readonly authorize?: HostServiceAuthorizeHook
}

type HostServicePreAuthorizeHook = (input: {
  readonly scope: string
  readonly method: string
  readonly caller: RpcCallerContext
  readonly rawRequest: Record<string, unknown>
}) => void

type HostDomainRegistration<
  TScope extends string = string,
  TMethods extends RpcMethodMap = RpcMethodMap,
  TSender = unknown,
> = {
  readonly contract: RpcContract<TScope, string, TMethods>
  readonly handler: (
    request: InferContractParamsUnion<TMethods>,
    ctx: HostServiceCallerContext<TSender>,
  ) => unknown | Promise<unknown>
  /** Optional caller-aware authorization check invoked BEFORE parameter validation. */
  readonly preAuthorize?: HostServicePreAuthorizeHook
  /** Optional local-IPC validation error mapper (e.g. `TypeError` / `RangeError`). */
  readonly mapValidationError?: (error: BridgeRpcError) => Error
}

type HostMethodDescriptor = {
  readonly scope: string
  readonly method: string
  readonly exposure: RpcMethodExposure
}

export type HostDomainHandle = {
  dispose(): void
}

type InternalDomainEntry = {
  readonly contract: RpcContract<string, string, RpcMethodMap>
  readonly handler: (
    request: unknown,
    ctx: HostServiceCallerContext<unknown>,
  ) => unknown | Promise<unknown>
  readonly preAuthorize?: HostServicePreAuthorizeHook
  readonly mapValidationError?: (error: BridgeRpcError) => Error
}

export class HostServiceRouter {
  private readonly domains = new Map<string, InternalDomainEntry>()

  registerDomain<
    TScope extends string,
    TMethods extends RpcMethodMap,
    TSender = unknown,
  >(
    registration: HostDomainRegistration<TScope, TMethods, TSender>,
    options?: { replace?: boolean },
  ): HostDomainHandle {
    const scope = registration.contract.scope
    if (!options?.replace && this.domains.has(scope)) {
      throw new Error(
        `HostServiceRouter domain '${scope}' is already registered`,
      )
    }
    const entry: InternalDomainEntry = {
      contract: registration.contract as RpcContract<
        string,
        string,
        RpcMethodMap
      >,
      handler: registration.handler as InternalDomainEntry['handler'],
      preAuthorize: registration.preAuthorize,
      mapValidationError: registration.mapValidationError,
    }
    this.domains.set(scope, entry)
    return {
      dispose: () => {
        if (this.domains.get(scope) === entry) {
          this.domains.delete(scope)
        }
      },
    }
  }

  unregisterDomain(scope: string): boolean {
    return this.domains.delete(scope)
  }

  hasDomain(scope: string): boolean {
    return this.domains.has(scope)
  }

  listDomains(): string[] {
    return [...this.domains.keys()]
  }

  listMethods(filter?: {
    scope?: string
    caller?: RpcCallerContext
  }): HostMethodDescriptor[] {
    const out: HostMethodDescriptor[] = []
    for (const [scope, entry] of this.domains) {
      if (filter?.scope !== undefined && scope !== filter.scope) continue
      for (const [method, spec] of Object.entries(entry.contract.methods)) {
        if (
          filter?.caller !== undefined &&
          !isExposureAllowed(spec.exposure, filter.caller)
        ) {
          continue
        }
        out.push({ scope, method, exposure: spec.exposure })
      }
    }
    return out
  }

  canInvoke(scope: string, method: string, caller: RpcCallerContext): boolean {
    const entry = this.domains.get(scope)
    if (!entry || !Object.hasOwn(entry.contract.methods, method)) return false
    return isExposureAllowed(entry.contract.methods[method]!.exposure, caller)
  }

  async dispatch<TSender = unknown>(
    scope: string,
    rawRequest: unknown,
    ctx: HostServiceCallerContext<TSender>,
  ): Promise<unknown> {
    const entry = this.domains.get(scope)
    if (!entry) {
      if (
        ctx.caller !== 'local-electron-only' &&
        (LOCAL_ONLY_HOST_SCOPES as readonly string[]).includes(scope)
      ) {
        throw new BridgeRpcError(
          'unauthorized',
          `Scope '${scope}' is restricted to local-electron-only`,
        )
      }
      throw new BridgeRpcError(
        'invalid_request',
        `Unsupported request scope: ${scope}`,
      )
    }

    let resolved: ReturnType<typeof resolveContractMethodSpec>
    try {
      resolved = resolveContractMethodSpec(entry.contract, rawRequest)
    } catch (error) {
      if (
        error instanceof BridgeRpcError &&
        ctx.caller === 'local-electron-only' &&
        entry.mapValidationError
      ) {
        throw entry.mapValidationError(error)
      }
      throw error
    }

    if (!isExposureAllowed(resolved.spec.exposure, ctx.caller)) {
      throw new BridgeRpcError(
        'unauthorized',
        `Method '${scope}.${resolved.method}' is not exposed to '${ctx.caller}' callers`,
      )
    }

    if (entry.preAuthorize) {
      entry.preAuthorize({
        scope,
        method: resolved.method,
        caller: ctx.caller,
        rawRequest: rawRequest as Record<string, unknown>,
      })
    }

    let parsed: unknown
    try {
      parsed = parseContractRequest(entry.contract, rawRequest)
    } catch (error) {
      if (
        error instanceof BridgeRpcError &&
        ctx.caller === 'local-electron-only' &&
        entry.mapValidationError
      ) {
        throw entry.mapValidationError(error)
      }
      throw error
    }

    if (ctx.authorize) {
      await ctx.authorize({
        scope,
        method: resolved.method,
        exposure: resolved.spec.exposure,
        request: parsed as Record<string, unknown>,
      })
    }

    return await entry.handler(parsed, ctx as HostServiceCallerContext<unknown>)
  }
}

export function createHostServiceRouter(): HostServiceRouter {
  return new HostServiceRouter()
}
