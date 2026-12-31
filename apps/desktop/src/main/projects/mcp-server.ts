/**
 * Built-in Streamable HTTP `vela-project-mcp` (Hearthbot) server for Vela Projects v3.
 *
 * Protocol invariants (empirically verified in Slice 0 across `claude`, `codex`, `agy`):
 * - Loopback-only HTTP server (`127.0.0.1`, port `0`) exposing `POST /mcp`, plus
 *   shared `handleProjectMcpHttpRequest` mounted at `POST /v1/projects/mcp` for remote SSH.
 * - Strict `Authorization: Bearer vpt_*` verification via `ProjectRpcAuthService` +
 *   live project identity check (`!archived` && `project.id === claims.projectId`).
 * - `GET`/`DELETE`/other non-POST methods -> HTTP `405 Method Not Allowed`.
 * - JSON-RPC notifications (no `id`) -> HTTP `202 Accepted` with empty body.
 * - `server/discover` -> JSON-RPC error `-32601` (Method not found) for MCP 2026-07-28 probe fallback.
 * - `initialize` -> negotiated `protocolVersion`, `capabilities: { tools: {} }`,
 *   `serverInfo: { name: 'vela-project', version: '3.0.0' }`, and `instructions: VELA_PROJECT_MCP_INSTRUCTIONS`.
 */

import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import type { Socket } from 'node:net'
import { BRIDGE_MAX_JSON_BYTES } from '../../shared/protocol/bridge-contract.ts'
import {
  executeProjectMcpToolCall,
  type ProjectMcpRuntimePorts,
  readProjectTurnState,
} from './mcp-handlers.ts'
import {
  listMcpToolsForRole,
  mutateProjectTurnState,
  type ProjectSessionTurnState,
} from './mcp-tools.ts'
import { VELA_PROJECT_MCP_INSTRUCTIONS } from './prompts.ts'
import {
  extractBearerToken,
  ProjectRpcAuthError,
  type ProjectRpcAuthService,
  type ProjectScopedTokenClaims,
} from './rpc-auth.ts'

export type {
  ProjectMcpRuntimePorts,
  ProjectMcpTurnCloseEvent,
} from './mcp-handlers.ts'
export {
  readProjectTurnState,
  writeProjectTurnState,
} from './mcp-handlers.ts'

const SUPPORTED_MCP_PROTOCOL_VERSIONS = new Set([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
])
const DEFAULT_MCP_PROTOCOL_VERSION = '2025-11-25'
const MCP_SERVER_INFO = { name: 'vela-project', version: '3.0.0' } as const

type JsonRpcId = string | number | null

function sendHttpJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders?: Record<string, string>,
  onEnd?: () => void,
): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    ...extraHeaders,
  })
  res.end(body, onEnd)
}

function sendJsonRpcError(
  res: ServerResponse,
  httpStatus: number,
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
  extraHeaders?: Record<string, string>,
  onEnd?: () => void,
): void {
  sendHttpJson(
    res,
    httpStatus,
    {
      jsonrpc: '2.0',
      id,
      error: {
        code,
        message,
        ...(data !== undefined ? { data } : {}),
      },
    },
    extraHeaders,
    onEnd,
  )
}

function readBoundedHttpBody(
  req: IncomingMessage,
  maxBytes: number,
  label = 'Request body',
): Promise<string> {
  return new Promise<string>((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false

    const fail = (err: Error & { statusCode?: number }) => {
      if (done) return
      done = true
      req.removeAllListeners('data')
      req.removeAllListeners('end')
      req.removeAllListeners('aborted')
      req.removeAllListeners('close')
      req.removeAllListeners('error')
      rejectBody(err)
    }

    req.on('data', (chunk: Buffer | string) => {
      if (done) return
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      total += buf.byteLength
      if (total > maxBytes) {
        req.pause()
        const err = new Error(
          `${label} exceeds ${maxBytes}-byte limit.`,
        ) as Error & { statusCode?: number }
        err.statusCode = 413
        fail(err)
        return
      }
      chunks.push(buf)
    })

    req.on('end', () => {
      if (done) return
      done = true
      resolveBody(Buffer.concat(chunks).toString('utf8'))
    })

    req.on('aborted', () => {
      fail(new Error('HTTP request aborted by peer.'))
    })

    req.on('close', () => {
      if (!done && !req.complete) {
        fail(new Error('HTTP connection closed before request completed.'))
      }
    })

    req.on('error', (err) => {
      fail(err instanceof Error ? err : new Error(String(err)))
    })
  })
}

function negotiateProtocolVersion(rawParams: unknown): string {
  if (rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams)) {
    const requested = (rawParams as { protocolVersion?: unknown })
      .protocolVersion
    if (
      typeof requested === 'string' &&
      SUPPORTED_MCP_PROTOCOL_VERSIONS.has(requested)
    ) {
      return requested
    }
  }
  return DEFAULT_MCP_PROTOCOL_VERSION
}

async function authenticateMcpRequest(
  req: IncomingMessage,
  rpcAuth: ProjectRpcAuthService,
  ports: ProjectMcpRuntimePorts,
): Promise<{ claims: ProjectScopedTokenClaims; useAccountMemory: boolean }> {
  const rawToken = extractBearerToken(req.headers.authorization)
  if (!rawToken) {
    throw new ProjectRpcAuthError(401, 'Missing or invalid Bearer token.')
  }
  const claims = rpcAuth.verifyToken(rawToken)
  if (!claims) {
    throw new ProjectRpcAuthError(
      401,
      'Invalid, expired, or revoked project token.',
    )
  }
  const boundProject = await ports.store.getProject(claims.projectSlug)
  if (
    !boundProject ||
    boundProject.archived ||
    boundProject.id !== claims.projectId
  ) {
    rpcAuth.revokeToken(claims.tokenId)
    await rpcAuth.flush().catch(() => {})
    throw new ProjectRpcAuthError(
      401,
      'Invalid, expired, or revoked project token.',
    )
  }
  return {
    claims,
    useAccountMemory: boundProject.useAccountMemory === true,
  }
}

/**
 * Shared Streamable HTTP handler serving both local loopback `POST /mcp`
 * and remote Host Bridge `POST /v1/projects/mcp`.
 */
export async function handleProjectMcpHttpRequest(params: {
  req: IncomingMessage
  res: ServerResponse
  rpcAuth: ProjectRpcAuthService
  ports: ProjectMcpRuntimePorts
}): Promise<void> {
  const { req, res, rpcAuth, ports } = params

  if (req.headers.origin) {
    sendHttpJson(res, 403, { error: 'Browser Origin requests are not allowed' })
    return
  }

  if (req.method !== 'POST') {
    res.writeHead(405, {
      Allow: 'POST',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Length': 0,
    })
    res.end()
    return
  }

  let auth: { claims: ProjectScopedTokenClaims; useAccountMemory: boolean }
  try {
    auth = await authenticateMcpRequest(req, rpcAuth, ports)
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Unauthorized MCP request.'
    sendJsonRpcError(res, 401, null, -32001, message)
    return
  }

  let rawBody: string
  try {
    rawBody = await readBoundedHttpBody(
      req,
      BRIDGE_MAX_JSON_BYTES,
      'MCP request body',
    )
  } catch (error) {
    const err = error as Error & { statusCode?: number }
    const isOversized = err.statusCode === 413
    sendJsonRpcError(
      res,
      err.statusCode ?? 400,
      null,
      -32600,
      err.message || 'Invalid request body.',
      undefined,
      isOversized ? { Connection: 'close' } : undefined,
      isOversized
        ? () => {
            req.socket?.destroy()
          }
        : undefined,
    )
    return
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawBody)
  } catch (error) {
    sendJsonRpcError(
      res,
      400,
      null,
      -32700,
      `Parse error: ${error instanceof Error ? error.message : String(error)}`,
    )
    return
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    sendJsonRpcError(
      res,
      400,
      null,
      -32600,
      'Invalid Request: expected a JSON-RPC 2.0 object.',
    )
    return
  }

  const msg = parsed as Record<string, unknown>
  if (msg.jsonrpc !== '2.0') {
    sendJsonRpcError(
      res,
      400,
      null,
      -32600,
      'Invalid Request: expected jsonrpc "2.0".',
    )
    return
  }
  const method = typeof msg.method === 'string' ? msg.method : null
  const hasId = Object.hasOwn(msg, 'id') && msg.id !== undefined
  if (
    hasId &&
    typeof msg.id !== 'string' &&
    typeof msg.id !== 'number' &&
    msg.id !== null
  ) {
    sendJsonRpcError(
      res,
      400,
      null,
      -32600,
      'Invalid Request: "id" must be a string, number, or null.',
    )
    return
  }
  const id: JsonRpcId = hasId ? (msg.id as JsonRpcId) : null

  if (!method) {
    sendJsonRpcError(
      res,
      400,
      id,
      -32600,
      'Invalid Request: missing string "method".',
    )
    return
  }

  // JSON-RPC notifications (no id) -> 202 Accepted with empty body (Streamable HTTP spec)
  if (!hasId) {
    res.writeHead(202, {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Length': 0,
    })
    res.end()
    return
  }

  if (method === 'server/discover') {
    sendJsonRpcError(res, 200, id, -32601, 'Method not found: server/discover')
    return
  }

  if (method === 'initialize') {
    sendHttpJson(res, 200, {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: negotiateProtocolVersion(msg.params),
        capabilities: { tools: {} },
        serverInfo: MCP_SERVER_INFO,
        instructions: VELA_PROJECT_MCP_INSTRUCTIONS,
      },
    })
    return
  }

  if (method === 'ping') {
    sendHttpJson(res, 200, { jsonrpc: '2.0', id, result: {} })
    return
  }

  if (method === 'vela/turn_state') {
    const reqParams =
      msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : null
    const consumeTerminated = reqParams?.consumeTerminated === true
    const fallbackState: ProjectSessionTurnState = {
      wakeId: null,
      closed: true,
      terminated: false,
      reason: null,
      updatedAt: (ports.now ?? Date.now)(),
    }
    const loc = ports.resolveTurnStateFile?.(auth.claims)
    if (!loc) {
      sendHttpJson(res, 200, { jsonrpc: '2.0', id, result: fallbackState })
      return
    }
    let state: ProjectSessionTurnState = fallbackState
    if (consumeTerminated) {
      const ts = (ports.now ?? Date.now)()
      await mutateProjectTurnState(loc.filePath, loc.rootBoundary, (cur) => {
        if (!cur) return null
        state = { ...cur }
        if (!cur.terminated) return null
        return { ...cur, terminated: false, updatedAt: ts }
      })
    } else {
      state =
        (await readProjectTurnState(loc.filePath, loc.rootBoundary)) ??
        fallbackState
    }
    sendHttpJson(res, 200, { jsonrpc: '2.0', id, result: state })
    return
  }

  if (method === 'tools/list') {
    sendHttpJson(res, 200, {
      jsonrpc: '2.0',
      id,
      result: { tools: listMcpToolsForRole(auth.claims.role) },
    })
    return
  }

  if (method === 'tools/call') {
    const callParams =
      msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : null
    const toolName =
      typeof callParams?.name === 'string' ? callParams.name.trim() : ''
    if (!toolName) {
      sendJsonRpcError(
        res,
        200,
        id,
        -32602,
        'Invalid params: tools/call requires a non-empty string "name".',
      )
      return
    }
    try {
      const result = await executeProjectMcpToolCall({
        ports,
        claims: auth.claims,
        toolName,
        rawArgs: callParams?.arguments,
        useAccountMemory: auth.useAccountMemory,
      })
      sendHttpJson(res, 200, { jsonrpc: '2.0', id, result })
    } catch (error) {
      if (error instanceof ProjectRpcAuthError) {
        if (error.statusCode === 401) {
          sendJsonRpcError(res, 401, id, -32001, error.message)
          return
        }
        sendJsonRpcError(res, 200, id, -32003, error.message, {
          statusCode: 403,
          code: 'unauthorized',
        })
        return
      }
      if (error instanceof TypeError) {
        sendJsonRpcError(res, 200, id, -32602, error.message)
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      sendHttpJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ ok: false, error: 'tool_error', message }),
            },
          ],
          isError: true,
          _meta: { terminateTurn: false },
        },
      })
    }
    return
  }

  sendJsonRpcError(res, 200, id, -32601, `Method not found: ${method}`)
}

export type ProjectMcpServerOptions = {
  rpcAuth: ProjectRpcAuthService
  ports: ProjectMcpRuntimePorts
  port?: number
  onError?: (error: Error) => void
}

export type ProjectMcpServerHandle = {
  readonly port: number
  readonly url: string
  close(): Promise<void>
}

const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i

/**
 * Starts the loopback Streamable HTTP `vela-project-mcp` server on `127.0.0.1`
 * (ephemeral port `0` by default) serving `POST /mcp`.
 */
export async function startProjectMcpServer(
  options: ProjectMcpServerOptions,
): Promise<ProjectMcpServerHandle> {
  const sockets = new Set<Socket>()
  let closed = false

  const server: Server = createServer((req, res) => {
    const hostHeader = req.headers.host?.trim()
    if (hostHeader && !LOOPBACK_HOST_RE.test(hostHeader)) {
      sendHttpJson(res, 403, { error: 'Forbidden host header' })
      return
    }
    const pathname = (req.url ?? '/').split('?', 1)[0]
    if (pathname !== '/mcp') {
      sendHttpJson(res, 404, { error: 'Not Found' })
      return
    }
    void handleProjectMcpHttpRequest({
      req,
      res,
      rpcAuth: options.rpcAuth,
      ports: options.ports,
    }).catch((error) => {
      options.onError?.(
        error instanceof Error ? error : new Error(String(error)),
      )
      if (!res.headersSent) {
        sendJsonRpcError(res, 500, null, -32603, 'Internal MCP server error.')
      }
    })
  })

  server.on('connection', (socket) => {
    if (closed) {
      socket.destroy()
      return
    }
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })

  server.on('error', (err) => {
    options.onError?.(err instanceof Error ? err : new Error(String(err)))
  })

  await new Promise<void>((resolveBind, rejectBind) => {
    server.once('error', rejectBind)
    server.listen(options.port ?? 0, '127.0.0.1', () => {
      server.off('error', rejectBind)
      resolveBind()
    })
  })

  const addr = server.address()
  if (!addr || typeof addr === 'string') {
    server.close()
    throw new Error('Failed to bind ProjectMcpServer TCP port on 127.0.0.1.')
  }
  const port = addr.port
  const url = `http://127.0.0.1:${port}/mcp`

  return {
    port,
    url,
    async close(): Promise<void> {
      if (closed) return
      closed = true
      for (const s of [...sockets]) s.destroy()
      sockets.clear()
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose())
      })
    },
  }
}

/**
 * Handles remote HTTP `/v1/projects/mcp` on `bridge/server-http.ts`.
 * Routes directly through the shared Streamable HTTP MCP handler with
 * fail-closed scoped Bearer token authentication.
 */
export async function handleProjectsMcpBridgeHttpRequest(params: {
  req: IncomingMessage
  res: ServerResponse
  rpcAuth?: ProjectRpcAuthService | null
  ports?: ProjectMcpRuntimePorts | null
}): Promise<void> {
  const { req, res, rpcAuth, ports } = params
  if (!rpcAuth || !ports) {
    sendJsonRpcError(
      res,
      503,
      null,
      -32000,
      'Projects MCP runtime is not attached to this Host Bridge.',
    )
    return
  }
  await handleProjectMcpHttpRequest({
    req,
    res,
    rpcAuth,
    ports,
  })
}
