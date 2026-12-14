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
