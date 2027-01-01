/**
 * Declarative Zod v4 RPC contract registry and request validator.
 * Imported only by `main/`, `bridge/`, `shared/protocol/`, and
 * `scripts/generate-host-protocol.ts` (type-only imports are safe in `shared/`).
 */

import type { z } from 'zod'
import { isPlainRecord } from './common.ts'
import {
  BridgeRpcError,
  type HostServiceScope,
  type RpcMethodExposure,
} from './methods.ts'
import type { RpcRoutingPolicy } from './routing.ts'

export type PreloadMethodMeta =
  | 'custom'
  | 'forward-object'
  | {
      readonly args?: readonly string[]
      readonly pickFromLast?: readonly string[]
    }

export type SwiftClientBindingMeta = {
  /** Override Swift function name on `BridgeRPCClientHost` (defaults to scope naming convention). */
  readonly name?: string
  /** Override Swift return type when different from contract `result` (e.g. generic or `Void`). */
  readonly returnType?: string
  /** Emit `@discardableResult` on the generated Swift client method. */
  readonly discardableResult?: boolean
  /** Fixed request timeout in seconds (e.g. `30`, `45`, `60`). */
  readonly timeoutSeconds?: number
  /** Expose a `timeoutSeconds: Double = <n>` parameter on the generated Swift client method. */
  readonly timeoutParamDefault?: number
  /** Wait briefly during transient `reconnecting` windows before failing. */
  readonly waitForReconnect?: boolean
  /** Pass the first parameter unlabeled (`_ <name>`) in Swift. */
  readonly unlabeledFirstParam?: boolean
  /** Map wire field names to Swift parameter names (e.g. `{ terminal: 'address' }`). */
  readonly paramRenames?: Readonly<Record<string, string>>
  /** Override Swift parameter default expressions (`null` forces no default). */
  readonly paramDefaults?: Readonly<Record<string, string | null>>
  /** Override Swift parameter types (e.g. `{ thumbnail: 'Bool' }`). */
  readonly paramTypes?: Readonly<Record<string, string>>
  /** Transform expressions when forwarding parameters to the request case. */
  readonly paramForwards?: Readonly<Record<string, string>>
  /** Fixed field arguments injected into the `*ScopeRequest` case (omitted from function params). */
  readonly fixedArgs?: Readonly<Record<string, string>>
  /** Unwrap a single `input` struct parameter into flat Swift parameters. */
  readonly unwrapInput?: boolean
  /** Keep `projectSlug` optional (`String? = nil`) on Projects scope methods. */
  readonly optionalSlug?: boolean
  /** Omit specific request-case fields from the generated Swift convenience signature. */
  readonly excludeParams?: readonly string[]
}

export type SwiftMethodMeta = false | 'scope-only' | SwiftClientBindingMeta

type RpcMethodSpec<
  TParams = unknown,
  TResult = unknown,
  TRouting extends RpcRoutingPolicy = RpcRoutingPolicy,
> = {
  readonly exposure: RpcMethodExposure
  readonly routing?: TRouting
  readonly params: z.ZodType<TParams>
  readonly result: z.ZodType<TResult>
  readonly preload?: PreloadMethodMeta
  readonly swift?: SwiftMethodMeta
}

type RoutedRpcMethodSpec<
  TRouting extends RpcRoutingPolicy = RpcRoutingPolicy,
  TParams = unknown,
  TResult = unknown,
> = RpcMethodSpec<TParams, TResult, TRouting> & {
  readonly routing: TRouting
}

export type RpcMethodMap = Record<string, RpcMethodSpec>

export type RoutedRpcMethodMap<
  TRouting extends RpcRoutingPolicy = RpcRoutingPolicy,
> = Record<string, RoutedRpcMethodSpec<TRouting>>

export type MethodsWithRoutingKind<
  TMethods extends RoutedRpcMethodMap,
  TKind extends RpcRoutingPolicy['kind'],
> = {
  [K in keyof TMethods & string]: TMethods[K]['routing']['kind'] extends TKind
    ? K
    : never
}[keyof TMethods & string]

export type RpcEventMap = Record<string, z.ZodType>

export type RpcModelMap = Record<string, z.ZodType>

export type RpcContract<
  TScope extends string = HostServiceScope,
  TChannel extends string = string,
  TMethods extends RpcMethodMap = RpcMethodMap,
  TEvents extends RpcEventMap = RpcEventMap,
  TModels extends RpcModelMap = RpcModelMap,
> = {
  readonly scope: TScope
  readonly channel: TChannel
  readonly label: string
  readonly preloadDefault?: 'forward-object'
  readonly methods: TMethods
  readonly events: TEvents
  readonly models: TModels
}

export type InferContractParamsUnion<TMethods extends RpcMethodMap> = {
  [K in keyof TMethods]: z.infer<TMethods[K]['params']>
}[keyof TMethods]

export type InferModelMap<TModels extends RpcModelMap> = {
  [K in keyof TModels]: z.infer<TModels[K]>
}

type RpcContractDef<
  TScope extends string,
  TChannel extends string,
  TMethods extends RpcMethodMap,
  TEvents extends RpcEventMap = Record<never, z.ZodType>,
  TModels extends RpcModelMap = Record<never, z.ZodType>,
> = {
  scope: TScope
  channel: TChannel
  label: string
  preloadDefault?: 'forward-object'
  methods: TMethods
  events?: TEvents
  models?: TModels
}

export function defineRpcContract<
  TScope extends string,
  TChannel extends string,
  TMethods extends RpcMethodMap,
  TEvents extends RpcEventMap = Record<never, z.ZodType>,
  TModels extends RpcModelMap = Record<never, z.ZodType>,
>(
  def: RpcContractDef<TScope, TChannel, TMethods, TEvents, TModels>,
): RpcContract<TScope, TChannel, TMethods, TEvents, TModels> {
  return {
    scope: def.scope,
    channel: def.channel,
    label: def.label,
    ...(def.preloadDefault ? { preloadDefault: def.preloadDefault } : {}),
    methods: def.methods,
    events: (def.events ?? {}) as TEvents,
    models: (def.models ?? {}) as TModels,
  }
}

/**
 * Defines a multi-host RPC contract where every method MUST declare a
 * compile-time exhaustive `routing` policy matching `TRouting`.
 */
export function defineRoutedRpcContract<TRouting extends RpcRoutingPolicy>() {
  return <
    TScope extends string,
    TChannel extends string,
    TMethods extends RoutedRpcMethodMap<TRouting>,
    TEvents extends RpcEventMap = Record<never, z.ZodType>,
    TModels extends RpcModelMap = Record<never, z.ZodType>,
  >(
    def: RpcContractDef<TScope, TChannel, TMethods, TEvents, TModels>,
  ): RpcContract<TScope, TChannel, TMethods, TEvents, TModels> =>
    defineRpcContract(def)
}

function formatZodIssue(issue: z.core.$ZodIssue): string {
  let path = ''
  for (const segment of issue.path) {
    if (typeof segment === 'number') {
      path += `[${segment}]`
    } else {
      const text = String(segment)
      path += path ? `.${text}` : text
    }
  }
  return path ? `${path}: ${issue.message}` : issue.message
}

export function resolveContractMethodSpec<TMethods extends RpcMethodMap>(
  contract: RpcContract<string, string, TMethods>,
  raw: unknown,
): {
  method: keyof TMethods & string
  spec: TMethods[keyof TMethods & string]
} {
  if (!isPlainRecord(raw) || typeof raw.method !== 'string') {
    throw new BridgeRpcError(
      'invalid_request',
      `Invalid ${contract.label} request`,
    )
  }
  const method = raw.method
  if (!Object.hasOwn(contract.methods, method)) {
    throw new BridgeRpcError(
      'invalid_request',
      `Unsupported ${contract.label} method: ${method}`,
    )
  }
  return {
    method: method as keyof TMethods & string,
    spec: contract.methods[method]! as TMethods[keyof TMethods & string],
  }
}

export function parseContractRequest<TMethods extends RpcMethodMap>(
  contract: RpcContract<string, string, TMethods>,
  raw: unknown,
): InferContractParamsUnion<TMethods> {
  const { method, spec } = resolveContractMethodSpec(contract, raw)
  const parsed = spec.params.safeParse(raw)
  if (!parsed.success) {
    const first = parsed.error.issues[0]
    const message = first ? formatZodIssue(first) : `Invalid ${method} request`
    throw new BridgeRpcError('invalid_request', message)
  }
  return parsed.data as InferContractParamsUnion<TMethods>
}
