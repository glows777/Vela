/**
 * Local Unix Domain Socket Control Plane RPC Server (`<agentDir>/projects.sock`,
 * mode `0600`, paired with `socket-lock.ts`, NDJSON framing, clean unlink on
 * shutdown) + re-exports of the remote HTTP `POST /v1/projects/rpc` handler.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmod, lstat, unlink } from 'node:fs/promises'
import {
  createConnection,
  createServer,
  type Server as NetServer,
  type Socket,
} from 'node:net'
import { join } from 'node:path'
import { BRIDGE_MAX_JSON_BYTES } from '../../shared/protocol/bridge-contract.ts'
import { BridgeRpcError } from '../../shared/protocol/methods.ts'
import type {
  HostDomainHandle,
  HostServiceRouter,
} from '../protocol-router/router.ts'
import {
  ensurePrivateDir,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  writeFileAtomic,
} from './atomic-fs.ts'
import { assertContainedPath } from './paths.ts'
import { registerProjectsDomain } from './router-domain.ts'
import { extractBearerToken, ProjectRpcAuthError } from './rpc-auth.ts'
import {
  dispatchScopedProjectTokenRpc,
  mapProjectsRpcError,
  type ProjectsRpcErrorPayload,
} from './rpc-http.ts'
import type { ProjectRuntime } from './runtime.ts'
import { inspectProjectsControllerLock } from './socket-lock.ts'

const PROJECTS_CONTROLLER_TOKEN_FILENAME = '.projects-controller.token'
const CONTROLLER_TOKEN_PREFIX = 'vpc_'
const MAX_UNIX_SOCKET_PATH_BYTES = process.platform === 'darwin' ? 103 : 107

export type ProjectsRpcResponseEnvelope =
  | { id?: string | null; ok: true; data: unknown }
  | {
      id?: string | null
      ok: false
      status: number
      error: ProjectsRpcErrorPayload
    }

export type ProjectRpcSocketServerOptions = {
  runtime: ProjectRuntime
  router: HostServiceRouter
  socketPath?: string
  controllerToken?: string
  onError?: (error: Error) => void
}

export type ProjectRpcSocketServerHandle = {
  readonly socketPath: string
  readonly controllerTokenPath: string
  readonly controllerToken: string
  close(): Promise<void>
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

function tokensEqualConstantTime(a: string, b: string): boolean {
  if (!a || !b) return false
  return timingSafeEqual(sha256(a), sha256(b))
}

function writeSocketFrame(socket: Socket, frame: ProjectsRpcResponseEnvelope) {
  if (socket.destroyed || !socket.writable) return
  try {
    socket.write(`${JSON.stringify(frame)}\n`)
  } catch {
    // Peer disconnected before response could be flushed.
  }
}

function writeSocketError(
  socket: Socket,
  id: string | null,
  error: unknown,
  statusOverride?: number,
): void {
  const mapped = mapProjectsRpcError(error)
  writeSocketFrame(socket, {
    id,
    ok: false,
    status: statusOverride ?? mapped.status,
    error: mapped.error,
  })
}

/**
 * Starts the local Unix Domain Socket Control Plane RPC server at
 * `<agentDir>/projects.sock` (mode `0600`) paired with `socket-lock.ts`.
 */
export async function startProjectsRpcSocketServer(
  options: ProjectRpcSocketServerOptions,
): Promise<ProjectRpcSocketServerHandle> {
  const { runtime, router } = options
  const root = runtime.root
  const socketPath = assertContainedPath(
    root.agentDir,
    options.socketPath ?? root.projectsSockFile,
  )
  const pathBytes = Buffer.byteLength(socketPath, 'utf8')
  if (pathBytes > MAX_UNIX_SOCKET_PATH_BYTES) {
    throw new Error(
      `Unix socket path "${socketPath}" (${pathBytes} bytes) exceeds platform limit of ${MAX_UNIX_SOCKET_PATH_BYTES} bytes.`,
    )
  }

  const controllerTokenPath = assertContainedPath(
    root.agentDir,
    join(root.agentDir, PROJECTS_CONTROLLER_TOKEN_FILENAME),
  )
  const controllerToken =
    options.controllerToken?.trim() ||
    `${CONTROLLER_TOKEN_PREFIX}${randomBytes(32).toString('hex')}`

  await ensurePrivateDir(root.agentDir, { mode: PRIVATE_DIR_MODE })

  if (!runtime.getState().lock) {
    const inspection = await inspectProjectsControllerLock(root)
    if (
      inspection.state === 'live' &&
      inspection.info &&
      inspection.info.pid !== process.pid
    ) {
      throw new Error(
        `Refusing to bind ${socketPath}: another live Vela Projects controller holds ${inspection.lockPath} (pid=${inspection.info.pid}).`,
      )
    }
  }

  const existingStat = await lstat(socketPath).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw error
  })
  if (existingStat) {
    if (!existingStat.isSocket()) {
      throw new Error(
        `Refusing to remove non-socket file at projects socket path: ${socketPath}`,
      )
    }
    await unlink(socketPath)
  }

  let domainHandle: HostDomainHandle | null = null
  if (!router.hasDomain('projects')) {
    domainHandle = registerProjectsDomain(router, runtime)
  }

  const activeSockets = new Set<Socket>()
  const inFlightHandlers = new Set<Promise<void>>()
  let closed = false

  const handleLine = async (socket: Socket, line: string): Promise<void> => {
    let rawFrame: unknown
    try {
      rawFrame = JSON.parse(line)
    } catch (error) {
      writeSocketError(
        socket,
        null,
        new BridgeRpcError(
          'invalid_request',
          `Malformed JSON frame: ${error instanceof Error ? error.message : String(error)}`,
        ),
      )
      return
    }

    if (!rawFrame || typeof rawFrame !== 'object' || Array.isArray(rawFrame)) {
      writeSocketError(
        socket,
        null,
        new BridgeRpcError(
          'invalid_request',
          'Socket RPC frame must be a JSON object.',
        ),
      )
      return
    }

    const frame = rawFrame as Record<string, unknown>
    const id = typeof frame.id === 'string' ? frame.id : null
    const rawToken =
      typeof frame.token === 'string'
        ? frame.token.trim()
        : typeof frame.authorization === 'string'
          ? (extractBearerToken(frame.authorization) ?? '')
          : ''

    if (!rawToken) {
      writeSocketError(
        socket,
        id,
        new ProjectRpcAuthError(401, 'Missing projects RPC Bearer token.'),
      )
      return
    }

    const payload = frame.request
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      writeSocketError(
        socket,
        id,
        new BridgeRpcError(
          'invalid_request',
          'Socket RPC frame requires a "request" JSON object.',
        ),
      )
      return
    }

    try {
      let data: unknown
      if (tokensEqualConstantTime(rawToken, controllerToken)) {
        data = await router.dispatch('projects', payload, {
          caller: 'local-electron-only',
        })
      } else {
        const claims = runtime.rpcAuth.verifyToken(rawToken)
        if (!claims) {
          throw new ProjectRpcAuthError(
            401,
            'Invalid, expired, or revoked project token.',
          )
        }
        data = await dispatchScopedProjectTokenRpc({
          router,
          runtime,
          claims,
          payload,
        })
      }
      writeSocketFrame(socket, {
        id,
        ok: true,
        data: data === undefined ? null : data,
      })
    } catch (error) {
      writeSocketError(socket, id, error)
    }
  }

  const server: NetServer = createServer((socket) => {
    if (closed) {
      socket.destroy()
      return
    }
    activeSockets.add(socket)
    // Accumulate raw UTF-8 bytes up to `0x0a` (`\n`) before decoding so
    // multibyte CJK/accented/emoji sequences split across chunks stay intact.
    let buffer: Buffer = Buffer.alloc(0)

    const failOversizedFrame = () => {
      writeSocketError(
        socket,
        null,
        new BridgeRpcError(
          'invalid_request',
          `Socket RPC frame exceeds ${BRIDGE_MAX_JSON_BYTES}-byte limit.`,
        ),
        413,
      )
      socket.destroy()
    }

    socket.on('data', (chunk: Buffer) => {
      if (closed) return
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
      let newlineIdx = buffer.indexOf(0x0a)
      while (newlineIdx >= 0) {
        const frameBuf = buffer.subarray(0, newlineIdx)
        buffer = buffer.subarray(newlineIdx + 1)
        if (frameBuf.length > BRIDGE_MAX_JSON_BYTES) {
          failOversizedFrame()
          return
        }
        const line = frameBuf.toString('utf8').trim()
        if (line) {
          const task = handleLine(socket, line).catch((cause) => {
            options.onError?.(
              cause instanceof Error ? cause : new Error(String(cause)),
            )
          })
          inFlightHandlers.add(task)
          void task.finally(() => {
            inFlightHandlers.delete(task)
          })
        }
        newlineIdx = buffer.indexOf(0x0a)
      }
      if (buffer.length > BRIDGE_MAX_JSON_BYTES) {
        failOversizedFrame()
      }
    })

    socket.on('error', () => {
      activeSockets.delete(socket)
    })
    socket.on('close', () => {
      activeSockets.delete(socket)
    })
  })

  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      const onErr = (err: Error) => {
        server.off('listening', onListen)
        rejectListen(err)
      }
      const onListen = () => {
        server.off('error', onErr)
        resolveListen()
      }
      server.once('error', onErr)
      server.once('listening', onListen)
      server.listen(socketPath)
    })
    await chmod(socketPath, PRIVATE_FILE_MODE)
    await writeFileAtomic(controllerTokenPath, `${controllerToken}\n`, {
      rootBoundary: root.agentDir,
      mode: PRIVATE_FILE_MODE,
    })
  } catch (error) {
    domainHandle?.dispose()
    try {
      server.close()
    } catch {
      // Ignore cleanup errors on failed bind.
    }
    await unlink(socketPath).catch(() => {})
    await unlink(controllerTokenPath).catch(() => {})
    throw error
  }

  server.on('error', (error) => {
    options.onError?.(error instanceof Error ? error : new Error(String(error)))
  })

  return {
    socketPath,
    controllerTokenPath,
    controllerToken,
    async close(): Promise<void> {
      if (closed) return
      closed = true
      for (const socket of [...activeSockets]) {
        socket.destroy()
      }
      activeSockets.clear()
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose())
      })
      if (inFlightHandlers.size > 0) {
        await Promise.allSettled([...inFlightHandlers])
      }
      domainHandle?.dispose()
      const sockStat = await lstat(socketPath).catch(() => null)
      if (sockStat?.isSocket()) {
        await unlink(socketPath).catch(() => {})
      }
      await unlink(controllerTokenPath).catch(() => {})
    },
  }
}

/**
 * Lightweight NDJSON Unix socket RPC client for local `projects.sock` callers & tests.
 */
export function sendProjectsSocketRequest(input: {
  socketPath: string
  token?: string
  request: Record<string, unknown>
  id?: string
  timeoutMs?: number
}): Promise<ProjectsRpcResponseEnvelope> {
  const timeoutMs = input.timeoutMs ?? 10_000
  const id = input.id ?? `sock_${randomBytes(6).toString('hex')}`
  return new Promise<ProjectsRpcResponseEnvelope>((resolveReq, rejectReq) => {
    const socket = createConnection(input.socketPath)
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
          new Error(
            `Projects socket RPC request timed out after ${timeoutMs}ms.`,
          ),
        ),
      )
    }, timeoutMs)
    timer.unref?.()

    socket.on('connect', () => {
      const payload = {
        id,
        ...(input.token !== undefined ? { token: input.token } : {}),
        request: input.request,
      }
      socket.write(`${JSON.stringify(payload)}\n`)
    })

    socket.on('data', (chunk: Buffer) => {
      if (settled) return
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
      let nl = buffer.indexOf(0x0a)
      while (nl >= 0) {
        const frameBuf = buffer.subarray(0, nl)
        buffer = buffer.subarray(nl + 1)
        if (frameBuf.length > BRIDGE_MAX_JSON_BYTES) {
          finish(() =>
            rejectReq(
              new Error(
                `Projects socket RPC response exceeds ${BRIDGE_MAX_JSON_BYTES}-byte limit.`,
              ),
            ),
          )
          return
        }
        const line = frameBuf.toString('utf8').trim()
        if (line) {
          try {
            const parsed = JSON.parse(line) as ProjectsRpcResponseEnvelope
            finish(() => resolveReq(parsed))
          } catch (error) {
            finish(() =>
              rejectReq(
                error instanceof Error ? error : new Error(String(error)),
              ),
            )
          }
          return
        }
        nl = buffer.indexOf(0x0a)
      }
      if (buffer.length > BRIDGE_MAX_JSON_BYTES) {
        finish(() =>
          rejectReq(
            new Error(
              `Projects socket RPC response exceeds ${BRIDGE_MAX_JSON_BYTES}-byte limit.`,
            ),
          ),
        )
      }
    })

    socket.on('error', (error) => {
      finish(() => rejectReq(error))
    })

    socket.on('close', () => {
      if (!settled) {
        finish(() =>
          rejectReq(
            new Error('Projects Unix socket closed before receiving response.'),
          ),
        )
      }
    })
  })
}
