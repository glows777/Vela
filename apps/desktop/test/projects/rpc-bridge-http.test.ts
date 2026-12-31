import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type BridgeServerHandle,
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

async function postBridgeMcp(
  baseUrl: string,
  body: unknown,
  authHeader?: string,
) {
  const res = await fetch(`${baseUrl}/v1/projects/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(authHeader ? { Authorization: authHeader } : {}),
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  const json = (await res.json()) as {
    result?: {
      content?: Array<{ type: string; text: string }>
      isError?: boolean
      serverInfo?: { name?: string }
    }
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
  return { status: res.status, json, payload }
}

async function callBridgeMcpTool(
  baseUrl: string,
  name: string,
  args: Record<string, unknown>,
  authHeader?: string,
) {
  return await postBridgeMcp(
    baseUrl,
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    },
    authHeader,
  )
}

afterEach(async () => {
  for (const fn of cleanupFns.splice(0).reverse()) await fn()
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Remote Host Bridge HTTP POST /v1/projects/mcp (and retired /v1/projects/rpc -> 404)', () => {
  test('returns 404 for retired /v1/projects/rpc while /v1/projects/mcp enforces scoped Bearer tokens, ACL, and drives end-to-end P2P + Library CRUD over real HTTP', async () => {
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

    const bridge: BridgeServerHandle = await createBridgeServer({
      host: '127.0.0.1',
      port: 0,
      serverName: 'v3 MCP Bridge',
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

    // Retired v2 endpoint POST /v1/projects/rpc MUST return 404 regardless of token!
    for (const auth of [
      undefined,
      `Bearer ${tokA}`,
      `Bearer ${bridge.getToken()}`,
    ]) {
      const deadRpc = await fetch(`${bridge.baseUrl}/v1/projects/rpc`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(auth ? { Authorization: auth } : {}),
        },
        body: JSON.stringify({ method: 'info' }),
      })
      expect(deadRpc.status).toBe(404)
    }

    // Missing, forged, or Bridge master Bearer tokens fail closed (401) on /v1/projects/mcp
    const noAuth = await callBridgeMcpTool(
      bridge.baseUrl,
      'get_project_info',
      {},
    )
    expect(noAuth.status).toBe(401)

    const forged = await callBridgeMcpTool(
      bridge.baseUrl,
      'get_project_info',
      {},
      `Bearer vpt_${'e'.repeat(64)}`,
    )
    expect(forged.status).toBe(401)

    const masterOnMcp = await callBridgeMcpTool(
      bridge.baseUrl,
      'get_project_info',
      {},
      `Bearer ${bridge.getToken()}`,
    )
    expect(masterOnMcp.status).toBe(401)

    // Initialize + get_project_info + Library CRUD over real Bridge HTTP /v1/projects/mcp
    const mcpInit = await postBridgeMcp(
      bridge.baseUrl,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'bridge-http-test', version: '1.0.0' },
        },
      },
      `Bearer ${tokA}`,
    )
    expect(mcpInit.status).toBe(200)
    expect(mcpInit.json.result?.serverInfo?.name).toBe('vela-project')

    const okInfo = await callBridgeMcpTool(
      bridge.baseUrl,
      'get_project_info',
      {},
      `Bearer ${tokA}`,
    )
    expect(okInfo.status).toBe(200)
    expect(okInfo.payload).toMatchObject({ ok: true, slug: 'proj-a' })

    const artRes = await callBridgeMcpTool(
      bridge.baseUrl,
      'register_artifact',
      {
        relative_path: 'c3-report.md',
        content: '# Remote Artifact\n',
      },
      `Bearer ${tokA}`,
    )
    expect(artRes.status).toBe(200)
    expect(artRes.json.result?.isError).toBe(false)

    const readArt = await callBridgeMcpTool(
      bridge.baseUrl,
      'library_read',
      { path: 'Artifacts/c3-report.md' },
      `Bearer ${tokA}`,
    )
    expect(readArt.status).toBe(200)
    expect(readArt.payload?.content).toBe('# Remote Artifact\n')

    // Cross-project slug and spoofed P2P sender fail closed (403 unauthorized)
    const wrongProj = await callBridgeMcpTool(
      bridge.baseUrl,
      'get_project_info',
      { project_slug: 'proj-b' },
      `Bearer ${tokA}`,
    )
    expect(wrongProj.json.error?.data).toMatchObject({
      statusCode: 403,
      code: 'unauthorized',
    })

    const spoofP2P = await callBridgeMcpTool(
      bridge.baseUrl,
      'message_notify',
      {
        from_project_slug: 'proj-b',
        to_project_slug: 'proj-a',
        body: 'spoofed sender',
      },
      `Bearer ${tokA}`,
    )
    expect(spoofP2P.json.error?.data).toMatchObject({
      statusCode: 403,
      code: 'unauthorized',
    })

    // End-to-end P2P approval + ask/reply over real Bridge HTTP /v1/projects/mcp
    const p2pPending = await callBridgeMcpTool(
      bridge.baseUrl,
      'message_notify',
      {
        to_project_slug: 'proj-b',
        body: 'Hello over remote HTTP MCP',
      },
      `Bearer ${tokA}`,
    )
    expect(p2pPending.status).toBe(200)
    const approvalId = (
      p2pPending.payload?.receipt as
        | { approvalRequest?: { id: string } }
        | undefined
    )?.approvalRequest?.id
    expect(approvalId).toBeTruthy()

    // Non-MCP privileged action (`resolveApproval`) fails closed on /v1/projects/mcp
    const selfApprove = await callBridgeMcpTool(
      bridge.baseUrl,
      'resolveApproval',
      { approvalId: approvalId!, decision: 'always_allow' },
      `Bearer ${tokA}`,
    )
    expect(selfApprove.json.error?.data).toMatchObject({
      statusCode: 403,
      code: 'unauthorized',
    })

    await bridge.router.dispatch(
      'projects',
      {
        method: 'message',
        action: 'resolveApproval',
        approvalId: approvalId!,
        decision: 'always_allow',
      },
      { caller: 'local-electron-only' },
    )

    // Close proj-b's Coordinator turn after the approved `notify` wake so the
    // serialized v3 Coordinator wake queue dispatches the next `ask` immediately.
    const closeNotifyTurn = await callBridgeMcpTool(
      bridge.baseUrl,
      'no_reply_needed',
      { reason: 'nothing_to_add' },
      `Bearer ${tokB}`,
    )
    expect(closeNotifyTurn.status).toBe(200)

    const sentBeforeAsk = harness.sentMessages.length
    const askReqPromise = callBridgeMcpTool(
      bridge.baseUrl,
      'message_ask',
      {
        to_project_slug: 'proj-b',
        correlation_id: 'http-ask-1',
        body: 'Ready to deploy?',
        timeout_ms: 3_000,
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

    const replyRes = await callBridgeMcpTool(
      bridge.baseUrl,
      'message_reply',
      {
        correlation_id: 'http-ask-1',
        body: 'Yes, green across the board!',
      },
      `Bearer ${tokB}`,
    )
    expect(replyRes.status).toBe(200)

    const askRes = await askReqPromise
    expect(askRes.status).toBe(200)
    expect(askRes.payload?.receipt).toMatchObject({
      status: 'replied',
      reply: 'Yes, green across the board!',
    })

    // Removed legacy `report` tool fails closed over /v1/projects/mcp
    const removedReport = await callBridgeMcpTool(
      bridge.baseUrl,
      'report',
      { summary: 'Removed legacy report' },
      `Bearer ${tokA}`,
    )
    expect(removedReport.json.error?.data).toMatchObject({
      statusCode: 403,
      code: 'unauthorized',
    })
  })

  test('redacts VELA_PROJECT_TOKEN and vpt_ secrets from every HostServiceRouter & MCP response (launchMain, create_thread, startProposedThread, startAllProposedThreads, handoff)', async () => {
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

    const bridge: BridgeServerHandle = await createBridgeServer({
      host: '127.0.0.1',
      port: 0,
      serverName: 'v3 Redaction Bridge',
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

    // 2. create_thread via HTTP POST /v1/projects/mcp (Main creating worker)
    const spawnRes = await callBridgeMcpTool(
      bridge.baseUrl,
      'create_thread',
      { title: 'Secret worker', prompt: 'Do work safely' },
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

    // 3. propose_threads via MCP + startProposedThread & startAllProposedThreads via router
    const propRes = await callBridgeMcpTool(
      bridge.baseUrl,
      'propose_threads',
      {
        proposals: [{ title: 'Item 1' }, { title: 'Item 2' }],
      },
      `Bearer ${tokMain}`,
    )
    expect(propRes.status).toBe(200)
    const proposal = (propRes.payload?.proposal ?? propRes.payload) as {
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

    // 4. handoff via router -> response MUST NOT contain new Main's token, and old Main token is immediately revoked!
    const handoffRes = await bridge.router.dispatch(
      'projects',
      { method: 'handoff', projectSlug: 'proj-red', reason: 'rotate context' },
      { caller: 'local-electron-only' },
    )
    expect(JSON.stringify(handoffRes)).not.toContain('VELA_PROJECT_TOKEN')
    expect(JSON.stringify(handoffRes)).not.toContain('vpt_')
    const newMainToken = readProjectSessionToken({
      env: harness.runEnvs.at(-1)!.env,
      agentDir: runtime.root.agentDir,
    })!
    expect(newMainToken).toMatch(/^vpt_[0-9a-f]{64}$/)
    expect(newMainToken).not.toBe(tokMain)

    // Dying old Main token is immediately revoked (401) while new Main token works (200)
    const oldAfterHandoff = await callBridgeMcpTool(
      bridge.baseUrl,
      'get_project_info',
      {},
      `Bearer ${tokMain}`,
    )
    expect(oldAfterHandoff.status).toBe(401)
    const newAfterHandoff = await callBridgeMcpTool(
      bridge.baseUrl,
      'get_project_info',
      {},
      `Bearer ${newMainToken}`,
    )
    expect(newAfterHandoff.status).toBe(200)
  })
})
