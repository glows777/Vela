import { afterEach, expect, test } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fakeLark } from '../../../../../test/support/lark.ts'
import {
  acquireLarkPidLock,
  LARK_PID_FILENAME,
  runLarkCommand,
} from '../../../src/cli/lark-command.ts'
import { silentLogger } from '../../../src/shared/logger.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeDir(prefix = 'vela-lark-cmd-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

async function seedStaleLock(lockPath: string): Promise<void> {
  const dead = Bun.spawn([process.execPath, '-e', 'process.exit(0)'])
  await dead.exited
  writeFileSync(
    lockPath,
    JSON.stringify({ pid: dead.pid, startedAt: new Date().toISOString() }),
    { mode: 0o600 },
  )
}

test('acquireLarkPidLock enforces 0600 single-instance lock and reclaims stale dead PIDs', async () => {
  const dir = makeDir()
  const lockPath = join(dir, LARK_PID_FILENAME)
  const release = acquireLarkPidLock(dir)
  try {
    expect(existsSync(lockPath)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(lockPath).mode & 0o777).toBe(0o600)
    }
    expect(JSON.parse(readFileSync(lockPath, 'utf8')).pid).toBe(process.pid)
    expect(() => acquireLarkPidLock(dir)).toThrow(
      `Another vela lark instance is already running for ${dir} (pid ${process.pid})`,
    )
  } finally {
    release()
  }
  expect(existsSync(lockPath)).toBe(false)

  // Stale lock holding an already-exited PID is reclaimed atomically.
  await seedStaleLock(lockPath)
  const reclaimed = acquireLarkPidLock(dir)
  try {
    expect(JSON.parse(readFileSync(lockPath, 'utf8')).pid).toBe(process.pid)
  } finally {
    reclaimed()
  }
  expect(existsSync(lockPath)).toBe(false)
})

test('runLarkCommand fails loudly when unconfigured and releases lark.pid', async () => {
  const dir = makeDir()
  await expect(
    runLarkCommand({
      agentDir: dir,
      hostEnv: {},
      logger: silentLogger,
      registerSignalHandlers: false,
    }),
  ).rejects.toThrow('Lark is not configured')
  expect(existsSync(join(dir, LARK_PID_FILENAME))).toBe(false)
})

test('runLarkCommand holds lark.pid, rejects duplicate instances, reloads config.json, and exits cleanly on abort', async () => {
  const dir = makeDir()
  writeFileSync(
    join(dir, 'config.json'),
    JSON.stringify({
      lark: {
        appId: 'cli_test',
        appSecret: 'sec_test',
        owners: ['ou_owner'],
        chats: ['oc_initial'],
      },
    }),
  )
  const fake = fakeLark()
  const controller = new AbortController()
  const ready = Promise.withResolvers<{ pid: number; agentDir: string }>()
  let startCount = 0
  const baseStart = fake.transport.start
  const reloaded = Promise.withResolvers<void>()
  fake.transport.start = async (onMsg, onAction) => {
    startCount++
    await baseStart(onMsg, onAction)
    if (startCount >= 2) reloaded.resolve()
  }

  const running = runLarkCommand({
    agentDir: dir,
    hostEnv: { VELA_MODEL: 'mock' },
    logger: silentLogger,
    transport: fake.transport,
    configPollMs: 40,
    registerSignalHandlers: false,
    signal: controller.signal,
    onReady: (info) => ready.resolve(info),
  })

  const info = await ready.promise
  expect(info).toEqual({ pid: process.pid, agentDir: dir })
  expect(existsSync(join(dir, LARK_PID_FILENAME))).toBe(true)

  // A second instance against the same agentDir is rejected immediately.
  await expect(
    runLarkCommand({
      agentDir: dir,
      hostEnv: { VELA_MODEL: 'mock' },
      logger: silentLogger,
      transport: fake.transport,
      registerSignalHandlers: false,
    }),
  ).rejects.toThrow('Another vela lark instance is already running')

  // Editing config.json triggers hot config watcher reload.
  writeFileSync(
    join(dir, 'config.json'),
    JSON.stringify({
      lark: {
        appId: 'cli_test_v2',
        appSecret: 'sec_test',
        owners: ['ou_owner'],
        chats: ['oc_initial', 'oc_added'],
      },
    }),
  )
  await Promise.race([
    reloaded.promise,
    new Promise<never>((_, reject) =>
      setTimeout(
        () => reject(new Error('Timed out waiting for config reload')),
        5000,
      ),
    ),
  ])

  controller.abort()
  expect(await running).toBe(0)
  expect(existsSync(join(dir, LARK_PID_FILENAME))).toBe(false)
})

test('vela lark --help prints usage and exits 0 without creating database or pid files', () => {
  const dir = makeDir()
  const entry = resolve(import.meta.dir, '../../../src/cli/main.ts')
  const proc = Bun.spawnSync([process.execPath, entry, 'lark', '--help'], {
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      VELA_TEST_ROOT: dir,
      VELA_DIR: join(dir, 'data'),
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  expect(proc.exitCode, proc.stderr.toString()).toBe(0)
  expect(proc.stdout.toString()).toContain('vela lark')
  expect(existsSync(join(dir, 'data', 'vela.db'))).toBe(false)
  expect(existsSync(join(dir, 'data', LARK_PID_FILENAME))).toBe(false)
})

test('concurrent stale lark.pid reclamation allows strictly one winner across OS processes', async () => {
  const larkCmdPath = resolve(
    import.meta.dir,
    '../../../src/cli/lark-command.ts',
  )
  const script = `
    import { createInterface } from 'node:readline';
    import { acquireLarkPidLock } from ${JSON.stringify(larkCmdPath)};
    const dir = process.argv[1];
    const rl = createInterface({ input: process.stdin });
    const lines = rl[Symbol.asyncIterator]();
    console.log('READY');
    await lines.next();
    try {
      const release = acquireLarkPidLock(dir);
      console.log('ACQUIRED:' + process.pid);
      // Hold lock until parent closes stdin after observing all contenders settle.
      await lines.next();
      release();
    } catch (err) {
      console.log('REJECTED:' + (err instanceof Error ? err.message : String(err)));
      process.exit(2);
    }
  `

  async function nextLine(
    reader: { read(): Promise<{ value?: Uint8Array; done: boolean }> },
    state: { buf: string },
  ): Promise<string> {
    const decoder = new TextDecoder()
    for (;;) {
      const nl = state.buf.indexOf('\n')
      if (nl >= 0) {
        const line = state.buf.slice(0, nl).trim()
        state.buf = state.buf.slice(nl + 1)
        return line
      }
      const { value, done } = await reader.read()
      if (value) state.buf += decoder.decode(value, { stream: true })
      if (done) {
        const rest = state.buf.trim()
        state.buf = ''
        return rest
      }
    }
  }

  for (let round = 0; round < 3; round++) {
    const dir = makeDir(`vela-lark-race-${round}-`)
    const lockPath = join(dir, LARK_PID_FILENAME)
    await seedStaleLock(lockPath)

    const procs = Array.from({ length: 8 }, () =>
      Bun.spawn([process.execPath, '-e', script, dir], {
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
      }),
    )
    const readers = procs.map((p) => ({
      proc: p,
      reader: p.stdout.getReader(),
      state: { buf: '' },
      stderr: new Response(p.stderr).text(),
    }))
    try {
      // Wait for all 8 processes to finish module load before releasing the barrier.
      await Promise.all(
        readers.map(async (item) => {
          const line = await nextLine(item.reader, item.state)
          if (line !== 'READY') {
            item.proc.kill('SIGKILL')
            throw new Error(
              `Expected READY, got ${JSON.stringify(line)}: ${await item.stderr}`,
            )
          }
        }),
      )
      for (const item of readers) {
        item.proc.stdin.write('GO\n')
        await item.proc.stdin.flush()
      }
      const outcomes = await Promise.all(
        readers.map(async (item) => ({
          pid: item.proc.pid,
          line: await nextLine(item.reader, item.state),
        })),
      )
      // Release winner only after all 8 contenders have reported their outcome.
      for (const item of readers) {
        item.proc.stdin.end()
      }
      await Promise.all(readers.map((item) => item.proc.exited))

      const winners = outcomes.filter((r) => r.line.startsWith('ACQUIRED:'))
      const losers = outcomes.filter((r) => r.line.startsWith('REJECTED:'))
      expect(winners, JSON.stringify(outcomes)).toHaveLength(1)
      expect(losers, JSON.stringify(outcomes)).toHaveLength(7)
      for (const loser of losers) {
        expect(loser.line).toContain(`pid ${winners[0]!.pid}`)
      }
      expect(existsSync(lockPath)).toBe(false)
    } finally {
      for (const item of readers) {
        try {
          item.proc.stdin.end()
        } catch {}
        try {
          item.reader.releaseLock()
        } catch {}
        if (item.proc.exitCode === null) {
          item.proc.kill('SIGKILL')
          await item.proc.exited
        }
      }
    }
  }
}, 20_000)
