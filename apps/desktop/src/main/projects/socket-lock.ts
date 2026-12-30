/**
 * Single-controller PID lock (`<agentDir>/.projects-controller.lock`, `0600`)
 * preventing Desktop and headless `bun run bridge` from running dual conflicting
 * `ProjectRuntime` controllers simultaneously.
 *
 * Follows A1's proven live-PID non-preemption discipline:
 * - Never steals a lock owned by a live PID regardless of lock age.
 * - Fails loudly with actionable holder PID/owner metadata on live contention.
 * - Atomically reclaims dead-PID locks (with inode re-verification to prevent TOCTOU races).
 * - Token-verified idempotent `release()` on controller `dispose()`.
 */

import { randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { lstat, open, unlink } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join } from 'node:path'
import {
  ensurePrivateDir,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  readFileNoFollow,
  reclaimStaleLockByInode,
  withFileLock,
} from './atomic-fs.ts'
import { assertContainedPath, type VelaProjectsRootLayout } from './paths.ts'

export const PROJECTS_CONTROLLER_LOCK_FILENAME = '.projects-controller.lock'
const PROJECTS_CONTROLLER_ACQUIRE_LOCK_FILENAME =
  '.projects-controller.acquire.lock'

const LOCK_PAYLOAD_MAX_BYTES = 8 * 1024
const DEFAULT_STALE_CORRUPT_MS = 3_000
const DEFAULT_CONTENTION_WAIT_MS = 500
const MAX_RECLAIM_ATTEMPTS = 16

export type ProjectsControllerLockInfo = {
  pid: number
  token: string
  owner: string
  acquiredAt: number
  hostname: string
  /** Optional legacy field from pre-v3 lockfiles; no longer written. */
  socketPath?: string
}

export type ProjectsControllerLockErrorCode = 'LOCK_HELD' | 'LOCK_CORRUPT'

export class ProjectsControllerLockError extends Error {
  readonly code: ProjectsControllerLockErrorCode
  readonly lockPath: string
  readonly holder: ProjectsControllerLockInfo | null

  constructor(
    code: ProjectsControllerLockErrorCode,
    message: string,
    lockPath: string,
    holder: ProjectsControllerLockInfo | null,
  ) {
    super(message)
    this.name = 'ProjectsControllerLockError'
    this.code = code
    this.lockPath = lockPath
    this.holder = holder
  }
}

export type ProjectsControllerLockOptions = {
  /** Human-readable controller owner label (e.g. `'desktop'`, `'bridge'`). */
  owner?: string
  /** Override PID written into the lockfile (defaults to `process.pid`). */
  pid?: number
  /** Override liveness check (defaults to `process.kill(pid, 0)`). */
  isPidAlive?: (pid: number) => boolean
  /** Age threshold before an unparseable/corrupt lockfile can be reclaimed (default 3000ms). */
  staleCorruptMs?: number
  /** Bounded wait for an empty/in-progress sibling lockfile to flush its JSON payload (default 500ms). */
  contentionWaitMs?: number
}

export type ProjectsControllerLockInspection = {
  lockPath: string
  state: 'free' | 'live' | 'stale_dead_pid' | 'corrupt'
  info: ProjectsControllerLockInfo | null
}

export type ProjectsControllerLock = {
  readonly lockPath: string
  readonly info: ProjectsControllerLockInfo
  isHeld(): boolean
  release(): Promise<boolean>
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveTimer) => {
    setTimeout(resolveTimer, ms)
  })
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ESRCH') return false
    // EPERM indicates the process exists under another UID.
    return true
  }
}

function parseControllerLockInfo(
  raw: string,
): ProjectsControllerLockInfo | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null
  }
  const rec = parsed as Record<string, unknown>
  if (
    typeof rec.pid !== 'number' ||
    !Number.isInteger(rec.pid) ||
    rec.pid <= 0 ||
    typeof rec.token !== 'string' ||
    !rec.token.trim() ||
    typeof rec.owner !== 'string' ||
    !rec.owner.trim() ||
    typeof rec.acquiredAt !== 'number' ||
    !Number.isFinite(rec.acquiredAt)
  ) {
    return null
  }
  const legacySocketPath =
    typeof rec.socketPath === 'string' && rec.socketPath.trim()
      ? rec.socketPath.trim()
      : undefined
  return {
    pid: rec.pid,
    token: rec.token,
    owner: rec.owner,
    acquiredAt: rec.acquiredAt,
    hostname:
      typeof rec.hostname === 'string' && rec.hostname.trim()
        ? rec.hostname.trim()
        : '',
    ...(legacySocketPath ? { socketPath: legacySocketPath } : {}),
  }
}

/** Resolves `<agentDir>/.projects-controller.lock` with strict containment. */
export function resolveProjectsControllerLockPath(
  root: VelaProjectsRootLayout,
): string {
  return assertContainedPath(
    root.agentDir,
    join(root.agentDir, PROJECTS_CONTROLLER_LOCK_FILENAME),
  )
}

function resolveAcquireGuardLockPath(root: VelaProjectsRootLayout): string {
  return assertContainedPath(
    root.agentDir,
    join(root.agentDir, PROJECTS_CONTROLLER_ACQUIRE_LOCK_FILENAME),
  )
}

async function readExistingLockState(
  lockPath: string,
  rootBoundary: string,
  isPidAlive: (pid: number) => boolean,
): Promise<{
  exists: boolean
  ino: number | null
  mtimeMs: number | null
  info: ProjectsControllerLockInfo | null
  alive: boolean
}> {
  const statInfo = await lstat(lockPath).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw error
  })
  if (!statInfo) {
    return { exists: false, ino: null, mtimeMs: null, info: null, alive: false }
  }
  if (statInfo.isSymbolicLink()) {
    throw new Error(
      `Refusing symbolic link at controller lockfile ${lockPath}.`,
    )
  }
  if (!statInfo.isFile()) {
    throw new Error(
      `Refusing non-regular file at controller lockfile ${lockPath}.`,
    )
  }
  if (statInfo.nlink > 1) {
    throw new Error(
      `Refusing hard-linked file at controller lockfile ${lockPath}.`,
    )
  }

  const raw = await readFileNoFollow(lockPath, {
    rootBoundary,
    maxBytes: LOCK_PAYLOAD_MAX_BYTES,
  })
  if (raw === null) {
    return { exists: false, ino: null, mtimeMs: null, info: null, alive: false }
  }
  const info = parseControllerLockInfo(raw)
  const alive = info !== null ? isPidAlive(info.pid) : false
  return {
    exists: true,
    ino: statInfo.ino,
    mtimeMs: statInfo.mtimeMs,
    info,
    alive,
  }
}

/** Inspects `<agentDir>/.projects-controller.lock` without mutating disk. */
export async function inspectProjectsControllerLock(
  root: VelaProjectsRootLayout,
  options?: Pick<ProjectsControllerLockOptions, 'isPidAlive'>,
): Promise<ProjectsControllerLockInspection> {
  const lockPath = resolveProjectsControllerLockPath(root)
  const isPidAlive = options?.isPidAlive ?? defaultIsPidAlive
  const state = await readExistingLockState(lockPath, root.agentDir, isPidAlive)
  if (!state.exists) {
    return { lockPath, state: 'free', info: null }
  }
  if (state.info === null) {
    return { lockPath, state: 'corrupt', info: null }
  }
  return {
    lockPath,
    state: state.alive ? 'live' : 'stale_dead_pid',
    info: state.info,
  }
}

function buildLiveContentionError(
  lockPath: string,
  holder: ProjectsControllerLockInfo,
): ProjectsControllerLockError {
  return new ProjectsControllerLockError(
    'LOCK_HELD',
    `Another live Vela Projects controller owns ${lockPath} (pid=${holder.pid}, owner="${holder.owner}", acquiredAt=${new Date(holder.acquiredAt).toISOString()}). Stop that controller before starting a second instance.`,
    lockPath,
    holder,
  )
}

/**
 * Acquires the single-controller PID lock (`<agentDir>/.projects-controller.lock`).
 * Fails loudly with `ProjectsControllerLockError` if another live PID holds the lock,
 * and reclaims stale dead-PID lockfiles cleanly.
 */
export async function acquireProjectsControllerLock(
  root: VelaProjectsRootLayout,
  options: ProjectsControllerLockOptions = {},
): Promise<ProjectsControllerLock> {
  const owner = options.owner?.trim() || 'vela-projects'
  const pid = options.pid ?? process.pid
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`Invalid controller PID: ${String(pid)}`)
  }
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive
  const staleCorruptMs = Math.max(
    0,
    options.staleCorruptMs ?? DEFAULT_STALE_CORRUPT_MS,
  )
  const contentionWaitMs = Math.max(
    0,
    options.contentionWaitMs ?? DEFAULT_CONTENTION_WAIT_MS,
  )

  await ensurePrivateDir(root.agentDir, { mode: PRIVATE_DIR_MODE })
  const lockPath = resolveProjectsControllerLockPath(root)
  const acquireGuardPath = resolveAcquireGuardLockPath(root)
  const token = randomUUID()
  const info: ProjectsControllerLockInfo = {
    pid,
    token,
    owner,
    acquiredAt: Date.now(),
    hostname: hostname(),
  }

  const createFlags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (fsConstants.O_NOFOLLOW ?? 0)

  await withFileLock(
    acquireGuardPath,
    async () => {
      const contentionDeadline = Date.now() + contentionWaitMs
      let reclaimAttempts = 0
      let acquired = false

      while (!acquired) {
        let handle: Awaited<ReturnType<typeof open>> | undefined
        let created = false
        try {
          handle = await open(lockPath, createFlags, PRIVATE_FILE_MODE)
          created = true
          await handle.writeFile(`${JSON.stringify(info, null, 2)}\n`, {
            encoding: 'utf8',
          })
          await handle.chmod(PRIVATE_FILE_MODE)
          await handle.sync()
          await handle.close()
          handle = undefined
          acquired = true
          break
        } catch (error) {
          if (handle) {
            await handle.close().catch(() => {})
          }
          if (created) {
            await unlink(lockPath).catch(() => {})
            throw error
          }
          const code = (error as NodeJS.ErrnoException)?.code
          if (code !== 'EEXIST') {
            throw error
          }

          const existing = await readExistingLockState(
            lockPath,
            root.agentDir,
            isPidAlive,
          )
          if (!existing.exists) {
            if (++reclaimAttempts >= MAX_RECLAIM_ATTEMPTS) break
            continue
          }

          if (existing.info !== null) {
            if (existing.alive) {
              throw buildLiveContentionError(lockPath, existing.info)
            }
            // Dead PID: reclaim safely under the acquire guard + inode verification.
            if (++reclaimAttempts > MAX_RECLAIM_ATTEMPTS) break
            if (existing.ino !== null && existing.mtimeMs !== null) {
              await reclaimStaleLockByInode(
                lockPath,
                existing.ino,
                existing.mtimeMs,
              )
            }
            continue
          }

          // Corrupt or externally truncated lockfile.
          const ageMs =
            existing.mtimeMs !== null
              ? Math.max(0, Date.now() - existing.mtimeMs)
              : 0
          if (ageMs >= staleCorruptMs) {
            if (++reclaimAttempts > MAX_RECLAIM_ATTEMPTS) break
            if (existing.ino !== null && existing.mtimeMs !== null) {
              await reclaimStaleLockByInode(
                lockPath,
                existing.ino,
                existing.mtimeMs,
              )
            }
            continue
          }

          const remaining = contentionDeadline - Date.now()
          if (remaining <= 0) {
            throw new ProjectsControllerLockError(
              'LOCK_CORRUPT',
              `Controller lockfile at ${lockPath} is unreadable or mid-initialization (age ${ageMs}ms < ${staleCorruptMs}ms). Retry shortly or remove the stale lock if no controller is starting.`,
              lockPath,
              null,
            )
          }
          await sleep(Math.min(remaining, 20))
        }
      }

      if (!acquired) {
        const finalState = await readExistingLockState(
          lockPath,
          root.agentDir,
          isPidAlive,
        )
        if (finalState.info && finalState.alive) {
          throw buildLiveContentionError(lockPath, finalState.info)
        }
        throw new ProjectsControllerLockError(
          'LOCK_CORRUPT',
          `Failed to acquire Projects controller lock at ${lockPath} after ${MAX_RECLAIM_ATTEMPTS} reclaim attempts due to concurrent contention.`,
          lockPath,
          finalState.info,
        )
      }
    },
    { rootBoundary: root.agentDir, timeoutMs: 5_000 },
  )

  let held = true
  let releasePromise: Promise<boolean> | null = null
  return {
    lockPath,
    info,
    isHeld: () => held,
    async release(): Promise<boolean> {
      if (releasePromise) {
        await releasePromise
        return false
      }
      if (!held) return false
      releasePromise = withFileLock(
        acquireGuardPath,
        async () => {
          try {
            const currentRaw = await readFileNoFollow(lockPath, {
              rootBoundary: root.agentDir,
              maxBytes: LOCK_PAYLOAD_MAX_BYTES,
            }).catch(() => null)
            const current = currentRaw
              ? parseControllerLockInfo(currentRaw)
              : null
            if (!current || current.token !== token) {
              return false
            }
            await unlink(lockPath).catch((error: unknown) => {
              if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
                throw error
              }
            })
            return true
          } finally {
            held = false
          }
        },
        { rootBoundary: root.agentDir, timeoutMs: 5_000 },
      )
      return await releasePromise
    },
  }
}
