import { existsSync, fstatSync, readFileSync, readSync } from 'node:fs'
import { createConnection } from 'node:net'
import { entryEnvironment } from '../shared/environment.ts'
import { readOwnerRecord } from './owner-lock.ts'
import {
  assertSocketOwnership,
  type DaemonPaths,
  daemonOwnerLockPath,
  defaultSocketPath,
  legacyFallbackSocketPath,
} from './paths.ts'
import {
  createNdjsonParser,
  DAEMON_PROTOCOL_VERSION,
  type DaemonHello,
  deserializeError,
  encodeWireLine,
} from './protocol.ts'

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// Only failures to connect mean absence. A timeout, malformed reply or RPC
// error (including one carrying ENOENT) is never permission to start a writer.
class NoListener extends Error {}

export async function rpcOnce<T>(
  socketPath: string,
  method: string,
  params: unknown,
  timeoutMs: number,
): Promise<T> {
  assertSocketOwnership(socketPath)
  return new Promise<T>((resolve, reject) => {
    const socket = createConnection(socketPath)
    let settled = false
    const timer = setTimeout(() => {
      finish(new Error(`Timed out calling ${method} on ${socketPath}`))
    }, timeoutMs)
    const finish = (err: unknown, result?: T) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (err !== undefined) reject(err)
      else resolve(result as T)
    }
    const parse = createNdjsonParser(
      (msg) => {
        if (msg.type === 'res' && msg.id === 1) {
          if (msg.ok) finish(undefined, msg.result as T)
          else finish(deserializeError(msg.error))
        }
      },
      (err) => {
        finish(
          err instanceof Error
            ? err
            : new Error(`Daemon IPC parse error: ${String(err)}`),
        )
        return false
      },
    )
    let connected = false
    socket.on('error', (err: NodeJS.ErrnoException) => {
      if (
        !connected &&
        (err.code === 'ENOENT' || err.code === 'ECONNREFUSED')
      ) {
        finish(new NoListener(err.message, { cause: err }))
      } else finish(err)
    })
    socket.on('close', () =>
      finish(
        new Error(`Socket closed while calling ${method} on ${socketPath}`),
      ),
    )
    socket.on('data', parse)
    socket.on('connect', () => {
      connected = true
      socket.write(encodeWireLine({ type: 'req', id: 1, method, params }))
    })
  })
}

/** Probes a running daemon endpoint for handshake metadata; returns `undefined` if unreachable. */
export async function probeDaemonHello(
  socketPath: string,
  timeoutMs = 500,
): Promise<DaemonHello | undefined> {
  try {
    return await rpcOnce<DaemonHello>(
      socketPath,
      'daemon.hello',
      undefined,
      timeoutMs,
    )
  } catch {
    return undefined
  }
}

export const STARTUP_FAILURE = 'Vela daemon failed to start'

/** Only bytes appended to this launch's open file belong in its diagnostics. */
export function readStartupLog(fd: number, start: number): string {
  const end = fstatSync(fd).size
  const offset = Math.max(start, end - 16 * 1024)
  if (end <= offset) return ''
  const buffer = Buffer.alloc(end - offset)
  const bytes = readSync(fd, buffer, 0, buffer.length, offset)
  return buffer.toString('utf8', 0, bytes).trim()
}

export function readPidRecord(
  pidPath: string,
): { pid?: number; instanceId?: string; socketPath?: string } | undefined {
  if (!existsSync(pidPath)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(pidPath, 'utf8')) as {
      pid?: unknown
      instanceId?: unknown
      socketPath?: unknown
    }
    return {
      ...(typeof parsed.pid === 'number' ? { pid: parsed.pid } : {}),
      ...(typeof parsed.instanceId === 'string'
        ? { instanceId: parsed.instanceId }
        : {}),
      ...(typeof parsed.socketPath === 'string'
        ? { socketPath: parsed.socketPath }
        : {}),
    }
  } catch {
    return undefined
  }
}

function ownerError(paths: DaemonPaths, detail: string): Error {
  return new Error(
    `Cannot verify Vela daemon owner in ${paths.agentDir} at socket ${paths.socketPath}. ${detail} Check VELA_DAEMON_SOCKET.`,
  )
}

// A socket override can hide a live writer from default discovery. Never
// reclaim an unreadable owner lock or ignore conflicting live PID metadata.
export function activeDaemonOwner(paths: DaemonPaths) {
  const ownerPath = daemonOwnerLockPath(paths.agentDir)
  const owner = readOwnerRecord(ownerPath)
  if (
    owner?.pid &&
    Number.isSafeInteger(owner.pid) &&
    owner.pid > 0 &&
    owner.instanceId
  ) {
    if (isPidAlive(owner.pid)) return owner
  } else if (existsSync(ownerPath)) {
    throw ownerError(paths, `Invalid or unreadable ${ownerPath}.`)
  }
  const record = readPidRecord(paths.pidPath)
  if (record?.pid && record.socketPath && isPidAlive(record.pid)) {
    throw ownerError(
      paths,
      `Live pid ${record.pid} in ${paths.pidPath} has no matching owner lock.`,
    )
  }
  return undefined
}

/** Status must distinguish a missing listener from an absent service. */
export function assertDaemonStopped(paths: DaemonPaths): void {
  const owner = activeDaemonOwner(paths)
  if (owner) {
    throw ownerError(
      paths,
      `The owner (pid ${owner.pid}) is active but unreachable.`,
    )
  }
  if (!existsSync(paths.pidPath)) return
  const pid = readPidRecord(paths.pidPath)?.pid
  if (!pid || !Number.isSafeInteger(pid) || pid < 1 || isPidAlive(pid)) {
    throw ownerError(
      paths,
      `Cannot confirm that the process recorded in ${paths.pidPath} has exited.`,
    )
  }
}

export function verifyDaemonIdentity(
  hello: DaemonHello,
  agentDir: string,
  socketPath: string,
): void {
  if (hello?.agentDir !== agentDir) {
    throw new Error(
      `Socket ${socketPath} belongs to ${hello?.agentDir ?? 'an unknown directory'}, expected ${agentDir}. Check VELA_DIR and VELA_DAEMON_SOCKET.`,
    )
  }
  const expected = entryEnvironment?.name
  if (
    expected &&
    (hello.environment
      ? hello.environment !== expected
      : expected === 'Vela Dev')
  )
    throw Error(
      'Cannot verify ' +
        expected +
        ' daemon at ' +
        socketPath +
        '. Check VELA_DIR.',
    )
  const owner = readOwnerRecord(daemonOwnerLockPath(agentDir))
  if (
    hello.socketPath !== socketPath ||
    !isPidAlive(hello.pid) ||
    typeof hello.instanceId !== 'string' ||
    !hello.instanceId ||
    owner?.pid !== hello.pid ||
    owner.instanceId !== hello.instanceId ||
    typeof hello.appVersion !== 'string' ||
    !hello.appVersion ||
    !Number.isInteger(hello.protocolVersion)
  ) {
    throw new Error(
      `Cannot verify Vela daemon identity at ${socketPath}. Check VELA_DIR, VELA_DAEMON_SOCKET and daemon.owner in ${agentDir}.`,
    )
  }
}

export function verifyDaemonVersion(
  hello: DaemonHello,
  options: { protocolVersion?: number; appVersion?: string },
): void {
  const protocol = options.protocolVersion ?? DAEMON_PROTOCOL_VERSION
  const guidance =
    'Update your client or, after work finishes, use "vela daemon stop" then "vela daemon start" with a compatible build.'
  if (hello.protocolVersion !== protocol) {
    throw new Error(
      `Daemon protocol version mismatch at ${hello.socketPath}: expected ${protocol}, got ${hello.protocolVersion} (Vela ${hello.appVersion}). ${guidance}`,
    )
  }
  if (
    options.appVersion !== undefined &&
    hello.appVersion !== options.appVersion
  ) {
    throw new Error(
      `Daemon app version mismatch at ${hello.socketPath}: expected ${options.appVersion}, got ${hello.appVersion}. ${guidance}`,
    )
  }
}

function* candidateSockets(paths: DaemonPaths, hasExplicitSocket: boolean) {
  yield paths.socketPath
  if (hasExplicitSocket || entryEnvironment?.name === 'Vela Dev') return
  yield defaultSocketPath(paths.agentDir, 'vela')
  const legacy = legacyFallbackSocketPath(paths.agentDir)
  if (!legacy) return
  const record = readPidRecord(paths.pidPath)
  if (
    record?.pid &&
    isPidAlive(record.pid) &&
    (!record.socketPath || record.socketPath === legacy)
  )
    yield legacy
}

export async function probeReachableDaemon(
  paths: DaemonPaths,
  hasExplicitSocket: boolean,
  timeoutMs = 500,
): Promise<DaemonHello | undefined> {
  for (const socketPath of candidateSockets(paths, hasExplicitSocket)) {
    let hello: DaemonHello
    try {
      hello = await rpcOnce<DaemonHello>(
        socketPath,
        'daemon.hello',
        undefined,
        timeoutMs,
      )
    } catch (error) {
      if (error instanceof NoListener) continue
      throw new Error(
        `Cannot verify Vela daemon at ${socketPath}. Check VELA_DAEMON_SOCKET and ${paths.logPath}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      )
    }
    verifyDaemonIdentity(hello, paths.agentDir, socketPath)
    return hello
  }
  return undefined
}
