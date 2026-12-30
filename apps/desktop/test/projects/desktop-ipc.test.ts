import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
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
import { createHostServiceRouter } from '../../src/main/protocol-router/index.ts'
import {
  PROJECTS_EVENT,
  PROJECTS_METHODS,
  PROJECTS_REQUEST,
  type ProjectsBridgeEvent,
} from '../../src/shared/projects-bridge.ts'
import {
  FakeHerdrCore,
  makeTerminalRecord,
  waitFor,
} from '../herdr-fake-core.ts'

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

describe('Slice E1: Desktop ProjectRuntime wiring, generic preload proxy, and loopback MCP server', () => {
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

  test('in-process desktop wiring shares HostServiceRouter, binds 0600 PID lock + loopback MCP server (no projects.sock), streams sanitized events, and cleans up on dispose', async () => {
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

    // Create a contending wiring before projects.sock is bound so macOS realpathSync
    // reaches runtime.start()'s PID lock contention path cleanly.
    const router2 = createHostServiceRouter()
    const wiring2 = createDesktopProjectsWiring({
      herdrRuntime,
      router: router2,
      agentDir,
      runtimeOptions: {
        sleepPolicyOptions: { sweepIntervalMs: 0 },
        routinePollIntervalMs: 0,
      },
    })
    activeWirings.push(wiring2)

    const events: ProjectsBridgeEvent[] = []
    const unsub = wiring.subscribeEvents((ev) => events.push(ev))

    // Domain must NOT be mounted on router before start() succeeds
    expect(router.hasDomain('projects')).toBe(false)
    expect(wiring.getActiveRuntime()).toBeUndefined()

    core.terminals.set(
      'term-approval',
      makeTerminalRecord('term-approval', {
        argv: ['claude'],
        cwd: rootDir,
        state: 'live',
        turn: 2,
        foreground: { pid: 4242, name: 'claude' },
        status: { state: 'blocked', kind: 'permission' },
        screen:
          'Allow Bash(ls -la)?\nDo you want to proceed?\n❯ 1. Yes\n  2. No\n',
      }),
    )

    await wiring.start()
    expect(router.hasDomain('projects')).toBe(true)
    expect(wiring.getActiveRuntime()).toBe(wiring.runtime)

    // Projects v3 uses loopback MCP HTTP exclusively — never creates legacy projects.sock or controller token files.
    expect(existsSync(join(agentDir, 'projects.sock'))).toBe(false)
    expect(existsSync(join(agentDir, '.projects-controller.token'))).toBe(false)

    const mcpUrl = wiring.runtime.getMcpServerUrl()
    expect(mcpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)

    const lockPath = join(agentDir, '.projects-controller.lock')
    expect(existsSync(lockPath)).toBe(true)
    expect(statSync(lockPath).mode & 0o777).toBe(0o600)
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
    })) as { id: string; slug: string; name: string }
    expect(created.slug).toBe('alpha-space')

    const writeRes = (await wiring.dispatchLocalRequest({
      method: 'instructions',
      projectSlug: 'alpha-space',
      action: 'write',
      content: 'Always verify with real processes.',
    })) as { saved: boolean; length: number }
    expect(writeRes.saved).toBe(true)

    // Verify loopback MCP server rejects unauthenticated requests (401) and serves scoped Bearer tokens
    const unauth = await fetch(mcpUrl!, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    expect(unauth.status).toBe(401)

    const mainTok = wiring.runtime.rpcAuth.mintToken({
      projectId: created.id,
      projectSlug: 'alpha-space',
      threadId: 'main_e1',
      role: 'main',
    }).token
    const mcpInfoRes = await fetch(mcpUrl!, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${mainTok}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'get_project_info', arguments: {} },
      }),
    })
    expect(mcpInfoRes.status).toBe(200)
    const mcpInfoBody = (await mcpInfoRes.json()) as {
      result?: { content?: Array<{ text?: string }> }
    }
    expect(mcpInfoBody.result?.content?.[0]?.text).toContain('alpha-space')
    expect(mcpInfoBody.result?.content?.[0]?.text).toContain(
      'Ship single-core desktop',
    )

    const mcpInstRes = await fetch(mcpUrl!, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${mainTok}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'memory_read',
          arguments: { path: '/channel_private/managed/instructions.md' },
        },
      }),
    })
    expect(mcpInstRes.status).toBe(200)
    const mcpInstBody = (await mcpInstRes.json()) as {
      result?: { content?: Array<{ text?: string }> }
    }
    expect(mcpInstBody.result?.content?.[0]?.text).toContain(
      'Always verify with real processes.',
    )

    expect(events.some((e) => e.type === 'started')).toBe(true)
    expect(events.some((e) => e.type === 'project_created')).toBe(true)
    const serializedEvents = JSON.stringify(events)
    expect(serializedEvents).not.toContain('VELA_PROJECT_TOKEN')
    expect(serializedEvents).not.toContain(mainTok)

    // Verify secret stripping on started/reconcile_error event projections
    const startedProjection = toProjectsBridgeEvent({
      type: 'started',
      lock: {
        pid: 123,
        token: 'secret-lock-token',
        owner: 'desktop',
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

    // Verify approval adapter is wired on Desktop ProjectRuntime (no "approval adapter is unavailable" error)
    await wiring.runtime.store.upsertThread('alpha-space', {
      id: 't-approval',
      title: 'Approval check',
      terminalAddress: 'term-approval',
      machine: null,
      engine: 'claude',
      status: 'waiting_human',
      pinned: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    const approvalDeadline = Date.now() + 3000
    while (
      herdrRuntime.client.getSnapshot().connection !== 'connected' &&
      Date.now() < approvalDeadline
    ) {
      await new Promise((r) => setTimeout(r, 15))
    }
    const approval = (await wiring.dispatchLocalRequest({
      method: 'getApproval',
      projectSlug: 'alpha-space',
      threadId: 't-approval',
    })) as {
      projectSlug: string
      threadId: string
      terminalAddress: string
      version: number
      promptFingerprint: string
      snapshot: { address: string; parsed: { kind: string; title: string } }
    } | null
    expect(approval).not.toBeNull()
    expect(approval?.projectSlug).toBe('alpha-space')
    expect(approval?.threadId).toBe('t-approval')
    expect(approval?.terminalAddress).toBe('term-approval')
    expect(approval?.version).toBe(1)
    expect(approval?.promptFingerprint).toMatch(/^sha256:/)
    expect(approval?.snapshot.address).toBe('term-approval')
    expect(approval?.snapshot.parsed.title.length).toBeGreaterThan(0)

    // Verify lock contention keeps router unmounted and active runtime undefined on failed start()
    expect(router2.hasDomain('projects')).toBe(false)
    await expect(wiring2.start()).rejects.toThrow(/controller|lock|already/i)
    expect(router2.hasDomain('projects')).toBe(false)
    expect(wiring2.getActiveRuntime()).toBeUndefined()
    await expect(
      wiring2.dispatchLocalRequest({ method: 'listProjects' }),
    ).rejects.toThrow(/not started|disposed/i)
    await wiring2.dispose()
    activeWirings.pop()

    // Verify startup failure (malformed token store) rolls back router domain & releases lock cleanly
    const rollbackAgentDir = join(rootDir, 'rollback')
    mkdirSync(rollbackAgentDir, { recursive: true })
    writeFileSync(
      join(rollbackAgentDir, '.projects-rpc-tokens.json'),
      '{not-json',
      { mode: 0o600 },
    )
    const router3 = createHostServiceRouter()
    const wiring3 = createDesktopProjectsWiring({
      herdrRuntime,
      router: router3,
      agentDir: rollbackAgentDir,
      runtimeOptions: {
        sleepPolicyOptions: { sweepIntervalMs: 0 },
        routinePollIntervalMs: 0,
      },
    })
    activeWirings.push(wiring3)
    await expect(wiring3.start()).rejects.toThrow()
    expect(router3.hasDomain('projects')).toBe(false)
    expect(wiring3.getActiveRuntime()).toBeUndefined()
    expect(
      existsSync(join(rollbackAgentDir, '.projects-controller.lock')),
    ).toBe(false)
    await wiring3.dispose()
    activeWirings.pop()

    unsub()
    await wiring.dispose()
    activeWirings.length = 0

    expect(router.hasDomain('projects')).toBe(false)
    expect(wiring.getActiveRuntime()).toBeUndefined()
    expect(existsSync(lockPath)).toBe(false)
  })

  test('rebuilds cachedLocalRoots on unlink/repo-removal/delete and falls through to launchMain when mainTerminalAddress is dead', async () => {
    const rootDir = makeTempDir('vp-e3-r1-')
    const agentDir = join(rootDir, 'a')
    const repoDir = makeTempDir('vp-e3-repo-')
    const linkedDir = makeTempDir('vp-e3-lnk-')
    const core = new FakeHerdrCore()
    activeCores.push(core)
    core.terminals.set(
      'dead-main',
      makeTerminalRecord('dead-main', {
        argv: ['claude'],
        cwd: rootDir,
        state: 'finished',
      }),
    )
    await core.listen()

    const herdrRuntime = createHerdrRuntime(
      { socketPath: core.socketPath, home: rootDir },
      { userDataDir: rootDir, sleepOptions: { sweepIntervalMs: 0 } },
    )
    activeRuntimes.push(herdrRuntime)
    herdrRuntime.client.start()
    const deadline = Date.now() + 2_000
    while (
      herdrRuntime.client.getSnapshot().connection !== 'connected' &&
      Date.now() < deadline
    ) {
      await Bun.sleep(10)
    }
    expect(herdrRuntime.client.getSnapshot().connection).toBe('connected')

    const wiring = createDesktopProjectsWiring({
      herdrRuntime,
      agentDir,
      runtimeOptions: {
        sleepPolicyOptions: { sweepIntervalMs: 0 },
        routinePollIntervalMs: 0,
        routineExecutor: undefined,
      },
    })
    activeWirings.push(wiring)
    await wiring.start()

    const proj = await wiring.runtime.createProject({
      name: 'Roots Test',
      repos: [
        { id: 'r1', path: repoDir, machine: null, defaultBranch: 'main' },
      ],
    })
    const linked = (await wiring.dispatchLocalRequest({
      method: 'library',
      action: 'linkFolder',
      projectSlug: proj.slug,
      hostPath: linkedDir,
    })) as { id: string }
    expect(wiring.getLocalRoots()).toContain(repoDir)
    expect(wiring.getLocalRoots()).toContain(linkedDir)

    await wiring.dispatchLocalRequest({
      method: 'library',
      action: 'unlinkFolder',
      projectSlug: proj.slug,
      idOrTarget: linked.id,
    })
    expect(wiring.getLocalRoots()).not.toContain(linkedDir)

    await wiring.dispatchLocalRequest({
      method: 'updateProject',
      projectSlug: proj.slug,
      patch: { repos: [] },
    })
    await wiring.runtime.updateProject(proj.slug, {
      mainTerminalAddress: 'dead-main',
    })
    expect(wiring.getLocalRoots()).not.toContain(repoDir)

    const routine = (await wiring.dispatchLocalRequest({
      method: 'routines',
      action: 'upsert',
      projectSlug: proj.slug,
      routine: {
        name: 'Dead Main Recovery',
        prompt: 'Check health',
        enabled: true,
        trigger: { kind: 'cron', expression: '0 9 * * *' },
      },
    })) as { id: string }
    const runPromise = wiring.dispatchLocalRequest({
      method: 'routines',
      action: 'runNow',
      projectSlug: proj.slug,
      routineId: routine.id,
    }) as Promise<{ status: string; output?: string; terminalAddress?: string }>
    await waitFor(
      () => [...core.terminals.keys()].some((addr) => addr !== 'dead-main'),
      2_000,
      'dead-main recovery launch',
    )
    const launchedAddr = [...core.terminals.keys()].find(
      (addr) => addr !== 'dead-main',
    )!
    const launchedRec = core.terminals.get(launchedAddr)!
    const conn = core.latestConnection()
    conn.sendEvent({
      method: 'event',
      params: {
        seq: ++core.seq,
        type: 'created',
        terminal: launchedAddr,
        data: launchedRec,
      },
    })
    await waitFor(
      () =>
        core.calls.some(
          (c) =>
            c.method === 'terminal.send' &&
            (c.params as { terminal?: string } | undefined)?.terminal ===
              launchedAddr,
        ),
      2_000,
      'dead-main recovery routine wake sent',
    )
    conn.sendEvent({
      method: 'event',
      params: {
        seq: ++core.seq,
        type: 'status',
        terminal: launchedAddr,
        data: { status: { state: 'working', app: 'claude' }, status_ms: 100 },
      },
    })
    // Extract the minted MCP bearer token from the launched terminal's `--mcp-config`
    const mcpCfgIdx = launchedRec.argv.indexOf('--mcp-config')
    expect(mcpCfgIdx).toBeGreaterThan(-1)
    const mcpCfgText = readFileSync(launchedRec.argv[mcpCfgIdx + 1]!, 'utf8')
    const token = /vpt_[A-Za-z0-9_-]+/.exec(mcpCfgText)?.[0]
    expect(token).toBeTruthy()
    const mcpRes = await fetch(wiring.runtime.getMcpServerUrl()!, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'post_message',
          arguments: {
            target: 'channel',
            content: 'Health OK',
            last_message: true,
          },
        },
      }),
    })
    expect(mcpRes.status).toBe(200)
    const runRes = await runPromise
    expect(runRes.status).toBe('ok')
    expect(runRes.output).toBe('Health OK')
    expect(runRes.terminalAddress).toBe(launchedAddr)
  })
})
