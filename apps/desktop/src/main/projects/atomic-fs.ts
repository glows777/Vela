/**
 * Concurrency-safe atomic filesystem primitives for Vela Projects v2:
 * - Per-path in-process serial queue (zero memory leaks on idle keys)
 * - Cross-process atomic lockfile (`O_CREAT | O_EXCL | O_NOFOLLOW`) with stale-PID recovery
 * - Atomic temp-file + `fsync` + `rename` writes enforcing `0600` files and `0700` dirs
 * - Symlink-safe bounded reads (`O_NOFOLLOW`) that fail loudly on corruption or traversal
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { chmod, lstat, mkdir, open, rename, unlink } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import {
  assertContainedPath,
  assertNotSymlinkOrHardlink,
  physicalPath,
} from './paths.ts'

export const PRIVATE_FILE_MODE = 0o600
export const PRIVATE_DIR_MODE = 0o700

const DEFAULT_LOCK_TIMEOUT_MS = 15_000
const DEFAULT_LOCK_STALE_MS = 30_000
const INITIAL_BACKOFF_MS = 4
const MAX_BACKOFF_MS = 35
const LOCK_PAYLOAD_MAX_BYTES = 4096

const pathQueues = new Map<string, Promise<unknown>>()
const activeQueueKeys = new AsyncLocalStorage<ReadonlySet<string>>()

function sleep(ms: number): Promise<void> {
  return new Promise((resolveTimer) => {
    setTimeout(resolveTimer, ms)
  })
}

function queueKeyOf(targetPath: string): string {
  try {
    return physicalPath(targetPath)
  } catch {
    return resolve(targetPath)
  }
}

/**
 * Serializes async operations targeting the same path within this process.
 * Re-entrant calls within the same async execution context proceed immediately
 * without self-deadlocking; errors never poison subsequent waiters and idle keys
 * are evicted as soon as the queue drains.
 */
export async function withPathQueue<T>(
  targetPath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = queueKeyOf(targetPath)
  const held = activeQueueKeys.getStore()
  if (held?.has(key)) {
    return await fn()
  }
  const previous = pathQueues.get(key) ?? Promise.resolve()
  const nextHeld = new Set(held ?? [])
  nextHeld.add(key)
  const run = previous
    .catch(() => {})
    .then(() => activeQueueKeys.run(nextHeld, fn))
  const settled = run.then(
    () => undefined,
    () => undefined,
  )
  pathQueues.set(key, settled)
  try {
    return await run
  } finally {
    if (pathQueues.get(key) === settled) {
      pathQueues.delete(key)
    }
  }
}

/**
 * Ensures `dirPath` exists as a real private directory (`0700`) and rejects any
 * symlink or non-directory component along its path.
 */
export async function ensurePrivateDir(
  dirPath: string,
  options?: { rootBoundary?: string; mode?: number },
): Promise<void> {
  const mode = options?.mode ?? PRIVATE_DIR_MODE
  const resolvedDir = resolve(dirPath)
  if (options?.rootBoundary) {
    assertContainedPath(options.rootBoundary, resolvedDir, { allowEqual: true })
  }
  assertNotSymlinkOrHardlink(resolvedDir)
  await mkdir(resolvedDir, { recursive: true, mode })
  const info = await lstat(resolvedDir)
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(
      `Expected directory at ${resolvedDir}, found non-directory.`,
    )
  }
  await chmod(resolvedDir, mode)
}

async function syncDirectoryBestEffort(dirPath: string): Promise<void> {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0)
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(dirPath, flags)
    await handle.sync()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (
      code !== 'EINVAL' &&
      code !== 'EPERM' &&
      code !== 'EACCES' &&
      code !== 'EISDIR' &&
      code !== 'EBADF' &&
      code !== 'ENOTSUP'
    ) {
      throw error
    }
  } finally {
    await handle?.close().catch(() => {})
  }
}

export type AtomicWriteOptions = {
  rootBoundary?: string
  mode?: number
  dirMode?: number
}

/**
 * Atomically writes `content` to `filePath` via per-path serialization, exclusive
 * sibling temp file creation (`0600`), `fsync`, and POSIX `rename`.
 */
export async function writeFileAtomic(
  filePath: string,
  content: string | Uint8Array,
  options?: AtomicWriteOptions,
): Promise<void> {
  const mode = options?.mode ?? PRIVATE_FILE_MODE
  const dirMode = options?.dirMode ?? PRIVATE_DIR_MODE
  const resolvedTarget = resolve(filePath)

  await withPathQueue(resolvedTarget, async () => {
    if (options?.rootBoundary) {
      assertContainedPath(options.rootBoundary, resolvedTarget)
    }
    const parentDir = dirname(resolvedTarget)
    await ensurePrivateDir(parentDir, {
      rootBoundary: options?.rootBoundary,
      mode: dirMode,
    })

    const existing = await lstat(resolvedTarget).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
      throw error
    })
    if (existing) {
      if (existing.isSymbolicLink()) {
        throw new Error(
          `Refusing atomic write over symbolic link at ${resolvedTarget}.`,
        )
      }
      if (!existing.isFile()) {
        throw new Error(
          `Refusing atomic write over non-regular file at ${resolvedTarget}.`,
        )
      }
      if (existing.nlink > 1) {
        throw new Error(
          `Refusing atomic write over hard-linked file at ${resolvedTarget}.`,
        )
      }
    }

    const tmpPath = resolve(
      parentDir,
      `.${basename(resolvedTarget)}.tmp.${process.pid}.${randomUUID()}`,
    )
    const buffer =
      typeof content === 'string'
        ? Buffer.from(content, 'utf8')
        : Buffer.from(content.buffer, content.byteOffset, content.byteLength)

    const createFlags =
      fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      (fsConstants.O_NOFOLLOW ?? 0)

    let created = false
    let handle: Awaited<ReturnType<typeof open>> | undefined
    try {
      handle = await open(tmpPath, createFlags, mode)
      created = true
      let offset = 0
      while (offset < buffer.length) {
        const written = await handle.write(
          buffer,
          offset,
          buffer.length - offset,
        )
        if (written.bytesWritten <= 0) {
          throw new Error(`Short write while writing temp file ${tmpPath}.`)
        }
        offset += written.bytesWritten
      }
      await handle.chmod(mode)
      await handle.sync()
      await handle.close()
      handle = undefined

      await rename(tmpPath, resolvedTarget)
      created = false
      await syncDirectoryBestEffort(parentDir)
    } finally {
      if (handle) {
        await handle.close().catch(() => {})
      }
      if (created) {
        await unlink(tmpPath).catch(() => {})
      }
    }
  })
}

/** Atomically writes formatted JSON with `0600` permissions. */
export async function writeJsonAtomic(
  filePath: string,
  value: unknown,
  options?: AtomicWriteOptions,
): Promise<void> {
  const serialized = `${JSON.stringify(value, null, 2)}\n`
  await writeFileAtomic(filePath, serialized, options)
}

/**
 * Reads a regular UTF-8 file without following symlinks (`O_NOFOLLOW`).
 * Returns `null` only on `ENOENT`; throws loudly on symlinks, non-files,
 * hardlinks, or size-limit violations.
 */
export async function readFileNoFollow(
  filePath: string,
  options?: { rootBoundary?: string; maxBytes?: number },
): Promise<string | null> {
  const resolvedTarget = resolve(filePath)
  if (options?.rootBoundary) {
    assertContainedPath(options.rootBoundary, resolvedTarget)
  }
  const flags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0)

  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(resolvedTarget, flags)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') return null
    if (code === 'ELOOP') {
      throw new Error(`Refusing to follow symbolic link at ${resolvedTarget}.`)
    }
    throw error
  }

  try {
    const info = await handle.stat()
    if (!info.isFile()) {
      throw new Error(`Expected regular file at ${resolvedTarget}.`)
    }
    if (info.nlink > 1) {
      throw new Error(`Refusing hard-linked file at ${resolvedTarget}.`)
    }
    if (options?.maxBytes !== undefined && info.size > options.maxBytes) {
      throw new Error(
        `File ${resolvedTarget} exceeds maximum readable size of ${options.maxBytes} bytes (got ${info.size}).`,
      )
    }
    const content = await handle.readFile({ encoding: 'utf8' })
    return content
  } finally {
    await handle.close().catch(() => {})
  }
}

/**
 * Reads and parses a JSON file strictly without following symlinks.
 * Returns `null` when missing; throws an actionable error on malformed JSON or failed validation.
 */
export async function readJsonStrict<T>(
  filePath: string,
  validate: (raw: unknown, filePath: string) => T,
  options?: { rootBoundary?: string; maxBytes?: number },
): Promise<T | null> {
  const raw = await readFileNoFollow(filePath, options)
  if (raw === null) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`Malformed JSON at ${filePath}: ${detail}`)
  }
  return validate(parsed, filePath)
}

type LockPayload = {
  pid: number
  token: string
  createdAt: number
}

function parseLockPayload(raw: string): LockPayload | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.pid === 'number' &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.token === 'string' &&
      parsed.token.length > 0 &&
      typeof parsed.createdAt === 'number' &&
      Number.isFinite(parsed.createdAt)
    ) {
      return {
        pid: parsed.pid,
        token: parsed.token,
        createdAt: parsed.createdAt,
      }
    }
  } catch {
    // Partial/corrupt lock payload handled via age threshold below.
  }
  return null
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ESRCH') return false
    // EPERM indicates the process exists under another user.
    return true
  }
}

/**
 * Atomically reclaims a stale regular lockfile only if its inode and mtime still
 * match the previously inspected stat snapshot (preventing TOCTOU theft).
 */
export async function reclaimStaleLockByInode(
  lockPath: string,
  expectedIno: number,
  expectedMtimeMs: number,
): Promise<boolean> {
  const confirm = await lstat(lockPath).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw error
  })
  if (!confirm) return true
  if (confirm.isSymbolicLink() || !confirm.isFile()) {
    throw new Error(`Refusing invalid lockfile at ${lockPath}.`)
  }
  if (confirm.ino !== expectedIno || confirm.mtimeMs !== expectedMtimeMs) {
    return false
  }
  const stalePath = `${lockPath}.stale.${process.pid}.${randomUUID()}`
  try {
    await rename(lockPath, stalePath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') return true
    return false
  }
  await unlink(stalePath).catch(() => {})
  return true
}

async function tryReclaimStaleLock(
  lockPath: string,
  staleMs: number,
): Promise<boolean> {
  const info = await lstat(lockPath).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw error
  })
  if (!info) return true
  if (info.isSymbolicLink()) {
    throw new Error(`Refusing symbolic link at lockfile ${lockPath}.`)
  }
  if (!info.isFile()) {
    throw new Error(`Refusing non-regular lockfile at ${lockPath}.`)
  }

  const ageMs = Math.max(0, Date.now() - info.mtimeMs)
  const raw = await readFileNoFollow(lockPath, {
    maxBytes: LOCK_PAYLOAD_MAX_BYTES,
  }).catch(() => null)
  const payload = raw ? parseLockPayload(raw) : null

  if (payload !== null) {
    // Never steal a lock whose owning process is still alive, even if a slow critical section exceeds staleMs.
    if (isProcessAlive(payload.pid)) return false
  } else if (ageMs < staleMs) {
    // Unparseable/empty lockfile may still be mid-creation; wait for staleMs before reclaiming.
    return false
  }

  return await reclaimStaleLockByInode(lockPath, info.ino, info.mtimeMs)
}

export type FileLockOptions = {
  rootBoundary?: string
  timeoutMs?: number
  staleMs?: number
}

/**
 * Acquires a cross-process atomic lockfile (`O_CREAT | O_EXCL | O_NOFOLLOW`, `0600`)
 * layered on top of the in-process per-path queue, runs `fn`, and releases the lock
 * only if the holder's unique token still owns it.
 */
export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options?: FileLockOptions,
): Promise<T> {
  const resolvedLock = resolve(lockPath)
  const timeoutMs = options?.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS
  const staleMs = options?.staleMs ?? DEFAULT_LOCK_STALE_MS

  return await withPathQueue(resolvedLock, async () => {
    if (options?.rootBoundary) {
      assertContainedPath(options.rootBoundary, resolvedLock)
    }
    await ensurePrivateDir(dirname(resolvedLock), {
      rootBoundary: options?.rootBoundary,
      mode: PRIVATE_DIR_MODE,
    })

    const token = randomUUID()
    const createFlags =
      fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      (fsConstants.O_NOFOLLOW ?? 0)
    const deadline = Date.now() + timeoutMs
    let backoffMs = INITIAL_BACKOFF_MS
    let acquired = false

    while (!acquired) {
      let handle: Awaited<ReturnType<typeof open>> | undefined
      let createdLock = false
      try {
        handle = await open(resolvedLock, createFlags, PRIVATE_FILE_MODE)
        createdLock = true
        const payload: LockPayload = {
          pid: process.pid,
          token,
          createdAt: Date.now(),
        }
        await handle.writeFile(JSON.stringify(payload), { encoding: 'utf8' })
        await handle.chmod(PRIVATE_FILE_MODE)
        await handle.sync()
        await handle.close()
        handle = undefined
        acquired = true
      } catch (error) {
        if (handle) {
          await handle.close().catch(() => {})
        }
        if (createdLock) {
          await unlink(resolvedLock).catch(() => {})
          throw error
        }
        const code = (error as NodeJS.ErrnoException)?.code
        if (code !== 'EEXIST') {
          throw error
        }
        const reclaimed = await tryReclaimStaleLock(resolvedLock, staleMs)
        if (reclaimed) continue

        const remaining = deadline - Date.now()
        if (remaining <= 0) {
          throw new Error(
            `Timed out after ${timeoutMs}ms waiting for file lock at ${resolvedLock}.`,
          )
        }
        const jitter = Math.floor(Math.random() * 8)
        await sleep(Math.min(remaining, backoffMs + jitter))
        backoffMs = Math.min(MAX_BACKOFF_MS, Math.ceil(backoffMs * 1.5))
      }
    }

    try {
      return await fn()
    } finally {
      const currentRaw = await readFileNoFollow(resolvedLock, {
        maxBytes: LOCK_PAYLOAD_MAX_BYTES,
      }).catch(() => null)
      const current = currentRaw ? parseLockPayload(currentRaw) : null
      if (current !== null && current.token === token) {
        await unlink(resolvedLock).catch(() => {})
      }
    }
  })
}
