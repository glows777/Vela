/**
 * Shared RPC error mapping, scoped-token dispatch helper, and remote HTTP
 * `POST /v1/projects/rpc` handler for `bridge/server-http.ts`.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { BRIDGE_MAX_JSON_BYTES } from '../../shared/protocol/bridge-contract.ts'
import {
  type BridgeErrorCode,
  BridgeRpcError,
} from '../../shared/protocol/methods.ts'
import type { HostServiceRouter } from '../protocol-router/router.ts'
import { ProjectConflictError } from './approval-lock.ts'
import { ProjectP2PError } from './p2p-gateway.ts'
import {
  extractBearerToken,
  ProjectRpcAuthError,
  type ProjectScopedTokenClaims,
} from './rpc-auth.ts'
import type { ProjectRuntime } from './runtime.ts'

export type ProjectsRpcErrorPayload = {
  code: BridgeErrorCode
  message: string
  p2pCode?: string
  conflictCode?: string
  reason?: string
}

export function mapProjectsRpcError(error: unknown): {
  status: number
  error: ProjectsRpcErrorPayload
} {
  if (error instanceof ProjectRpcAuthError) {
    return {
      status: error.statusCode,
      error: { code: 'unauthorized', message: error.message },
    }
  }
  if (error instanceof ProjectP2PError) {
    return {
      status: error.statusCode,
      error: {
        code: error.bridgeErrorCode,
        message: error.message,
        p2pCode: error.code,
      },
    }
  }
  if (error instanceof ProjectConflictError) {
    return {
      status: 409,
      error: {
        code: 'invalid_request',
        message: error.message,
        conflictCode: error.code,
        reason: error.reason,
      },
    }
  }
  if (error instanceof BridgeRpcError) {
    const status =
      error.code === 'unauthorized'
        ? 403
        : error.code === 'invalid_request'
          ? 400
          : error.code === 'not_configured'
            ? 503
            : 500
    return { status, error: { code: error.code, message: error.message } }
  }
  if (
    error instanceof TypeError ||
    error instanceof RangeError ||
    error instanceof SyntaxError
  ) {
    return {
      status: 400,
      error: { code: 'invalid_request', message: error.message },
    }
  }
  if (error instanceof Error) {
    return {
      status: 500,
      error: {
        code: 'internal_error',
        message: error.message || 'Internal projects RPC error.',
      },
    }
  }
  return {
    status: 500,
    error: { code: 'internal_error', message: String(error) },
  }
}

export async function dispatchScopedProjectTokenRpc(params: {
  router: HostServiceRouter
  runtime: ProjectRuntime
  claims: ProjectScopedTokenClaims
  payload: unknown
}): Promise<unknown> {
  const { router, runtime, claims, payload } = params
  // Fail-closed live project identity binding: reject tokens whose project was
  // archived, deleted, or recreated under the same slug with a new projectId.
  const boundProject = await runtime.store.getProject(claims.projectSlug)
  if (
    !boundProject ||
    boundProject.archived ||
    boundProject.id !== claims.projectId
  ) {
    runtime.rpcAuth.revokeToken(claims.tokenId)
    await runtime.rpcAuth.flush().catch(() => {})
    throw new ProjectRpcAuthError(
      401,
      'Invalid, expired, or revoked project token.',
    )
  }
  return await router.dispatch('projects', payload, {
    caller: 'project-token',
    projectId: claims.projectId,
    sender: claims,
    authorize: ({ method, request }) =>
      runtime.rpcAuth.authorizeRequest(claims, method, request, {
        isAccountMemoryEnabled: () => boundProject.useAccountMemory === true,
      }),
  })
}

function sendHttpJson(
  res: ServerResponse,
  status: number,
  bodyObj: unknown,
): void {
  const body = JSON.stringify(bodyObj)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
  })
  res.end(body)
}

function readHttpBodyBounded(
  req: IncomingMessage,
  maxBytes: number,
): Promise<string> {
  return new Promise<string>((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false

    const finishErr = (error: Error) => {
      if (done) return
      done = true
      req.removeAllListeners('data')
      req.removeAllListeners('end')
      req.removeAllListeners('error')
      rejectBody(error)
    }

    req.on('data', (chunk: Buffer | string) => {
      if (done) return
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      total += buf.byteLength
      if (total > maxBytes) {
        req.destroy()
        finishErr(
          new BridgeRpcError(
            'invalid_request',
            `Request body exceeds ${maxBytes}-byte limit.`,
          ),
        )
        return
      }
      chunks.push(buf)
    })

    req.on('end', () => {
      if (done) return
      done = true
      resolveBody(Buffer.concat(chunks).toString('utf8'))
    })

    req.on('error', (err) => {
      finishErr(err instanceof Error ? err : new Error(String(err)))
    })
  })
}

function sendHttpError(res: ServerResponse, error: unknown): void {
  const mapped = mapProjectsRpcError(error)
  sendHttpJson(res, mapped.status, { ok: false, error: mapped.error })
}

/**
 * Handles remote HTTP `POST /v1/projects/rpc` on `bridge/server-http.ts`.
 * Strictly requires a valid scoped `Authorization: Bearer vpt_*` token and
 * enforces `HostServiceRouter` `'project-token'` exposure + fail-closed ACL.
 */
export async function handleProjectsRpcHttpRequest(params: {
  req: IncomingMessage
  res: ServerResponse
  router: HostServiceRouter
  runtime: ProjectRuntime | null | undefined
}): Promise<void> {
  const { req, res, router, runtime } = params
  if (!runtime || !router.hasDomain('projects')) {
    sendHttpError(
      res,
      new BridgeRpcError(
        'not_configured',
        'Projects RPC runtime is not attached to this Host Bridge.',
      ),
    )
    return
  }

  const rawToken = extractBearerToken(req.headers.authorization)
  if (!rawToken) {
    sendHttpError(
      res,
      new ProjectRpcAuthError(401, 'Missing or invalid Bearer token.'),
    )
    return
  }

  const claims = runtime.rpcAuth.verifyToken(rawToken)
  if (!claims) {
    sendHttpError(
      res,
      new ProjectRpcAuthError(
        401,
        'Invalid, expired, or revoked project token.',
      ),
    )
    return
  }

  let rawBody: string
  try {
    rawBody = await readHttpBodyBounded(req, BRIDGE_MAX_JSON_BYTES)
  } catch (error) {
    sendHttpError(res, error)
    return
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawBody)
  } catch (error) {
    sendHttpError(
      res,
      new BridgeRpcError(
        'invalid_request',
        `Malformed JSON body: ${error instanceof Error ? error.message : String(error)}`,
      ),
    )
    return
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    sendHttpError(
      res,
      new BridgeRpcError(
        'invalid_request',
        'Projects RPC body must be a JSON object.',
      ),
    )
    return
  }

  try {
    const data = await dispatchScopedProjectTokenRpc({
      router,
      runtime,
      claims,
      payload: parsed,
    })
    sendHttpJson(res, 200, {
      ok: true,
      data: data === undefined ? null : data,
    })
  } catch (error) {
    sendHttpError(res, error)
  }
}
