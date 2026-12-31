import { afterEach, describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import {
  existsSync,
  linkSync,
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
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
} from '../../src/main/projects/atomic-fs.ts'
import { resolveProjectsRootLayout } from '../../src/main/projects/paths.ts'
import {
  acquireProjectsControllerLock,
  inspectProjectsControllerLock,
  PROJECTS_CONTROLLER_LOCK_FILENAME,
  ProjectsControllerLockError,
  resolveProjectsControllerLockPath,
} from '../../src/main/projects/socket-lock.ts'

const scratchDirs: string[] = []
const spawnedPids: number[] = []

function makeRoot() {
  const agentDir = mkdtempSync(join(tmpdir(), 'vela-ctrl-lock-'))
  scratchDirs.push(agentDir)
  return resolveProjectsRootLayout({ agentDir, env: {} })
}

afterEach(() => {
  while (spawnedPids.length > 0) {
    const pid = spawnedPids.pop()!
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // Already exited.
    }
  }
  while (scratchDirs.length > 0) {
    const dir = scratchDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Projects single-controller PID lock (socket-lock)', () => {
  test('acquires 0600 controller lock, blocks live contender with actionable PID info, tolerates legacy socketPath lockfiles, and releases idempotently', async () => {
    const root = makeRoot()
    expect(resolveProjectsControllerLockPath(root)).toBe(
      join(root.agentDir, PROJECTS_CONTROLLER_LOCK_FILENAME),
    )

    expect((await inspectProjectsControllerLock(root)).state).toBe('free')

    const lock = await acquireProjectsControllerLock(root, {
      owner: 'desktop',
    })
    expect(lock.isHeld()).toBe(true)
    expect(lock.info.pid).toBe(process.pid)
    expect(lock.info.owner).toBe('desktop')
    expect('socketPath' in lock.info).toBe(false)
    expect(statSync(root.agentDir).mode & 0o777).toBe(PRIVATE_DIR_MODE)
    expect(statSync(lock.lockPath).mode & 0o777).toBe(PRIVATE_FILE_MODE)

    const inspected = await inspectProjectsControllerLock(root)
    expect(inspected.state).toBe('live')
    expect(inspected.info?.pid).toBe(process.pid)
    expect(inspected.info?.owner).toBe('desktop')

    // Even if mtime is backdated hours into the past, a live PID lock is NEVER stolen!
    const longAgo = new Date(Date.now() - 3_600_000)
    utimesSync(lock.lockPath, longAgo, longAgo)

    let caught: unknown
    try {
      await acquireProjectsControllerLock(root, { owner: 'bridge' })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ProjectsControllerLockError)
    const lockErr = caught as ProjectsControllerLockError
    expect(lockErr.code).toBe('LOCK_HELD')
    expect(lockErr.holder?.pid).toBe(process.pid)
    expect(lockErr.holder?.owner).toBe('desktop')
    expect(lockErr.message).toContain(`pid=${process.pid}`)
    expect(lockErr.message).toContain('owner="desktop"')

    // Release is token-verified and idempotent; leaves zero leftover lockfiles.
    expect(await lock.release()).toBe(true)
    expect(lock.isHeld()).toBe(false)
    expect(await lock.release()).toBe(false)
    expect(existsSync(lock.lockPath)).toBe(false)
    expect(readdirSync(root.agentDir)).toEqual([])
  })

  test('reclaims dead-PID lock cleanly using real child process lifecycle', async () => {
    const root = makeRoot()
    const child = spawn(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 30000)'],
      {
        stdio: 'ignore',
      },
    )
    const childPid = child.pid!
    spawnedPids.push(childPid)

    // Write a legacy lock (including socketPath) owned by the live child process.
    const lockPath = resolveProjectsControllerLockPath(root)
    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: childPid,
        token: 'child-token',
        owner: 'bridge',
        socketPath: join(root.agentDir, 'projects.sock'),
        acquiredAt: Date.now() - 60_000,
        hostname: 'localhost',
      }),
      { mode: 0o600 },
    )

    // While child is alive, acquisition MUST fail loudly with child's PID.
    expect((await inspectProjectsControllerLock(root)).state).toBe('live')
    await expect(
      acquireProjectsControllerLock(root, { owner: 'desktop' }),
    ).rejects.toThrow(new RegExp(`pid=${childPid}`))

    // Kill child and wait for exit -> lock becomes stale_dead_pid and is reclaimed cleanly.
    const exited = new Promise<void>((resolveExit) => {
      child.once('exit', () => resolveExit())
    })
    child.kill('SIGKILL')
    await exited

    expect((await inspectProjectsControllerLock(root)).state).toBe(
      'stale_dead_pid',
    )
    const reclaimed = await acquireProjectsControllerLock(root, {
      owner: 'desktop',
    })
    expect(reclaimed.info.pid).toBe(process.pid)
    expect(reclaimed.info.owner).toBe('desktop')
    await reclaimed.release()
    expect(readdirSync(root.agentDir)).toEqual([])
  })

  test('handles corrupt locks, symlink/hardlink attacks, and token-mismatched release safely', async () => {
    const root = makeRoot()
    const lockPath = resolveProjectsControllerLockPath(root)

    // Fresh corrupt lock fails loudly with LOCK_CORRUPT instead of silently stealing.
    writeFileSync(lockPath, '{partial', { mode: 0o600 })
    expect((await inspectProjectsControllerLock(root)).state).toBe('corrupt')
    await expect(
      acquireProjectsControllerLock(root, {
        owner: 'desktop',
        staleCorruptMs: 5_000,
        contentionWaitMs: 30,
      }),
    ).rejects.toThrow(/unreadable or mid-initialization/i)

    // Aged corrupt lock is cleanly reclaimed.
    const expired = new Date(Date.now() - 10_000)
    utimesSync(lockPath, expired, expired)
    const acquired = await acquireProjectsControllerLock(root, {
      owner: 'desktop',
      staleCorruptMs: 1_000,
    })

    // Simulate external replacement with a different token -> old handle's release MUST NOT unlink it.
    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        token: 'different-token',
        owner: 'replacement',
        acquiredAt: Date.now(),
      }),
      { mode: 0o600 },
    )
    expect(await acquired.release()).toBe(false)
    expect(existsSync(lockPath)).toBe(true)
    rmSync(lockPath, { force: true })

    // Symlink at lockfile path fails loudly.
    const outside = mkdtempSync(join(tmpdir(), 'vela-ctrl-out-'))
    scratchDirs.push(outside)
    const victim = join(outside, 'victim')
    writeFileSync(victim, 'keep')
    symlinkSync(victim, lockPath)
    await expect(acquireProjectsControllerLock(root)).rejects.toThrow(
      /symbolic link/i,
    )
    rmSync(lockPath, { force: true })

    // Hardlink at lockfile path fails loudly.
    linkSync(victim, lockPath)
    await expect(acquireProjectsControllerLock(root)).rejects.toThrow(
      /hard-linked/i,
    )
    rmSync(lockPath, { force: true })
  })

  test('concurrent same-process acquire race grants exactly one winner with zero leftover guard files', async () => {
    const root = makeRoot()
    const results = await Promise.allSettled([
      acquireProjectsControllerLock(root, { owner: 'desktop' }),
      acquireProjectsControllerLock(root, { owner: 'bridge' }),
      acquireProjectsControllerLock(root, { owner: 'cli' }),
    ])

    const fulfilled = results.filter((r) => r.status === 'fulfilled')
    const rejected = results.filter((r) => r.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(2)
    for (const failure of rejected) {
      expect(failure.reason).toBeInstanceOf(ProjectsControllerLockError)
      expect((failure.reason as ProjectsControllerLockError).code).toBe(
        'LOCK_HELD',
      )
    }

    await fulfilled[0]!.value.release()
    expect(readdirSync(root.agentDir)).toEqual([])
  })

  test('concurrent release() callers wait for unlink and mid-init wait honors full contentionWaitMs past 160ms', async () => {
    const root = makeRoot()
    const lock = await acquireProjectsControllerLock(root, { owner: 'desktop' })

    // Concurrent release() callers MUST both wait until the lockfile is actually unlinked.
    const [r1, r2] = await Promise.all([lock.release(), lock.release()])
    expect([r1, r2].sort()).toEqual([false, true])
    expect(existsSync(lock.lockPath)).toBe(false)
    expect(lock.isHeld()).toBe(false)

    // Mid-init empty/corrupt lock waits past 160ms (would have cut off early at 8*20ms before fix)
    // and succeeds cleanly if the file disappears at 200ms within contentionWaitMs=400ms.
    const lockPath = resolveProjectsControllerLockPath(root)
    writeFileSync(lockPath, '{', { mode: 0o600 })
    const timer = setTimeout(() => {
      rmSync(lockPath, { force: true })
    }, 200)
    try {
      const acquired = await acquireProjectsControllerLock(root, {
        owner: 'bridge',
        staleCorruptMs: 5_000,
        contentionWaitMs: 450,
      })
      expect(acquired.info.owner).toBe('bridge')
      await acquired.release()
    } finally {
      clearTimeout(timer)
    }

    // If still unreadable after full contentionWaitMs, throws LOCK_CORRUPT with mid-initialization detail.
    writeFileSync(lockPath, '{', { mode: 0o600 })
    const started = Date.now()
    await expect(
      acquireProjectsControllerLock(root, {
        owner: 'bridge',
        staleCorruptMs: 5_000,
        contentionWaitMs: 220,
      }),
    ).rejects.toThrow(/unreadable or mid-initialization/i)
    expect(Date.now() - started).toBeGreaterThanOrEqual(190)
    rmSync(lockPath, { force: true })
  })
})
