/**
 * Electron-free, symlink-safe background storage maintenance for `~/.vela/`:
 * - Atomically gzip-compresses settled `vela.db.bak-*-schema*` migration backups
 *   with CRC/SHA-256 round-trip verification and `0o600` mode preservation.
 * - Prunes aged `.gz` backups while always retaining at least the newest backup.
 */

import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, type Stats } from 'node:fs'
import { chmod, lstat, readdir, rename, unlink, utimes } from 'node:fs/promises'
import path from 'node:path'
import { Transform, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip, createGzip } from 'node:zlib'

export const DEFAULT_DB_BACKUP_MIN_AGE_MS = 5 * 60_000
export const DEFAULT_DB_BACKUP_RETAIN_MAX_AGE_MS = 14 * 24 * 60 * 60_000
export const DEFAULT_DB_BACKUP_MIN_RETAINED_COUNT = 1
const DEFAULT_DB_BACKUP_COMPACTION_STARTUP_DELAY_MS = 15_000

const MAX_DIR_ESTIMATE_ENTRIES = 10_000
const UNCOMPRESSED_DB_BACKUP_RE = /^vela\.db\.bak-.+-schema\d+$/
const COMPRESSED_DB_BACKUP_RE = /^vela\.db\.bak-.+-schema\d+\.gz$/
const PRIVATE_FILE_MODE = 0o600

/**
 * Bounded, non-recursive, symlink-safe byte estimate for a local directory.
 * Returns `0` for missing, non-directory, or symlink roots, and stops after
 * `maxEntries` entries so large trees never stall callers.
 */
export async function estimateLocalDirectoryBytes(
  dirPath: string,
  maxEntries = MAX_DIR_ESTIMATE_ENTRIES,
): Promise<number> {
  const root = await lstat(dirPath).catch(() => null)
  if (!root || root.isSymbolicLink() || !root.isDirectory()) return 0
  let total = 0
  let visited = 0
  const stack = [dirPath]
  while (stack.length > 0 && visited < maxEntries) {
    const dir = stack.pop()!
    const entries = await readdir(dir, { withFileTypes: true }).catch(
      () => null,
    )
    if (!entries) continue
    for (const entry of entries) {
      if (visited >= maxEntries) break
      visited += 1
      if (entry.isSymbolicLink()) continue
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        stack.push(fullPath)
      } else if (entry.isFile()) {
        const st = await lstat(fullPath).catch(() => null)
        if (st && !st.isSymbolicLink() && st.isFile()) total += st.size
      }
    }
  }
  return total
}

export type CompactVelaDbBackupsOptions = {
  velaAgentDir: string
  minAgeMs?: number
  retainMaxAgeMs?: number
  minRetainedCount?: number
  now?: () => number
  signal?: AbortSignal
}

export type CompactVelaDbBackupsResult = {
  compressedCount: number
  prunedCount: number
  reclaimedBytes: number
  compressed: Array<{
    name: string
    gzipName: string
    originalBytes: number
    compressedBytes: number
  }>
  pruned: Array<{
    name: string
    reclaimedBytes: number
  }>
  skipped: Array<{
    name: string
    reason: 'too_recent' | 'not_regular_file'
  }>
  errors: Array<{
    name: string
    error: string
  }>
}

function isEnoent(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  )
}

function assertNonNegativeFinite(value: number, label: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${label} must be a non-negative finite number.`)
  }
  return value
}

/**
 * Verifies a gzip file decompresses cleanly through `createGunzip()` (checking
 * gzip header, deflate stream, CRC32, and ISIZE trailer) and optionally matches
 * expected uncompressed byte length and SHA-256 digest.
 */
export async function verifyGzipFileIntegrity(
  filePath: string,
  expected?: { bytes?: number; sha256?: string },
  signal?: AbortSignal,
): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash('sha256')
  let bytes = 0
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length
      hash.update(chunk)
      callback()
    },
  })
  const streams = [createReadStream(filePath), createGunzip(), sink] as const
  if (signal) {
    await pipeline(...streams, { signal })
  } else {
    await pipeline(...streams)
  }
  const sha256 = hash.digest('hex')
  if (expected?.bytes !== undefined && bytes !== expected.bytes) {
    throw new Error(
      `Gzip verification byte-count mismatch for "${path.basename(filePath)}" (expected ${expected.bytes}, got ${bytes}).`,
    )
  }
  if (expected?.sha256 !== undefined && sha256 !== expected.sha256) {
    throw new Error(
      `Gzip verification SHA-256 mismatch for "${path.basename(filePath)}".`,
    )
  }
  return { bytes, sha256 }
}

async function compressBackupAtomically(input: {
  velaAgentDir: string
  name: string
  rawPath: string
  origStat: Stats
  signal?: AbortSignal
}): Promise<{
  gzipName: string
  originalBytes: number
  compressedBytes: number
}> {
  const { velaAgentDir, name, rawPath, origStat, signal } = input
  const gzipName = `${name}.gz`
  const gzPath = path.join(velaAgentDir, gzipName)
  const existingGz = await lstat(gzPath).catch((err) => {
    if (isEnoent(err)) return null
    throw err
  })
  if (existingGz && (existingGz.isSymbolicLink() || !existingGz.isFile())) {
    throw new Error(`Refusing to overwrite non-regular target "${gzipName}".`)
  }

  const tmpPath = path.join(velaAgentDir, `.vela-bak-gz-${randomUUID()}.tmp`)
  let renamed = false
  try {
    const sourceHash = createHash('sha256')
    let sourceBytes = 0
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        sourceBytes += chunk.length
        sourceHash.update(chunk)
        callback(null, chunk)
      },
    })
    const writeStream = createWriteStream(tmpPath, {
      flags: 'wx',
      mode: PRIVATE_FILE_MODE,
    })
    const streams = [
      createReadStream(rawPath),
      meter,
      createGzip(),
      writeStream,
    ] as const
    if (signal) {
      await pipeline(...streams, { signal })
    } else {
      await pipeline(...streams)
    }
    if (sourceBytes !== origStat.size) {
      throw new Error(
        `Source backup "${name}" changed size while compressing (expected ${origStat.size}, read ${sourceBytes}).`,
      )
    }
    await verifyGzipFileIntegrity(
      tmpPath,
      { bytes: sourceBytes, sha256: sourceHash.digest('hex') },
      signal,
    )
    await chmod(tmpPath, PRIVATE_FILE_MODE)
    await utimes(tmpPath, origStat.atime, origStat.mtime)
    const tmpStat = await lstat(tmpPath)
    if (signal?.aborted) {
      throw new Error('Backup compaction aborted before publish.')
    }
    await rename(tmpPath, gzPath)
    renamed = true

    // Only unlink the uncompressed original after atomic rename succeeds.
    const rawCheck = await lstat(rawPath).catch((err) => {
      if (isEnoent(err)) return null
      throw err
    })
    if (rawCheck && !rawCheck.isSymbolicLink() && rawCheck.isFile()) {
      await unlink(rawPath)
    }
    return {
      gzipName,
      originalBytes: origStat.size,
      compressedBytes: tmpStat.size,
    }
  } catch (error) {
    if (!renamed) {
      await unlink(tmpPath).catch(() => {})
    }
    throw error
  }
}

/**
 * Compresses settled uncompressed `vela.db.bak-*-schema*` backups and prunes
 * aged `.gz` backups while always retaining at least `minRetainedCount` newest
 * compressed backups. Never follows symlinks or touches active DB files.
 */
export async function compactVelaDbBackups(
  options: CompactVelaDbBackupsOptions,
): Promise<CompactVelaDbBackupsResult> {
  const velaAgentDir = options.velaAgentDir.trim()
  if (!velaAgentDir) {
    throw new Error('velaAgentDir must be a non-empty directory path.')
  }
  const minAgeMs = assertNonNegativeFinite(
    options.minAgeMs ?? DEFAULT_DB_BACKUP_MIN_AGE_MS,
    'minAgeMs',
  )
  const retainMaxAgeMs = assertNonNegativeFinite(
    options.retainMaxAgeMs ?? DEFAULT_DB_BACKUP_RETAIN_MAX_AGE_MS,
    'retainMaxAgeMs',
  )
  const minRetainedCount = Math.floor(
    assertNonNegativeFinite(
      options.minRetainedCount ?? DEFAULT_DB_BACKUP_MIN_RETAINED_COUNT,
      'minRetainedCount',
    ),
  )
  const now = options.now ?? Date.now
  const signal = options.signal

  const result: CompactVelaDbBackupsResult = {
    compressedCount: 0,
    prunedCount: 0,
    reclaimedBytes: 0,
    compressed: [],
    pruned: [],
    skipped: [],
    errors: [],
  }

  let initialNames: string[]
  try {
    initialNames = await readdir(velaAgentDir)
  } catch (error) {
    if (isEnoent(error)) return result
    throw error
  }

  // Pass 1: compress settled direct-child regular uncompressed backups.
  for (const name of initialNames.sort()) {
    if (signal?.aborted) break
    if (!UNCOMPRESSED_DB_BACKUP_RE.test(name)) continue
    const rawPath = path.join(velaAgentDir, name)
    let st: Stats
    try {
      st = await lstat(rawPath)
    } catch (error) {
      if (isEnoent(error)) continue
      result.errors.push({
        name,
        error: error instanceof Error ? error.message : String(error),
      })
      continue
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      result.skipped.push({ name, reason: 'not_regular_file' })
      continue
    }
    if (now() - st.mtimeMs < minAgeMs) {
      result.skipped.push({ name, reason: 'too_recent' })
      continue
    }
    try {
      const done = await compressBackupAtomically({
        velaAgentDir,
        name,
        rawPath,
        origStat: st,
        signal,
      })
      result.compressed.push({
        name,
        gzipName: done.gzipName,
        originalBytes: done.originalBytes,
        compressedBytes: done.compressedBytes,
      })
      result.compressedCount += 1
      result.reclaimedBytes += Math.max(
        0,
        done.originalBytes - done.compressedBytes,
      )
    } catch (error) {
      if (signal?.aborted) break
      result.errors.push({
        name,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  if (signal?.aborted) return result

  // Pass 2: prune aged compressed backups while retaining the newest `minRetainedCount`.
  let afterNames: string[]
  try {
    afterNames = await readdir(velaAgentDir)
  } catch (error) {
    if (isEnoent(error)) return result
    throw error
  }

  const compressedEntries: Array<{
    name: string
    fullPath: string
    mtimeMs: number
    size: number
  }> = []
  for (const name of afterNames) {
    if (!COMPRESSED_DB_BACKUP_RE.test(name)) continue
    const fullPath = path.join(velaAgentDir, name)
    const st = await lstat(fullPath).catch(() => null)
    if (!st || st.isSymbolicLink() || !st.isFile()) continue
    compressedEntries.push({
      name,
      fullPath,
      mtimeMs: st.mtimeMs,
      size: st.size,
    })
  }

  compressedEntries.sort(
    (a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name),
  )
  const nowMs = now()
  for (const entry of compressedEntries.slice(minRetainedCount)) {
    if (signal?.aborted) break
    if (nowMs - entry.mtimeMs <= retainMaxAgeMs) continue
    try {
      const check = await lstat(entry.fullPath)
      if (check.isSymbolicLink() || !check.isFile()) continue
      await unlink(entry.fullPath)
      result.pruned.push({ name: entry.name, reclaimedBytes: entry.size })
      result.prunedCount += 1
      result.reclaimedBytes += entry.size
    } catch (error) {
      if (isEnoent(error)) continue
      result.errors.push({
        name: entry.name,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return result
}

export type ScheduleVelaDbBackupCompactionOptions = {
  velaAgentDir: string
  delayMs?: number
  minAgeMs?: number
  retainMaxAgeMs?: number
  minRetainedCount?: number
  now?: () => number
  onCompleted?: (result: CompactVelaDbBackupsResult) => void
  onError?: (error: Error) => void
}

/**
 * Schedules a single deferred, unref'd, best-effort background backup compaction
 * pass after Desktop startup and returns a cancel handle for clean shutdown.
 */
export function scheduleVelaDbBackupCompaction(
  options: ScheduleVelaDbBackupCompactionOptions,
): () => void {
  const delayMs = assertNonNegativeFinite(
    options.delayMs ?? DEFAULT_DB_BACKUP_COMPACTION_STARTUP_DELAY_MS,
    'delayMs',
  )
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    timer = null
    if (controller.signal.aborted) return
    void compactVelaDbBackups({
      velaAgentDir: options.velaAgentDir,
      minAgeMs: options.minAgeMs,
      retainMaxAgeMs: options.retainMaxAgeMs,
      minRetainedCount: options.minRetainedCount,
      now: options.now,
      signal: controller.signal,
    }).then(
      (result) => {
        if (controller.signal.aborted) return
        if (result.errors.length > 0) {
          const detail = result.errors
            .map((e) => `${e.name}: ${e.error}`)
            .join('; ')
          options.onError?.(
            new Error(
              `vela.db backup compaction completed with ${result.errors.length} error(s): ${detail}`,
            ),
          )
        }
        options.onCompleted?.(result)
      },
      (cause) => {
        if (controller.signal.aborted) return
        options.onError?.(
          cause instanceof Error ? cause : new Error(String(cause)),
        )
      },
    )
  }, delayMs)
  timer.unref?.()

  return () => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    controller.abort()
  }
}
