import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBridgeServer } from '../../src/bridge/server.ts'
import { sendProjectsSocketRequest } from '../../src/main/projects/rpc-server.ts'
import { FakeHerdrCore } from '../herdr-fake-core.ts'
import { openProjectsBridgeWs } from './bridge-projects-helper.ts'

const scratchDirs: string[] = []
const cleanupFns: Array<() => Promise<void> | void> = []

function makeShortTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const fn of cleanupFns.splice(0).reverse()) await fn()
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Headless Mobile Bridge ProjectRuntime PID lock (Slice F2)', () => {
  test('headless enableProjects starts ProjectRuntime + projects.sock and respects single-controller PID lock cleanly', async () => {
    const root = makeShortTempDir('vp-f2-lock-')
    const agentDir = join(root, 'a')
    const core = new FakeHerdrCore()
    cleanupFns.push(() => core.close())
    await core.listen()

    // Bridge #1 owns the single-controller PID lock + local projects.sock
    const bridge1 = await createBridgeServer({
      host: '127.0.0.1',
      port: 0,
      serverName: 'Headless Primary',
      configOptions: { configPath: join(root, 'bridge1.json') },
      herdrOptions: { socketPath: core.socketPath, home: root },
      userDataDir: root,
      velaAgentDir: agentDir,
      enableProjects: true,
      enableProjectsSocket: true,
      enableVelaDaemon: false,
      heartbeatIntervalMs: 0,
    })
    cleanupFns.push(() => bridge1.dispose())
    expect(bridge1.isProjectsEnabled()).toBe(true)
    expect(bridge1.projectRuntime).not.toBeNull()

    const ws1 = await openProjectsBridgeWs(bridge1, cleanupFns)
    const created = await ws1.request('projects', {
      method: 'createProject',
      name: 'Headless Project',
      slug: 'headless',
    })
    expect(created.ok).toBe(true)

    // Verify local projects.sock ALSO works against headless Bridge #1
    const controllerToken = readFileSync(
      join(agentDir, '.projects-controller.token'),
      'utf8',
    ).trim()
    const sockRes = await sendProjectsSocketRequest({
      socketPath: join(agentDir, 'projects.sock'),
      token: controllerToken,
      request: { method: 'listProjects' },
    })
    expect(sockRes.ok).toBe(true)

    // Bridge #2 pointing at the SAME agentDir MUST NOT steal the live PID lock!
    const lockErrors: string[] = []
    const bridge2 = await createBridgeServer({
      host: '127.0.0.1',
      port: 0,
      serverName: 'Headless Secondary',
      configOptions: { configPath: join(root, 'bridge2.json') },
      herdrOptions: { socketPath: core.socketPath, home: root },
      userDataDir: root,
      velaAgentDir: agentDir,
      enableProjects: true,
      enableProjectsSocket: true,
      enableVelaDaemon: false,
      heartbeatIntervalMs: 0,
      onError: (ctx, err) => {
        if (ctx === 'projects:lock') {
          lockErrors.push(err instanceof Error ? err.message : String(err))
        }
      },
    })
    cleanupFns.push(() => bridge2.dispose())

    expect(lockErrors.length).toBe(1)
    expect(lockErrors[0]).toContain('Another live Vela Projects controller')
    expect(bridge2.isProjectsEnabled()).toBe(false)
    expect(bridge2.projectRuntime).toBeNull()

    const ws2 = await openProjectsBridgeWs(bridge2, cleanupFns)
    const deniedProjects = await ws2.request('projects', {
      method: 'listProjects',
    })
    expect(deniedProjects.ok).toBe(false)
    if (!deniedProjects.ok) {
      expect(deniedProjects.error.code).toBe('not_configured')
    }
    await ws2.close()
    await bridge2.dispose()

    // Disposing Bridge #1 releases the PID lock cleanly so Bridge #3 can acquire it
    await ws1.close()
    await bridge1.dispose()

    const bridge3 = await createBridgeServer({
      host: '127.0.0.1',
      port: 0,
      serverName: 'Headless Takeover',
      configOptions: { configPath: join(root, 'bridge3.json') },
      herdrOptions: { socketPath: core.socketPath, home: root },
      userDataDir: root,
      velaAgentDir: agentDir,
      enableProjects: true,
      enableProjectsSocket: true,
      enableVelaDaemon: false,
      heartbeatIntervalMs: 0,
    })
    cleanupFns.push(() => bridge3.dispose())
    expect(bridge3.isProjectsEnabled()).toBe(true)

    const ws3 = await openProjectsBridgeWs(bridge3, cleanupFns)
    const listedAfterTakeover = await ws3.request('projects', {
      method: 'listProjects',
    })
    expect(listedAfterTakeover.ok).toBe(true)
    expect(
      (listedAfterTakeover.data as Array<{ slug: string }>).map((p) => p.slug),
    ).toEqual(['headless'])
    await ws3.close()
  })
})
