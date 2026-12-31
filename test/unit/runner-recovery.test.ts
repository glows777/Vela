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
import { isPidAlive } from '../../packages/vela/src/shared/process.ts'

const repo = resolve(import.meta.dir, '../..')

test('a missing run root after cleanup does not block the next startup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fault-'))
  try {
    const file = join(dir, 'case.test.ts')
    writeFileSync(
      file,
      `import { test } from 'bun:test'; test('noop', () => {})`,
    )
    const launch = () => {
      const proc = Bun.spawn(
        [process.execPath, 'scripts/test.ts', 'unit', file],
        {
          cwd: repo,
          env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      )
      return {
        proc,
        done: Promise.all([
          proc.exited,
          proc.stdout.text(),
          proc.stderr.text(),
        ]).then(([code, out, err]) => ({ code, output: out + err })),
      }
    }
    const { proc, done } = launch()
    const { code, output } = await done
    expect(code, output).toBe(0)
    const [, root, runId] = output.match(/root=(\S+) runId=(\S+)/)!
    expect(existsSync(root!)).toBe(false)
    const registry = join(dir, `vela-runs-${process.getuid?.() ?? 'user'}`)
    writeFileSync(
      join(registry, `${runId}.${proc.pid}`),
      JSON.stringify({ root, runId, owner: proc.pid, inode: 1, casesInode: 2 }),
      { mode: 0o600, flag: 'wx' },
    )
    const next = await launch().done
    expect(next.code, next.output).toBe(0)
    expect(readdirSync(registry)).toEqual([])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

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
