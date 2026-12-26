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

type RpcMethodSpec<TParams = unknown, TResult = unknown> = {
  readonly exposure: RpcMethodExposure
  readonly params: z.ZodType<TParams>
  readonly result: z.ZodType<TResult>
}

export type RpcMethodMap = Record<string, RpcMethodSpec>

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
  readonly methods: TMethods
  readonly events: TEvents
  readonly models: TModels
}

export type InferContractParamsUnion<TMethods extends RpcMethodMap> = {
  [K in keyof TMethods]: z.infer<TMethods[K]['params']>
}[keyof TMethods]

export function defineRpcContract<
  TScope extends string,
  TChannel extends string,
  TMethods extends RpcMethodMap,
  TEvents extends RpcEventMap = Record<never, z.ZodType>,
  TModels extends RpcModelMap = Record<never, z.ZodType>,
>(def: {
  scope: TScope
  channel: TChannel
  label: string
  methods: TMethods
  events?: TEvents
  models?: TModels
}): RpcContract<TScope, TChannel, TMethods, TEvents, TModels> {
  return {
    scope: def.scope,
    channel: def.channel,
    label: def.label,
    methods: def.methods,
    events: (def.events ?? {}) as TEvents,
    models: (def.models ?? {}) as TModels,
  }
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
