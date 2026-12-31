import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  connectRuntime,
  createRuntime,
  getDaemonStatus,
  type VelaRuntime,
} from '@glows777/vela'
import { startDaemonServer } from '../../packages/vela/src/daemon/index.ts'

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close()
})
function directory() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'vela-owner-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
async function open(agentDir: string, mode: string): Promise<VelaRuntime> {
  const hostEnv = {
    DISPOSABLE_VAR: 'fixture-value-only',
    MCP_URL: 'https://fixture.invalid/private-owner-endpoint',
  }
  if (mode === 'SDK') {
    const runtime = createRuntime({ agentDir, hostEnv, offline: true })
    cleanups.push(() => runtime.dispose())
    return runtime
  }
  const server = await startDaemonServer({
    agentDir,
    hostEnv,
    registerSignalHandlers: false,
    enableLark: false,
  })
  cleanups.push(() => server.close())
  const client = await connectRuntime({ agentDir, hostEnv, autoStart: false })
  cleanups.push(() => client.dispose())
  return client
}

for (const mode of ['SDK', 'daemon']) {
  test(`${mode} edits global memory, manages workspace trust, and exposes daemon logPath`, async () => {
    const agentDir = directory()
    const cwd = directory()
    const runtime = await open(agentDir, mode)
    const note = {
      name: 'Guide',
      description: 'Workspace guide',
      type: 'project' as const,
      content: 'See guide.md',
    }
    const filename = await runtime.memory.save(note)
    expect(await runtime.memory.list()).toHaveLength(1)
    expect(await runtime.memory.get(filename)).toMatchObject({
      name: 'Guide',
      type: 'project',
    })
    expect(await runtime.memory.lint()).toHaveLength(1)
    expect(
      await runtime.memory.save(
        { ...note, name: 'Edition', type: 'reference' },
        { targetFilename: filename },
      ),
    ).toBe(filename)
    expect(await runtime.memory.list()).toHaveLength(1)
    expect(await runtime.memory.get(filename)).toMatchObject({
      name: 'Edition',
      type: 'reference',
    })
    for (const targetFilename of ['sub/note.md', 'MEMORY.md', '']) {
      await expect(
        runtime.memory.save(note, { targetFilename }),
      ).rejects.toThrow()
    }
    expect(await runtime.memory.delete(filename)).toBe(true)
    expect(await runtime.memory.list()).toEqual([])

    expect(await runtime.trust.check(cwd)).toBeUndefined()
    await runtime.trust.approve(cwd, true)
    expect(await runtime.trust.check(cwd)).toBe(true)

    expect((await runtime.settings.get()).logPath).toBe(
      join(agentDir, 'daemon.log'),
    )
    expect((await getDaemonStatus({ agentDir, hostEnv: {} })).logPath).toBe(
      join(agentDir, 'daemon.log'),
    )
  })
}
