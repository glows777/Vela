/**
 * Unified read-only `node:sqlite` (`DatabaseSync`) helper for Herdr main-process
 * readers (Codex `goals_1.sqlite` / `state_*.sqlite`, local `vela.db` events and
 * `trusted_paths`).
 *
 * Opens cleanly checkpointed DBs without `-wal`/`-shm` sidecars using
 * `mode=ro&immutable=1` so SQLite never creates sidecar files on read; opens live
 * WAL DBs with `{ readOnly: true }`, `PRAGMA query_only = ON`, and bounded
 * `busy_timeout`; always closes handles in `finally` and propagates query errors
 * loudly to the caller.
 */

import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

const DEFAULT_BUSY_TIMEOUT_MS = 1_500
const READONLY_SHM_ERR_RE =
  /unable to open database file|SQLITE_CANTOPEN|readonly database/i

export type ReadonlySqliteOptions = {
  /** Reject symlinks and non-regular files (used for untrusted paths like `vela.db`). */
  rejectSymlink?: boolean
  /** Require regular file with `nlink === 1` and canonical realpath (used for Codex `state_*.sqlite`). */
  requireCanonicalRegularFile?: boolean
  /** Open with `immutable=1` when no `-wal`/`-shm` sidecars exist so closed WAL DBs stay sidecar-free. */
  immutableWhenNoWal?: boolean
  /** SQLite busy timeout in milliseconds for live databases (default 1500ms). */
  busyTimeoutMs?: number
}

function hasWalSidecars(dbPath: string): boolean {
  return existsSync(`${dbPath}-wal`) || existsSync(`${dbPath}-shm`)
}

function openImmutableHandle(dbPath: string): DatabaseSync {
  const fileUrl = pathToFileURL(resolve(dbPath))
  fileUrl.searchParams.set('mode', 'ro')
  fileUrl.searchParams.set('immutable', '1')
  return new DatabaseSync(fileUrl, { readOnly: true })
}

function openReadonlyHandle(
  dbPath: string,
  busyTimeoutMs: number,
): DatabaseSync {
  const handle = new DatabaseSync(dbPath, { readOnly: true })
  try {
    handle.exec(
      `PRAGMA query_only = ON; PRAGMA busy_timeout = ${Math.max(0, Math.floor(busyTimeoutMs))};`,
    )
  } catch {
    // Ignore pragma restrictions on read-only handles.
  }
  return handle
}

function closeQuietly(handle: DatabaseSync | undefined): void {
  if (!handle) return
  try {
    handle.close()
  } catch {
    // Ignore close errors during cleanup.
  }
}

function passesFileGuards(
  dbPath: string,
  opts?: ReadonlySqliteOptions,
): boolean {
  if (opts?.requireCanonicalRegularFile) {
    const st = lstatSync(dbPath, { throwIfNoEntry: false })
    if (!st || st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
      return false
    }
    try {
      return realpathSync(dbPath) === dbPath
    } catch {
      return false
    }
  }
  if (opts?.rejectSymlink) {
    const st = lstatSync(dbPath, { throwIfNoEntry: false })
    return Boolean(st && !st.isSymbolicLink() && st.isFile())
  }
  return existsSync(dbPath)
}

function isReadonlyShmFailure(error: unknown): boolean {
  const rec = error as { errstr?: unknown; message?: unknown } | null
  return READONLY_SHM_ERR_RE.test(
    `${String(rec?.errstr ?? '')} ${String(rec?.message ?? error ?? '')}`,
  )
}

/**
 * Runs `fn` against a read-only `DatabaseSync` handle for `dbPath`, returning
 * `undefined` when the file is absent (or fails optional symlink/canonical guards).
 * Always closes the handle and fails loudly on open/query errors.
 */
export function withReadonlySqliteFile<T>(
  dbPath: string,
  fn: (db: DatabaseSync) => T,
  opts?: ReadonlySqliteOptions,
): T | undefined {
  if (!passesFileGuards(dbPath, opts)) return undefined
  const busyTimeoutMs = opts?.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS
  const useImmutable =
    opts?.immutableWhenNoWal === true && !hasWalSidecars(dbPath)
  let handle: DatabaseSync | undefined
  try {
    handle = useImmutable
      ? openImmutableHandle(dbPath)
      : openReadonlyHandle(dbPath, busyTimeoutMs)
    return fn(handle)
  } catch (error) {
    closeQuietly(handle)
    handle = undefined
    if (
      !useImmutable &&
      isReadonlyShmFailure(error) &&
      existsSync(dbPath) &&
      !hasWalSidecars(dbPath)
    ) {
      handle = openImmutableHandle(dbPath)
      return fn(handle)
    }
    throw error
  } finally {
    closeQuietly(handle)
  }
}

export function withReadonlyVelaDb<T>(
  agentDir: string,
  fn: (db: DatabaseSync) => T,
  opts?: ReadonlySqliteOptions,
): T | undefined {
  return withReadonlySqliteFile(join(agentDir, 'vela.db'), fn, {
    immutableWhenNoWal: true,
    ...opts,
  })
}
