import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  rmSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { canonicalLocalPath } from '../db/trust.ts'
import {
  assertPrivateFile,
  entryEnvironment,
  inside,
  physical,
} from '../shared/environment.ts'

export interface DaemonPaths {
  agentDir: string
  socketPath: string
  lockPath: string
  pidPath: string
  logPath: string
}

const POSIX_SOCKET_MAX_BYTES = 96

function shortDirHash(canonicalDir: string): string {
  return createHash('sha256').update(canonicalDir).digest('hex').slice(0, 12)
}

function assertSocketByteLimit(socketPath: string): void {
  if (
    process.platform !== 'win32' &&
    Buffer.byteLength(socketPath) > POSIX_SOCKET_MAX_BYTES
  ) {
    throw new Error(
      `Daemon socket path exceeds ${POSIX_SOCKET_MAX_BYTES}-byte POSIX limit: ${socketPath}`,
    )
  }
}

function currentPosixUid(): number | undefined {
  return typeof process.getuid === 'function' ? process.getuid() : undefined
}

function privateFallbackSocketDir(): string {
  const uid = currentPosixUid()
  return join('/tmp', uid !== undefined ? `vela-${uid}` : 'vela-user')
}

/**
 * Ensures the parent directory for a fallback POSIX socket under `/tmp/vela-<uid>`
 * is a real directory owned by the current user with `0700` permissions.
 */
export function ensurePrivateSocketDir(socketPath: string): void {
  if (process.platform === 'win32') return
  const dir = dirname(socketPath)
  const fallbackDir = privateFallbackSocketDir()
  if (dir !== fallbackDir) {
    mkdirSync(dir, { recursive: true })
    return
  }
  const uid = currentPosixUid()
  try {
    mkdirSync(dir, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const st = lstatSync(dir)
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Refusing to use non-directory fallback socket dir: ${dir}`)
  }
  if (uid !== undefined && st.uid !== uid) {
    throw new Error(
      `Refusing to use fallback socket dir ${dir} owned by uid ${st.uid}`,
    )
  }
  if ((st.mode & 0o777) !== 0o700) {
    const flags =
      constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_DIRECTORY ?? 0)
    const fd = openSync(dir, flags)
    try {
      fchmodSync(fd, 0o700)
    } finally {
      closeSync(fd)
    }
  }
}

export function legacyFallbackSocketPath(agentDir: string): string | undefined {
  if (process.platform === 'win32') return undefined
  const dir = canonicalLocalPath(agentDir)
  const preferred = join(dir, 'vela.sock')
  if (Buffer.byteLength(preferred) <= POSIX_SOCKET_MAX_BYTES) {
    return undefined
  }
  return join('/tmp', `vela-${shortDirHash(dir)}.sock`)
}

export function daemonOwnerLockPath(agentDir: string): string {
  return join(canonicalLocalPath(agentDir), 'daemon.owner')
}

export function assertSocketOwnership(socketPath: string): void {
  if (process.platform === 'win32') return
  let st: ReturnType<typeof lstatSync>
  try {
    st = lstatSync(socketPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (!st.isSocket()) {
    throw new Error(
      `Refusing to use or remove non-socket path at ${socketPath}`,
    )
  }
  const uid = currentPosixUid()
  if (uid !== undefined && st.uid !== uid) {
    throw new Error(
      `Refusing to use daemon socket ${socketPath} owned by uid ${st.uid}`,
    )
  }
}

export function assertSocketOrMissing(socketPath: string): void {
  assertSocketOwnership(socketPath)
}

export function removeStaleSocketFile(socketPath: string): void {
  if (process.platform === 'win32') return
  assertSocketOrMissing(socketPath)
  rmSync(socketPath, { force: true })
}

// Keep the 0.12.x address discoverable, but never bind it by default. Those
// launchers can stop and signal any daemon they find there on version skew.
export function defaultSocketPath(
  dir: string,
  name: 'vela' | 'vela-ipc',
): string {
  if (process.platform === 'win32')
    return `\\\\.\\pipe\\${name}-${shortDirHash(dir)}`
  const preferred = join(dir, `${name}.sock`)
  return Buffer.byteLength(preferred) <= POSIX_SOCKET_MAX_BYTES
    ? preferred
    : join(privateFallbackSocketDir(), `${name}-${shortDirHash(dir)}.sock`)
}

/** Resolve the cold-start endpoint and the shared control files. */
export function resolveDaemonPaths(
  agentDir: string,
  socketPathOverride?: string,
  hostEnv?: Record<string, string | undefined>,
): DaemonPaths {
  const dir = canonicalLocalPath(agentDir)
  const rawOverride = socketPathOverride ?? hostEnv?.VELA_DAEMON_SOCKET
  const socketPath = rawOverride || defaultSocketPath(dir, 'vela-ipc')
  const entry = entryEnvironment
  if (entry && entry.name !== 'Vela') {
    const expected = defaultSocketPath(dir, 'vela-ipc')
    const parent =
      socketPath !== expected ? physical(dirname(socketPath)) : undefined
    if (
      entry.agentDir !== dir ||
      (parent &&
        (entry.name === 'Vela Dev' ||
          !inside(entry.root, parent) ||
          inside(physical(join(homedir(), '.vela')), parent) ||
          inside(physical(join(homedir(), '.vela-dev')), parent) ||
          !socketPath.endsWith('.sock'))) ||
      (socketPathOverride &&
        hostEnv?.VELA_DAEMON_SOCKET &&
        hostEnv.VELA_DAEMON_SOCKET !== socketPath)
    )
      throw Error(
        `${entry.name} requires its own daemon endpoint at ${expected}. Clear VELA_DAEMON_SOCKET and --socket.`,
      )
    if (process.platform !== 'win32') assertPrivateFile(socketPath)
  }
  assertSocketByteLimit(socketPath)
  return {
    agentDir: dir,
    socketPath,
    lockPath: join(dir, 'daemon.lock'),
    pidPath: join(dir, 'daemon.pid'),
    logPath: join(dir, 'daemon.log'),
  }
}
