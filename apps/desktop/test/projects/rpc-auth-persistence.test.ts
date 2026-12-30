import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import { handleProjectsMcpBridgeHttpRequest } from '../../src/main/projects/mcp-server.ts'
import { physicalPath } from '../../src/main/projects/paths.ts'
import { registerProjectsDomain } from '../../src/main/projects/router-domain.ts'
import {
  ProjectRuntime,
  type ProjectRuntimeHerdrHost,
} from '../../src/main/projects/runtime.ts'
import { createHostServiceRouter } from '../../src/main/protocol-router/index.ts'
import type {
  HerdrMachine,
  HerdrRunInput,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../src/shared/herdr.ts'
import { defaultReadyScreenForEngine } from '../herdr-fake-core.ts'
import { readProjectSessionToken } from './test-token-helper.ts'

const scratchDirs: string[] = []
const cleanupFns: Array<() => Promise<void> | void> = []

function makeShortTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}

function initGitRepo(dir: string): string {
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: dir,
  })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir })
  writeFileSync(join(dir, 'README.md'), '# test repo\n')
  execFileSync('git', ['add', 'README.md'], { cwd: dir })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir })
  return physicalPath(dir)
}

function createPersistentHerdrHarness(home: string) {
  let seq = 1
  let connection: HerdrSnapshot['connection'] = 'connected'
  const terminals = new Map<string, HerdrTerminal>()
  const machines = new Map<string, HerdrMachine>()
  const snapshotListeners = new Set<(s: HerdrSnapshot) => void>()
  const worktreeService = new GitWorktreeService({ home })

  const buildSnapshot = (): HerdrSnapshot => ({
    connection,
    socketPath: '/tmp/rpc-persist-hc.sock',
    version: '0.1.23',
    coreName: 'local',
    features: [],
    terminals: [...terminals.values()],
    machines: [...machines.values()],
    docs: {},
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
  })

  const emitSnapshot = () => {
    const snap = buildSnapshot()
    for (const listener of snapshotListeners) listener(snap)
  }

  const host: ProjectRuntimeHerdrHost = {
    worktreeService,
    client: {
      getSnapshot: buildSnapshot,
      async run(input: HerdrRunInput): Promise<HerdrTerminal> {
        const address = input.on ? `${input.on}/t${seq++}` : `t${seq++}`
        const term: HerdrTerminal = {
          address,
          machine: input.on ?? null,
          engine: input.argv?.[0] ?? null,
          name: input.name ?? null,
          title: input.name ?? '',
          labels: { ...(input.labels ?? {}) },
          argv: [...(input.argv ?? [])],
          cwd: input.cwd ?? '',
          state: 'live',
          created_ms: Date.now(),
          finished_ms: null,
          pid: 9200 + seq,
          parent: null,
          cols: 120,
          rows: 40,
          keep: input.keep === true,
          reason: null,
          exit_code: null,
          signal: null,
          turn: 0,
          reported: false,
          status: { state: 'done' },
          status_ms: Date.now(),
          records: {},
          foreground: null,
          first_message: null,
          template: null,
          identity: '',
        }
        terminals.set(address, term)
        emitSnapshot()
        return term
      },
      async get(address: string) {
        const found = terminals.get(address)
        if (!found) throw new Error(`Terminal not found: ${address}`)
        return found
      },
      async label(address: string, labels: Record<string, string>) {
        const existing = terminals.get(address)
        if (!existing) throw new Error(`Terminal not found: ${address}`)
        const updated = {
          ...existing,
          labels: { ...existing.labels, ...labels },
        }
        terminals.set(address, updated)
        emitSnapshot()
        return updated
      },
      async send() {
        return { turn: 1, started: true, status: 'working' }
      },
      async readScreen(terminal: string) {
        const term = terminals.get(terminal)
        return {
          terminal,
          cols: 120,
          rows: 40,
          text: defaultReadyScreenForEngine(
            term?.argv?.[0] ?? term?.engine,
            `screen:${terminal}`,
          ),
        }
      },
      async kill(address: string) {
        const existing = terminals.get(address)
        if (!existing) throw new Error(`Terminal not found: ${address}`)
        const finished: HerdrTerminal = {
          ...existing,
          state: 'finished',
          exit_code: 0,
        }
        terminals.set(address, finished)
        emitSnapshot()
        return finished
      },
      async rm(address: string) {
        terminals.delete(address)
        emitSnapshot()
      },
    },
    subscribeSnapshot(listener) {
      snapshotListeners.add(listener)
      return () => snapshotListeners.delete(listener)
    },
  }

  return {
    host,
    terminals,
    machines,
    setConnection: (next: HerdrSnapshot['connection']) => {
      connection = next
      emitSnapshot()
    },
    emitSnapshot,
  }
}

async function callMcpToolHttp(
  url: string,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  const json = (await res.json()) as {
    result?: { content?: Array<{ text?: string }>; isError?: boolean }
    error?: {
      code: number
      message: string
      data?: { statusCode?: number; code?: string }
    }
  }
  const text = json.result?.content?.[0]?.text
  const payload =
    typeof text === 'string'
      ? (JSON.parse(text) as Record<string, unknown>)
      : undefined
  return { httpStatus: res.status, json, payload }
}

async function startRuntimeWithServers(
  agentDir: string,
  home: string,
  host: ProjectRuntimeHerdrHost,
) {
  const runtime = new ProjectRuntime({
    herdr: host,
    paths: { agentDir },
    launchOptions: { home, env: {} },
    sleepPolicyOptions: { sweepIntervalMs: 0 },
    routinePollIntervalMs: 0,
  })
  const router = createHostServiceRouter()
  registerProjectsDomain(router, runtime)
  await runtime.start()
  const mcpUrl = runtime.getMcpServerUrl()!
  const httpServer = createHttpServer((req, res) => {
    void handleProjectsMcpBridgeHttpRequest({
      req,
      res,
      rpcAuth: runtime.rpcAuth,
      ports: runtime.getMcpPorts(),
    })
  })
  await new Promise<void>((resolve) =>
    httpServer.listen(0, '127.0.0.1', resolve),
  )
  const addr = httpServer.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  const bridgeMcpUrl = `http://127.0.0.1:${port}/v1/projects/mcp`

  const closeAll = async () => {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()))
    await runtime.dispose()
  }

  return { runtime, router, mcpUrl, httpServer, bridgeMcpUrl, closeAll }
}

afterEach(async () => {
  for (const fn of cleanupFns.splice(0).reverse()) {
    await fn()
  }
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Projects RPC scoped token digest persistence across restarts (#1284)', () => {
  test('persists SHA-256 digests (0600, zero plaintext) across graceful restart & crash, enforces ACLs, persists revocations, and prunes orphaned/remote tokens accurately', async () => {
    const root = makeShortTempDir('vp-prs-')
    const repoDir = initGitRepo(makeShortTempDir('vp-prr-'))
    const home = join(root, 'h')
    const agentDir = join(root, 'a')
    const harness = createPersistentHerdrHarness(home)
    harness.machines.set('ssh-box', { name: 'ssh-box', state: 'connected' })

    const inst1 = await startRuntimeWithServers(agentDir, home, harness.host)
    let inst1Closed = false
    cleanupFns.push(async () => {
      if (!inst1Closed) await inst1.closeAll()
    })

    const projA = await inst1.runtime.createProject({
      name: 'Alpha',
      slug: 'proj-a',
      repos: [
        { id: 'r1', path: repoDir, machine: null, defaultBranch: 'main' },
      ],
    })
    await inst1.runtime.createProject({ name: 'Beta', slug: 'proj-b' })
    await inst1.runtime.createProject({
      name: 'Offline Gone',
      slug: 'proj-gone',
    })

    const oldMain = await inst1.runtime.launchMain('proj-a')
    const oldMainToken = readProjectSessionToken({
      env: oldMain.env,
      argv: oldMain.argv,
      agentDir,
      sessionBundle: oldMain.sessionBundle,
    })!
    const currentMain = await inst1.runtime.handoffMain('proj-a', {
      reason: 'Rotate before restart',
    })
    const mainToken = readProjectSessionToken({
      env: currentMain.launched.env,
      argv: currentMain.launched.argv,
      agentDir,
      sessionBundle: currentMain.launched.sessionBundle,
    })!
    expect(inst1.runtime.rpcAuth.verifyToken(oldMainToken)).toBeNull()

    const liveWorker = await inst1.runtime.spawnThread('proj-a', {
      title: 'Live worker',
      repoId: 'r1',
      runSetupScript: false,
    })
    const liveWorkerToken = readProjectSessionToken({
      env: liveWorker.env,
      argv: liveWorker.argv,
      agentDir,
      sessionBundle: liveWorker.sessionBundle,
    })!

    const exitedWorker = await inst1.runtime.spawnThread('proj-a', {
      title: 'Offline exited worker',
      repoId: 'r1',
      runSetupScript: false,
    })
    const exitedWorkerToken = readProjectSessionToken({
      env: exitedWorker.env,
      argv: exitedWorker.argv,
      agentDir,
      sessionBundle: exitedWorker.sessionBundle,
    })!

    const killedWorker = await inst1.runtime.spawnThread('proj-a', {
      title: 'Explicitly killed worker',
      repoId: 'r1',
      runSetupScript: false,
    })
    const killedWorkerToken = readProjectSessionToken({
      env: killedWorker.env,
      argv: killedWorker.argv,
      agentDir,
      sessionBundle: killedWorker.sessionBundle,
    })!
    await inst1.runtime.killThread('proj-a', killedWorker.thread.id)

    const goneMain = await inst1.runtime.launchMain('proj-gone')
    const goneMainToken = readProjectSessionToken({
      env: goneMain.env,
      argv: goneMain.argv,
      agentDir,
      sessionBundle: goneMain.sessionBundle,
    })!

    // Register two remote SSH workers directly (one will stay live, one will finish offline)
    const remoteLiveTerm = await harness.host.client.run({
      argv: ['claude'],
      cwd: '/remote/repo',
      on: 'ssh-box',
      labels: {
        'vela.project': 'proj-a',
        'vela.role': 'thread',
        'vela.thread': 'thr_rem_live',
        'vela.project.id': projA.id,
      },
      keep: true,
    })
    const remoteDeadTerm = await harness.host.client.run({
      argv: ['claude'],
      cwd: '/remote/repo',
      on: 'ssh-box',
      labels: {
        'vela.project': 'proj-a',
        'vela.role': 'thread',
        'vela.thread': 'thr_rem_dead',
        'vela.project.id': projA.id,
      },
      keep: true,
    })
    await inst1.runtime.store.mutateThreads('proj-a', (existing) => ({
      next: [
        ...existing,
        {
          id: 'thr_rem_live',
          title: 'Remote live worker',
          terminalAddress: remoteLiveTerm.address,
          machine: 'ssh-box',
          engine: 'claude',
          status: 'working',
          pinned: false,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        {
          id: 'thr_rem_dead',
          title: 'Remote exited worker',
          terminalAddress: remoteDeadTerm.address,
          machine: 'ssh-box',
          engine: 'claude',
          status: 'working',
          pinned: false,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ],
      result: undefined,
    }))
    const remoteLiveToken = inst1.runtime.rpcAuth.mintToken({
      projectId: projA.id,
      projectSlug: 'proj-a',
      threadId: 'thr_rem_live',
      role: 'thread',
    }).token
    const remoteDeadToken = inst1.runtime.rpcAuth.mintToken({
      projectId: projA.id,
      projectSlug: 'proj-a',
      threadId: 'thr_rem_dead',
      role: 'thread',
    }).token
    await inst1.runtime.rpcAuth.flush()

    // 1. Verify persisted digest file permissions & ZERO plaintext tokens on disk
    const tokenStoreFile = inst1.runtime.root.rpcTokensFile
    expect(existsSync(tokenStoreFile)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(tokenStoreFile).mode & 0o777).toBe(0o600)
    }
    const rawDisk = readFileSync(tokenStoreFile, 'utf8')
    expect(rawDisk).not.toContain('vpt_')
    for (const secret of [
      oldMainToken,
      mainToken,
      liveWorkerToken,
      exitedWorkerToken,
      killedWorkerToken,
      goneMainToken,
      remoteLiveToken,
      remoteDeadToken,
    ]) {
      expect(rawDisk).not.toContain(secret)
    }

    // 2. Graceful Desktop shutdown: disposed runtime clears RAM but preserves disk digests
    await inst1.closeAll()
    inst1Closed = true
    expect(inst1.runtime.rpcAuth.activeTokenCount).toBe(0)
    expect(inst1.runtime.rpcAuth.verifyToken(mainToken)).toBeNull()

    // Simulate offline mutations while Desktop is down:
    // - exitedWorker finished
    // - proj-gone archived/deleted on disk
    // - ssh-box temporarily disconnected (and remoteDeadTerm finished before reconnect)
    const finishedLocal = harness.terminals.get(exitedWorker.terminal.address)!
    harness.terminals.set(exitedWorker.terminal.address, {
      ...finishedLocal,
      state: 'finished',
      exit_code: 0,
    })
    rmSync(inst1.runtime.store.layoutFor('proj-gone').projectDir, {
      recursive: true,
      force: true,
    })
    harness.machines.set('ssh-box', { name: 'ssh-box', state: 'disconnected' })
    harness.terminals.delete(remoteLiveTerm.address)
    harness.terminals.delete(remoteDeadTerm.address)

    // 3. Start fresh Desktop controller on same agentDir
    const inst2 = await startRuntimeWithServers(agentDir, home, harness.host)
    let inst2Closed = false
    cleanupFns.push(async () => {
      if (!inst2Closed) await inst2.closeAll()
    })

    // 3a. Live Main token works across BOTH loopback /mcp & Bridge /v1/projects/mcp with identical fail-closed ACLs
    const localInfo = await callMcpToolHttp(
      inst2.mcpUrl,
      mainToken,
      'get_project_info',
    )
    expect(localInfo.httpStatus).toBe(200)
    expect(localInfo.payload).toMatchObject({ ok: true, slug: 'proj-a' })

    const bridgeInfo = await callMcpToolHttp(
      inst2.bridgeMcpUrl,
      mainToken,
      'get_project_info',
    )
    expect(bridgeInfo.httpStatus).toBe(200)
    expect(bridgeInfo.payload).toMatchObject({ ok: true, slug: 'proj-a' })

    const crossProject = await callMcpToolHttp(
      inst2.mcpUrl,
      mainToken,
      'get_project_info',
      { project_slug: 'proj-b' },
    )
    expect(crossProject.json.error?.data).toMatchObject({
      statusCode: 403,
      code: 'unauthorized',
    })

    const bypassAttempt = await callMcpToolHttp(
      inst2.mcpUrl,
      mainToken,
      'create_thread',
      {
        title: 'Nope',
        prompt: 'bypass',
        repo_id: 'r1',
        bypass_permissions: true,
      },
    )
    expect(bypassAttempt.json.error?.data).toMatchObject({
      statusCode: 403,
      code: 'unauthorized',
    })

    // 3b. Live Worker token works & still blocked from Main-only ops
    const workerRead = await callMcpToolHttp(
      inst2.mcpUrl,
      liveWorkerToken,
      'get_project_info',
    )
    expect(workerRead.httpStatus).toBe(200)
    expect(workerRead.payload).toMatchObject({ ok: true, slug: 'proj-a' })

    const workerSpawn = await callMcpToolHttp(
      inst2.mcpUrl,
      liveWorkerToken,
      'create_thread',
      { title: 'Forbidden', prompt: 'x', repo_id: 'r1' },
    )
    expect(workerSpawn.json.error?.data).toMatchObject({
      statusCode: 403,
      code: 'unauthorized',
    })

    // 3c. Revoked & orphaned tokens stay rejected (401)
    for (const deadTok of [
      oldMainToken,
      killedWorkerToken,
      exitedWorkerToken,
      goneMainToken,
    ]) {
      const res = await callMcpToolHttp(
        inst2.mcpUrl,
        deadTok,
        'get_project_info',
      )
      expect(res.httpStatus).toBe(401)
    }

    // 3d. Remote tokens stay preserved while ssh-box is disconnected
    expect(inst2.runtime.rpcAuth.verifyToken(remoteLiveToken)).not.toBeNull()
    expect(inst2.runtime.rpcAuth.verifyToken(remoteDeadToken)).not.toBeNull()

    // Once ssh-box reconnects: live remote worker stays valid, dead remote worker is pruned!
    harness.machines.set('ssh-box', { name: 'ssh-box', state: 'connected' })
    harness.terminals.set(remoteLiveTerm.address, remoteLiveTerm)
    harness.terminals.set(remoteDeadTerm.address, {
      ...remoteDeadTerm,
      state: 'finished',
      exit_code: 0,
    })
    await inst2.runtime.reconcileNow()
    expect(inst2.runtime.rpcAuth.verifyToken(remoteLiveToken)).not.toBeNull()
    expect(inst2.runtime.rpcAuth.verifyToken(remoteDeadToken)).toBeNull()

    // 4. Scoped loopback MCP `get_project_info` works on the exact persisted port after restart!
    expect(inst2.mcpUrl).toBe(inst1.mcpUrl)
    const afterRestartInfo = await callMcpToolHttp(
      inst2.mcpUrl,
      mainToken,
      'get_project_info',
    )
    expect(afterRestartInfo.httpStatus).toBe(200)
    expect(afterRestartInfo.payload?.slug).toBe('proj-a')

    // 5. Crash survival (NO runtime.dispose()): spawn worker, kill servers/lock only, restart runtime3
    const crashWorker = await inst2.runtime.spawnThread('proj-a', {
      title: 'Survives crash',
      repoId: 'r1',
      runSetupScript: false,
    })
    const crashWorkerToken = readProjectSessionToken({
      env: crashWorker.env,
      argv: crashWorker.argv,
      agentDir,
      sessionBundle: crashWorker.sessionBundle,
    })!
    await new Promise<void>((resolve) =>
      inst2.httpServer.close(() => resolve()),
    )
    // Simulate hard crash: release lock without calling inst2.runtime.dispose()
    const lockPath = join(agentDir, '.projects-controller.lock')
    if (existsSync(lockPath)) unlinkSync(lockPath)
    inst2Closed = true
    cleanupFns.push(() => inst2.runtime.dispose())

    const inst3 = await startRuntimeWithServers(agentDir, home, harness.host)
    cleanupFns.push(() => inst3.closeAll())
    expect(inst3.runtime.rpcAuth.verifyToken(crashWorkerToken)).toMatchObject({
      projectSlug: 'proj-a',
      threadId: crashWorker.thread.id,
      role: 'thread',
    })

    // 6. Explicit revokeAll() persists empty token store across restart
    inst3.runtime.rpcAuth.revokeAll()
    await inst3.runtime.rpcAuth.flush()
    await inst3.closeAll()

    const inst4 = await startRuntimeWithServers(agentDir, home, harness.host)
    cleanupFns.push(() => inst4.closeAll())
    expect(inst4.runtime.rpcAuth.activeTokenCount).toBe(0)
    expect(inst4.runtime.rpcAuth.verifyToken(mainToken)).toBeNull()
    expect(inst4.runtime.rpcAuth.verifyToken(crashWorkerToken)).toBeNull()
  })

  test('fails closed on symlink or malformed .projects-rpc-tokens.json and releases controller lock cleanly', async () => {
    const root = makeShortTempDir('vp-sec-')
    const home = join(root, 'h')
    const agentDir = join(root, 'a')
    const outsideFile = join(root, 'outside.json')
    writeFileSync(
      outsideFile,
      JSON.stringify({ schemaVersion: 1, updatedAt: Date.now(), tokens: [] }),
    )
    const harness = createPersistentHerdrHarness(home)

    // Bootstrap agentDir via clean start/dispose
    const boot = new ProjectRuntime({
      herdr: harness.host,
      paths: { agentDir },
      launchOptions: { home, env: {} },
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      routinePollIntervalMs: 0,
    })
    await boot.start()
    const tokenStorePath = boot.root.rpcTokensFile
    const lockPath = join(agentDir, '.projects-controller.lock')
    await boot.dispose()

    // 1a. Symlink created BEFORE construction fails closed immediately at root layout check
    symlinkSync(outsideFile, tokenStorePath)
    expect(
      () =>
        new ProjectRuntime({
          herdr: harness.host,
          paths: { agentDir },
          launchOptions: { home, env: {} },
          sleepPolicyOptions: { sweepIntervalMs: 0 },
          routinePollIntervalMs: 0,
        }),
    ).toThrow(/symbolic link/i)
    unlinkSync(tokenStorePath)

    // 1b. Symlink created AFTER construction and before start() rejects and releases .projects-controller.lock
    const symRuntime = new ProjectRuntime({
      herdr: harness.host,
      paths: { agentDir },
      launchOptions: { home, env: {} },
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      routinePollIntervalMs: 0,
    })
    symlinkSync(outsideFile, tokenStorePath)
    await expect(symRuntime.start()).rejects.toThrow(/symbolic link/i)
    expect(existsSync(lockPath)).toBe(false)
    unlinkSync(tokenStorePath)

    // 2. Malformed JSON must reject loudly and release .projects-controller.lock
    writeFileSync(tokenStorePath, '{not valid json', { mode: 0o600 })
    const badRuntime = new ProjectRuntime({
      herdr: harness.host,
      paths: { agentDir },
      launchOptions: { home, env: {} },
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      routinePollIntervalMs: 0,
    })
    await expect(badRuntime.start()).rejects.toThrow(/Malformed JSON/i)
    expect(existsSync(lockPath)).toBe(false)
  })

  test('closes all adversarial race/security windows: disconnected offline archive/recreate, dispose mid-killThread, stale finished terminal on live wake, transient listThreads error, and invalid ttlMs', async () => {
    const root = makeShortTempDir('vp-adv-')
    const repoDir = initGitRepo(makeShortTempDir('vp-adr-'))
    const home = join(root, 'h')
    const agentDir = join(root, 'a')
    const harness = createPersistentHerdrHarness(home)

    // 1. In-flight killThread during runtime.dispose() must STILL persist revocation to disk
    let releaseKill!: () => void
    let killEntered!: () => void
    const killEnteredPromise = new Promise<void>((r) => {
      killEntered = r
    })
    const origKill = harness.host.client.kill!.bind(harness.host.client)
    let holdNextKill = false
    harness.host.client.kill = async (address: string) => {
      if (holdNextKill) {
        holdNextKill = false
        killEntered()
        await new Promise<void>((r) => {
          releaseKill = r
        })
      }
      return await origKill(address)
    }

    const inst1 = await startRuntimeWithServers(agentDir, home, harness.host)
    let inst1Closed = false
    cleanupFns.push(async () => {
      if (!inst1Closed) await inst1.closeAll()
    })

    await inst1.runtime.createProject({
      name: 'Race Proj',
      slug: 'race-proj',
      repos: [
        { id: 'r1', path: repoDir, machine: null, defaultBranch: 'main' },
      ],
    })
    await inst1.runtime.createProject({ name: 'Recreated', slug: 'recreated' })
    await inst1.runtime.createProject({
      name: 'Archived Offline',
      slug: 'arch-off',
    })

    // Non-finite ttlMs rejected loudly
    expect(() =>
      inst1.runtime.rpcAuth.mintToken({
        projectId: 'p1',
        projectSlug: 'race-proj',
        threadId: 't1',
        role: 'thread',
        ttlMs: Number.NaN,
      }),
    ).toThrow(/ttlMs/i)

    const liveWorker = await inst1.runtime.spawnThread('race-proj', {
      title: 'Live worker survives transient read error',
      repoId: 'r1',
      runSetupScript: false,
    })
    const liveWorkerToken = readProjectSessionToken({
      env: liveWorker.env,
      argv: liveWorker.argv,
      agentDir,
      sessionBundle: liveWorker.sessionBundle,
    })!

    const killRaceWorker = await inst1.runtime.spawnThread('race-proj', {
      title: 'Killed mid-dispose',
      repoId: 'r1',
      runSetupScript: false,
    })
    const killRaceToken = readProjectSessionToken({
      env: killRaceWorker.env,
      argv: killRaceWorker.argv,
      agentDir,
      sessionBundle: killRaceWorker.sessionBundle,
    })!

    const recreatedMain = await inst1.runtime.launchMain('recreated')
    const recreatedOldToken = readProjectSessionToken({
      env: recreatedMain.env,
      argv: recreatedMain.argv,
      agentDir,
      sessionBundle: recreatedMain.sessionBundle,
    })!
    const archivedMain = await inst1.runtime.launchMain('arch-off')
    const archivedOldToken = readProjectSessionToken({
      env: archivedMain.env,
      argv: archivedMain.argv,
      agentDir,
      sessionBundle: archivedMain.sessionBundle,
    })!

    // Start killThread, wait until it is inside herdr.client.kill, then call runtime.dispose()
    holdNextKill = true
    const killPromise = inst1.runtime.killThread(
      'race-proj',
      killRaceWorker.thread.id,
    )
    await killEnteredPromise
    const disposePromise = inst1.closeAll()
    releaseKill()
    await Promise.all([killPromise, disposePromise])
    inst1Closed = true

    // Simulate offline mutations BEFORE next controller starts with hc STILL DISCONNECTED:
    // - archive arch-off on disk
    // - delete + recreate 'recreated' with a BRAND-NEW projectId
    const archFile = inst1.runtime.store.layoutFor('arch-off').projectFile
    const archJson = JSON.parse(readFileSync(archFile, 'utf8')) as Record<
      string,
      unknown
    >
    archJson.archived = true
    writeFileSync(archFile, JSON.stringify(archJson, null, 2))

    const recFile = inst1.runtime.store.layoutFor('recreated').projectFile
    const recJson = JSON.parse(readFileSync(recFile, 'utf8')) as Record<
      string,
      unknown
    >
    recJson.id = 'proj_brand_new_id'
    writeFileSync(recFile, JSON.stringify(recJson, null, 2))

    // Start inst2 while herdr-core is STILL disconnected!
    harness.setConnection('disconnected')
    const inst2 = await startRuntimeWithServers(agentDir, home, harness.host)
    cleanupFns.push(() => inst2.closeAll())

    // 2. All three revoked/offline-invalid tokens MUST fail 401 EVEN BEFORE hc connects!
    for (const badToken of [
      killRaceToken,
      recreatedOldToken,
      archivedOldToken,
    ]) {
      const res = await callMcpToolHttp(
        inst2.mcpUrl,
        badToken,
        'get_project_info',
      )
      expect(res.httpStatus).toBe(401)
    }

    // Also test live runtime guard in MCP HTTP auth if project is archived on disk mid-run
    const liveProjFile = inst2.runtime.store.layoutFor('race-proj').projectFile
    const origLiveProjRaw = readFileSync(liveProjFile, 'utf8')
    // 3. Transient store.listThreads failure during connected reconcile MUST NOT revoke live worker token!
    const origListThreads = inst2.runtime.store.listThreads.bind(
      inst2.runtime.store,
    )
    let failThreadsOnce = true
    inst2.runtime.store.listThreads = async (slug: string) => {
      if (slug === 'race-proj' && failThreadsOnce) {
        failThreadsOnce = false
        throw new Error('simulated transient EIO on threads.json')
      }
      return await origListThreads(slug)
    }
    harness.setConnection('connected')
    await inst2.runtime.reconcileNow()
    expect(inst2.runtime.rpcAuth.verifyToken(liveWorkerToken)).not.toBeNull()

    // 4. Stale finished terminal with SAME (slug, threadId) as a live woken terminal must NOT revoke fresh token
    harness.terminals.set('t_stale_old', {
      ...harness.terminals.get(liveWorker.terminal.address)!,
      address: 't_stale_old',
      state: 'finished',
      exit_code: 0,
    })
    await inst2.runtime.reconcileNow()
    expect(inst2.runtime.rpcAuth.verifyToken(liveWorkerToken)).not.toBeNull()

    // 5. Mid-run offline archive on disk causes MCP HTTP auth to fail closed (401) & revoke
    const mutLive = JSON.parse(origLiveProjRaw) as Record<string, unknown>
    mutLive.archived = true
    writeFileSync(liveProjFile, JSON.stringify(mutLive, null, 2))
    const archivedMidRun = await callMcpToolHttp(
      inst2.mcpUrl,
      liveWorkerToken,
      'get_project_info',
    )
    expect(archivedMidRun.httpStatus).toBe(401)
    expect(inst2.runtime.rpcAuth.verifyToken(liveWorkerToken)).toBeNull()

    // 6. Rejected tracked auth mutations must never emit an unhandledRejection
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      await expect(
        inst2.runtime.archiveProject('missing-slug-for-codex-p2'),
      ).rejects.toThrow(/does not exist/i)
      await new Promise((r) => setTimeout(r, 20))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})
