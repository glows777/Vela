import { expect, test } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { isPidAlive } from '../../packages/vela/src/daemon/probe.ts'

const repo = resolve(import.meta.dir, '../..')
const cli = join(repo, 'packages/vela/src/cli/main.ts')
const resources = join(repo, 'test/support/managed-run.ts')

// Each fixture has its own registry. Signal only subprocess handles we created.
function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'fault-'))
  const file = join(dir, 'case.test.ts')
  writeFileSync(
    file,
    `
    import {beforeAll, test, expect} from 'bun:test'
    import {join} from 'node:path'
    import {writeFileSync, readFileSync, existsSync} from 'node:fs'
    import {withTestResources} from ${JSON.stringify(resources)}
    const mode = readFileSync(join(import.meta.dir, 'mode'),'utf8')
    const started = Promise.withResolvers()
    const exercise = () => withTestResources(mode, import.meta.path, async ({agentDir,env,observe}) => {
        const command = async action => {
          const child = Bun.spawn([process.execPath, ${JSON.stringify(cli)}, 'daemon', action], {env, cwd:agentDir,stderr:'inherit'})
          expect(await child.exited).toBe(0)
        }
        await command('start')
        if(mode !== 'before-observe') observe()
        if(mode === 'handoff') {
          const first = JSON.parse(readFileSync(join(agentDir,'daemon.pid')))
          await command('stop')
          await command('start')
          expect(JSON.parse(readFileSync(join(agentDir,'daemon.pid'))).instanceId).not.toBe(first.instanceId)
          observe()
        }
        if(mode === 'parent-loss') {
          const child = Bun.spawn([process.execPath,'-e','setTimeout(()=>{},6000)'], {env,cwd:agentDir,stdin:'ignore',stdout:'ignore',stderr:'ignore'})
          writeFileSync(join(import.meta.dir,'child'),String(child.pid))
        }
        const ready = join(import.meta.dir,'ready')
        writeFileSync(ready,readFileSync(join(agentDir,'daemon.pid')))
        started.resolve()
        if(mode === 'assert') expect('failure').toBe('success')
        if(mode === 'child-crash') {
          const sleeper = Bun.spawn([process.execPath,'-e','setInterval(()=>{},1000)'], {env,cwd:agentDir,stdin:'ignore',stdout:'ignore',stderr:'ignore'})
          writeFileSync(join(import.meta.dir,'child'),String(sleeper.pid))
          process.kill(process.pid,'SIGKILL')
        }
        if(mode === 'before-observe') process.kill(process.pid,'SIGKILL')
        if(mode === 'handoff') return
        while(!existsSync(join(import.meta.dir,'release'))) await Bun.sleep(20)
      })
    // Start the fault clock only after the daemon has published its identity.
    if (mode === 'timeout') {
      let pending
      beforeAll(async () => {
        pending = exercise()
        await Promise.race([started.promise, pending])
      }, 15000)
      test('owned daemon', () => pending, 2500)
    } else test('owned daemon', () => mode === 'recover' ? undefined : exercise(), 15000)
  `,
  )
  function launch(mode: string) {
    writeFileSync(join(dir, 'mode'), mode)
    const proc = Bun.spawn(
      [process.execPath, 'scripts/test.ts', 'unit', file],
      {
        cwd: repo,
        env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    const done = Promise.all([
      proc.exited,
      proc.stdout.text(),
      proc.stderr.text(),
    ]).then(([code, out, err]) => ({ code, output: out + err }))
    return { proc, done }
  }
  return {
    dir,
    launch,
    [Symbol.dispose]() {
      rmSync(dir, { recursive: true })
    },
  }
}

async function ready(dir: string) {
  const path = join(dir, 'ready')
  const deadline = Date.now() + 10000
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw Error(`Missing daemon record in ${dir}`)
    await Bun.sleep(15)
  }
  const hello = JSON.parse(readFileSync(path, 'utf8'))
  const root = resolve(hello.agentDir, '../../..')
  expect(root).toMatch(/\/vt-[a-zA-Z0-9]+$/)
  return { root, ...hello } as {
    root: string
    pid: number
    instanceId: string
    socketPath: string
    agentDir: string
  }
}

function released(record: Awaited<ReturnType<typeof ready>>) {
  expect(isPidAlive(record.pid)).toBe(false)
  expect(existsSync(record.socketPath)).toBe(false)
  expect(existsSync(record.root)).toBe(false)
}

for (const mode of [
  'assert',
  'timeout',
  'before-observe',
  'handoff',
  'child-crash',
]) {
  test(`supervision preserves the outcome of ${mode}`, async () => {
    using fixture = sandbox()
    const { done } = fixture.launch(mode)
    const { code, output } = await done
    if (mode === 'handoff') expect(code, output).toBe(0)
    else expect(code, output).not.toBe(0)
    if (mode === 'assert') expect(output).toContain('failure')
    if (mode === 'timeout') expect(output).toMatch(/timed out|timeout/i)
    released(await ready(fixture.dir))
    if (mode === 'child-crash')
      expect(
        isPidAlive(Number(readFileSync(join(fixture.dir, 'child'), 'utf8'))),
      ).toBe(false)
  }, 20000)
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  test(`${signal} reclaims only its own parallel run`, async () => {
    using a = sandbox()
    using b = sandbox()
    const starts = [a.launch('hold'), b.launch('hold')]
    const [victim, other] =
      signal === 'SIGINT' ? ([0, 1] as const) : ([1, 0] as const)
    const records = await Promise.all([ready(a.dir), ready(b.dir)])
    expect(records[0].root).not.toBe(records[1].root)
    expect(records[0].instanceId).not.toBe(records[1].instanceId)
    expect(records[0].socketPath).not.toBe(records[1].socketPath)
    starts[victim]!.proc.kill(signal)
    const stopped = await starts[victim]!.done
    expect(stopped.code, stopped.output).toBe(signal === 'SIGINT' ? 130 : 143)
    released(records[victim])
    expect(isPidAlive(records[other].pid)).toBe(true)
    writeFileSync(join([a, b][other]!.dir, 'release'), '')
    const passed = await starts[other]!.done
    expect(passed.code, passed.output).toBe(0)
    released(records[other])
  }, 25000)
}

test('a missing run root after cleanup does not block the next startup', async () => {
  using fixture = sandbox()
  const { proc, done } = fixture.launch('recover')
  const { code, output } = await done
  expect(code, output).toBe(0)
  const [, root, runId] = output.match(/root=(\S+) runId=(\S+)/)!
  expect(existsSync(root!)).toBe(false)
  const registry = join(
    fixture.dir,
    `vela-runs-${process.getuid?.() ?? 'user'}`,
  )
  writeFileSync(
    join(registry, `${runId}.${proc.pid}`),
    JSON.stringify({ root, runId, owner: proc.pid, inode: 1, casesInode: 2 }),
    { mode: 0o600, flag: 'wx' },
  )
  const next = await fixture.launch('recover').done
  expect(next.code, next.output).toBe(0)
  expect(readdirSync(registry)).toEqual([])
})

test.skipIf(process.platform === 'win32')(
  'parent loss releases ordinary descendants before recovery',
  async () => {
    using fixture = sandbox()
    const runner = fixture.launch('parent-loss')
    const record = await ready(fixture.dir)
    const child = Number(readFileSync(join(fixture.dir, 'child'), 'utf8'))
    expect(isPidAlive(child)).toBe(true)
    runner.proc.kill('SIGKILL')
    await runner.done
    const next = await fixture.launch('recover').done
    if (next.code !== 0) {
      // The fixture child self-expires so a broken worker guard cannot orphan it.
      const until = Date.now() + 8000
      while (isPidAlive(child) && Date.now() < until) await Bun.sleep(30)
      await fixture.launch('recover').done
    }
    expect(next.code, next.output).toBe(0)
    expect(isPidAlive(child)).toBe(false)
    released(record)
  },
  25000,
)

test('outer SIGKILL leaves an incomplete run and the next startup reclaims it', async () => {
  using fixture = sandbox()
  const runner = fixture.launch('hold')
  const record = await ready(fixture.dir)
  runner.proc.kill('SIGKILL')
  const killed = await runner.done
  expect(killed.code).not.toBe(0)
  expect(existsSync(join(record.root, 'run.id'))).toBe(true)
  const registry = join(
    fixture.dir,
    `vela-runs-${process.getuid?.() ?? 'user'}`,
  )
  const id = readFileSync(join(record.root, 'run.id'), 'utf8')
  expect(readdirSync(registry)).toEqual([`${id}.${runner.proc.pid}`])
  const path = join(record.agentDir, '..', 'record.json')
  const original = readFileSync(path, 'utf8')
  try {
    writeFileSync(
      path,
      JSON.stringify({ ...JSON.parse(original), instanceId: 'different' }),
    )
    const conflict = await fixture.launch('recover').done
    expect(conflict.code, conflict.output).not.toBe(0)
    expect(conflict.output).toContain('Unverified daemon record')
    expect(existsSync(record.socketPath)).toBe(true)
    expect(isPidAlive(record.pid)).toBe(true)
  } finally {
    writeFileSync(path, original)
  }
  const next = await fixture.launch('recover').done
  expect(next.code, next.output).toBe(0)
  expect(next.output).toContain('incomplete run')
  expect(readdirSync(registry)).toEqual([])
  released(record)
}, 25000)

const hasHcBinary = Boolean(Bun.which('hc'))
const isolatedHerdrPath = join(repo, 'test/support/isolated-herdr.ts')

test.skipIf(process.platform === 'win32' || !hasHcBinary)(
  'SIGINT and outer SIGKILL recover an isolated herdr-core daemon and its --keep terminal cleanly',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hc-fault-'))
    const file = join(dir, 'hc-fault.test.ts')
    writeFileSync(
      file,
      `
      import { test } from 'bun:test'
      import { existsSync, renameSync, writeFileSync } from 'node:fs'
      import { join } from 'node:path'
      import { startIsolatedHerdrCore } from ${JSON.stringify(isolatedHerdrPath)}
      test('hold isolated hc', async () => {
        if (existsSync(join(${JSON.stringify(dir)}, 'noop'))) return
        const core = await startIsolatedHerdrCore({ prefix: 'rec-hc-', createdAt: import.meta.path })
        if (!core) throw new Error('hc missing')
        const term = JSON.parse(core.hc(['run', '--bg', '--keep', '--json', '--', '/bin/sh', '-c', 'exec sleep 30']))
        const detail = JSON.parse(core.hc(['get', '--json', term.address]))
        const readyPath = join(${JSON.stringify(dir)}, 'ready.json')
        writeFileSync(
          readyPath + '.tmp',
          JSON.stringify({ pid: core.pid, termPid: detail.pid, socketPath: core.socketPath, root: process.env.VELA_TEST_ROOT }),
        )
        renameSync(readyPath + '.tmp', readyPath)
        while (!existsSync(join(${JSON.stringify(dir)}, 'release'))) await Bun.sleep(25)
        await core.stop()
      }, 20000)
    `,
    )
    const launchRun = () =>
      Bun.spawn([process.execPath, 'scripts/test.ts', 'unit', file], {
        cwd: repo,
        env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir },
        stdout: 'pipe',
        stderr: 'pipe',
      })
    const waitReady = async () => {
      const p = join(dir, 'ready.json')
      const deadline = Date.now() + 10_000
      while (!existsSync(p)) {
        if (Date.now() > deadline)
          throw new Error('Timed out waiting for hc ready')
        await Bun.sleep(25)
      }
      return JSON.parse(readFileSync(p, 'utf8')) as {
        pid: number
        termPid: number
        socketPath: string
        root: string
      }
    }
    try {
      // 1. SIGINT mid-run reclaims both hc daemon and its --keep terminal immediately.
      const sigintProc = launchRun()
      const sigintRec = await waitReady()
      expect(isPidAlive(sigintRec.pid)).toBe(true)
      expect(isPidAlive(sigintRec.termPid)).toBe(true)
      sigintProc.kill('SIGINT')
      const [sigintCode, sigintErr] = await Promise.all([
        sigintProc.exited,
        sigintProc.stderr.text(),
      ])
      expect(sigintCode, sigintErr).toBe(130)
      expect(isPidAlive(sigintRec.pid)).toBe(false)
      expect(isPidAlive(sigintRec.termPid)).toBe(false)
      expect(existsSync(sigintRec.socketPath)).toBe(false)
      expect(existsSync(sigintRec.root)).toBe(false)

      // 2. Outer SIGKILL leaves an incomplete run; the next supervisor startup reclaims it.
      rmSync(join(dir, 'ready.json'), { force: true })
      const sigkillProc = launchRun()
      const sigkillRec = await waitReady()
      expect(isPidAlive(sigkillRec.pid)).toBe(true)
      sigkillProc.kill('SIGKILL')
      await sigkillProc.exited
      writeFileSync(join(dir, 'noop'), '1')
      const recoveryProc = launchRun()
      const [recCode, recErr] = await Promise.all([
        recoveryProc.exited,
        recoveryProc.stderr.text(),
      ])
      expect(recCode, recErr).toBe(0)
      expect(recErr).toContain('incomplete run')
      expect(isPidAlive(sigkillRec.pid)).toBe(false)
      expect(isPidAlive(sigkillRec.termPid)).toBe(false)
      expect(existsSync(sigkillRec.socketPath)).toBe(false)
      expect(existsSync(sigkillRec.root)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
  30_000,
)
