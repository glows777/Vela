import { expect, test } from 'bun:test'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { isPidAlive } from '../../packages/vela/src/daemon/probe.ts'
import { createRun, finishRun } from '../support/managed-run.ts'

const root = resolve(import.meta.dir, '../..')
const entry = join(root, 'packages/vela/src/cli/main.ts')
const launcher = join(root, 'packages/vela/src/daemon/launcher.ts')
const resources = join(root, 'test/support/managed-run.ts')

async function run(source: string, ...args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'runner-'))
  try {
    const file = join(dir, 'case.test.ts')
    writeFileSync(file, source)
    const child = Bun.spawn(
      [process.execPath, 'scripts/test.ts', 'all', file, ...args],
      {
        cwd: root,
        env: {
          ...process.env,
          FORCE_COLOR: '1',
          VELA_LIVE: '1',
          OPENAI_API_KEY: 'fixture',
          OPENAI_KEY: 'fixture',
          LARK_APP_SECRET: 'fixture',
          VELA_DAEMON_SOCKET: join(dir, 'foreign.sock'),
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'test.inherited',
          GIT_CONFIG_VALUE_0: 'true',
        },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      child.stdout.text(),
      child.stderr.text(),
    ])
    const output = stdout + stderr
    const runRoot = output.match(/\[vela-test\] root=(\S+)/)?.[1]
    expect(runRoot, output).toBeTruthy()
    expect(existsSync(runRoot!), output).toBe(false)
    return { code, output }
  } finally {
    rmSync(dir, { recursive: true })
  }
}

test('bare Bun and IDE file runs stop before loading a fixture or a custom preload', () => {
  const dir = mkdtempSync(join(tmpdir(), 'guard probe-'))
  try {
    const file = join(dir, 'probe.test.ts')
    const marker = join(dir, 'loaded')
    const preload = join(dir, 'preload.ts')
    const write = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'loaded')`
    writeFileSync(
      file,
      `import {test} from 'bun:test'; ${write}; test('probe', () => {})`,
    )
    writeFileSync(preload, write)
    for (const cwd of [
      root,
      join(root, 'packages/vela'),
      join(root, 'apps/desktop'),
    ]) {
      for (const args of [
        [file],
        ['--preload', preload, file, '-t', 'probe'],
      ]) {
        const result = Bun.spawnSync(
          [process.execPath, '--no-env-file', 'test', ...args],
          {
            cwd,
            env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir },
          },
        )
        expect(result.exitCode).not.toBe(0)
        expect(result.stderr.toString()).toContain('bun run test ')
        expect(result.stderr.toString()).toContain('probe.test.ts')
        expect(existsSync(marker)).toBe(false)
      }
    }
  } finally {
    rmSync(dir, { recursive: true })
  }
})

test('Bun value flags stay paired and the IDE receives the current report', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'preload-'))
  try {
    const preload = join(dir, 'setup.ts')
    const report = join(dir, 'results.xml')
    writeFileSync(preload, `process.env.PROBE = 'loaded'`)
    const { code, output } = await run(
      `import {test,expect} from 'bun:test'; test('probe', () => expect(process.env.PROBE).toBe('loaded'))`,
      '--timeout',
      '10000',
      '--preload',
      preload,
      '--max-concurrency',
      '2',
      '--test-name-pattern',
      'probe',
      '--reporter',
      'junit',
      '--reporter-outfile',
      report,
    )
    expect(code, output).toBe(0)
    expect(await Bun.file(report).text()).toContain('name="probe"')
  } finally {
    rmSync(dir, { recursive: true })
  }
})

test('the Bun child starts with an isolated home, temp, Git and Vela state', async () => {
  const { code, output } = await run(
    `
    import { test, expect } from 'bun:test'
    import { homedir, tmpdir } from 'node:os'
    test('startup', () => {
      const env = process.env
      expect(homedir()).toBe(env.HOME)
      expect(tmpdir()).toBe(env.TMPDIR)
      expect(env.VELA_TEST_RUN_ID).toBeTruthy()
      for (const key of ['HOME','TMPDIR','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_DATA_HOME','XDG_RUNTIME_DIR','XDG_STATE_HOME','GIT_CONFIG_GLOBAL','VELA_DIR'])
        expect(env[key]).toStartWith(env.VELA_TEST_ROOT + '/')
      expect(env.GIT_CONFIG_NOSYSTEM).toBe('1')
      expect(env.GIT_CONFIG_COUNT).toBeUndefined()
      expect(env.VELA_DAEMON_SOCKET).toBeUndefined()
      for (const key of ['VELA_LIVE','OPENAI_API_KEY','OPENAI_KEY','LARK_APP_SECRET'])
        expect(env[key]).toBeUndefined()
    })
  `,
    '-t',
    'startup',
  )
  expect(code, output).toBe(0)
})

test('closed SQLite statements release WAL and SHM before the next test', async () => {
  const { code, output } = await run(`
    import { test, expect } from 'bun:test'
    import { DatabaseSync } from 'node:sqlite'
    import { existsSync } from 'node:fs'
    import { join } from 'node:path'
    const file = join(process.env.HOME, 'probe.db')
    test('write', () => {
      const db = new DatabaseSync(file)
      db.exec('PRAGMA journal_mode=WAL; CREATE TABLE records(value)')
      db.prepare('INSERT INTO records VALUES(?)').run(1)
      expect(db.prepare('SELECT * FROM records').get().value).toBe(1)
      expect(existsSync(file+'-wal')).toBe(true)
      db.close()
    })
    test('released', () => {
      expect(existsSync(file)).toBe(true)
      expect(existsSync(file+'-wal')).toBe(false)
      expect(existsSync(file+'-shm')).toBe(false)
    })
  `)
  expect(code, output).toBe(0)
})

test('explicit empty files and unmatched filters fail', async () => {
  const empty = await run('')
  expect(empty.code).not.toBe(0)
  expect(empty.output).toContain('No runnable tests matched')
  const filtered = await run(
    `import {test} from 'bun:test'; test('present', () => {})`,
    '-t',
    'absent',
  )
  expect(filtered.code).not.toBe(0)
  expect(filtered.output).toContain('absent')
})

test('a mismatched endpoint preserves both the case and the unrelated directory', async () => {
  const run = createRun()
  const other = createRun()
  try {
    const dir = mkdtempSync(join(run.root, 'cases', 't-'))
    const agentDir = join(dir, 'home')
    mkdirSync(agentDir)
    const socketPath = join(other.root, 'untouched')
    writeFileSync(socketPath, 'fixture')
    writeFileSync(
      join(dir, 'record.json'),
      JSON.stringify({
        runId: run.runId,
        test: 'mismatch',
        createdAt: import.meta.path,
        inode: lstatSync(dir).ino,
        agentDir,
        agentInode: lstatSync(agentDir).ino,
        tempDirs: [dir, agentDir],
        socketPath,
      }),
    )
    const reports: string[] = []
    expect(await finishRun(run, (line) => reports.push(line))).toBe(1)
    expect(JSON.parse(reports[0]!)).toMatchObject({
      leak: true,
      reclaimed: false,
    })
    expect(existsSync(agentDir)).toBe(true)
    expect(await Bun.file(socketPath).text()).toBe('fixture')
  } finally {
    rmSync(run.root, { recursive: true })
    rmSync(other.root, { recursive: true })
  }
})

test('a failed test stop fails the run even after verified recovery of a long-path daemon', async () => {
  const { code, output } = await run(`
    import { test, spyOn } from 'bun:test'
    import * as launcher from ${JSON.stringify(launcher)}
    import { withTestResources } from ${JSON.stringify(resources)}
    test('stop fault', () => withTestResources('stop fault', import.meta.path, async ({env, agentDir, observe}) => {
      const child = Bun.spawn([process.execPath, ${JSON.stringify(entry)}, 'daemon', 'start'], { cwd: agentDir, env, stderr: 'inherit' })
      if (await child.exited !== 0) throw Error('Test daemon failed to start')
      observe()
      spyOn(launcher, 'stopDaemon').mockRejectedValue(new Error('injected stop failure'))
    }, 'long'.repeat(30)), 20000)
  `)
  expect(code, output).not.toBe(0)
  expect(output).toContain('injected stop failure')
  const line = output.split('\n').find((line) => line.startsWith('{"leak":'))
  expect(line, output).toBeTruthy()
  const { record, reclaimed } = JSON.parse(line!)
  expect(reclaimed, output).toBe(true)
  expect(record.test).toBe('stop fault')
  expect(record.createdAt).toEndWith('case.test.ts')
  expect(record.instanceId).toBeTruthy()
  expect(record.pid).toBeGreaterThan(0)
  expect(isPidAlive(record.pid)).toBe(false)
  expect(record.socketPath).not.toStartWith(record.tempDirs[0])
  for (const path of [...record.tempDirs, record.socketPath])
    expect(existsSync(path)).toBe(false)
}, 30000)

test('dead Codex app-server-daemon records do not block run cleanup or recoverRuns, while a live Codex PID preserves scratch (#1191)', async () => {
  const spawnExitedPid = () => {
    const child = Bun.spawnSync([process.execPath, '-e', 'process.exit(0)'])
    expect(child.exitCode).toBe(0)
    expect(child.pid).toBeGreaterThan(1)
    return child.pid
  }
  const deadDaemonPid = spawnExitedPid()
  const deadUpdaterPid = spawnExitedPid()

  // 1. Dead PIDs + empty flock daemon.lock inside <CODEX_HOME>/app-server-daemon reclaim cleanly.
  const deadRun = createRun()
  try {
    for (const codexHomeName of ['.codex', 'codex-home']) {
      const codexDaemonDir = join(
        deadRun.root,
        'tmp',
        'live-herdr',
        codexHomeName,
        'app-server-daemon',
      )
      mkdirSync(codexDaemonDir, { recursive: true })
      writeFileSync(join(codexDaemonDir, 'daemon.lock'), '')
      writeFileSync(join(codexDaemonDir, 'daemon-updater.lock'), '')
      writeFileSync(
        join(codexDaemonDir, 'daemon.pid'),
        JSON.stringify({ pid: deadDaemonPid }),
      )
      writeFileSync(
        join(codexDaemonDir, 'daemon-updater.pid'),
        JSON.stringify({ pid: deadUpdaterPid }),
      )
    }
    const reports: string[] = []
    const leaks = await finishRun(deadRun, (line) => reports.push(line))
    // Leftover tmp/live-herdr counts as 1 tmp leftover on the failing run,
    // but releaseLegacy must NOT fail with Unresolved daemon launch, and root is removed.
    expect(leaks).toBe(1)
    expect(reports.some((line) => line.includes('reclaimed":false'))).toBe(
      false,
    )
    expect(existsSync(deadRun.root)).toBe(false)
  } finally {
    rmSync(deadRun.root, { recursive: true, force: true })
  }

  // 2. Next-run supervisor recovery (`recoverRuns`) reclaims an abandoned run with dead Codex records
  // inside a fixture-private TMPDIR registry (safe under both `-t` filtered runs and `--parallel=4`).
  const regTmp = mkdtempSync(join(tmpdir(), 'codex-reg-'))
  const regEnv = { ...process.env, TMPDIR: regTmp }
  let crashedRoot = ''
  try {
    const crashedOwner = Bun.spawnSync(
      [
        process.execPath,
        '-e',
        `
          import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
          import { join } from 'node:path';
          import { createRun } from './test/support/managed-run.ts';
          import { recoverRuns, registerRun } from './test/support/run-registry.ts';
          await recoverRuns();
          const run = createRun();
          try {
            registerRun(run);
            const dir = join(run.root, 'tmp', 'live-herdr', 'home', '.codex', 'app-server-daemon');
            mkdirSync(dir, { recursive: true });
            writeFileSync(join(dir, 'daemon.lock'), '');
            writeFileSync(join(dir, 'daemon.pid'), JSON.stringify({ pid: ${deadDaemonPid} }));
            writeFileSync(join(dir, 'daemon-updater.pid'), JSON.stringify({ pid: ${deadUpdaterPid} }));
            process.stdout.write(run.root);
          } catch (err) {
            rmSync(run.root, { recursive: true, force: true });
            throw err;
          }
        `,
      ],
      { cwd: root, env: regEnv },
    )
    expect(crashedOwner.exitCode).toBe(0)
    crashedRoot = crashedOwner.stdout.toString().trim()
    expect(crashedRoot.length).toBeGreaterThan(0)
    expect(existsSync(crashedRoot)).toBe(true)

    const nextSupervisor = Bun.spawnSync(
      [
        process.execPath,
        '-e',
        `
          import { recoverRuns } from './test/support/run-registry.ts';
          await recoverRuns();
        `,
      ],
      { cwd: root, env: regEnv },
    )
    expect(nextSupervisor.exitCode).toBe(0)
    expect(existsSync(crashedRoot)).toBe(false)
  } finally {
    if (crashedRoot) rmSync(crashedRoot, { recursive: true, force: true })
    rmSync(regTmp, { recursive: true, force: true })
  }

  // 3. A genuinely live PID inside .codex/app-server-daemon/daemon.pid preserves the run root.
  const liveRun = createRun()
  try {
    const codexDaemonDir = join(
      liveRun.root,
      'tmp',
      'live-herdr',
      'home',
      '.codex',
      'app-server-daemon',
    )
    mkdirSync(codexDaemonDir, { recursive: true })
    writeFileSync(join(codexDaemonDir, 'daemon.lock'), '')
    writeFileSync(
      join(codexDaemonDir, 'daemon.pid'),
      JSON.stringify({ pid: process.pid }),
    )
    const reports: string[] = []
    const leaks = await finishRun(liveRun, (line) => reports.push(line))
    expect(leaks).toBe(2)
    expect(
      reports.some(
        (line) =>
          line.includes('"reclaimed":false') &&
          line.includes(`Active Codex daemon ${process.pid}`),
      ),
    ).toBe(true)
    expect(existsSync(liveRun.root)).toBe(true)
  } finally {
    rmSync(liveRun.root, { recursive: true, force: true })
  }
})

test.skipIf(process.platform === 'win32')(
  'detached processes still referencing VELA_TEST_ROOT after subdir rmSync are caught, reclaimed, and fail the run',
  async () => {
    const markerDir = mkdtempSync(join(tmpdir(), 'detached-marker-'))
    const pidFile = join(markerDir, 'pid')
    try {
      const { code, output } = await run(`
        import { test } from 'bun:test'
        import { spawn } from 'node:child_process'
        import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
        import { join } from 'node:path'
        test('erased detached daemon', () => {
          const dir = join(process.env.TMPDIR!, 'erased-agent')
          mkdirSync(dir, { recursive: true })
          const child = spawn(
            process.execPath,
            ['-e', 'setInterval(() => {}, 10000)', '--agent-dir', dir],
            { detached: true, stdio: 'ignore' },
          )
          child.unref()
          writeFileSync(${JSON.stringify(pidFile)}, String(child.pid))
          // Deleting the subdir erases on-disk records before finishRun().
          rmSync(dir, { recursive: true, force: true })
        })
      `)
      expect(code, output).not.toBe(0)
      const leakedPid = Number(await Bun.file(pidFile).text())
      expect(leakedPid).toBeGreaterThan(1)
      expect(isPidAlive(leakedPid)).toBe(false)
      expect(output).toContain('"kind":"detached-process"')
      expect(output).toContain('"reclaimed":true')
      expect(output).not.toContain('leaks=0')
    } finally {
      rmSync(markerDir, { recursive: true, force: true })
    }
  },
  25_000,
)

const hasHc = Boolean(Bun.which('hc'))
const isolatedHerdrModule = join(root, 'test/support/isolated-herdr.ts')

test.skipIf(process.platform === 'win32' || !hasHc)(
  'leaked untracked and tracked herdr-core daemons inside VELA_TEST_ROOT are caught, reclaimed, and fail the run',
  async () => {
    // 1. Untracked accidental `hc ls` auto-bootstrap when a test clears HC_SOCKET
    const untracked = await run(`
      import { test } from 'bun:test'
      import { spawnSync } from 'node:child_process'
      test('untracked hc bootstrap', () => {
        const env = { ...process.env }
        delete env.HC_SOCKET
        const res = spawnSync('hc', ['ls', '--json'], { env, encoding: 'utf8', timeout: 10_000 })
        if (res.status !== 0) throw new Error(res.stderr || res.stdout)
      })
    `)
    expect(untracked.code, untracked.output).not.toBe(0)
    expect(untracked.output).toContain('"kind":"herdr-core"')
    expect(untracked.output).toContain('"reclaimed":true')
    expect(untracked.output).not.toContain('leaks=0')
    const untrackedLine = untracked.output
      .split('\n')
      .find((line) => line.includes('"kind":"herdr-core"'))
    expect(untrackedLine, untracked.output).toBeTruthy()
    const untrackedPid = JSON.parse(untrackedLine!).pid as number
    expect(untrackedPid).toBeGreaterThan(1)
    expect(isPidAlive(untrackedPid)).toBe(false)

    // 2. Tracked startIsolatedHerdrCore() where test fails to call stop() (e.g. crash/timeout)
    const tracked = await run(`
      import { test } from 'bun:test'
      import { startIsolatedHerdrCore } from ${JSON.stringify(isolatedHerdrModule)}
      test('tracked hc without stop', async () => {
        const core = await startIsolatedHerdrCore({ prefix: 'leak-hc-', createdAt: import.meta.path })
        if (!core) throw new Error('expected hc')
        core.hc(['run', '--bg', '--keep', '--', '/bin/sh', '-c', 'sleep 30'])
      })
    `)
    expect(tracked.code, tracked.output).not.toBe(0)
    expect(tracked.output).toContain('"kind":"herdr-core"')
    expect(tracked.output).toContain('"reclaimed":true')
    expect(tracked.output).not.toContain('leaks=0')
    const trackedLine = tracked.output
      .split('\n')
      .find((line) => line.includes('"kind":"herdr-core"'))
    expect(trackedLine, tracked.output).toBeTruthy()
    const trackedPid = JSON.parse(trackedLine!).record.pid as number
    expect(trackedPid).toBeGreaterThan(1)
    expect(isPidAlive(trackedPid)).toBe(false)
  },
  30_000,
)

test.skipIf(process.platform === 'win32')(
  'tampered herdr ledger fails closed without signaling foreign PIDs and missing ps fails detached inspection',
  async () => {
    const { releaseDetachedRootProcesses } = await import(
      '../support/recover-herdr.ts'
    )
    // 1. Missing `ps` on PATH fails closed with an actionable error instead of returning 0.
    //    Use a real empty directory rather than `PATH=""` because POSIX `execvp`
    //    falls back to `_PATH_DEFPATH` (`/usr/bin:/bin`) when PATH is empty.
    const emptyPathDir = mkdtempSync(join(tmpdir(), 'vela-empty-path-'))
    const prevPath = process.env.PATH
    process.env.PATH = emptyPathDir
    try {
      await expect(
        releaseDetachedRootProcesses('/tmp/vt-missing-ps', () => {}),
      ).rejects.toThrow('Failed to inspect detached test processes')
    } finally {
      if (prevPath !== undefined) process.env.PATH = prevPath
      else delete process.env.PATH
      rmSync(emptyPathDir, { recursive: true, force: true })
    }

    // 2. A tampered `hc-runs/*.json` referencing a foreign live PID with a missing socket
    //    must fail verification, preserve the run, and NEVER signal the foreign PID.
    const foreign = Bun.spawn(['/bin/sh', '-c', 'exec sleep 30'], {
      stdout: 'ignore',
      stderr: 'ignore',
    })
    const runState = createRun()
    const hcRuns = join(runState.root, 'hc-runs')
    const fakeRoot = join(runState.root, 'tmp', 'hc-tampered')
    const fakeState = join(fakeRoot, 'st')
    mkdirSync(hcRuns, { recursive: true })
    mkdirSync(fakeState, { recursive: true })
    writeFileSync(
      join(hcRuns, 'tampered.json'),
      JSON.stringify({
        runId: runState.runId,
        createdAt: 'tampered-test',
        rootDir: fakeRoot,
        rootInode: lstatSync(fakeRoot).ino,
        socketPath: join(fakeRoot, 'missing.sock'),
        stateDir: fakeState,
        pid: foreign.pid,
      }),
    )
    const lines: string[] = []
    try {
      const leaks = await finishRun(runState, (line) => lines.push(line))
      expect(leaks).toBeGreaterThan(0)
      expect(lines.join('\n')).toContain('Cannot verify live herdr-core pid')
      expect(isPidAlive(foreign.pid)).toBe(true)
      expect(existsSync(runState.root)).toBe(true)
    } finally {
      foreign.kill('SIGKILL')
      await foreign.exited
      rmSync(runState.root, { recursive: true, force: true })
    }
  },
  15_000,
)

test('worker preload enforces fail-closed socket defaults, restores process.env, and resets desktop main locale between tests', async () => {
  const i18nPath = join(root, 'apps/desktop/src/main/i18n.ts')
  const { code, output } = await run(`
    import { expect, test } from 'bun:test'
    import { spawnSync } from 'node:child_process'
    import { join } from 'node:path'
    import { getMainLocale, setMainLocale } from ${JSON.stringify(i18nPath)}

    const expectedHcSocket = (testRoot: string) =>
      process.platform === 'win32'
        ? join(testRoot, 'hc-disabled.sock')
        : '/dev/null/hc-disabled.sock'

    test('1: fail-closed defaults are present and mutations happen without local cleanup', () => {
      const testRoot = process.env.VELA_TEST_ROOT
      expect(testRoot).toBeTruthy()
      expect(process.env.VELA_HERDR_SOCKET).toBe('off')
      expect(process.env.VELA_OPEN_ARTIFACTS).toBe('off')
      expect(process.env.HC_SOCKET).toBe(expectedHcSocket(testRoot!))
      expect(getMainLocale()).toBe('en')

      if (process.platform !== 'win32' && Bun.which('hc')) {
        const res = spawnSync('hc', ['ls', '--json'], {
          encoding: 'utf8',
          timeout: 10_000,
        })
        expect(res.status).not.toBe(0)
      }

      process.env.VELA_LEAKED_VAR = 'should-not-persist'
      process.env.VELA_HERDR_SOCKET = '/tmp/leaked.sock'
      process.env.HC_SOCKET = '/tmp/leaked-hc.sock'
      delete process.env.VELA_OPEN_ARTIFACTS
      setMainLocale('zh-Hans')
      expect(getMainLocale()).toBe('zh-Hans')
    })

    test('2: sibling test observes restored process.env and reset main locale', () => {
      const testRoot = process.env.VELA_TEST_ROOT
      expect(process.env.VELA_LEAKED_VAR).toBeUndefined()
      expect(process.env.VELA_HERDR_SOCKET).toBe('off')
      expect(process.env.VELA_OPEN_ARTIFACTS).toBe('off')
      expect(process.env.HC_SOCKET).toBe(expectedHcSocket(testRoot!))
      expect(getMainLocale()).toBe('en')
    })
  `)
  expect(code, output).toBe(0)
})
