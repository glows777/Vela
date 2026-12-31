/**
 * Cross-process private lockfile helper (`0700` dir, `0600` lockfile) shared by
 * core `config/writer.ts` and Desktop `main/settings/models-direct-store.ts`.
 */

import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs'

const DEFAULT_LOCK_TIMEOUT_MS = 10_000
const DEFAULT_STALE_LOCK_MS = 30_000
const DEFAULT_LOCK_RETRY_MS = 15
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4))

export interface PrivateFileLockOptions {
  timeoutMs?: number
  staleLockMs?: number
  retryMs?: number
  timeoutMessage?: (lockPath: string) => string
  lostOwnershipMessage?: (lockPath: string) => string
}

/**
 * Acquires an exclusive `0600` lockfile inside a `0700` directory, executes `fn(assertOwned)`,
 * and cleans up the lockfile if still owned by this caller.
 */
export function withPrivateFileLockSync<T>(
  dir: string,
  lockPath: string,
  fn: (assertOwned: () => void) => T,
  options?: PrivateFileLockOptions,
): T {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS
  const staleLockMs = options?.staleLockMs ?? DEFAULT_STALE_LOCK_MS
  const retryMs = options?.retryMs ?? DEFAULT_LOCK_RETRY_MS
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  const token = `${process.pid}:${randomUUID()}`
  const started = Date.now()
  for (;;) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600)
      try {
        writeSync(fd, token)
      } finally {
        closeSync(fd)
      }
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > staleLockMs) {
          rmSync(lockPath, { force: true })
        }
      } catch {
        // Ignore concurrent unlock.
      }
      if (Date.now() - started > timeoutMs) {
        const message =
          options?.timeoutMessage?.(lockPath) ??
          `Timed out waiting for ${lockPath}; remove it if no other Vela process is modifying settings.`
        throw new Error(message)
      }
      Atomics.wait(SLEEP_BUF, 0, 0, retryMs)
    }
  }
  const assertOwned = () => {
    let holder: string | undefined
    try {
      holder = readFileSync(lockPath, 'utf8')
    } catch {
      // Missing lockfile means ownership was lost.
    }
    if (holder !== token) {
      const message =
        options?.lostOwnershipMessage?.(lockPath) ??
        `Lost ${lockPath} ownership before committing changes`
      throw new Error(message)
    }
  }
  try {
    return fn(assertOwned)
  } finally {
    try {
      if (readFileSync(lockPath, 'utf8') === token) {
        rmSync(lockPath, { force: true })
      }
    } catch {
      // Ignore cleanup race.
    }
  }
}
