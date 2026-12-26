import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type BridgeServer,
  createBridgeServer,
} from '../../src/bridge/server.ts'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import { physicalPath } from '../../src/main/projects/paths.ts'
import { registerProjectsDomain } from '../../src/main/projects/router-domain.ts'
import {
  sendProjectsSocketRequest,
  startProjectsRpcSocketServer,
} from '../../src/main/projects/rpc-server.ts'
import {
  ProjectRuntime,
  type ProjectRuntimeHerdrHost,
} from '../../src/main/projects/runtime.ts'
import { createHostServiceRouter } from '../../src/main/protocol-router/index.ts'
import type {
  HerdrRunInput,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../src/shared/herdr.ts'
import { FakeHerdrCore } from '../herdr-fake-core.ts'

const scratchDirs: string[] = []
const cleanupFns: Array<() => Promise<void> | void> = []

function makeShortTempDir(prefix: string): string {
  // Keep paths short so `<dir>/projects.sock` stays well below macOS 104-byte sun_path limit.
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

function createRpcTestHerdrHost(home: string) {
  let seq = 1
  const terminals = new Map<string, HerdrTerminal>()
  const sent: Array<{ terminal: string; text: string }> = []
  const snapshotListeners = new Set<(s: HerdrSnapshot) => void>()
  const worktreeService = new GitWorktreeService({ home })

  const buildSnapshot = (): HerdrSnapshot => ({
    connection: 'connected',
    socketPath: '/tmp/rpc-test-hc.sock',
    version: '0.1.23',
    coreName: 'local',
    features: [],
    terminals: [...terminals.values()],
    machines: [],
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
        const address = `t${seq++}`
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
          pid: 8100 + seq,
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
      async send(terminal: string, text: string) {
        sent.push({ terminal, text })
        return { turn: 1, started: true, status: 'working' }
      },
      async readScreen(terminal: string) {
        return {
          terminal,
          cols: 120,
          rows: 40,
          text: `screen:${terminal}`,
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

  return { host, terminals, sent }
}

async function postHttpRpc(
  baseUrl: string,
  body: unknown,
  authHeader?: string,
) {
  const res = await fetch(`${baseUrl}/v1/projects/rpc`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(authHeader ? { Authorization: authHeader } : {}),
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  const json = (await res.json()) as {
    ok: boolean
    data?: unknown
    error?: { code: string; message: string; p2pCode?: string }
  }
  return { status: res.status, json }
}

afterEach(async () => {
  for (const fn of cleanupFns.splice(0).reverse()) {
    await fn()
  }
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Projects Control Plane RPC Auth, Unix Socket (0600), and Bridge HTTP /v1/projects/rpc (Slice C3)', () => {
  test('launcher mints real 256-bit scoped tokens into env, verifies constant-time, and revokes on handoff/kill/archive/delete/dispose', async () => {
    let nowMs = 1_700_000_000_000
    const root = makeShortTempDir('vp-tok-')
    const repoDir = initGitRepo(makeShortTempDir('vp-repo-'))
    const home = join(root, 'h')
    const harness = createRpcTestHerdrHost(home)
    const runtime = new ProjectRuntime({
      herdr: harness.host,
      paths: { agentDir: join(root, 'a') },
      launchOptions: { home, env: {} },
      remoteApiBaseUrl: 'https://host.tailnet:4747/v1/projects/rpc',
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      routinePollIntervalMs: 0,
      now: () => nowMs,
    })
    cleanupFns.push(() => runtime.dispose())
    await runtime.start()

    const projA = await runtime.createProject({
      name: 'Alpha',
      slug: 'alpha',
      repos: [
        { id: 'r1', path: repoDir, machine: null, defaultBranch: 'main' },
      ],
    })

    // 1. launchMain injects VELA_PROJECT_SOCK + VELA_PROJECT_API + verifiable 256-bit VELA_PROJECT_TOKEN
    const mainLaunch = await runtime.launchMain('alpha')
    expect(mainLaunch.env.VELA_PROJECT_SOCK).toBe(runtime.root.projectsSockFile)
    expect(mainLaunch.env.VELA_PROJECT_API).toBe(
      'https://host.tailnet:4747/v1/projects/rpc',
    )
    const mainToken = mainLaunch.env.VELA_PROJECT_TOKEN!
    expect(mainToken).toMatch(/^vpt_[0-9a-f]{64}$/)
    expect(runtime.rpcAuth.verifyToken(mainToken)).toMatchObject({
      projectId: projA.id,
      projectSlug: 'alpha',
      threadId: mainLaunch.threadId,
      role: 'main',
    })

    // 2. spawnThread injects valid 'thread' role token
    const workerLaunch = await runtime.spawnThread('alpha', {
      title: 'Implement auth',
      repoId: 'r1',
      runSetupScript: false,
    })
    const workerToken = workerLaunch.env.VELA_PROJECT_TOKEN!
    expect(workerToken).toMatch(/^vpt_[0-9a-f]{64}$/)
    expect(workerToken).not.toBe(mainToken)
    expect(runtime.rpcAuth.verifyToken(workerToken)).toMatchObject({
      projectId: projA.id,
      projectSlug: 'alpha',
      threadId: workerLaunch.thread.id,
      role: 'thread',
    })

    // 3. Forged / expired tokens fail verification
    expect(runtime.rpcAuth.verifyToken(`vpt_${'0'.repeat(64)}`)).toBeNull()
    expect(runtime.rpcAuth.verifyToken('not-a-token')).toBeNull()
    const shortLived = runtime.rpcAuth.mintToken({
      projectId: projA.id,
      projectSlug: 'alpha',
      threadId: 'thr_exp',
      role: 'thread',
      ttlMs: 1_000,
    })
    expect(runtime.rpcAuth.verifyToken(shortLived.token)).not.toBeNull()
    nowMs += 1_500
    expect(runtime.rpcAuth.verifyToken(shortLived.token)).toBeNull()

    // 4. killThread immediately revokes that thread's token
    await runtime.killThread('alpha', workerLaunch.thread.id)
    expect(runtime.rpcAuth.verifyToken(workerToken)).toBeNull()
    expect(runtime.rpcAuth.verifyToken(mainToken)).not.toBeNull()

    // 5. handoffMain revokes previous archived Main token and mints fresh token for new Main
    const handedOff = await runtime.handoffMain('alpha', {
      reason: 'Context rotation',
    })
    expect(runtime.rpcAuth.verifyToken(mainToken)).toBeNull()
    const newMainToken = handedOff.launched.env.VELA_PROJECT_TOKEN!
    expect(runtime.rpcAuth.verifyToken(newMainToken)).not.toBeNull()

    // 6. archiveProject revokes all project tokens
    await runtime.archiveProject('alpha')
    expect(runtime.rpcAuth.verifyToken(newMainToken)).toBeNull()

    // 7. deleteProject & dispose revoke tokens cleanly
    const projB = await runtime.createProject({ name: 'Beta', slug: 'beta' })
    const bTok = runtime.rpcAuth.mintToken({
      projectId: projB.id,
      projectSlug: 'beta',
      threadId: 'main_b',
      role: 'main',
    })
    await runtime.deleteProject('beta')
    expect(runtime.rpcAuth.verifyToken(bTok.token)).toBeNull()

    const projC = await runtime.createProject({ name: 'Gamma', slug: 'gamma' })
    const cTok = runtime.rpcAuth.mintToken({
      projectId: projC.id,
      projectSlug: 'gamma',
      threadId: 'main_c',
      role: 'main',
    })
    await runtime.dispose()
    expect(runtime.rpcAuth.verifyToken(cTok.token)).toBeNull()
    expect(runtime.rpcAuth.activeTokenCount).toBe(0)
  })

  test('Unix Domain Socket projects.sock (0600) + strict ACL + controller context + clean unlink on shutdown', async () => {
    const root = makeShortTempDir('vp-sk-')
    const repoDir = initGitRepo(makeShortTempDir('vp-sr-'))
    const home = join(root, 'h')
    const harness = createRpcTestHerdrHost(home)
    const runtime = new ProjectRuntime({
      herdr: harness.host,
      paths: { agentDir: join(root, 'a') },
      launchOptions: { home, env: {} },
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      routinePollIntervalMs: 0,
    })
    const router = createHostServiceRouter()
    registerProjectsDomain(router, runtime)
    cleanupFns.push(() => runtime.dispose())
    await runtime.start()

    const sockServer = await startProjectsRpcSocketServer({ runtime, router })
    cleanupFns.push(() => sockServer.close())

    // Verify strict 0600 permissions on socket & controller token file
    expect(existsSync(sockServer.socketPath)).toBe(true)
    expect(existsSync(sockServer.controllerTokenPath)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(sockServer.socketPath).mode & 0o777).toBe(0o600)
      expect(statSync(sockServer.controllerTokenPath).mode & 0o777).toBe(0o600)
    }

    // 1. Unauthenticated & forged socket requests fail closed (401 unauthorized)
    const noAuth = await sendProjectsSocketRequest({
      socketPath: sockServer.socketPath,
      request: { method: 'listProjects' },
    })
    expect(noAuth.ok).toBe(false)
    if (!noAuth.ok) {
      expect(noAuth.status).toBe(401)
      expect(noAuth.error.code).toBe('unauthorized')
    }

    const forged = await sendProjectsSocketRequest({
      socketPath: sockServer.socketPath,
      token: `vpt_${'f'.repeat(64)}`,
      request: { method: 'info', projectSlug: 'proj-a' },
    })
    expect(forged.ok).toBe(false)
    if (!forged.ok) {
      expect(forged.status).toBe(401)
      expect(forged.error.code).toBe('unauthorized')
    }

    // 2. Local controller token can create/manage projects & instructions
    const createA = await sendProjectsSocketRequest({
      socketPath: sockServer.socketPath,
      token: sockServer.controllerToken,
      request: {
        method: 'createProject',
        name: 'Project A',
        slug: 'proj-a',
        useAccountMemory: false,
        repos: [
          { id: 'repo-a', path: repoDir, machine: null, defaultBranch: 'main' },
        ],
      },
    })
    expect(createA.ok).toBe(true)

    const createB = await sendProjectsSocketRequest({
      socketPath: sockServer.socketPath,
      token: sockServer.controllerToken,
      request: {
        method: 'createProject',
        name: 'Project B',
        slug: 'proj-b',
      },
    })
    expect(createB.ok).toBe(true)

    const writeInstr = await sendProjectsSocketRequest({
      socketPath: sockServer.socketPath,
      token: sockServer.controllerToken,
      request: {
        method: 'instructions',
        action: 'write',
        projectSlug: 'proj-a',
        content: 'Always run tests before merging.',
      },
    })
    expect(writeInstr.ok).toBe(true)

    const mainA = await runtime.launchMain('proj-a')
    const mainAToken = mainA.env.VELA_PROJECT_TOKEN!
    const threadA = await runtime.spawnThread('proj-a', {
      title: 'Worker One',
      repoId: 'repo-a',
      runSetupScript: false,
    })
    const threadAToken = threadA.env.VELA_PROJECT_TOKEN!

    // 3. Project A Main token: allowed within proj-a, blocked on proj-b & privileged ops
    const infoA = await sendProjectsSocketRequest({
      socketPath: sockServer.socketPath,
      token: mainAToken,
      request: { method: 'info' },
    })
    expect(infoA.ok).toBe(true)

    const crossReadB = await sendProjectsSocketRequest({
      socketPath: sockServer.socketPath,
      token: mainAToken,
      request: { method: 'info', projectSlug: 'proj-b' },
    })
    expect(crossReadB.ok).toBe(false)
    if (!crossReadB.ok) {
      expect(crossReadB.status).toBe(403)
      expect(crossReadB.error.code).toBe('unauthorized')
    }

    // Account memory blocked when useAccountMemory=false (even with includeAccount: true!)
    const accountMemLeak = await sendProjectsSocketRequest({
      socketPath: sockServer.socketPath,
      token: mainAToken,
      request: {
        method: 'memory',
        action: 'list',
        includeAccount: true,
      },
    })
    expect(accountMemLeak.ok).toBe(false)
    if (!accountMemLeak.ok) {
      expect(accountMemLeak.status).toBe(403)
      expect(accountMemLeak.error.code).toBe('unauthorized')
    }

    // Arbitrary host file read via library.upload(sourcePath) or linkFolder MUST fail closed (403)
    const linkEscape = await sendProjectsSocketRequest({
      socketPath: sockServer.socketPath,
      token: mainAToken,
      request: {
        method: 'library',
        action: 'linkFolder',
        hostPath: '/tmp',
      },
    })
    expect(linkEscape.ok).toBe(false)
    if (!linkEscape.ok) expect(linkEscape.status).toBe(403)

    const uploadHostPath = await sendProjectsSocketRequest({
      socketPath: sockServer.socketPath,
      token: mainAToken,
      request: {
        method: 'library',
        action: 'upload',
        sourcePath: '/etc/hosts',
      },
    })
    expect(uploadHostPath.ok).toBe(false)
    if (!uploadHostPath.ok) expect(uploadHostPath.status).toBe(403)

    // 4. Thread role token: allowed read/memory save/artifact inline, blocked from Main-only ops
    const threadMemSave = await sendProjectsSocketRequest({
      socketPath: sockServer.socketPath,
      token: threadAToken,
      request: {
        method: 'memory',
        action: 'save',
        name: 'Auth Note',
        type: 'project',
        content: 'Token verification uses timingSafeEqual.',
      },
    })
    expect(threadMemSave.ok).toBe(true)
    if (threadMemSave.ok) {
      expect(
        (threadMemSave.data as { sourceThreadId?: string }).sourceThreadId,
      ).toBe(threadA.thread.id)
    }

    const threadReadInstr = await sendProjectsSocketRequest({
      socketPath: sockServer.socketPath,
      token: threadAToken,
      request: { method: 'instructions', action: 'read' },
    })
    expect(threadReadInstr.ok).toBe(true)

    for (const forbiddenReq of [
      { method: 'handoff' },
      { method: 'deleteProject', projectSlug: 'proj-a' },
      {
        method: 'propose',
        proposals: [{ title: 'Unauthorized worker proposal' }],
      },
      { method: 'spawn', title: 'Unauthorized worker spawn', repoId: 'repo-a' },
      { method: 'steer', threadId: threadA.thread.id, text: 'hi' },
      { method: 'resolve', threadId: threadA.thread.id },
      {
        method: 'message',
        action: 'notify',
        toProjectSlug: 'proj-b',
        body: 'worker P2P blocked',
      },
      { method: 'instructions', action: 'write', content: 'overwrite!' },
      {
        method: 'updateProject',
        projectSlug: 'proj-a',
        patch: { p2pEnabled: false },
      },
    ]) {
      const res = await sendProjectsSocketRequest({
        socketPath: sockServer.socketPath,
        token: threadAToken,
        request: forbiddenReq,
      })
      expect(res.ok, `thread role must be denied ${forbiddenReq.method}`).toBe(
        false,
      )
      if (!res.ok) {
        expect(res.status).toBe(403)
        expect(res.error.code).toBe('unauthorized')
      }
    }

    // 5. Clean shutdown unlinks projects.sock and controller token file
    await sockServer.close()
    expect(existsSync(sockServer.socketPath)).toBe(false)
    expect(existsSync(sockServer.controllerTokenPath)).toBe(false)
  })

  test('remote Bridge HTTP POST /v1/projects/rpc enforces scoped Bearer tokens, ACL, and drives end-to-end P2P + CRUD', async () => {
    const root = makeShortTempDir('vp-br-')
    const home = join(root, 'h')
    const core = new FakeHerdrCore()
    cleanupFns.push(() => core.close())
    await core.listen()

    const harness = createRpcTestHerdrHost(home)
    const runtime = new ProjectRuntime({
      herdr: harness.host,
      paths: { agentDir: join(root, 'a') },
      launchOptions: { home, env: {} },
      p2pOptions: { defaultAskTimeoutMs: 3_000, sendRetryDelaysMs: [10] },
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      routinePollIntervalMs: 0,
    })
    cleanupFns.push(() => runtime.dispose())
    await runtime.start()

    const bridge: BridgeServer = await createBridgeServer({
      host: '127.0.0.1',
      port: 0,
      serverName: 'C3 RPC Bridge',
      projectRuntime: runtime,
      configOptions: { configPath: join(root, 'bridge.json') },
      herdrOptions: { socketPath: core.socketPath, home },
      userDataDir: home,
      enableVelaDaemon: false,
      heartbeatIntervalMs: 0,
    })
    cleanupFns.push(() => bridge.dispose())

    await runtime.createProject({ name: 'Alpha', slug: 'proj-a' })
    await runtime.createProject({ name: 'Beta', slug: 'proj-b' })
    const mainA = await runtime.launchMain('proj-a')
    const mainB = await runtime.launchMain('proj-b')
    const tokA = mainA.env.VELA_PROJECT_TOKEN!
    const tokB = mainB.env.VELA_PROJECT_TOKEN!

    // 1. Missing / forged / Bridge-master token rejected with 401 unauthorized
    const noAuth = await postHttpRpc(bridge.baseUrl, { method: 'info' })
    expect(noAuth.status).toBe(401)
    expect(noAuth.json.error?.code).toBe('unauthorized')

    const forged = await postHttpRpc(
      bridge.baseUrl,
      { method: 'info' },
      `Bearer vpt_${'e'.repeat(64)}`,
    )
    expect(forged.status).toBe(401)
    expect(forged.json.error?.code).toBe('unauthorized')

    const masterOnProjectsRpc = await postHttpRpc(
      bridge.baseUrl,
      { method: 'info', projectSlug: 'proj-a' },
      `Bearer ${bridge.getToken()}`,
    )
    expect(masterOnProjectsRpc.status).toBe(401)
    expect(masterOnProjectsRpc.json.error?.code).toBe('unauthorized')

    // 2. Valid scoped Main A token reads own info, writes library artifact, proposes threads
    const okInfo = await postHttpRpc(
      bridge.baseUrl,
      { method: 'info' },
      `Bearer ${tokA}`,
    )
    expect(okInfo.status).toBe(200)
    expect(okInfo.json.ok).toBe(true)

    const artRes = await postHttpRpc(
      bridge.baseUrl,
      {
        method: 'library',
        action: 'registerArtifact',
        relativePath: 'c3-report.md',
        content: '# Remote Artifact\n',
      },
      `Bearer ${tokA}`,
    )
    expect(artRes.status).toBe(200)

    const readArt = await postHttpRpc(
      bridge.baseUrl,
      {
        method: 'library',
        action: 'readFile',
        targetPath: 'Artifacts/c3-report.md',
      },
      `Bearer ${tokA}`,
    )
    expect(readArt.status).toBe(200)
    expect((readArt.json.data as { content: string }).content).toBe(
      '# Remote Artifact\n',
    )

    // 3. Cross-project access & P2P self-approval blocked with 403 unauthorized
    const wrongProj = await postHttpRpc(
      bridge.baseUrl,
      { method: 'threads', projectSlug: 'proj-b' },
      `Bearer ${tokA}`,
    )
    expect(wrongProj.status).toBe(403)
    expect(wrongProj.json.error?.code).toBe('unauthorized')

    const spoofP2P = await postHttpRpc(
      bridge.baseUrl,
      {
        method: 'message',
        action: 'notify',
        fromProjectSlug: 'proj-b',
        toProjectSlug: 'proj-a',
        body: 'spoofed sender',
      },
      `Bearer ${tokA}`,
    )
    expect(spoofP2P.status).toBe(403)
    expect(spoofP2P.json.error?.code).toBe('unauthorized')

    // 4. End-to-end P2P over HTTP: A sends notify -> suspended -> A CANNOT self-approve (403)
    //    -> host resolves Always allow -> A sends ask over HTTP -> B replies over HTTP!
    const p2pPending = await postHttpRpc(
      bridge.baseUrl,
      {
        method: 'message',
        action: 'notify',
        toProjectSlug: 'proj-b',
        body: 'Hello over remote HTTP RPC',
      },
      `Bearer ${tokA}`,
    )
    expect(p2pPending.status).toBe(200)
    const approvalId = (
      p2pPending.json.data as { approvalRequest: { id: string } }
    ).approvalRequest.id

    const selfApprove = await postHttpRpc(
      bridge.baseUrl,
      {
        method: 'message',
        action: 'resolveApproval',
        approvalId,
        decision: 'always_allow',
      },
      `Bearer ${tokA}`,
    )
    expect(selfApprove.status).toBe(403)
    expect(selfApprove.json.error?.code).toBe('unauthorized')

    // Human/controller approves via HostServiceRouter (local-electron-only)
    await bridge.router.dispatch(
      'projects',
      {
        method: 'message',
        action: 'resolveApproval',
        approvalId,
        decision: 'always_allow',
      },
      { caller: 'local-electron-only' },
    )

    // Now A asks B over HTTP while B replies over HTTP!
    const askReqPromise = postHttpRpc(
      bridge.baseUrl,
      {
        method: 'message',
        action: 'ask',
        toProjectSlug: 'proj-b',
        correlationId: 'http-ask-1',
        body: 'Ready to deploy?',
        timeoutMs: 3_000,
      },
      `Bearer ${tokA}`,
    )
    await new Promise((r) => setTimeout(r, 30))

    const replyRes = await postHttpRpc(
      bridge.baseUrl,
      {
        method: 'message',
        action: 'reply',
        correlationId: 'http-ask-1',
        body: 'Yes, green across the board!',
      },
      `Bearer ${tokB}`,
    )
    expect(replyRes.status).toBe(200)

    const askRes = await askReqPromise
    expect(askRes.status).toBe(200)
    expect(askRes.json.data as { status: string; reply: string }).toMatchObject(
      {
        status: 'replied',
        reply: 'Yes, green across the board!',
      },
    )
  })
})
