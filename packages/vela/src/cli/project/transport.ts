/**
 * Self-contained pure Node/Bun stdlib transport for `vela project` CLI.
 *
 * Matches `apps/desktop/src/main/projects/rpc-server.ts` (NDJSON Unix socket)
 * and `rpc-http.ts` (`POST /v1/projects/rpc` Bearer token HTTP RPC) without
 * importing anything from `apps/desktop/`.
 */

import { randomBytes } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type {
  ProjectEnvContext,
  ProjectRpcErrorPayload,
  ProjectRpcResponseEnvelope,
} from './types.ts'

const PROJECTS_SOCK_FILENAME = 'projects.sock'
const PROJECTS_CONTROLLER_TOKEN_FILENAME = '.projects-controller.token'
const MAX_RPC_FRAME_BYTES = 16 * 1024 * 1024
export const DEFAULT_RPC_TIMEOUT_MS = 30_000

// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/DEL control characters in endpoints/tokens
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/

export type ProjectRpcErrorKind =
  | 'rpc'
  | 'missing_socket'
  | 'missing_token'
  | 'timeout'
  | 'transport'
  | 'invalid_response'

export class ProjectRpcError extends Error {
  readonly kind: ProjectRpcErrorKind
  readonly status?: number
  readonly code?: string
  readonly p2pCode?: string
  readonly conflictCode?: string
  readonly reason?: string
  readonly endpoint?: string

  constructor(options: {
    kind: ProjectRpcErrorKind
    message: string
    status?: number
    code?: string
    p2pCode?: string
    conflictCode?: string
    reason?: string
    endpoint?: string
  }) {
    super(options.message)
    this.name = 'ProjectRpcError'
    this.kind = options.kind
    this.status = options.status
    this.code = options.code
    this.p2pCode = options.p2pCode
    this.conflictCode = options.conflictCode
    this.reason = options.reason
    this.endpoint = options.endpoint
  }
}

export type ProjectTransportConfig =
  | {
      mode: 'http'
      endpoint: string
      token?: string
      timeoutMs: number
    }
  | {
      mode: 'socket'
      socketPath: string
      token?: string
      controllerTokenCandidates: string[]
      timeoutMs: number
    }

export interface ProjectRpcClient {
  readonly mode: 'http' | 'socket'
  readonly endpoint: string
  readonly envContext: ProjectEnvContext
  call<T = unknown>(
    request: Record<string, unknown>,
    options?: { timeoutMs?: number },
  ): Promise<T>
}

function trimNonEmpty(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  return trimmed ? trimmed : undefined
}

function expandTilde(rawPath: string, homeDir: string): string {
  return rawPath.replace(/^~(?=[/\\]|$)/, () => homeDir)
}

export function parseProjectEnv(
  env: Record<string, string | undefined>,
): ProjectEnvContext {
  const rawRole = trimNonEmpty(env.VELA_PROJECT_ROLE)
  const role = rawRole === 'main' || rawRole === 'thread' ? rawRole : undefined
  const rawTimeout = trimNonEmpty(env.VELA_PROJECT_TIMEOUT_MS)
  let timeoutMs: number | undefined
  if (rawTimeout && /^\d+$/.test(rawTimeout)) {
    const parsed = Number(rawTimeout)
    if (Number.isSafeInteger(parsed) && parsed >= 50) {
      timeoutMs = parsed
    }
  }
  return {
    ...(trimNonEmpty(env.VELA_PROJECT_SLUG)
      ? { projectSlug: trimNonEmpty(env.VELA_PROJECT_SLUG) }
      : {}),
    ...(trimNonEmpty(env.VELA_PROJECT_ID)
      ? { projectId: trimNonEmpty(env.VELA_PROJECT_ID) }
      : {}),
    ...(trimNonEmpty(env.VELA_THREAD_ID)
      ? { threadId: trimNonEmpty(env.VELA_THREAD_ID) }
      : {}),
    ...(role ? { role } : {}),
    ...(trimNonEmpty(env.VELA_PROJECT_SOCK)
      ? { sockPath: trimNonEmpty(env.VELA_PROJECT_SOCK) }
      : {}),
    ...(trimNonEmpty(env.VELA_PROJECT_API)
      ? { apiUrl: trimNonEmpty(env.VELA_PROJECT_API) }
      : {}),
    ...(trimNonEmpty(env.VELA_PROJECT_TOKEN)
      ? { token: trimNonEmpty(env.VELA_PROJECT_TOKEN) }
      : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  }
}

/**
 * Normalizes `VELA_PROJECT_API` into the exact `POST .../v1/projects/rpc` URL.
 * Accepts either a Host Bridge base URL (with or without trailing slash) or an
 * explicit endpoint already ending in `/v1/projects/rpc`.
 */
export function normalizeProjectApiEndpoint(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) {
    throw new ProjectRpcError({
      kind: 'transport',
      message: `Invalid VELA_PROJECT_API URL "${rawUrl}".`,
    })
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new ProjectRpcError({
      kind: 'transport',
      message: `Invalid VELA_PROJECT_API URL "${rawUrl}": expected an http:// or https:// URL.`,
    })
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ProjectRpcError({
      kind: 'transport',
      message: `Invalid VELA_PROJECT_API protocol "${parsed.protocol}": expected http: or https:.`,
    })
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '')
  parsed.pathname = cleanPath.endsWith('/v1/projects/rpc')
    ? cleanPath
    : `${cleanPath}/v1/projects/rpc`
  parsed.search = ''
  parsed.hash = ''
  return parsed.toString()
}

export function resolveProjectTransportConfig(options: {
  agentDir: string
  env: Record<string, string | undefined>
  homeDir?: string
}): { config: ProjectTransportConfig; envContext: ProjectEnvContext } {
  const envContext = parseProjectEnv(options.env)
  const timeoutMs = envContext.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS
  const home = options.homeDir ?? homedir()

  if (envContext.apiUrl) {
    return {
      envContext,
      config: {
        mode: 'http',
        endpoint: normalizeProjectApiEndpoint(envContext.apiUrl),
        token: envContext.token,
        timeoutMs,
      },
    }
  }

  const resolvedAgentDir = resolve(expandTilde(options.agentDir, home))
  const socketPath = envContext.sockPath
    ? resolve(expandTilde(envContext.sockPath, home))
    : join(resolvedAgentDir, PROJECTS_SOCK_FILENAME)

  const sockDir = dirname(socketPath)
  const candidates = [join(sockDir, PROJECTS_CONTROLLER_TOKEN_FILENAME)]
  const agentTokenPath = join(
    resolvedAgentDir,
    PROJECTS_CONTROLLER_TOKEN_FILENAME,
  )
  if (agentTokenPath !== candidates[0]) {
    candidates.push(agentTokenPath)
  }

  return {
    envContext,
    config: {
      mode: 'socket',
      socketPath,
      token: envContext.token,
      controllerTokenCandidates: candidates,
      timeoutMs,
    },
  }
}

async function resolveSocketToken(
  explicitToken: string | undefined,
  candidates: readonly string[],
  socketPath: string,
): Promise<string> {
  if (explicitToken) return explicitToken
  for (const candidate of candidates) {
    try {
      const content = (await readFile(candidate, 'utf8')).trim()
      if (content) return content
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT') continue
      throw new ProjectRpcError({
        kind: 'missing_token',
        endpoint: socketPath,
        message: `Cannot read Projects controller token at ${candidate}: ${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }
  const sockStat = await lstat(socketPath).catch((error: unknown) => {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') return null
    throw new ProjectRpcError({
      kind: 'transport',
      code,
      endpoint: socketPath,
      message: `Cannot inspect Projects socket at ${socketPath}: ${error instanceof Error ? error.message : String(error)}`,
    })
  })
  if (!sockStat) {
    throw new ProjectRpcError({
      kind: 'missing_socket',
      code: 'ENOENT',
      endpoint: socketPath,
      message: `Projects RPC socket is unavailable at ${socketPath} (ENOENT). Start Vela Desktop or the Projects host controller, or set VELA_PROJECT_API + VELA_PROJECT_TOKEN for remote access.`,
    })
  }
  throw new ProjectRpcError({
    kind: 'missing_token',
    endpoint: socketPath,
    message: `Missing Projects RPC token for ${socketPath}: set VELA_PROJECT_TOKEN or ensure controller token file exists at ${candidates[0]}.`,
  })
}

function buildRpcErrorFromEnvelope(
  status: number,
  payload: ProjectRpcErrorPayload | undefined,
  endpoint: string,
): ProjectRpcError {
  const message =
    payload?.message?.trim() ||
    `Projects RPC request failed (status ${status}).`
  return new ProjectRpcError({
    kind: 'rpc',
    status,
    code: payload?.code,
    p2pCode: payload?.p2pCode,
    conflictCode: payload?.conflictCode,
    reason: payload?.reason,
    endpoint,
    message,
  })
}

function sendSocketRpc(input: {
  socketPath: string
  token: string
  request: Record<string, unknown>
  timeoutMs: number
}): Promise<unknown> {
  const id = `cli_${randomBytes(6).toString('hex')}`
  const { socketPath, token, request, timeoutMs } = input
  return new Promise<unknown>((resolveReq, rejectReq) => {
    const socket = createConnection(socketPath)
    // Accumulate raw UTF-8 bytes up to `0x0a` before decoding so multibyte
    // characters split across socket chunks stay lossless.
    let buffer: Buffer = Buffer.alloc(0)
    let settled = false

    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      fn()
    }

    const timer = setTimeout(() => {
      finish(() =>
        rejectReq(
          new ProjectRpcError({
            kind: 'timeout',
            endpoint: socketPath,
            message: `Projects socket RPC timed out after ${timeoutMs}ms (${socketPath}).`,
          }),
        ),
      )
    }, timeoutMs)
    timer.unref?.()

    socket.on('connect', () => {
      try {
        socket.write(`${JSON.stringify({ id, token, request })}\n`)
      } catch (error) {
        finish(() =>
          rejectReq(
            new ProjectRpcError({
              kind: 'transport',
              endpoint: socketPath,
              message: `Failed writing to Projects socket ${socketPath}: ${error instanceof Error ? error.message : String(error)}`,
            }),
          ),
        )
      }
    })

    socket.on('data', (chunk: Buffer) => {
      if (settled) return
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
      let nl = buffer.indexOf(0x0a)
      while (nl >= 0) {
        const frameBuf = buffer.subarray(0, nl)
        buffer = buffer.subarray(nl + 1)
        if (frameBuf.length > MAX_RPC_FRAME_BYTES) {
          finish(() =>
            rejectReq(
              new ProjectRpcError({
                kind: 'invalid_response',
                endpoint: socketPath,
                message: `Projects socket RPC response exceeds ${MAX_RPC_FRAME_BYTES}-byte limit.`,
              }),
            ),
          )
          return
        }
        const line = frameBuf.toString('utf8').trim()
        if (line) {
          let parsed: ProjectRpcResponseEnvelope
          try {
            parsed = JSON.parse(line) as ProjectRpcResponseEnvelope
          } catch (error) {
            finish(() =>
              rejectReq(
                new ProjectRpcError({
                  kind: 'invalid_response',
                  endpoint: socketPath,
                  message: `Malformed JSON response from Projects socket: ${error instanceof Error ? error.message : String(error)}`,
                }),
              ),
            )
            return
          }
          if (parsed.ok) {
            finish(() => resolveReq(parsed.data))
          } else {
            finish(() =>
              rejectReq(
                buildRpcErrorFromEnvelope(
                  parsed.status ?? 500,
                  parsed.error,
                  socketPath,
                ),
              ),
            )
          }
          return
        }
        nl = buffer.indexOf(0x0a)
      }
      if (buffer.length > MAX_RPC_FRAME_BYTES) {
        finish(() =>
          rejectReq(
            new ProjectRpcError({
              kind: 'invalid_response',
              endpoint: socketPath,
              message: `Projects socket RPC response exceeds ${MAX_RPC_FRAME_BYTES}-byte limit.`,
            }),
          ),
        )
      }
    })

    socket.on('error', (error: NodeJS.ErrnoException) => {
      const code = error.code
      if (code === 'ENOENT' || code === 'ECONNREFUSED') {
        finish(() =>
          rejectReq(
            new ProjectRpcError({
              kind: 'missing_socket',
              code,
              endpoint: socketPath,
              message: `Projects RPC socket is unavailable at ${socketPath} (${code}). Start Vela Desktop or the Projects host controller, or set VELA_PROJECT_API + VELA_PROJECT_TOKEN for remote access.`,
            }),
          ),
        )
        return
      }
      finish(() =>
        rejectReq(
          new ProjectRpcError({
            kind: 'transport',
            code,
            endpoint: socketPath,
            message: `Projects socket error on ${socketPath}: ${error.message}`,
          }),
        ),
      )
    })

    socket.on('close', () => {
      if (!settled) {
        finish(() =>
          rejectReq(
            new ProjectRpcError({
              kind: 'transport',
              endpoint: socketPath,
              message: `Projects Unix socket closed before returning a response (${socketPath}).`,
            }),
          ),
        )
      }
    })
  })
}

async function sendHttpRpc(input: {
  endpoint: string
  token: string | undefined
  request: Record<string, unknown>
  timeoutMs: number
  fetchImpl?: typeof fetch
}): Promise<unknown> {
  const { endpoint, token, request, timeoutMs } = input
  if (!token) {
    throw new ProjectRpcError({
      kind: 'missing_token',
      status: 401,
      endpoint,
      message: `Missing VELA_PROJECT_TOKEN for remote Projects RPC (${endpoint}). Set VELA_PROJECT_TOKEN to a valid scoped Bearer token.`,
    })
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  const doFetch = input.fetchImpl ?? fetch
  try {
    const res = await doFetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(request),
      signal: controller.signal,
    })
    const rawText = await res.text()
    let parsed: ProjectRpcResponseEnvelope | null = null
    try {
      parsed = JSON.parse(rawText) as ProjectRpcResponseEnvelope
    } catch {
      parsed = null
    }
    if (res.ok && parsed && parsed.ok === true) {
      return parsed.data
    }
    if (parsed && parsed.ok === false) {
      throw buildRpcErrorFromEnvelope(
        parsed.status ?? res.status,
        parsed.error,
        endpoint,
      )
    }
    const snippet = rawText.trim().slice(0, 200)
    throw new ProjectRpcError({
      kind: res.ok ? 'invalid_response' : 'rpc',
      status: res.status,
      endpoint,
      message: snippet
        ? `Remote Projects RPC failed (HTTP ${res.status}): ${snippet}`
        : `Remote Projects RPC failed (HTTP ${res.status}).`,
    })
  } catch (error) {
    if (error instanceof ProjectRpcError) throw error
    if (error instanceof Error && error.name === 'AbortError') {
      throw new ProjectRpcError({
        kind: 'timeout',
        endpoint,
        message: `Remote Projects RPC timed out after ${timeoutMs}ms (${endpoint}).`,
      })
    }
    throw new ProjectRpcError({
      kind: 'transport',
      endpoint,
      message: `Failed connecting to remote Projects RPC at ${endpoint}: ${error instanceof Error ? error.message : String(error)}`,
    })
  } finally {
    clearTimeout(timer)
  }
}

export function createProjectRpcClient(options: {
  agentDir: string
  env: Record<string, string | undefined>
  homeDir?: string
  fetchImpl?: typeof fetch
}): ProjectRpcClient {
  const { config, envContext } = resolveProjectTransportConfig(options)
  if (config.mode === 'http') {
    return {
      mode: 'http',
      endpoint: config.endpoint,
      envContext,
      call: async <T = unknown>(
        request: Record<string, unknown>,
        callOptions?: { timeoutMs?: number },
      ): Promise<T> =>
        (await sendHttpRpc({
          endpoint: config.endpoint,
          token: config.token,
          request,
          timeoutMs: callOptions?.timeoutMs ?? config.timeoutMs,
          fetchImpl: options.fetchImpl,
        })) as T,
    }
  }
  return {
    mode: 'socket',
    endpoint: config.socketPath,
    envContext,
    call: async <T = unknown>(
      request: Record<string, unknown>,
      callOptions?: { timeoutMs?: number },
    ): Promise<T> => {
      const token = await resolveSocketToken(
        config.token,
        config.controllerTokenCandidates,
        config.socketPath,
      )
      return (await sendSocketRpc({
        socketPath: config.socketPath,
        token,
        request,
        timeoutMs: callOptions?.timeoutMs ?? config.timeoutMs,
      })) as T
    },
  }
}

export function exitCodeForProjectError(error: unknown): number {
  if (error instanceof ProjectRpcError) {
    if (error.status === 401) return 3
    if (error.status === 403) return 4
    if (error.status === 409) return 5
  }
  return 1
}

export function formatProjectError(
  error: unknown,
  envContext?: ProjectEnvContext,
): string {
  if (!(error instanceof ProjectRpcError)) {
    return error instanceof Error ? error.message : String(error)
  }
  if (error.status === 401) {
    return `[401 Unauthorized] ${error.message} Check VELA_PROJECT_TOKEN or restart the Projects controller.`
  }
  if (error.status === 403) {
    const scopeHint =
      envContext?.role || envContext?.projectSlug
        ? ` (env scope: role=${envContext.role ?? 'unknown'}, project=${envContext.projectSlug ?? 'unset'})`
        : ''
    return `[403 Forbidden] ${error.message}${scopeHint}`
  }
  if (error.status === 409) {
    const meta = [error.conflictCode, error.reason].filter(Boolean).join(': ')
    const tag = meta ? `[409 Conflict (${meta})]` : '[409 Conflict]'
    return `${tag} ${error.message} Re-read the latest state and retry.`
  }
  if (error.message.includes('projectSlug is required')) {
    return `${error.message} Pass --project <slug> or set VELA_PROJECT_SLUG.`
  }
  return error.message
}
