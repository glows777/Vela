/**
 * Electron-free contract-driven multi-host RPC router shared by `herdr`,
 * `workspace`, and `projects` scopes.
 *
 * Drives request routing, prefix stripping (`bridge:<hostId>:*` and
 * `@<hostId>/*` / `hostId`), fail-closed `local-only` & unregistered/malformed
 * target rejection, declarative response rewriting, and compile-time exhaustive
 * `custom` handler dispatch straight from the single RPC contract metadata.
 */

import type {
  MethodsWithRoutingKind,
  RoutedRpcMethodMap,
  RpcContract,
} from '../../shared/protocol/contract.ts'
import { BridgeRpcError } from '../../shared/protocol/methods.ts'
import type {
  HerdrResponseRewriteKind,
  HerdrRoutingPolicy,
  ProjectKeyFieldPath,
  ProjectResponseRewriteKind,
  ProjectsRoutingPolicy,
  TerminalFieldPath,
  WorkspaceRoutingPolicy,
} from '../../shared/protocol/routing.ts'
import {
  isBridgeTerminalAddress,
  isLocalProjectHostId,
  isValidRemoteHostId,
  type ParsedBridgeTerminalAddress,
  parseBridgeTerminalAddress,
  type RemoteHostId,
} from '../../shared/remote-hosts.ts'
import { isRecord } from '../herdr/model.ts'
import {
  RemoteBridgeClientError,
  type RemoteHostBridgeClient,
} from './bridge-client.ts'
import { isReconnectWaitableRequest } from './bridge-client-frames.ts'
import type { RemoteHostRegistry } from './registry.ts'

export type ConnectedRemoteHost = {
  readonly hostId: RemoteHostId
  readonly hostName: string
  readonly client: RemoteHostBridgeClient
}

/**
 * Resolves a candidate terminal address against the remote host registry.
 * Returns `null` for non-`bridge:` local addresses; fails closed with
 * `BridgeRpcError('invalid_request', ...)` for malformed, nested, or
 * unregistered `bridge:*` targets so remote addresses never leak locally.
 */
export function resolveBridgeAddressTarget(
  registry: RemoteHostRegistry,
  rawAddress: unknown,
): ParsedBridgeTerminalAddress | null {
  if (typeof rawAddress !== 'string' || !isBridgeTerminalAddress(rawAddress)) {
    return null
  }
  const parsed = parseBridgeTerminalAddress(rawAddress)
  if (!parsed) {
    throw new BridgeRpcError(
      'invalid_request',
      `Invalid remote host bridge terminal address "${rawAddress}".`,
    )
  }
  if (isBridgeTerminalAddress(parsed.remoteAddress)) {
    throw new BridgeRpcError(
      'invalid_request',
      `Nested remote host bridge terminal address "${rawAddress}" is not allowed.`,
    )
  }
  if (!registry.hasHost(parsed.hostId)) {
    throw new BridgeRpcError(
      'invalid_request',
      `Unknown remote host "${parsed.hostId}".`,
    )
  }
  return parsed
}

/**
 * Validates `hostId` and returns the connected `RemoteHostBridgeClient`,
 * failing closed when invalid, unregistered, or disconnected.
 */
export function requireConnectedRemoteHost(
  registry: RemoteHostRegistry,
  hostId: string,
  syncBinder?: () => void,
  options?: { allowReconnecting?: boolean },
): ConnectedRemoteHost {
  syncBinder?.()
  if (!isValidRemoteHostId(hostId)) {
    throw new BridgeRpcError(
      'invalid_request',
      `Invalid remote host ID "${hostId}".`,
    )
  }
  const summary = registry.getSummary(hostId)
  if (!summary) {
    throw new BridgeRpcError(
      'invalid_request',
      `Unknown remote host "${hostId}".`,
    )
  }
  const client = registry.getClient(hostId)
  const canWait =
    options?.allowReconnecting === true &&
    client?.getStatus().state === 'reconnecting'
  if (!client || (!client.isConnected() && !canWait)) {
    throw new RemoteBridgeClientError(
      'disconnected',
      `Remote host "${summary.name}" (${hostId}) is not connected (status: ${summary.status.state}).`,
    )
  }
  return { hostId, hostName: summary.name, client }
}

function readTerminalField(
  request: Record<string, unknown>,
  field: TerminalFieldPath,
): unknown {
  switch (field) {
    case 'terminal':
      return request.terminal
    case 'input.terminal':
      return isRecord(request.input) ? request.input.terminal : undefined
    case 'target.address':
      return isRecord(request.target) && request.target.kind === 'herdr'
        ? request.target.address
        : undefined
    default: {
      const _exhaustive: never = field
      return _exhaustive
    }
  }
}

function withStrippedTerminalField(
  request: Record<string, unknown>,
  field: TerminalFieldPath,
  remoteAddress: string,
): Record<string, unknown> {
  switch (field) {
    case 'terminal':
      return { ...request, terminal: remoteAddress }
    case 'input.terminal':
      return {
        ...request,
        input: {
          ...(request.input as Record<string, unknown>),
          terminal: remoteAddress,
        },
      }
    case 'target.address':
      return {
        ...request,
        target: {
          ...(request.target as Record<string, unknown>),
          address: remoteAddress,
        },
      }
    default: {
      const _exhaustive: never = field
      return _exhaustive
    }
  }
}

export type TerminalCustomHandler<TContext = undefined> = (
  request: Record<string, unknown>,
  dispatchLocal: (req: unknown) => Promise<unknown>,
  context: TContext,
) => Promise<unknown>

export async function dispatchTerminalContractRequest<
  TMethods extends RoutedRpcMethodMap<
    HerdrRoutingPolicy | WorkspaceRoutingPolicy
  >,
  TContext = undefined,
>(options: {
  contract: RpcContract<string, string, TMethods>
  scope: 'herdr' | 'workspace'
  registry: RemoteHostRegistry
  syncBinder?: () => void
  request: unknown
  dispatchLocal: (req: unknown) => Promise<unknown>
  context?: TContext
  rewriteResponse?: (
    kind: HerdrResponseRewriteKind,
    data: unknown,
    hostId: RemoteHostId,
  ) => unknown
  customHandlers: Readonly<
    Record<
      MethodsWithRoutingKind<TMethods, 'custom'>,
      TerminalCustomHandler<TContext>
    >
  >
}): Promise<unknown> {
  const {
    contract,
    scope,
    registry,
    syncBinder,
    request,
    dispatchLocal,
    context,
    rewriteResponse,
    customHandlers,
  } = options
  if (!isRecord(request) || typeof request.method !== 'string') {
    return await dispatchLocal(request)
  }
  const method = request.method
  if (!Object.hasOwn(contract.methods, method)) {
    return await dispatchLocal(request)
  }
  const routing = contract.methods[method]!.routing

  switch (routing.kind) {
    case 'local-only': {
      if (routing.rejectBridgeField) {
        const raw = readTerminalField(request, routing.rejectBridgeField)
        if (typeof raw === 'string' && isBridgeTerminalAddress(raw)) {
          throw new BridgeRpcError(
            'invalid_request',
            routing.rejectMessage ??
              `Method '${method}' is restricted to local terminals.`,
          )
        }
      }
      return await dispatchLocal(request)
    }
    case 'by-terminal': {
      const rawAddr = readTerminalField(request, routing.field)
      const target = resolveBridgeAddressTarget(registry, rawAddr)
      if (!target) {
        return await dispatchLocal(request)
      }
      if (scope === 'herdr' && method === 'interrupt') {
        registry
          .getClient(target.hostId)
          ?.cancelPendingSendWaits('Cancelled by interrupt.')
      }
      const { client } = requireConnectedRemoteHost(
        registry,
        target.hostId,
        syncBinder,
        { allowReconnecting: isReconnectWaitableRequest(scope, request) },
      )
      const forwarded = withStrippedTerminalField(
        request,
        routing.field,
        target.remoteAddress,
      )
      const result = await client.request(scope, forwarded)
      return rewriteResponse
        ? rewriteResponse(
            routing.responseRewrite ?? 'none',
            result,
            target.hostId,
          )
        : result
    }
    case 'custom': {
      const handler = (
        customHandlers as Record<string, TerminalCustomHandler<TContext>>
      )[method]
      if (!handler) {
        throw new BridgeRpcError(
          'internal_error',
          `Missing custom multi-host handler for ${scope}.${method}.`,
        )
      }
      return await handler(request, dispatchLocal, context as TContext)
    }
    default: {
      const _exhaustive: never = routing
      return _exhaustive
    }
  }
}

type ResolvedProjectRoutingContext = {
  readonly method: string
  readonly rawHostId: string | undefined
  readonly effectiveHostId: RemoteHostId | null
  readonly payload: Record<string, unknown>
}

export type ProjectCustomHandler = (
  ctx: ResolvedProjectRoutingContext,
  dispatchLocal: (req: unknown) => Promise<unknown>,
) => Promise<unknown>

const P2P_MESSAGE_KEY_FIELDS = [
  'projectSlug',
  'fromProjectSlug',
  'toProjectSlug',
  'projectSlugA',
  'projectSlugB',
] as const

function parseStrictRemoteProjectKey(raw: string): {
  hostId: RemoteHostId
  slug: string
} {
  const slashIdx = raw.indexOf('/')
  const hostPart = slashIdx > 1 ? raw.slice(1, slashIdx) : ''
  const slugPart = slashIdx > 1 ? raw.slice(slashIdx + 1) : ''
  if (
    !isValidRemoteHostId(hostPart) ||
    slugPart.length === 0 ||
    slugPart.includes('/')
  ) {
    throw new BridgeRpcError(
      'invalid_request',
      `Invalid remote project key "${raw}".`,
    )
  }
  return { hostId: hostPart, slug: slugPart }
}

function resolveProjectKeyFields(
  method: string,
  keyField?: ProjectKeyFieldPath,
): readonly string[] {
  if (method === 'message') return P2P_MESSAGE_KEY_FIELDS
  return [keyField ?? 'projectSlug']
}

function extractProjectTarget(
  method: string,
  rawHostId: string | undefined,
  basePayload: Record<string, unknown>,
  keyField?: ProjectKeyFieldPath,
): ResolvedProjectRoutingContext {
  let payload = basePayload
  let keyHostId: RemoteHostId | undefined
  let hasUnprefixedKey = false

  for (const field of resolveProjectKeyFields(method, keyField)) {
    const value = payload[field]
    if (typeof value !== 'string') continue
    if (!value.startsWith('@')) {
      if (value.trim().length > 0) hasUnprefixedKey = true
      continue
    }
    const parsed = parseStrictRemoteProjectKey(value)
    if (rawHostId !== undefined && rawHostId !== parsed.hostId) {
      throw new BridgeRpcError(
        'invalid_request',
        `Conflicting project host "${rawHostId}" and project key "${value}".`,
      )
    }
    if (keyHostId !== undefined && keyHostId !== parsed.hostId) {
      throw new BridgeRpcError(
        'invalid_request',
        `Cross-host project keys ("${keyHostId}" vs "${parsed.hostId}") are not allowed in one request.`,
      )
    }
    keyHostId = parsed.hostId
    payload = { ...payload, [field]: parsed.slug }
  }

  if (rawHostId === undefined && keyHostId !== undefined && hasUnprefixedKey) {
    throw new BridgeRpcError(
      'invalid_request',
      `Cross-host project keys (local vs "${keyHostId}") are not allowed in one request.`,
    )
  }

  const effectiveHostId =
    keyHostId ?? (isLocalProjectHostId(rawHostId) ? null : rawHostId!)
  return { method, rawHostId, effectiveHostId, payload }
}

export async function dispatchProjectsContractRequest<
  TMethods extends RoutedRpcMethodMap<ProjectsRoutingPolicy>,
>(options: {
  contract: RpcContract<'projects', string, TMethods>
  registry: RemoteHostRegistry
  syncBinder?: () => void
  rawRequest: unknown
  dispatchLocal: (req: unknown) => Promise<unknown>
  rewriteResponse: (
    kind: ProjectResponseRewriteKind,
    data: unknown,
    hostId: RemoteHostId,
    hostName?: string,
  ) => unknown
  customHandlers: Readonly<
    Record<MethodsWithRoutingKind<TMethods, 'custom'>, ProjectCustomHandler>
  >
}): Promise<unknown> {
  const {
    contract,
    registry,
    syncBinder,
    rawRequest,
    dispatchLocal,
    rewriteResponse,
    customHandlers,
  } = options
  if (!isRecord(rawRequest) || typeof rawRequest.method !== 'string') {
    return await dispatchLocal(rawRequest)
  }
  const rawHostId = rawRequest.hostId
  if (
    rawHostId !== undefined &&
    (typeof rawHostId !== 'string' || !rawHostId.trim())
  ) {
    throw new TypeError('Projects request hostId must be a non-empty string.')
  }

  const { hostId: _strippedHostId, ...basePayload } = rawRequest
  const method = rawRequest.method
  if (!Object.hasOwn(contract.methods, method)) {
    if (!isLocalProjectHostId(rawHostId)) {
      throw new BridgeRpcError(
        'invalid_request',
        `Unsupported Projects RPC method: ${method}`,
      )
    }
    return await dispatchLocal(basePayload)
  }

  const routing = contract.methods[method]!.routing
  const keyField =
    routing.kind === 'by-project-key' ? routing.keyField : undefined
  const ctx = extractProjectTarget(method, rawHostId, basePayload, keyField)

  switch (routing.kind) {
    case 'local-only': {
      if (ctx.effectiveHostId !== null) {
        throw new BridgeRpcError(
          'unauthorized',
          routing.rejectMessage ??
            `Method '${method}' is restricted to local projects.`,
        )
      }
      return await dispatchLocal(ctx.payload)
    }
    case 'by-project-key': {
      if (ctx.effectiveHostId === null) {
        return await dispatchLocal(ctx.payload)
      }
      const { hostId, hostName, client } = requireConnectedRemoteHost(
        registry,
        ctx.effectiveHostId,
        syncBinder,
        {
          allowReconnecting: isReconnectWaitableRequest(
            'projects',
            ctx.payload,
          ),
        },
      )
      const remoteResult = await client.request('projects', ctx.payload)
      return rewriteResponse(
        routing.responseRewrite ?? 'none',
        remoteResult,
        hostId,
        hostName,
      )
    }
    case 'custom': {
      const handler = (customHandlers as Record<string, ProjectCustomHandler>)[
        method
      ]
      if (!handler) {
        throw new BridgeRpcError(
          'internal_error',
          `Missing custom multi-host handler for projects.${method}.`,
        )
      }
      return await handler(ctx, dispatchLocal)
    }
    default: {
      const _exhaustive: never = routing
      return _exhaustive
    }
  }
}
