import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type BridgeServer,
  createBridgeServer,
} from '../../src/bridge/server.ts'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import {
  ProjectRuntime,
  type ProjectRuntimeHerdrHost,
} from '../../src/main/projects/runtime.ts'
import type {
  HerdrRunInput,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../src/shared/herdr.ts'
import { FakeHerdrCore } from '../herdr-fake-core.ts'
import { readProjectSessionToken } from './test-token-helper.ts'

const scratchDirs: string[] = []
const cleanupFns: Array<() => Promise<void> | void> = []

function makeShortTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}

function createSimpleHerdrHost(home: string): {
  host: ProjectRuntimeHerdrHost
  sentMessages: Array<{ terminal: string; text: string }>
  runEnvs: Array<{ address: string; env: Record<string, string> }>
} {
  let seq = 1
  const terminals = new Map<string, HerdrTerminal>()
  const sentMessages: Array<{ terminal: string; text: string }> = []
  const runEnvs: Array<{ address: string; env: Record<string, string> }> = []
  const worktreeService = new GitWorktreeService({ home })
  const buildSnapshot = (): HerdrSnapshot => ({
    connection: 'connected',
    socketPath: '/tmp/rpc-http-test-hc.sock',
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
          pid: 8400 + seq,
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
        runEnvs.push({ address, env: { ...(input.env ?? {}) } })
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
        return updated
      },
      async send(terminal: string, text: string) {
        sentMessages.push({ terminal, text })
        return { turn: 1, started: true, status: 'working' }
      },
      async rm(address: string) {
        terminals.delete(address)
      },
    },
    subscribeSnapshot: () => () => {},
  }
  return { host, sentMessages, runEnvs }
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
  for (const fn of cleanupFns.splice(0).reverse()) await fn()
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Remote Host Bridge HTTP POST /v1/projects/rpc (Slice C3)', () => {
  test('enforces scoped Bearer tokens, ACL, and drives end-to-end P2P + Library CRUD over real HTTP', async () => {
    const root = makeShortTempDir('vp-br-')
    const home = join(root, 'h')
    const core = new FakeHerdrCore()
    cleanupFns.push(() => core.close())
    await core.listen()

    const harness = createSimpleHerdrHost(home)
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
      heartbeatIntervalMs: 0,
    })
    cleanupFns.push(() => bridge.dispose())

    await runtime.createProject({ name: 'Alpha', slug: 'proj-a' })
    await runtime.createProject({ name: 'Beta', slug: 'proj-b' })
    const mainA = await runtime.launchMain('proj-a')
    const mainB = await runtime.launchMain('proj-b')
    const tokA = readProjectSessionToken({
      env: mainA.env,
      argv: mainA.argv,
      agentDir: runtime.root.agentDir,
      sessionBundle: mainA.sessionBundle,
    })!
    const tokB = readProjectSessionToken({
      env: mainB.env,
      argv: mainB.argv,
      agentDir: runtime.root.agentDir,
      sessionBundle: mainB.sessionBundle,
    })!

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

    // Close proj-b's Coordinator turn after the approved `notify` wake so the
    // serialized v3 Coordinator wake queue dispatches the next `ask` immediately.
    const closeNotifyTurn = await fetch(`${bridge.baseUrl}/v1/projects/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${tokB}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/call',
        params: {
          name: 'no_reply_needed',
          arguments: { reason: 'nothing_to_add' },
        },
      }),
    })
    expect(closeNotifyTurn.status).toBe(200)

    const sentBeforeAsk = harness.sentMessages.length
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
    const askDeadline = Date.now() + 2_000
    while (
      harness.sentMessages.length <= sentBeforeAsk &&
      Date.now() < askDeadline
    ) {
      await new Promise((r) => setTimeout(r, 10))
    }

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

    // Live Projects v3 Streamable HTTP MCP over Host Bridge `POST /v1/projects/mcp`:
    const mcpInit = await fetch(`${bridge.baseUrl}/v1/projects/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${tokA}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'bridge-http-test', version: '1.0.0' },
        },
      }),
    })
    expect(mcpInit.status).toBe(200)
    const mcpInitJson = (await mcpInit.json()) as {
      result?: { serverInfo?: { name?: string } }
    }
    expect(mcpInitJson.result?.serverInfo?.name).toBe('vela-project')

    // Removed legacy `report` method fails closed over remote HTTP POST /v1/projects/rpc
    const removedReport = await postHttpRpc(
      bridge.baseUrl,
      { method: 'report', summary: 'Removed legacy report' },
      `Bearer ${tokA}`,
    )
    expect(removedReport.status).toBe(400)
  })

  test('redacts VELA_PROJECT_TOKEN from every RPC response (launchMain, spawn, startProposedThread, startAllProposedThreads, handoff)', async () => {
    const root = makeShortTempDir('vp-red-')
    const home = join(root, 'h')
    const core = new FakeHerdrCore()
    cleanupFns.push(() => core.close())
    await core.listen()

    const harness = createSimpleHerdrHost(home)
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
      serverName: 'C3 Redaction Bridge',
      projectRuntime: runtime,
      configOptions: { configPath: join(root, 'bridge.json') },
      herdrOptions: { socketPath: core.socketPath, home },
      userDataDir: home,
      heartbeatIntervalMs: 0,
    })
    cleanupFns.push(() => bridge.dispose())

    const repoDir = join(root, 'repo')
    mkdirSync(repoDir, { recursive: true })
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: repoDir,
    })
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir })
    writeFileSync(join(repoDir, 'README.md'), '# redaction test\n')
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir })
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repoDir })

    await runtime.createProject({
      name: 'Redacted',
      slug: 'proj-red',
      repos: [
        {
          id: 'repo-red',
          name: 'repo',
          path: repoDir,
          machine: null,
          defaultBranch: 'main',
        },
      ],
    })

    // 1. launchMain via router (local controller)
    const launchRpc = await bridge.router.dispatch(
      'projects',
      { method: 'launchMain', projectSlug: 'proj-red' },
      { caller: 'local-electron-only' },
    )
    expect(JSON.stringify(launchRpc)).not.toContain('VELA_PROJECT_TOKEN')
    expect(JSON.stringify(launchRpc)).not.toContain('vpt_')
    const mainEnv = harness.runEnvs.at(-1)!.env
    const tokMain = readProjectSessionToken({
      env: mainEnv,
      agentDir: runtime.root.agentDir,
    })!
    expect(tokMain).toMatch(/^vpt_[0-9a-f]{64}$/)

    // 2. spawn via HTTP POST /v1/projects/rpc (Main calling spawn)
    const spawnRes = await postHttpRpc(
      bridge.baseUrl,
      { method: 'spawn', title: 'Secret worker' },
      `Bearer ${tokMain}`,
    )
    expect(spawnRes.status).toBe(200)
    expect(JSON.stringify(spawnRes.json)).not.toContain('VELA_PROJECT_TOKEN')
    expect(JSON.stringify(spawnRes.json)).not.toContain('vpt_')
    expect(
      readProjectSessionToken({
        env: harness.runEnvs.at(-1)!.env,
        agentDir: runtime.root.agentDir,
      }),
    ).toMatch(/^vpt_[0-9a-f]{64}$/)

    // 3. propose + startProposedThread + startAllProposedThreads via router
    const propRes = await postHttpRpc(
      bridge.baseUrl,
      {
        method: 'propose',
        proposals: [{ title: 'Item 1' }, { title: 'Item 2' }],
      },
      `Bearer ${tokMain}`,
    )
    expect(propRes.status).toBe(200)
    const proposal = propRes.json.data as {
      id: string
      items: Array<{ id: string }>
    }

    const startOne = await bridge.router.dispatch(
      'projects',
      {
        method: 'startProposedThread',
        projectSlug: 'proj-red',
        proposalId: proposal.id,
        itemId: proposal.items[0]!.id,
      },
      { caller: 'local-electron-only' },
    )
    expect(JSON.stringify(startOne)).not.toContain('VELA_PROJECT_TOKEN')
    expect(JSON.stringify(startOne)).not.toContain('vpt_')
    expect(
      readProjectSessionToken({
        env: harness.runEnvs.at(-1)!.env,
        agentDir: runtime.root.agentDir,
      }),
    ).toMatch(/^vpt_[0-9a-f]{64}$/)

    const startAll = await bridge.router.dispatch(
      'projects',
      {
        method: 'startAllProposedThreads',
        projectSlug: 'proj-red',
        proposalId: proposal.id,
      },
      { caller: 'local-electron-only' },
    )
    expect(JSON.stringify(startAll)).not.toContain('VELA_PROJECT_TOKEN')
    expect(JSON.stringify(startAll)).not.toContain('vpt_')
    expect(
      readProjectSessionToken({
        env: harness.runEnvs.at(-1)!.env,
        agentDir: runtime.root.agentDir,
      }),
    ).toMatch(/^vpt_[0-9a-f]{64}$/)

    // 4. handoff via HTTP POST /v1/projects/rpc -> dying old Main MUST NOT receive new Main's token!
    const handoffRes = await postHttpRpc(
      bridge.baseUrl,
      { method: 'handoff', reason: 'rotate context' },
      `Bearer ${tokMain}`,
    )
    expect(handoffRes.status).toBe(200)
    expect(JSON.stringify(handoffRes.json)).not.toContain('VELA_PROJECT_TOKEN')
    expect(JSON.stringify(handoffRes.json)).not.toContain('vpt_')
    const newMainToken = readProjectSessionToken({
      env: harness.runEnvs.at(-1)!.env,
      agentDir: runtime.root.agentDir,
    })!
    expect(newMainToken).toMatch(/^vpt_[0-9a-f]{64}$/)
    expect(newMainToken).not.toBe(tokMain)

    // Dying old Main token is immediately revoked while new Main token works
    const oldAfterHandoff = await postHttpRpc(
      bridge.baseUrl,
      { method: 'info' },
      `Bearer ${tokMain}`,
    )
    expect(oldAfterHandoff.status).toBe(401)
    const newAfterHandoff = await postHttpRpc(
      bridge.baseUrl,
      { method: 'info' },
      `Bearer ${newMainToken}`,
    )
    expect(newAfterHandoff.status).toBe(200)
  })
})
