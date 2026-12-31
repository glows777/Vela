import { afterEach, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import {
  type BridgeServerHandle,
  createBridgeServer,
} from '../../src/bridge/server.ts'
import { ProjectRuntime } from '../../src/main/projects/runtime.ts'
import { FakeHerdrCore } from '../herdr-fake-core.ts'
import {
  createCleanupStack,
  createTempDirTracker,
  initGitRepo,
} from '../support/fixtures.ts'
import { createFakeProjectHerdrHost } from '../support/project-herdr-host.ts'
import { postProjectMcpRaw } from './projects-test-helpers.ts'
import { readProjectSessionToken } from './test-token-helper.ts'

const dirs = createTempDirTracker()
const cleanups = createCleanupStack()

async function postBridgeMcp(
  baseUrl: string,
  body: unknown,
  authHeader?: string,
) {
  return postProjectMcpRaw(`${baseUrl}/v1/projects/mcp`, body, authHeader)
}

async function callBridgeMcpTool(
  baseUrl: string,
  name: string,
  args: Record<string, unknown>,
  authHeader?: string,
) {
  return postBridgeMcp(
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
  await cleanups.flush()
  dirs.cleanup()
})

async function setupRpcBridge(prefix: string, serverName: string) {
  const root = dirs.makeTempDir(prefix)
  const home = join(root, 'h')
  const core = new FakeHerdrCore()
  cleanups.track(() => core.close())
  await core.listen()

  const harness = createFakeProjectHerdrHost(home, {
    socketPath: '/tmp/rpc-http-test-hc.sock',
    defaultEngine: null,
    pidBase: 8400,
    emitOnMutate: false,
  })
  cleanups.track(() => harness.dispose())
  const runtime = new ProjectRuntime({
    herdr: harness.host,
    paths: { agentDir: join(root, 'a') },
    launchOptions: { home, env: {} },
    p2pOptions: { defaultAskTimeoutMs: 3_000, sendRetryDelaysMs: [10] },
    sleepPolicyOptions: { sweepIntervalMs: 0 },
    routinePollIntervalMs: 0,
  })
  cleanups.track(() => runtime.dispose())
  await runtime.start()

  const bridge: BridgeServerHandle = await createBridgeServer({
    host: '127.0.0.1',
    port: 0,
    serverName,
    projectRuntime: runtime,
    configOptions: { configPath: join(root, 'bridge.json') },
    herdrOptions: { socketPath: core.socketPath, home },
    userDataDir: home,
    heartbeatIntervalMs: 0,
  })
  cleanups.track(() => bridge.dispose())
  return { root, home, harness, runtime, bridge }
}

describe('Remote Host Bridge HTTP POST /v1/projects/mcp (and retired /v1/projects/rpc -> 404)', () => {
  test('returns 404 for retired /v1/projects/rpc while /v1/projects/mcp enforces scoped Bearer tokens, ACL, and drives end-to-end P2P + Library CRUD over real HTTP', async () => {
    const { harness, runtime, bridge } = await setupRpcBridge(
      'vp-br-',
      'v3 MCP Bridge',
    )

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

    const sentBeforeAsk = harness.sent.length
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
    while (harness.sent.length <= sentBeforeAsk && Date.now() < askDeadline) {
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
    const { root, harness, runtime, bridge } = await setupRpcBridge(
      'vp-red-',
      'v3 Redaction Bridge',
    )

    const repoDir = join(root, 'repo')
    initGitRepo(repoDir, { readmeContent: '# redaction test\n' })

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
