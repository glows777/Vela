import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import ts from 'typescript'
import { createHerdrRuntime } from '../../src/main/herdr/runtime.ts'
import {
  createDesktopProjectsWiring,
  type DesktopProjectsWiring,
  toProjectsBridgeEvent,
} from '../../src/main/projects/desktop-wiring.ts'
import { sendProjectsSocketRequest } from '../../src/main/projects/rpc-server.ts'
import { createHostServiceRouter } from '../../src/main/protocol-router/index.ts'
import {
  PROJECTS_EVENT,
  PROJECTS_METHODS,
  PROJECTS_REQUEST,
  type ProjectsBridgeEvent,
} from '../../src/shared/projects-bridge.ts'
import { FakeHerdrCore } from '../herdr-fake-core.ts'

const DESKTOP_ROOT = resolve(import.meta.dir, '../..')

const activeWirings: DesktopProjectsWiring[] = []
const activeRuntimes: Array<{ dispose(): void }> = []
const activeCores: FakeHerdrCore[] = []
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function countFileLines(filePath: string): number {
  const raw = readFileSync(filePath, 'utf8')
  const newlines = raw.split('\n').length - 1
  return raw.endsWith('\n') ? newlines : newlines + 1
}

function collectTransitiveElectronImports(entryPaths: string[]): string[] {
  const visited = new Set<string>()
  const violations: string[] = []
  const visit = (filePath: string) => {
    const abs = resolve(filePath)
    if (visited.has(abs)) return
    visited.add(abs)
    const { importedFiles } = ts.preProcessFile(
      readFileSync(abs, 'utf8'),
      true,
      true,
    )
    for (const imported of importedFiles) {
      const spec = imported.fileName
      if (spec === 'electron' || spec.startsWith('electron/')) {
        violations.push(`${abs} -> ${spec}`)
        continue
      }
      if (!spec.startsWith('.')) continue
      const base = resolve(dirname(abs), spec)
      const target = [
        base,
        `${base}.ts`,
        `${base}.tsx`,
        join(base, 'index.ts'),
      ].find((candidate) => existsSync(candidate))
      if (target) visit(target)
    }
  }
  for (const entry of entryPaths) visit(entry)
  return violations
}

function collectRuntimeZodImports(entryPaths: string[]): string[] {
  const visited = new Set<string>()
  const violations: string[] = []
  const visit = (filePath: string) => {
    const abs = resolve(filePath)
    if (visited.has(abs)) return
    visited.add(abs)
    const sf = ts.createSourceFile(
      abs,
      readFileSync(abs, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    )
    const inspect = (node: ts.Node) => {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteralLike(node.moduleSpecifier)
      ) {
        const spec = node.moduleSpecifier.text
        let typeOnly = ts.isExportDeclaration(node) && node.isTypeOnly
        if (ts.isImportDeclaration(node)) {
          const clause = node.importClause
          typeOnly =
            Boolean(clause?.isTypeOnly) ||
            Boolean(
              clause &&
                !clause.name &&
                clause.namedBindings &&
                ts.isNamedImports(clause.namedBindings) &&
                clause.namedBindings.elements.length > 0 &&
                clause.namedBindings.elements.every((el) => el.isTypeOnly),
            )
        }
        if (!typeOnly) {
          if (spec === 'zod' || spec.startsWith('zod/')) {
            violations.push(`${abs} -> ${spec}`)
          } else if (spec.startsWith('.')) {
            const base = resolve(dirname(abs), spec)
            const target = [
              base,
              `${base}.ts`,
              `${base}.tsx`,
              join(base, 'index.ts'),
            ].find((candidate) => existsSync(candidate))
            if (target) visit(target)
          }
        }
      }
      ts.forEachChild(node, inspect)
    }
    inspect(sf)
  }
  for (const entry of entryPaths) visit(entry)
  return violations
}

afterEach(async () => {
  for (const wiring of activeWirings.splice(0)) {
    await wiring.dispose()
  }
  for (const rt of activeRuntimes.splice(0)) {
    rt.dispose()
  }
  for (const core of activeCores.splice(0)) {
    await core.close()
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Slice E1: Desktop ProjectRuntime wiring, generic preload proxy, and Unix socket RPC', () => {
  test('enforces <= 800L main/index.ts, < 550L H3 hubs, Electron-free desktop-wiring, and 0 runtime zod in preload', () => {
    expect(
      countFileLines(resolve(DESKTOP_ROOT, 'src/main/index.ts')),
    ).toBeLessThanOrEqual(800)

    for (const hub of [
      'src/shared/protocol/herdr-contract.ts',
      'src/shared/herdr.ts',
      'src/main/herdr/ipc-dispatch.ts',
      'src/main/herdr/runtime.ts',
      'src/bridge/server.ts',
    ]) {
      expect(countFileLines(resolve(DESKTOP_ROOT, hub))).toBeLessThan(550)
    }

    expect(
      collectTransitiveElectronImports([
        resolve(DESKTOP_ROOT, 'src/main/projects/desktop-wiring.ts'),
      ]),
    ).toEqual([])

    expect(
      collectRuntimeZodImports([
        resolve(DESKTOP_ROOT, 'src/preload/projects.ts'),
        resolve(DESKTOP_ROOT, 'src/preload/models-config.ts'),
      ]),
    ).toEqual([])
  })

  test('generic preload window.vela.projects proxy forwards all 28 contract methods via createContractMethodProxy and subscribes to PROJECTS_EVENT', async () => {
    const preloadPath = resolve(DESKTOP_ROOT, 'src/preload/projects.ts')
    const script = `
      import { mock } from 'bun:test';
      const invoked = [];
      const listeners = new Map();
      mock.module('electron', () => ({
        ipcRenderer: {
          invoke: async (channel, payload) => {
            invoked.push({ channel, payload });
            return { echoed: payload };
          },
          on: (channel, fn) => {
            const set = listeners.get(channel) ?? new Set();
            set.add(fn);
            listeners.set(channel, set);
          },
          off: (channel, fn) => {
            listeners.get(channel)?.delete(fn);
          },
        },
      }));
      const { createProjectsBridge } = await import(${JSON.stringify(preloadPath)});
      const bridge = createProjectsBridge();
      const methods = Object.keys(bridge).filter((k) => k !== 'onEvent');
      await bridge.listProjects();
      await bridge.createProject({ name: 'Proxy Test', goal: 'Verify proxy' });
      await bridge.instructions({ projectSlug: 'proxy-test', action: 'write', content: 'Rule 1' });
      const received = [];
      const unsub = bridge.onEvent((ev) => received.push(ev));
      for (const fn of listeners.get(${JSON.stringify(PROJECTS_EVENT)}) ?? []) {
        fn({}, { type: 'project_deleted', slug: 'proxy-test' });
      }
      unsub();
      for (const fn of listeners.get(${JSON.stringify(PROJECTS_EVENT)}) ?? []) {
        fn({}, { type: 'project_deleted', slug: 'should-not-deliver' });
      }
      console.log(JSON.stringify({ methods, invoked, received }));
    `
    const proc = Bun.spawn([process.execPath, '-e', script], {
      cwd: DESKTOP_ROOT,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    expect(exitCode, stderr).toBe(0)
    const parsed = JSON.parse(stdout.trim()) as {
      methods: string[]
      invoked: Array<{ channel: string; payload: Record<string, unknown> }>
      received: ProjectsBridgeEvent[]
    }
    expect(parsed.methods).toEqual([...PROJECTS_METHODS])
    expect(parsed.invoked).toEqual([
      { channel: PROJECTS_REQUEST, payload: { method: 'listProjects' } },
      {
        channel: PROJECTS_REQUEST,
        payload: {
          method: 'createProject',
          name: 'Proxy Test',
          goal: 'Verify proxy',
        },
      },
      {
        channel: PROJECTS_REQUEST,
        payload: {
          method: 'instructions',
          projectSlug: 'proxy-test',
          action: 'write',
          content: 'Rule 1',
        },
      },
    ])
    expect(parsed.received).toEqual([
      { type: 'project_deleted', slug: 'proxy-test' },
    ])
  })

  test('in-process desktop wiring shares HostServiceRouter, binds 0600 projects.sock + PID lock, streams sanitized events, and cleans up on dispose', async () => {
    const rootDir = makeTempDir('vp-e1-')
    const agentDir = join(rootDir, 'a')
    const core = new FakeHerdrCore()
    activeCores.push(core)
    await core.listen()

    const herdrRuntime = createHerdrRuntime(
      { socketPath: core.socketPath, home: rootDir },
      {
        userDataDir: rootDir,
        sleepOptions: { sweepIntervalMs: 0 },
      },
    )
    activeRuntimes.push(herdrRuntime)

    const router = createHostServiceRouter()
    const wiring = createDesktopProjectsWiring({
      herdrRuntime,
      router,
      agentDir,
      runtimeOptions: {
        sleepPolicyOptions: { sweepIntervalMs: 0 },
        routinePollIntervalMs: 0,
      },
    })
    activeWirings.push(wiring)

    const events: ProjectsBridgeEvent[] = []
    const unsub = wiring.subscribeEvents((ev) => events.push(ev))

    await wiring.start()
    expect(router.hasDomain('projects')).toBe(true)

    const sockHandle = wiring.getSocketServer()
    expect(sockHandle).not.toBeNull()
    expect(existsSync(sockHandle!.socketPath)).toBe(true)
    expect(statSync(sockHandle!.socketPath).mode & 0o777).toBe(0o600)

    const lockPath = join(agentDir, '.projects-controller.lock')
    expect(existsSync(lockPath)).toBe(true)
    const lockJson = JSON.parse(readFileSync(lockPath, 'utf8')) as {
      pid: number
      owner: string
    }
    expect(lockJson.pid).toBe(process.pid)
    expect(lockJson.owner).toBe('desktop')

    // Local Electron dispatch creates a project and writes instructions
    const created = (await wiring.dispatchLocalRequest({
      method: 'createProject',
      name: 'Alpha Space',
      goal: 'Ship single-core desktop',
    })) as { slug: string; name: string }
    expect(created.slug).toBe('alpha-space')

    const writeRes = (await wiring.dispatchLocalRequest({
      method: 'instructions',
      projectSlug: 'alpha-space',
      action: 'write',
      content: 'Always verify with real processes.',
    })) as { saved: boolean; length: number }
    expect(writeRes.saved).toBe(true)

    // Verify Unix socket reads back exact same state and rejects unauthenticated requests
    const unauth = await sendProjectsSocketRequest({
      socketPath: sockHandle!.socketPath,
      request: { method: 'listProjects' },
    })
    expect(unauth.ok).toBe(false)
    if (!unauth.ok) expect(unauth.status).toBe(401)

    const sockList = await sendProjectsSocketRequest({
      socketPath: sockHandle!.socketPath,
      token: sockHandle!.controllerToken,
      request: { method: 'listProjects' },
    })
    expect(sockList.ok).toBe(true)
    if (sockList.ok) {
      const list = sockList.data as Array<{ slug: string }>
      expect(list.map((p) => p.slug)).toEqual(['alpha-space'])
    }

    const sockInst = await sendProjectsSocketRequest({
      socketPath: sockHandle!.socketPath,
      token: sockHandle!.controllerToken,
      request: {
        method: 'instructions',
        projectSlug: 'alpha-space',
        action: 'read',
      },
    })
    expect(sockInst.ok).toBe(true)
    if (sockInst.ok) {
      expect(sockInst.data).toEqual({
        projectSlug: 'alpha-space',
        content: 'Always verify with real processes.',
      })
    }

    expect(events.some((e) => e.type === 'started')).toBe(true)
    expect(events.some((e) => e.type === 'project_created')).toBe(true)
    const serializedEvents = JSON.stringify(events)
    expect(serializedEvents).not.toContain('VELA_PROJECT_TOKEN')
    expect(serializedEvents).not.toContain(sockHandle!.controllerToken)

    // Verify secret stripping on started/reconcile_error event projections
    const startedProjection = toProjectsBridgeEvent({
      type: 'started',
      lock: {
        pid: 123,
        token: 'secret-lock-token',
        owner: 'desktop',
        socketPath: sockHandle!.socketPath,
        acquiredAt: 1,
        hostname: 'local',
      },
    })
    expect(JSON.stringify(startedProjection)).not.toContain('secret-lock-token')
    expect(
      toProjectsBridgeEvent({
        type: 'reconcile_error',
        error: new Error('disk busy'),
      }),
    ).toEqual({ type: 'reconcile_error', message: 'disk busy' })

    unsub()
    await wiring.dispose()
    activeWirings.length = 0

    expect(router.hasDomain('projects')).toBe(false)
    expect(existsSync(sockHandle!.socketPath)).toBe(false)
    expect(existsSync(lockPath)).toBe(false)
    expect(existsSync(sockHandle!.controllerTokenPath)).toBe(false)
  })
})
