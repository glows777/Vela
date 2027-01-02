import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  utimesSync,
  watch,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import {
  type CompactVelaDbBackupsResult,
  compactVelaDbBackups,
  DEFAULT_DB_BACKUP_MIN_AGE_MS,
  DEFAULT_DB_BACKUP_MIN_RETAINED_COUNT,
  DEFAULT_DB_BACKUP_RETAIN_MAX_AGE_MS,
  estimateLocalDirectoryBytes,
  scheduleVelaDbBackupCompaction,
  verifyGzipFileIntegrity,
} from '../src/main/storage-maintenance.ts'
import { createTempDirTracker } from './support/fixtures.ts'

const dirs = createTempDirTracker()

afterEach(() => {
  dirs.cleanup()
})

function setMtime(filePath: string, mtimeMs: number): void {
  const dt = new Date(mtimeMs)
  utimesSync(filePath, dt, dt)
}

function createRealSqliteBackup(filePath: string): Buffer {
  const db = new Database(filePath)
  db.exec(`
    CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL);
    INSERT INTO threads VALUES
      ('t1', 'Worktree GC', '${'alpha-'.repeat(400)}'),
      ('t2', 'Storage Maintenance', '${'beta-'.repeat(400)}');
  `)
  db.close()
  return readFileSync(filePath)
}

describe('storage-maintenance: vela.db.bak gzip compaction & pruning', () => {
  test('compresses a real SQLite backup atomically with 0o600 mode, byte-for-byte gunzip identity, and original cleanup', async () => {
    const agentDir = dirs.makeTempDir('vela-storage-real-sqlite-')
    const nowMs = 1_800_000_000_000
    const backupName =
      'vela.db.bak-1799999000000-550e8400-e29b-41d4-a716-446655440000-schema12'
    const backupPath = path.join(agentDir, backupName)

    const originalBytes = createRealSqliteBackup(backupPath)
    chmodSync(backupPath, 0o644)
    const settledMtime = nowMs - DEFAULT_DB_BACKUP_MIN_AGE_MS - 60_000
    setMtime(backupPath, settledMtime)

    const result = await compactVelaDbBackups({
      velaAgentDir: agentDir,
      now: () => nowMs,
    })

    expect(result.errors).toEqual([])
    expect(result.compressedCount).toBe(1)
    expect(result.prunedCount).toBe(0)
    expect(result.reclaimedBytes).toBeGreaterThan(0)
    expect(existsSync(backupPath)).toBe(false)

    const gzPath = `${backupPath}.gz`
    expect(existsSync(gzPath)).toBe(true)
    const gzStat = lstatSync(gzPath)
    expect(gzStat.isFile()).toBe(true)
    expect(gzStat.mode & 0o777).toBe(0o600)
    expect(Math.abs(gzStat.mtimeMs - settledMtime)).toBeLessThan(1_000)

    // No leftover temp staging files.
    const leftoverTmp = readdirSync(agentDir).filter((n) =>
      n.startsWith('.vela-bak-gz-'),
    )
    expect(leftoverTmp).toEqual([])

    // Byte-for-byte gunzip identity + reopenable SQLite database.
    const restoredBytes = gunzipSync(readFileSync(gzPath))
    expect(restoredBytes.equals(originalBytes)).toBe(true)

    const restoredPath = path.join(agentDir, 'restored.db')
    writeFileSync(restoredPath, restoredBytes)
    const reopened = new Database(restoredPath, { readonly: true })
    const rows = reopened
      .query('SELECT id, title FROM threads ORDER BY id')
      .all() as Array<{ id: string; title: string }>
    reopened.close()
    expect(rows).toEqual([
      { id: 't1', title: 'Worktree GC' },
      { id: 't2', title: 'Storage Maintenance' },
    ])
  })

  test('protects active DB files, staging dirs, recent backups, nested files, and symlinks', async () => {
    const root = dirs.makeTempDir('vela-storage-guards-')
    const agentDir = path.join(root, 'agent')
    mkdirSync(agentDir, { recursive: true })
    const nowMs = 1_800_100_000_000
    const oldMtime = nowMs - DEFAULT_DB_BACKUP_MIN_AGE_MS - 120_000

    // Active DB files and staging dir.
    for (const active of ['vela.db', 'vela.db-wal', 'vela.db-shm']) {
      const p = path.join(agentDir, active)
      writeFileSync(p, `active:${active}\n`, 'utf8')
      setMtime(p, oldMtime)
    }
    const stagingDir = path.join(agentDir, '.vela-bak-abc123')
    mkdirSync(stagingDir, { recursive: true })
    writeFileSync(path.join(stagingDir, 'backup.db'), 'staging', 'utf8')

    // Nested directory containing a matching backup name must be ignored.
    const nestedDir = path.join(agentDir, 'nested')
    mkdirSync(nestedDir, { recursive: true })
    const nestedFile = path.join(nestedDir, 'vela.db.bak-nested-schema7')
    writeFileSync(nestedFile, 'nested', 'utf8')
    setMtime(nestedFile, oldMtime)

    // Too-recent uncompressed backup (< 5 min default).
    const recentName = 'vela.db.bak-recent-schema12'
    const recentPath = path.join(agentDir, recentName)
    writeFileSync(recentPath, 'recent backup', 'utf8')
    setMtime(recentPath, nowMs - 60_000)

    // Symlink matching uncompressed backup name -> skipped, target untouched.
    const outsideTarget = path.join(root, 'outside-secret.db')
    writeFileSync(outsideTarget, 'outside secret', 'utf8')
    const symlinkBackupName = 'vela.db.bak-symlink-schema9'
    const symlinkBackupPath = path.join(agentDir, symlinkBackupName)
    symlinkSync(outsideTarget, symlinkBackupPath)

    // Real uncompressed backup whose `.gz` destination is a symlink -> error, original preserved, target untouched.
    const blockedName = 'vela.db.bak-blocked-target-schema10'
    const blockedPath = path.join(agentDir, blockedName)
    writeFileSync(blockedPath, 'must stay intact', 'utf8')
    setMtime(blockedPath, oldMtime)
    const gzOutside = path.join(root, 'outside-gz-target.txt')
    writeFileSync(gzOutside, 'do not clobber', 'utf8')
    symlinkSync(gzOutside, `${blockedPath}.gz`)

    const result = await compactVelaDbBackups({
      velaAgentDir: agentDir,
      now: () => nowMs,
    })

    expect(result.compressedCount).toBe(0)
    expect(result.prunedCount).toBe(0)
    expect(result.skipped).toEqual(
      expect.arrayContaining([
        { name: recentName, reason: 'too_recent' },
        { name: symlinkBackupName, reason: 'not_regular_file' },
      ]),
    )
    expect(result.errors).toEqual([
      expect.objectContaining({
        name: blockedName,
        error: expect.stringMatching(/non-regular target/i),
      }),
    ])

    // Verify nothing protected was modified or removed.
    expect(readFileSync(path.join(agentDir, 'vela.db'), 'utf8')).toBe(
      'active:vela.db\n',
    )
    expect(readFileSync(path.join(agentDir, 'vela.db-wal'), 'utf8')).toBe(
      'active:vela.db-wal\n',
    )
    expect(readFileSync(path.join(agentDir, 'vela.db-shm'), 'utf8')).toBe(
      'active:vela.db-shm\n',
    )
    expect(existsSync(path.join(stagingDir, 'backup.db'))).toBe(true)
    expect(existsSync(nestedFile)).toBe(true)
    expect(existsSync(recentPath)).toBe(true)
    expect(lstatSync(symlinkBackupPath).isSymbolicLink()).toBe(true)
    expect(readFileSync(outsideTarget, 'utf8')).toBe('outside secret')
    expect(readFileSync(blockedPath, 'utf8')).toBe('must stay intact')
    expect(readFileSync(gzOutside, 'utf8')).toBe('do not clobber')
    expect(
      readdirSync(agentDir).filter((n) => n.startsWith('.vela-bak-gz-')),
    ).toEqual([])
  })

  test('verifyGzipFileIntegrity rejects corrupt/truncated gzip payloads and passes valid ones', async () => {
    const dir = dirs.makeTempDir('vela-storage-verify-')
    const payload = Buffer.from('hello vela sqlite backup payload'.repeat(100))
    const validPath = path.join(dir, 'valid.gz')
    const validGz = gzipSync(payload)
    writeFileSync(validPath, validGz)

    const verified = await verifyGzipFileIntegrity(validPath, {
      bytes: payload.length,
    })
    expect(verified.bytes).toBe(payload.length)
    expect(verified.sha256).toHaveLength(64)

    // Corrupt byte in payload / CRC trailer.
    const corruptPath = path.join(dir, 'corrupt.gz')
    const corrupted = Buffer.from(validGz)
    corrupted[corrupted.length - 3] ^= 0xff
    writeFileSync(corruptPath, corrupted)
    await expect(verifyGzipFileIntegrity(corruptPath)).rejects.toThrow()

    // Truncated stream.
    const truncatedPath = path.join(dir, 'truncated.gz')
    writeFileSync(truncatedPath, validGz.subarray(0, 12))
    await expect(verifyGzipFileIntegrity(truncatedPath)).rejects.toThrow()
  })

  test('prunes compressed backups older than 14d while ALWAYS retaining at least the newest minRetainedCount', async () => {
    const agentDir = dirs.makeTempDir('vela-storage-prune-')
    const nowMs = 1_800_200_000_000
    const dayMs = 24 * 60 * 60_000

    const writeGz = (name: string, ageDays: number) => {
      const p = path.join(agentDir, name)
      writeFileSync(p, gzipSync(Buffer.from(`payload-${name}`)))
      chmodSync(p, 0o600)
      setMtime(p, nowMs - ageDays * dayMs)
      return p
    }

    // All 3 are older than 14 days -> newest 1 MUST still be retained!
    const oldest = writeGz('vela.db.bak-1-schema8.gz', 30)
    const middle = writeGz('vela.db.bak-2-schema9.gz', 20)
    const newestAged = writeGz('vela.db.bak-3-schema10.gz', 15)

    expect(DEFAULT_DB_BACKUP_MIN_RETAINED_COUNT).toBe(1)
    expect(DEFAULT_DB_BACKUP_RETAIN_MAX_AGE_MS).toBe(14 * dayMs)

    const res1 = await compactVelaDbBackups({
      velaAgentDir: agentDir,
      now: () => nowMs,
    })
    expect(res1.prunedCount).toBe(2)
    expect(res1.pruned.map((p) => p.name).sort()).toEqual([
      'vela.db.bak-1-schema8.gz',
      'vela.db.bak-2-schema9.gz',
    ])
    expect(existsSync(oldest)).toBe(false)
    expect(existsSync(middle)).toBe(false)
    expect(existsSync(newestAged)).toBe(true)

    // Add a fresh 2d backup + another 18d backup, with minRetainedCount=2 -> keeps 2d and 15d, prunes 18d.
    const fresh = writeGz('vela.db.bak-4-schema11.gz', 2)
    const extraOld = writeGz('vela.db.bak-0-schema7.gz', 18)
    const res2 = await compactVelaDbBackups({
      velaAgentDir: agentDir,
      minRetainedCount: 2,
      now: () => nowMs,
    })
    expect(res2.prunedCount).toBe(1)
    expect(res2.pruned[0]?.name).toBe('vela.db.bak-0-schema7.gz')
    expect(existsSync(extraOld)).toBe(false)
    expect(existsSync(newestAged)).toBe(true)
    expect(existsSync(fresh)).toBe(true)
  })

  test('handles missing directory cleanly, rejects invalid options, and supports deferred scheduler + cancellation', async () => {
    const root = dirs.makeTempDir('vela-storage-sched-')
    const missingDir = path.join(root, 'does-not-exist')
    const emptyRes = await compactVelaDbBackups({ velaAgentDir: missingDir })
    expect(emptyRes.compressedCount).toBe(0)
    expect(emptyRes.prunedCount).toBe(0)

    await expect(compactVelaDbBackups({ velaAgentDir: '   ' })).rejects.toThrow(
      /non-empty/i,
    )
    await expect(
      compactVelaDbBackups({ velaAgentDir: missingDir, minAgeMs: -1 }),
    ).rejects.toThrow(/non-negative/i)

    // Cancel before delay prevents compaction.
    const cancelDir = path.join(root, 'cancel-case')
    mkdirSync(cancelDir, { recursive: true })
    const rawCancel = path.join(cancelDir, 'vela.db.bak-cancel-schema12')
    writeFileSync(rawCancel, 'should not run', 'utf8')
    const cancel = scheduleVelaDbBackupCompaction({
      velaAgentDir: cancelDir,
      delayMs: 60_000,
      minAgeMs: 0,
    })
    await cancel()
    expect(existsSync(rawCancel)).toBe(true)

    // Short delay completes asynchronously via onCompleted.
    const runDir = path.join(root, 'run-case')
    mkdirSync(runDir, { recursive: true })
    const rawRun = path.join(runDir, 'vela.db.bak-run-schema12')
    writeFileSync(rawRun, 'x'.repeat(2048), 'utf8')
    const completed = await new Promise<CompactVelaDbBackupsResult>(
      (resolve, reject) => {
        scheduleVelaDbBackupCompaction({
          velaAgentDir: runDir,
          delayMs: 5,
          minAgeMs: 0,
          onCompleted: resolve,
          onError: reject,
        })
      },
    )
    expect(completed.compressedCount).toBe(1)
    expect(existsSync(rawRun)).toBe(false)
    expect(existsSync(`${rawRun}.gz`)).toBe(true)

    // Per-backup failures must be reported via onError while sibling valid backups still succeed.
    const partialDir = path.join(root, 'partial-error-case')
    mkdirSync(partialDir, { recursive: true })
    const goodRaw = path.join(partialDir, 'vela.db.bak-good-schema12')
    const blockedRaw = path.join(partialDir, 'vela.db.bak-blocked-schema12')
    writeFileSync(goodRaw, 'good-backup-data'.repeat(128), 'utf8')
    writeFileSync(blockedRaw, 'blocked-backup-data', 'utf8')
    const outsideTarget = path.join(root, 'partial-outside.txt')
    writeFileSync(outsideTarget, 'outside', 'utf8')
    symlinkSync(outsideTarget, `${blockedRaw}.gz`)

    const reportedErrors: Error[] = []
    const partialDone = await new Promise<CompactVelaDbBackupsResult>(
      (resolve) => {
        scheduleVelaDbBackupCompaction({
          velaAgentDir: partialDir,
          delayMs: 5,
          minAgeMs: 0,
          onError: (err) => reportedErrors.push(err),
          onCompleted: resolve,
        })
      },
    )
    expect(partialDone.compressedCount).toBe(1)
    expect(partialDone.errors).toHaveLength(1)
    expect(reportedErrors).toHaveLength(1)
    expect(reportedErrors[0]?.message).toMatch(
      /vela\.db\.bak-blocked-schema12.*non-regular target/i,
    )
    expect(existsSync(goodRaw)).toBe(false)
    expect(existsSync(`${goodRaw}.gz`)).toBe(true)
    expect(existsSync(blockedRaw)).toBe(true)
  })

  test('estimateLocalDirectoryBytes is symlink-safe and bounded by maxEntries', async () => {
    const root = dirs.makeTempDir('vela-storage-size-')
    const target = path.join(root, 'worktree')
    const sub = path.join(target, 'nested')
    mkdirSync(sub, { recursive: true })
    writeFileSync(path.join(target, 'a.bin'), Buffer.alloc(1000))
    writeFileSync(path.join(sub, 'b.bin'), Buffer.alloc(500))

    // Symlink loop and external large file symlink must not hang or inflate size.
    const outside = path.join(root, 'outside.bin')
    writeFileSync(outside, Buffer.alloc(50_000))
    symlinkSync(target, path.join(sub, 'loop'))
    symlinkSync(outside, path.join(target, 'external-link'))

    expect(await estimateLocalDirectoryBytes(target)).toBe(1500)
    expect(await estimateLocalDirectoryBytes(path.join(root, 'missing'))).toBe(
      0,
    )
    const rootLink = path.join(root, 'root-link')
    symlinkSync(target, rootLink)
    expect(await estimateLocalDirectoryBytes(rootLink)).toBe(0)

    // Entry cap bounds traversal cleanly.
    const manyDir = path.join(root, 'many')
    mkdirSync(manyDir, { recursive: true })
    for (let i = 0; i < 10; i++) {
      writeFileSync(path.join(manyDir, `f-${i}.bin`), Buffer.alloc(100))
    }
    expect(await estimateLocalDirectoryBytes(manyDir, 4)).toBe(400)
  })

  test('rejects symlink velaAgentDir without touching any files inside its target', async () => {
    const root = dirs.makeTempDir('vela-storage-symlink-root-')
    const realTarget = path.join(root, 'real-target')
    mkdirSync(realTarget, { recursive: true })
    const nowMs = 1_800_300_000_000
    const rawName = 'vela.db.bak-target-schema12'
    const rawPath = path.join(realTarget, rawName)
    writeFileSync(rawPath, 'keep-untouched-target', 'utf8')
    setMtime(rawPath, nowMs - DEFAULT_DB_BACKUP_MIN_AGE_MS - 60_000)

    const symlinkDir = path.join(root, 'agent-symlink')
    symlinkSync(realTarget, symlinkDir)

    await expect(
      compactVelaDbBackups({ velaAgentDir: symlinkDir, now: () => nowMs }),
    ).rejects.toThrow(/real directory|symlink/i)

    expect(readFileSync(rawPath, 'utf8')).toBe('keep-untouched-target')
    expect(readdirSync(realTarget)).toEqual([rawName])
  })

  test('skips existing regular .gz without overwriting and handles concurrent runs cleanly', async () => {
    const agentDir = dirs.makeTempDir('vela-storage-noclobber-')
    const nowMs = 1_800_400_000_000
    const settledMtime = nowMs - DEFAULT_DB_BACKUP_MIN_AGE_MS - 60_000

    // 1. Existing regular `.gz` alongside raw backup (e.g. after `gunzip -k`) -> safe skip, zero overwrite.
    const existingName = 'vela.db.bak-existing-schema12'
    const existingRaw = path.join(agentDir, existingName)
    const existingGz = `${existingRaw}.gz`
    writeFileSync(existingRaw, 'raw-uncompressed-copy', 'utf8')
    setMtime(existingRaw, settledMtime)
    writeFileSync(existingGz, gzipSync(Buffer.from('existing-gz-sentinel')))
    chmodSync(existingGz, 0o600)
    setMtime(existingGz, settledMtime)

    const skipRes = await compactVelaDbBackups({
      velaAgentDir: agentDir,
      now: () => nowMs,
    })
    expect(skipRes.errors).toEqual([])
    expect(skipRes.compressedCount).toBe(0)
    expect(skipRes.skipped).toEqual([
      { name: existingName, reason: 'target_exists' },
    ])
    expect(readFileSync(existingRaw, 'utf8')).toBe('raw-uncompressed-copy')
    expect(gunzipSync(readFileSync(existingGz)).toString('utf8')).toBe(
      'existing-gz-sentinel',
    )

    // 2. Concurrent invocations race cleanly via no-clobber link with 0 errors and 0 `.tmp` leftovers.
    const raceDir = dirs.makeTempDir('vela-storage-concurrent-')
    const raceName = 'vela.db.bak-race-schema12'
    const raceRaw = path.join(raceDir, raceName)
    const payload = Buffer.from('concurrent-sqlite-payload-'.repeat(40_000))
    writeFileSync(raceRaw, payload)
    setMtime(raceRaw, settledMtime)

    const [resA, resB] = await Promise.all([
      compactVelaDbBackups({ velaAgentDir: raceDir, now: () => nowMs }),
      compactVelaDbBackups({ velaAgentDir: raceDir, now: () => nowMs }),
    ])
    expect(resA.errors).toEqual([])
    expect(resB.errors).toEqual([])
    expect(resA.compressedCount + resB.compressedCount).toBe(1)
    expect(existsSync(raceRaw)).toBe(false)
    expect(existsSync(`${raceRaw}.gz`)).toBe(true)
    expect(gunzipSync(readFileSync(`${raceRaw}.gz`)).equals(payload)).toBe(true)
    expect(
      readdirSync(raceDir).filter((n) => n.startsWith('.vela-bak-gz-')),
    ).toEqual([])
  })

  test('aborts without deleting original if source backup changes mid-compression, awaits mid-flight cancel cleanly, and sweeps stale orphan .tmp files', async () => {
    const root = dirs.makeTempDir('vela-storage-toctou-orphan-')
    const nowMs = 1_800_500_000_000
    const settledMtime = nowMs - DEFAULT_DB_BACKUP_MIN_AGE_MS - 60_000

    // 1. Mid-compression same-size source replacement -> detected via (ino, mtimeMs, size), aborts & cleans .tmp.
    const mutateDir = path.join(root, 'mutate')
    mkdirSync(mutateDir, { recursive: true })
    const mutateName = 'vela.db.bak-mutate-schema12'
    const mutateRaw = path.join(mutateDir, mutateName)
    const originalBuf = randomBytes(8 * 1024 * 1024)
    const replacementBuf = Buffer.alloc(originalBuf.length, 0x5a)
    writeFileSync(mutateRaw, originalBuf)
    setMtime(mutateRaw, settledMtime)

    let mutatedDuringRun = false
    const watcher1 = watch(mutateDir, (_event, filename) => {
      if (
        !mutatedDuringRun &&
        typeof filename === 'string' &&
        filename.startsWith('.vela-bak-gz-')
      ) {
        mutatedDuringRun = true
        const swapPath = path.join(root, 'swap-replacement.bin')
        writeFileSync(swapPath, replacementBuf)
        renameSync(swapPath, mutateRaw)
      }
    })
    let mutateRes: CompactVelaDbBackupsResult
    try {
      mutateRes = await compactVelaDbBackups({
        velaAgentDir: mutateDir,
        now: () => nowMs,
      })
    } finally {
      watcher1.close()
    }
    expect(mutatedDuringRun).toBe(true)
    expect(mutateRes.errors).toEqual([])
    expect(mutateRes.compressedCount).toBe(0)
    expect(mutateRes.skipped).toEqual([
      { name: mutateName, reason: 'source_changed' },
    ])
    expect(existsSync(`${mutateRaw}.gz`)).toBe(false)
    expect(readFileSync(mutateRaw).equals(replacementBuf)).toBe(true)
    expect(
      readdirSync(mutateDir).filter((n) => n.startsWith('.vela-bak-gz-')),
    ).toEqual([])

    // 2. Mid-compression cancel -> `await cancel()` settles cleanup with 0 `.tmp` leftovers and original intact.
    const abortDir = path.join(root, 'abort-midflight')
    mkdirSync(abortDir, { recursive: true })
    const abortName = 'vela.db.bak-abort-schema12'
    const abortRaw = path.join(abortDir, abortName)
    writeFileSync(abortRaw, randomBytes(8 * 1024 * 1024))
    setMtime(abortRaw, settledMtime)

    let sawTmp = false
    let cancelPromise: Promise<void> | null = null
    let resolveSawTmp!: () => void
    const sawTmpPromise = new Promise<void>((r) => {
      resolveSawTmp = r
    })
    let cancelFn!: () => Promise<void>
    const watcher2 = watch(abortDir, (_event, filename) => {
      if (
        !sawTmp &&
        typeof filename === 'string' &&
        filename.startsWith('.vela-bak-gz-')
      ) {
        sawTmp = true
        cancelPromise = cancelFn()
        resolveSawTmp()
      }
    })
    try {
      cancelFn = scheduleVelaDbBackupCompaction({
        velaAgentDir: abortDir,
        delayMs: 0,
        minAgeMs: 0,
        now: () => nowMs,
      })
      await sawTmpPromise
      await cancelPromise
    } finally {
      watcher2.close()
    }
    expect(sawTmp).toBe(true)
    expect(existsSync(abortRaw)).toBe(true)
    expect(existsSync(`${abortRaw}.gz`)).toBe(false)
    expect(
      readdirSync(abortDir).filter((n) => n.startsWith('.vela-bak-gz-')),
    ).toEqual([])

    // 3. Stale orphan `.vela-bak-gz-*.tmp` files (>= 1h) are swept while fresh `.tmp` and symlink `.tmp` are preserved.
    const orphanDir = path.join(root, 'orphan-tmp')
    mkdirSync(orphanDir, { recursive: true })
    const staleTmpName = '.vela-bak-gz-11111111-1111-1111-1111-111111111111.tmp'
    const freshTmpName = '.vela-bak-gz-22222222-2222-2222-2222-222222222222.tmp'
    const symlinkTmpName =
      '.vela-bak-gz-33333333-3333-3333-3333-333333333333.tmp'
    const staleTmp = path.join(orphanDir, staleTmpName)
    const freshTmp = path.join(orphanDir, freshTmpName)
    const symlinkTmp = path.join(orphanDir, symlinkTmpName)
    const outsideTmpTarget = path.join(root, 'outside-tmp-target.bin')
    writeFileSync(staleTmp, Buffer.alloc(4096, 0x33))
    setMtime(staleTmp, nowMs - 2 * 60 * 60_000)
    writeFileSync(freshTmp, Buffer.alloc(1024, 0x44))
    setMtime(freshTmp, nowMs - 10 * 60_000)
    writeFileSync(outsideTmpTarget, 'do-not-delete', 'utf8')
    symlinkSync(outsideTmpTarget, symlinkTmp)

    const orphanRes = await compactVelaDbBackups({
      velaAgentDir: orphanDir,
      now: () => nowMs,
    })
    expect(orphanRes.errors).toEqual([])
    expect(orphanRes.cleanedTmpCount).toBe(1)
    expect(orphanRes.cleanedTmp).toEqual([
      { name: staleTmpName, reclaimedBytes: 4096 },
    ])
    expect(orphanRes.reclaimedBytes).toBe(4096)
    expect(existsSync(staleTmp)).toBe(false)
    expect(existsSync(freshTmp)).toBe(true)
    expect(lstatSync(symlinkTmp).isSymbolicLink()).toBe(true)
    expect(readFileSync(outsideTmpTarget, 'utf8')).toBe('do-not-delete')
  }, 20_000)
})
