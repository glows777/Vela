import { afterEach, describe, expect, test } from 'bun:test'
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ensurePrivateDir,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  readFileNoFollow,
  readJsonStrict,
  withFileLock,
  withPathQueue,
  writeFileAtomic,
  writeJsonAtomic,
} from '../../src/main/projects/atomic-fs.ts'

const scratchDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}

afterEach(() => {
  while (scratchDirs.length > 0) {
    const dir = scratchDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('atomic-fs primitives', () => {
  test('writes files atomically with 0600 files, 0700 dirs, and zero leftover temp files', async () => {
    const root = makeTempDir('vela-atomic-')
    const targetDir = join(root, 'nested')
    const targetFile = join(targetDir, 'state.json')

    await ensurePrivateDir(targetDir, { rootBoundary: root })
    expect(statSync(targetDir).mode & 0o777).toBe(PRIVATE_DIR_MODE)

    await writeJsonAtomic(
      targetFile,
      { ok: true, count: 42 },
      { rootBoundary: root },
    )
    expect(statSync(targetFile).mode & 0o777).toBe(PRIVATE_FILE_MODE)

    // Verify no leftover .tmp files
    const entries = readdirSync(targetDir)
    expect(entries).toEqual(['state.json'])

    const parsed = await readJsonStrict(
      targetFile,
      (raw) => {
        if (!raw || typeof raw !== 'object' || !('count' in raw)) {
          throw new Error('bad shape')
        }
        return raw as { ok: boolean; count: number }
      },
      { rootBoundary: root },
    )
    expect(parsed).toEqual({ ok: true, count: 42 })
  })

  test('fails loudly on symlinks, hardlinks, corrupt JSON, and size limits', async () => {
    const root = makeTempDir('vela-atomic-sec-')
    const outside = makeTempDir('vela-atomic-out-')
    const outsideFile = join(outside, 'secret.txt')
    writeFileSync(outsideFile, 'secret')

    // Missing file returns null cleanly
    expect(
      await readFileNoFollow(join(root, 'missing.txt'), { rootBoundary: root }),
    ).toBeNull()

    // Symlink target refused on both read and write
    const sym = join(root, 'sym.txt')
    symlinkSync(outsideFile, sym)
    await expect(readFileNoFollow(sym)).rejects.toThrow(/symbolic link/i)
    await expect(writeFileAtomic(sym, 'overwrite')).rejects.toThrow(
      /symbolic link/i,
    )

    // Hardlink target refused on both read and write
    const hard = join(root, 'hard.txt')
    linkSync(outsideFile, hard)
    await expect(readFileNoFollow(hard)).rejects.toThrow(/hard-linked/i)
    await expect(writeFileAtomic(hard, 'overwrite')).rejects.toThrow(
      /hard-linked/i,
    )

    // Malformed JSON throws instead of falling back
    const badJson = join(root, 'bad.json')
    await writeFileAtomic(badJson, '{not valid json', { rootBoundary: root })
    await expect(
      readJsonStrict(badJson, (raw) => raw, { rootBoundary: root }),
    ).rejects.toThrow(/Malformed JSON/i)

    // Oversized read rejected
    const bigFile = join(root, 'big.txt')
    await writeFileAtomic(bigFile, 'x'.repeat(200), { rootBoundary: root })
    await expect(
      readFileNoFollow(bigFile, { rootBoundary: root, maxBytes: 50 }),
    ).rejects.toThrow(/exceeds maximum readable size/i)
  })

  test('withPathQueue serializes writes and recovers cleanly after a failing task', async () => {
    const root = makeTempDir('vela-queue-')
    const file = join(root, 'counter.txt')
    const order: string[] = []

    const p1 = withPathQueue(file, async () => {
      order.push('start-1')
      await new Promise((r) => setTimeout(r, 25))
      order.push('end-1')
      throw new Error('boom')
    })
    const p2 = withPathQueue(file, async () => {
      order.push('start-2')
      await writeFileAtomic(file, 'after-error', { rootBoundary: root })
      order.push('end-2')
      return 'ok'
    })

    await expect(p1).rejects.toThrow('boom')
    expect(await p2).toBe('ok')
    expect(order).toEqual(['start-1', 'end-1', 'start-2', 'end-2'])
  })

  test('withFileLock recovers stale dead-PID and expired locks and rejects symlink locks', async () => {
    const root = makeTempDir('vela-lock-')
    const lockPath = join(root, '.test.lock')

    // Dead PID stale lock is reclaimed automatically
    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: 999_999,
        token: 'dead',
        createdAt: Date.now() - 5000,
      }),
      { mode: 0o600 },
    )
    const deadResult = await withFileLock(
      lockPath,
      async () => 'reclaimed-dead',
      { rootBoundary: root, timeoutMs: 2000 },
    )
    expect(deadResult).toBe('reclaimed-dead')
    expect(readdirSync(root)).toEqual([])

    // Expired lock with unreadable payload is reclaimed after staleMs
    writeFileSync(lockPath, 'corrupt-partial', { mode: 0o600 })
    const past = new Date(Date.now() - 60_000)
    utimesSync(lockPath, past, past)
    const expiredResult = await withFileLock(
      lockPath,
      async () => 'reclaimed-expired',
      { rootBoundary: root, timeoutMs: 2000, staleMs: 1000 },
    )
    expect(expiredResult).toBe('reclaimed-expired')
    expect(readdirSync(root)).toEqual([])

    // Live lock owned by current PID is NEVER stolen even when mtime exceeds staleMs
    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        token: 'other-live',
        createdAt: Date.now() - 60_000,
      }),
      { mode: 0o600 },
    )
    utimesSync(lockPath, past, past)
    await expect(
      withFileLock(lockPath, async () => 'never', {
        rootBoundary: root,
        timeoutMs: 80,
        staleMs: 20,
      }),
    ).rejects.toThrow(/Timed out/i)
    rmSync(lockPath, { force: true })

    // Symlink at lockfile fails immediately
    const outside = makeTempDir('vela-lock-out-')
    const target = join(outside, 'victim')
    writeFileSync(target, 'keep')
    mkdirSync(join(root, 'sub'), { recursive: true })
    const symLock = join(root, 'sub', '.evil.lock')
    symlinkSync(target, symLock)
    await expect(
      withFileLock(symLock, async () => 'never', { timeoutMs: 2000 }),
    ).rejects.toThrow(/symbolic link/i)
  })
})
