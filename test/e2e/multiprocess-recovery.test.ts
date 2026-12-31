import { expect, test } from 'bun:test'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openCliRuntime } from '../../packages/vela/src/cli/runtime-client.ts'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'
import { isPidAlive } from '../../packages/vela/src/shared/process.ts'
import { tempDir } from '../support/vela.ts'

const fixture = fileURLToPath(
  new URL('../fixtures/recovery/live-owner-process.ts', import.meta.url),
)

interface OwnerReady {
  pid: number
  runSessionId: string
  jobSessionId: string
  runId: string
  runOwnerToken: string
  jobId: string
  jobOwnerToken: string
  bgPid: number
}

interface PeerResult {
  pid: number
  recovery: {
    interruptedJobs: string[]
    recoveredRuns: string[]
    requeuedInboxRuns: string[]
    wokenSessions: string[]
  }
  reply?: string
}

async function readPrefixedLine<T>(
  stream: ReadableStream<Uint8Array>,
  prefix: string,
  stderrPromise: Promise<string>,
  timeoutMs = 15_000,
): Promise<T> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  const deadline = setTimeout(() => {
    void reader.cancel()
  }, timeoutMs)
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (value) buf += decoder.decode(value, { stream: true })
      const line = buf.split('\n').find((item) => item.startsWith(prefix))
      if (line) return JSON.parse(line.slice(prefix.length)) as T
      if (done) {
        const stderr = await stderrPromise
        throw new Error(
          `Process ended before ${prefix}. stdout=${JSON.stringify(buf)} stderr=${JSON.stringify(stderr)}`,
        )
      }
    }
  } finally {
    clearTimeout(deadline)
    reader.releaseLock()
  }
}

test('concurrent OS processes sharing VELA_DIR do not kill live runs or jobs, and recover immediately after SIGKILL', async () => {
  const root = tempDir('vela-mp-recovery-')
  const agentDir = join(root.path, 'agent')
  const cwd = join(root.path, 'work')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(cwd, { recursive: true })

  const env = {
    PATH: process.env.PATH,
    HOME: root.path,
    TMPDIR: process.env.TMPDIR,
    VELA_TEST_ROOT: root.path,
  }

  let ownerProc: Bun.Subprocess<'ignore', 'pipe', 'pipe'> | undefined
  let bgPid = 0
  try {
    // 1. Start Process 1 holding a live running turn + live background job in shared vela.db.
    ownerProc = Bun.spawn([process.execPath, fixture, 'owner', agentDir, cwd], {
      cwd,
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const ownerStderr = new Response(ownerProc.stderr).text()
    const ready = await readPrefixedLine<OwnerReady>(
      ownerProc.stdout,
      'READY:',
      ownerStderr,
    )
    bgPid = ready.bgPid
    expect(ready.pid).toBeGreaterThan(0)
    expect(ready.pid).not.toBe(process.pid)
    expect(ready.runOwnerToken.split(':')[1]).toBe(String(ready.pid))
    expect(ready.jobOwnerToken.split(':')[1]).toBe(String(ready.pid))
    expect(isPidAlive(ready.pid)).toBe(true)

    // 2. Start Process 2 concurrently against the same VELA_DIR, run recover() + its own turn.
    const peerProc = Bun.spawn(
      [process.execPath, fixture, 'peer', agentDir, cwd],
      { cwd, env, stdout: 'pipe', stderr: 'pipe' },
    )
    const peerStderr = new Response(peerProc.stderr).text()
    const peer = await readPrefixedLine<PeerResult>(
      peerProc.stdout,
      'RESULT:',
      peerStderr,
    )
    expect(await peerProc.exited, await peerStderr).toBe(0)
    expect(peer.pid).not.toBe(ready.pid)
    expect(peer.recovery.recoveredRuns).toEqual([])
    expect(peer.recovery.interruptedJobs).toEqual([])
    expect(peer.reply).toBe('peer reply ok')

    // Process 1's active run and background job must remain completely untouched.
    const dbCheckLive = openDatabase({
      path: join(agentDir, 'vela.db'),
      readonly: true,
    })
    try {
      expect(
        dbCheckLive.get<{ status: string; owner_token: string }>(
          'SELECT status, owner_token FROM runs WHERE id = ?',
          ready.runId,
        ),
      ).toEqual({ status: 'running', owner_token: ready.runOwnerToken })
      expect(
        dbCheckLive.get<{ status: string }>(
          'SELECT status FROM background_jobs WHERE id = ?',
          ready.jobId,
        ),
      ).toEqual({ status: 'running' })
    } finally {
      dbCheckLive.close()
    }

    // 3. SIGKILL Process 1 and assert immediate recovery of its orphaned run and background job.
    ownerProc.kill('SIGKILL')
    await ownerProc.exited
    ownerProc = undefined
    expect(isPidAlive(ready.pid)).toBe(false)

    const recoverProc = Bun.spawn(
      [process.execPath, fixture, 'recover', agentDir, cwd],
      { cwd, env, stdout: 'pipe', stderr: 'pipe' },
    )
    const recoverStderr = new Response(recoverProc.stderr).text()
    const afterKill = await readPrefixedLine<PeerResult>(
      recoverProc.stdout,
      'RESULT:',
      recoverStderr,
    )
    expect(await recoverProc.exited, await recoverStderr).toBe(0)
    expect(afterKill.recovery.interruptedJobs).toContain(ready.jobId)
    expect(afterKill.recovery.recoveredRuns).toContain(ready.runId)

    const dbAfterKill = openDatabase({
      path: join(agentDir, 'vela.db'),
      readonly: true,
    })
    try {
      expect(
        dbAfterKill.get<{ status: string }>(
          'SELECT status FROM background_jobs WHERE id = ?',
          ready.jobId,
        ),
      ).toEqual({ status: 'interrupted' })
      expect(
        dbAfterKill.get<{ status: string }>(
          'SELECT status FROM runs WHERE id = ?',
          ready.runId,
        )?.status,
      ).not.toBe('running')
    } finally {
      dbAfterKill.close()
    }
  } finally {
    if (ownerProc && ownerProc.exitCode === null) {
      ownerProc.kill('SIGKILL')
      await ownerProc.exited
    }
    if (bgPid > 0) {
      try {
        process.kill(-bgPid, 'SIGKILL')
      } catch {}
      try {
        process.kill(bgPid, 'SIGKILL')
      } catch {}
    }
    root.cleanup()
  }
}, 30_000)

test('concurrent cold-start OS processes initialize a brand-new VELA_DIR without SQLITE_BUSY or spurious backups', async () => {
  const root = tempDir('vela-mp-coldstart-')
  const agentDir = join(root.path, 'agent')
  const cwd = join(root.path, 'work')
  mkdirSync(cwd, { recursive: true })

  const cliEntry = fileURLToPath(
    new URL('../../packages/vela/src/cli/main.ts', import.meta.url),
  )
  const env = {
    PATH: process.env.PATH,
    HOME: root.path,
    TMPDIR: process.env.TMPDIR,
    VELA_TEST_ROOT: root.path,
    VELA_DIR: agentDir,
    VELA_MODEL: 'mock',
  }

  try {
    const procs = Array.from({ length: 6 }, (_, index) =>
      Bun.spawn(
        [process.execPath, cliEntry, '-p', `concurrent cold start ${index}`],
        { cwd, env, stdout: 'pipe', stderr: 'pipe' },
      ),
    )
    const results = await Promise.all(
      procs.map(async (proc) => {
        const [exitCode, stdout, stderr] = await Promise.all([
          proc.exited,
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ])
        return { exitCode, stdout, stderr }
      }),
    )

    for (const [index, result] of results.entries()) {
      expect(
        result.exitCode,
        `process ${index} failed: stderr=${JSON.stringify(result.stderr)} stdout=${JSON.stringify(result.stdout)}`,
      ).toBe(0)
      expect(result.stdout.trim().length).toBeGreaterThan(0)
    }

    const db = openDatabase({
      path: join(agentDir, 'vela.db'),
      readonly: true,
    })
    try {
      const count = db.get<{ n: number }>('SELECT COUNT(*) AS n FROM sessions')
      expect(count?.n).toBe(6)
    } finally {
      db.close()
    }

    const { readdirSync } = await import('node:fs')
    const leftovers = readdirSync(agentDir).filter(
      (name) => name.includes('.bak-') || name.endsWith('.tmp'),
    )
    expect(leftovers).toEqual([])
  } finally {
    root.cleanup()
  }
}, 30_000)

test('openCliRuntime runs crash recovery for dead CLI runs and background jobs while excluding Lark sessions', async () => {
  const root = tempDir('vela-cli-open-recover-')
  const agentDir = join(root.path, 'agent')
  const cwd = join(root.path, 'work')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(cwd, { recursive: true })

  const env = {
    PATH: process.env.PATH,
    HOME: root.path,
    TMPDIR: process.env.TMPDIR,
    VELA_TEST_ROOT: root.path,
    VELA_MODEL: 'mock',
  }

  let ownerProc: Bun.Subprocess<'ignore', 'pipe', 'pipe'> | undefined
  let bgPid = 0
  try {
    ownerProc = Bun.spawn([process.execPath, fixture, 'owner', agentDir, cwd], {
      cwd,
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const ownerStderr = new Response(ownerProc.stderr).text()
    const ready = await readPrefixedLine<OwnerReady>(
      ownerProc.stdout,
      'READY:',
      ownerStderr,
    )
    bgPid = ready.bgPid

    // SIGKILL the owning CLI process so its run and background job are orphaned.
    ownerProc.kill('SIGKILL')
    await ownerProc.exited
    ownerProc = undefined
    expect(isPidAlive(ready.pid)).toBe(false)

    // Seed a dead-PID Lark-bound running turn to verify CLI startup recovery preserves ignoredChannels: ['lark'].
    const seedDb = openDatabase({ path: join(agentDir, 'vela.db') })
    const larkSessionId = 'lark-ignored-session'
    const larkRunId = 'lark-ignored-run'
    const larkOwnerToken = `dead:${ready.pid}:lark`
    const now = new Date().toISOString()
    try {
      seedDb.run(
        `INSERT INTO sessions (id, kind, state, created_at, updated_at) VALUES (?, 'hub', 'running', ?, ?)`,
        larkSessionId,
        now,
        now,
      )
      seedDb.run(
        `INSERT INTO channel_bindings (id, channel, kind, external_id, session_id, enabled, created_at, updated_at)
         VALUES ('lark:oc_ignored', 'lark', 'group', 'oc_ignored', ?, 1, ?, ?)`,
        larkSessionId,
        now,
        now,
      )
      seedDb.run(
        `INSERT INTO runs (id, session_id, driver, trigger, status, owner_token, started_at, updated_at)
         VALUES (?, ?, 'vela', 'channel', 'running', ?, ?, ?)`,
        larkRunId,
        larkSessionId,
        larkOwnerToken,
        now,
        now,
      )
    } finally {
      seedDb.close()
    }

    // Reopening the persistent CLI runtime must recover dead CLI runs/jobs automatically without touching Lark.
    const runtime = await openCliRuntime({
      agentDir,
      hostEnv: env,
    })
    try {
      await runtime.waitForIdle()
    } finally {
      await runtime.dispose()
    }

    const dbAfter = openDatabase({
      path: join(agentDir, 'vela.db'),
      readonly: true,
    })
    try {
      expect(
        dbAfter.get<{ status: string }>(
          'SELECT status FROM background_jobs WHERE id = ?',
          ready.jobId,
        ),
      ).toEqual({ status: 'interrupted' })
      expect(
        dbAfter.get<{ count: number }>(
          `SELECT COUNT(*) AS count FROM inbox_events WHERE session_id = ? AND source = 'job'`,
          ready.jobSessionId,
        )?.count,
      ).toBeGreaterThanOrEqual(1)
      expect(
        dbAfter.get<{ status: string; owner_token: string | null }>(
          'SELECT status, owner_token FROM runs WHERE id = ?',
          ready.runId,
        )?.owner_token,
      ).not.toBe(ready.runOwnerToken)
      // Lark session run remains completely untouched by CLI recovery.
      expect(
        dbAfter.get<{ status: string; owner_token: string | null }>(
          'SELECT status, owner_token FROM runs WHERE id = ?',
          larkRunId,
        ),
      ).toEqual({ status: 'running', owner_token: larkOwnerToken })
    } finally {
      dbAfter.close()
    }
  } finally {
    if (ownerProc && ownerProc.exitCode === null) {
      ownerProc.kill('SIGKILL')
      await ownerProc.exited
    }
    if (bgPid > 0) {
      try {
        process.kill(-bgPid, 'SIGKILL')
      } catch {}
      try {
        process.kill(bgPid, 'SIGKILL')
      } catch {}
    }
    root.cleanup()
  }
}, 30_000)
