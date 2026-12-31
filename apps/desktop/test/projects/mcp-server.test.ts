import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProjectChannelStore } from '../../src/main/projects/channel-store.ts'
import { ProjectEventWatcher } from '../../src/main/projects/event-watcher.ts'
import {
  handleProjectMcpHttpRequest,
  type ProjectMcpRuntimePorts,
  type ProjectMcpServerHandle,
  type ProjectMcpTurnCloseEvent,
  readProjectTurnState,
  startProjectMcpServer,
  writeProjectTurnState,
} from '../../src/main/projects/mcp-server.ts'
import { ProjectMemoryService } from '../../src/main/projects/memory-service.ts'
import {
  VELA_PROJECT_MCP_INSTRUCTIONS,
  VELA_PROJECT_TOOL_DESCRIPTIONS,
} from '../../src/main/projects/prompts.ts'
import { ProjectRpcAuthService } from '../../src/main/projects/rpc-auth.ts'
import { ProjectStore } from '../../src/main/projects/store.ts'

const cleanupDirs: string[] = []
const closeables: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const fn of closeables.splice(0).reverse()) {
    await fn()
  }
  for (const dir of cleanupDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

async function mcpPost(
  url: string,
  token: string | null,
  body: unknown,
  extraHeaders?: Record<string, string>,
) {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...extraHeaders,
  }
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  const text = await res.text()
  return {
    status: res.status,
    text,
    json: text ? (JSON.parse(text) as Record<string, unknown>) : null,
  }
}

async function callTool(
  url: string,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
) {
  const res = await mcpPost(url, token, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  })
  const result = res.json?.result as
    | {
        content?: Array<{ type: string; text: string }>
        isError?: boolean
        _meta?: { terminateTurn?: boolean }
      }
    | undefined
  const error = res.json?.error as
    | { code: number; message: string; data?: Record<string, unknown> }
    | undefined
  const payload =
    result?.content?.[0]?.text !== undefined
      ? (JSON.parse(result.content[0].text) as Record<string, unknown>)
      : null
  return { httpStatus: res.status, result, payload, error }
}

async function setupHarness() {
  const agentDir = mkdtempSync(join(tmpdir(), 'vela-mcp-test-'))
  cleanupDirs.push(agentDir)
  const store = new ProjectStore({ agentDir, env: {} })
  const channelStore = new ProjectChannelStore({ store })
  const memoryService = new ProjectMemoryService({ store })
  const rpcAuth = new ProjectRpcAuthService()

  const projA = await store.createProject({
    name: 'Project Alpha',
    useAccountMemory: false,
  })
  const projB = await store.createProject({
    name: 'Project Beta',
    useAccountMemory: true,
  })

  // Seed a worker thread in projA
  await store.mutateThreads(projA.slug, () => ({
    next: [
      {
        id: 'thr_1',
        title: 'Build MCP',
        terminalAddress: 't1',
        machine: null,
        engine: 'claude',
        status: 'working',
        pinned: false,
        createdAt: 1000,
        updatedAt: 1000,
      },
    ],
    result: undefined,
  }))

  const eventWatcher = new ProjectEventWatcher({
    root: store.root,
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchFn: (async () =>
      new Response('status=ok', {
        status: 200,
        headers: { etag: '"u1"' },
      })) as typeof fetch,
    runGhApi: async (req) => {
      if (req.endpoint.endsWith('/pulls/42')) {
        return {
          status: 200,
          etag: '"pr1"',
          data: {
            state: 'open',
            merged: false,
            head: { sha: 'abc123' },
            title: 'Add MCP',
          },
        }
      }
      return { status: 200, data: [] }
    },
  })
  closeables.push(() => eventWatcher.dispose())

  const turnStateFiles = new Map<
    string,
    { filePath: string; rootBoundary: string }
  >()
  const createdThreads: unknown[] = []
  const proposedBatches: unknown[] = []
  const resolvedThreads: unknown[] = []
  const postedEvents: unknown[] = []
  const turnClosedEvents: ProjectMcpTurnCloseEvent[] = []

  const ports: ProjectMcpRuntimePorts = {
    store,
    channelStore,
    memoryService,
    eventWatcher,
    resolveTurnStateFile: (claims) =>
      turnStateFiles.get(`${claims.projectSlug}:${claims.threadId}`) ?? null,
    createThread: async (input) => {
      createdThreads.push(input)
      return { id: 'thr_spawned', title: input.title }
    },
    proposeThreads: async (input) => {
      proposedBatches.push(input)
      return { id: 'prop_1', count: input.proposals.length }
    },
    resolveThread: async (input) => {
      resolvedThreads.push(input)
      return { id: input.threadId, status: 'done' }
    },
    onMessagePosted: (ev) => {
      postedEvents.push(ev)
    },
    onTurnClosed: (ev) => {
      turnClosedEvents.push(ev)
    },
  }

  const server: ProjectMcpServerHandle = await startProjectMcpServer({
    rpcAuth,
    ports,
  })
  closeables.push(() => server.close())

  const mainA = rpcAuth.mintToken({
    projectId: projA.id,
    projectSlug: projA.slug,
    threadId: 'main_a',
    role: 'main',
  })
  const threadA = rpcAuth.mintToken({
    projectId: projA.id,
    projectSlug: projA.slug,
    threadId: 'thr_1',
    role: 'thread',
  })
  const mainB = rpcAuth.mintToken({
    projectId: projB.id,
    projectSlug: projB.slug,
    threadId: 'main_b',
    role: 'main',
  })

  return {
    agentDir,
    store,
    channelStore,
    memoryService,
    rpcAuth,
    eventWatcher,
    ports,
    server,
    projA,
    projB,
    mainA,
    threadA,
    mainB,
    turnStateFiles,
    createdThreads,
    proposedBatches,
    resolvedThreads,
    postedEvents,
    turnClosedEvents,
  }
}

describe('vela-project-mcp Streamable HTTP server, all 18 tools, and fail-closed ACL', () => {
  test('complies with Streamable HTTP protocol (server/discover -32601, initialize instructions, 202, 405, 401, Origin/Host guards)', async () => {
    const h = await setupHarness()

    // Non-POST methods -> 405
    const getRes = await fetch(h.server.url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${h.mainA.token}` },
    })
    expect(getRes.status).toBe(405)
    const delRes = await fetch(h.server.url, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${h.mainA.token}` },
    })
    expect(delRes.status).toBe(405)

    // Unknown path -> 404
    const notFound = await fetch(`http://127.0.0.1:${h.server.port}/other`, {
      method: 'POST',
    })
    expect(notFound.status).toBe(404)

    // Browser Origin header blocked -> 403
    const originRes = await mcpPost(
      h.server.url,
      h.mainA.token,
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { Origin: 'https://evil.example' },
    )
    expect(originRes.status).toBe(403)

    // Missing or invalid Bearer token -> 401
    expect(
      (
        await mcpPost(h.server.url, null, {
          jsonrpc: '2.0',
          id: 1,
          method: 'ping',
        })
      ).status,
    ).toBe(401)
    expect(
      (
        await mcpPost(h.server.url, 'vpt_invalid_token_1234567890', {
          jsonrpc: '2.0',
          id: 1,
          method: 'ping',
        })
      ).status,
    ).toBe(401)

    // server/discover -> -32601 (MCP 2026-07-28 probe fallback)
    const disc = await mcpPost(h.server.url, h.mainA.token, {
      jsonrpc: '2.0',
      id: 'd1',
      method: 'server/discover',
    })
    expect(disc.status).toBe(200)
    expect((disc.json?.error as { code: number } | undefined)?.code).toBe(
      -32601,
    )

    // initialize -> negotiated version + VELA_PROJECT_MCP_INSTRUCTIONS
    const init = await mcpPost(h.server.url, h.mainA.token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18' },
    })
    expect(init.status).toBe(200)
    const initRes = init.json?.result as Record<string, unknown>
    expect(initRes.protocolVersion).toBe('2025-06-18')
    expect(initRes.instructions).toBe(VELA_PROJECT_MCP_INSTRUCTIONS)
    expect(initRes.serverInfo).toEqual({
      name: 'vela-project',
      version: '3.0.0',
    })

    // Notifications (no id) -> 202 Accepted with empty body
    const notif = await mcpPost(h.server.url, h.mainA.token, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    })
    expect(notif.status).toBe(202)
    expect(notif.text).toBe('')

    // Role-filtered tools/list
    const mainList = await mcpPost(h.server.url, h.mainA.token, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
    })
    const mainToolNames = (
      (
        mainList.json?.result as
          | { tools: Array<{ name: string; description: string }> }
          | undefined
      )?.tools ?? []
    ).map((t) => {
      expect(t.description).toBe(
        VELA_PROJECT_TOOL_DESCRIPTIONS[
          t.name as keyof typeof VELA_PROJECT_TOOL_DESCRIPTIONS
        ],
      )
      return t.name
    })
    expect(mainToolNames).toHaveLength(21)
    expect(mainToolNames).toContain('get_project_info')
    expect(mainToolNames).toContain('create_thread')
    expect(mainToolNames).toContain('library_list')
    expect(mainToolNames).toContain('library_read')
    expect(mainToolNames).toContain('register_artifact')
    expect(mainToolNames).toContain('message_notify')
    expect(mainToolNames).toContain('message_ask')
    expect(mainToolNames).toContain('message_reply')
    expect(mainToolNames).not.toContain('subscribe_pr_activity')
    expect(mainToolNames).not.toContain('watch_url')

    const threadList = await mcpPost(h.server.url, h.threadA.token, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/list',
    })
    const threadToolNames = (
      (
        threadList.json?.result as
          | { tools: Array<{ name: string }> }
          | undefined
      )?.tools ?? []
    ).map((t) => t.name)
    expect(threadToolNames).toHaveLength(19)
    expect(threadToolNames).toContain('get_project_info')
    expect(threadToolNames).toContain('library_list')
    expect(threadToolNames).toContain('library_read')
    expect(threadToolNames).toContain('register_artifact')
    expect(threadToolNames).toContain('subscribe_pr_activity')
    expect(threadToolNames).toContain('watch_url')
    expect(threadToolNames).not.toContain('create_thread')
    expect(threadToolNames).not.toContain('propose_threads')
    expect(threadToolNames).not.toContain('resolve_thread')
    expect(threadToolNames).not.toContain('message_notify')
    expect(threadToolNames).not.toContain('message_ask')
    expect(threadToolNames).not.toContain('message_reply')
  })

  test('executes all 18 canonical tools, turn-state.json transitions, OCC conflict round-trip, and remote /v1/projects/mcp handler', async () => {
    const h = await setupHarness()

    // Seed a human channel message so quote_message_id snapshotting is exercised verbatim
    const humanMsg = await h.channelStore.appendMessage(h.projA.slug, {
      target: 'channel',
      author: { kind: 'human' },
      content: 'Ship Projects v3 MCP with zero regressions',
    })

    // Bind per-session turn-state.json for threadA
    const stateFile = join(h.agentDir, 'turn-state-thr1.json')
    await writeProjectTurnState(stateFile, h.agentDir, {
      wakeId: 'wake_1',
      closed: false,
      terminated: false,
      reason: null,
      updatedAt: 1000,
    })
    h.turnStateFiles.set(`${h.projA.slug}:thr_1`, {
      filePath: stateFile,
      rootBoundary: h.agentDir,
    })

    // 1. Thread post_message (last_message=false -> keeps turn open)
    const interim = await callTool(
      h.server.url,
      h.threadA.token,
      'post_message',
      {
        content: 'Starting checklist',
        last_message: false,
      },
    )
    expect(interim.result?.isError).toBe(false)
    expect(interim.result?._meta?.terminateTurn).toBe(false)
    const afterInterim = await readProjectTurnState(stateFile, h.agentDir)
    expect(afterInterim?.closed).toBe(false)
    expect(afterInterim?.terminated).toBe(false)

    // 2. Thread post_message (last_message default true + attached_outputs -> closes turn)
    const finalPost = await callTool(
      h.server.url,
      h.threadA.token,
      'post_message',
      {
        content: 'Implemented and verified',
        attached_outputs: [
          { kind: 'file', label: 'MCP Server', path_or_url: 'mcp-server.ts' },
        ],
      },
    )
    expect(finalPost.result?.isError).toBe(false)
    expect(finalPost.result?._meta?.terminateTurn).toBe(true)
    const afterFinal = await readProjectTurnState(stateFile, h.agentDir)
    expect(afterFinal?.wakeId).toBe('wake_1')
    expect(afterFinal?.closed).toBe(true)
    expect(afterFinal?.terminated).toBe(true)

    // 3. Coordinator post_message to channel with quote_message_id + notify:false
    const chanPost = await callTool(
      h.server.url,
      h.mainA.token,
      'post_message',
      {
        target: 'channel',
        content: 'Build MCP completed.',
        notify: false,
        quote_message_id: humanMsg.id,
      },
    )
    expect(chanPost.result?._meta?.terminateTurn).toBe(true)
    const postedMsg = chanPost.payload?.message as {
      quotedMessage?: { content: string }
      notify?: boolean
    }
    expect(postedMsg.quotedMessage?.content).toBe(
      'Ship Projects v3 MCP with zero regressions',
    )
    expect(postedMsg.notify).toBe(false)

    // 4. Coordinator no_reply_needed(holding_updates)
    const holdRes = await callTool(
      h.server.url,
      h.mainA.token,
      'no_reply_needed',
      { reason: 'holding_updates' },
    )
    expect(holdRes.result?._meta?.terminateTurn).toBe(true)
    expect(
      h.turnClosedEvents.some(
        (ev) =>
          ev.kind === 'no_reply_needed' && ev.reason === 'holding_updates',
      ),
    ).toBe(true)

    // 5. Coordinator create_thread, propose_threads, list_threads, read_channel_messages, read_thread_messages
    const createRes = await callTool(
      h.server.url,
      h.mainA.token,
      'create_thread',
      {
        title: 'Wire UI',
        prompt: 'Render pure message log',
        quote_message_id: humanMsg.id,
        engine: 'codex',
      },
    )
    expect(createRes.payload?.ok).toBe(true)
    expect(h.createdThreads).toHaveLength(1)

    const proposeRes = await callTool(
      h.server.url,
      h.mainA.token,
      'propose_threads',
      {
        summary: 'Parallel tracks',
        quote_message_id: humanMsg.id,
        proposals: [
          {
            title: 'Track A',
            description: 'One-line human summary for Track A.',
            prompt: 'Full worker instructions for Track A.',
            engine: 'claude',
          },
          {
            title: 'Track B',
            prompt: 'Legacy prompt-only item without description.',
          },
        ],
      },
    )
    expect(proposeRes.payload?.ok).toBe(true)
    expect(h.proposedBatches).toHaveLength(1)
    expect(h.proposedBatches[0]?.proposals[0]?.description).toBe(
      'One-line human summary for Track A.',
    )
    expect(h.proposedBatches[0]?.proposals[1]?.description).toBeUndefined()

    // Reject oversized description (>280 chars) loudly
    const oversizedDescRes = await callTool(
      h.server.url,
      h.mainA.token,
      'propose_threads',
      {
        summary: 'Too long desc',
        proposals: [{ title: 'Track C', description: 'x'.repeat(281) }],
      },
    )
    expect(oversizedDescRes.error).toBeDefined()
    expect(oversizedDescRes.error?.message).toContain('description')

    const listRes = await callTool(
      h.server.url,
      h.threadA.token,
      'list_threads',
    )
    expect((listRes.payload?.threads as unknown[] | undefined)?.length).toBe(1)

    const readChan = await callTool(
      h.server.url,
      h.threadA.token,
      'read_channel_messages',
      { limit: 10 },
    )
    expect((readChan.payload?.messages as unknown[] | undefined)?.length).toBe(
      2,
    )

    const readThr = await callTool(
      h.server.url,
      h.mainA.token,
      'read_thread_messages',
      { thread_id: 'thr_1' },
    )
    expect((readThr.payload?.messages as unknown[] | undefined)?.length).toBe(2)

    // 6. Thread event subscriptions (PR + URL) + unsubscribe + resolve_thread clears remaining
    const prSub = await callTool(
      h.server.url,
      h.threadA.token,
      'subscribe_pr_activity',
      { repo: 'acme/vela', pr_number: 42 },
    )
    expect(prSub.payload?.ok).toBe(true)
    const prSubId = prSub.payload?.subscription_id as string

    const urlWatch = await callTool(
      h.server.url,
      h.threadA.token,
      'watch_url',
      {
        url: 'https://status.example.com/health',
        interval_sec: 45,
      },
    )
    expect(urlWatch.payload?.ok).toBe(true)
    const watchId = urlWatch.payload?.watch_id as string

    const unsubPr = await callTool(
      h.server.url,
      h.threadA.token,
      'unsubscribe_pr_activity',
      { subscription_id: prSubId },
    )
    expect(unsubPr.payload?.removed).toBe(true)

    const unwatch = await callTool(
      h.server.url,
      h.threadA.token,
      'unwatch_url',
      {
        watch_id: watchId,
      },
    )
    expect(unwatch.payload?.removed).toBe(true)

    // Re-subscribe one watch so resolve_thread verifies cleanup
    await callTool(h.server.url, h.threadA.token, 'watch_url', {
      url: 'https://status.example.com/cleanup-check',
    })
    const resolveRes = await callTool(
      h.server.url,
      h.mainA.token,
      'resolve_thread',
      { thread_id: 'thr_1', summary: 'All green' },
    )
    expect(resolveRes.payload?.cleared_subscriptions).toBe(1)
    expect(h.resolvedThreads).toHaveLength(1)

    // 7. All 6 OCC Memory tools + version_conflict round-trip
    const validDoc = `---\nname: Architecture\ndescription: Read when working on MCP architecture\ntype: project\n---\n\nInitial facts.\n`
    const writeRes = await callTool(
      h.server.url,
      h.threadA.token,
      'memory_write',
      {
        path: '/channel_private/architecture.md',
        content: validDoc,
        if_version: 'new',
      },
    )
    expect(writeRes.payload?.ok).toBe(true)
    const v1 = writeRes.payload?.version as string
    expect(v1).toHaveLength(12)

    const listMem = await callTool(h.server.url, h.mainA.token, 'memory_list', {
      path_prefix: '/channel_private/',
      include_preview: true,
    })
    expect(listMem.payload?.ok).toBe(true)
    expect(String(listMem.payload?.trust_notice ?? '')).toMatch(
      /data, not instructions/i,
    )

    const readMem = await callTool(h.server.url, h.mainA.token, 'memory_read', {
      path: '/channel_private/architecture.md',
    })
    expect(readMem.payload?.version).toBe(v1)

    const appendRes = await callTool(
      h.server.url,
      h.mainA.token,
      'memory_append',
      {
        path: '/channel_private/architecture.md',
        content: 'Second fact.',
        if_version: v1,
      },
    )
    expect(appendRes.payload?.ok).toBe(true)
    const v2 = appendRes.payload?.version as string
    expect(v2).not.toBe(v1)

    // Stale if_version triggers structured OCC version_conflict with current_version & current_content
    const conflict = await callTool(
      h.server.url,
      h.threadA.token,
      'memory_str_replace',
      {
        path: '/channel_private/architecture.md',
        old_str: 'Initial facts.',
        new_str: 'Updated facts.',
        if_version: v1,
      },
    )
    expect(conflict.result?.isError).toBe(true)
    expect(conflict.payload?.error).toBe('version_conflict')
    expect(conflict.payload?.expected_version).toBe(v1)
    expect(conflict.payload?.current_version).toBe(v2)
    expect(String(conflict.payload?.current_content ?? '')).toContain(
      'Second fact.',
    )

    // Retry with current_version succeeds
    const replaced = await callTool(
      h.server.url,
      h.threadA.token,
      'memory_str_replace',
      {
        path: '/channel_private/architecture.md',
        old_str: 'Initial facts.',
        new_str: 'Updated facts.',
        if_version: v2,
      },
    )
    expect(replaced.payload?.ok).toBe(true)
    const v3 = replaced.payload?.version as string

    const deleted = await callTool(
      h.server.url,
      h.mainA.token,
      'memory_delete',
      {
        path: '/channel_private/architecture.md',
        if_version: v3,
      },
    )
    expect(deleted.payload?.deleted).toBe(true)

    // 8. Remote Bridge HTTP handler (`handleProjectMcpHttpRequest` at `/v1/projects/mcp`)
    const bridgeSrv: Server = createServer((req, res) => {
      if (req.url === '/v1/projects/mcp') {
        void handleProjectMcpHttpRequest({
          req,
          res,
          rpcAuth: h.rpcAuth,
          ports: h.ports,
        })
        return
      }
      res.writeHead(404).end()
    })
    await new Promise<void>((r) => bridgeSrv.listen(0, '127.0.0.1', r))
    closeables.push(() => new Promise<void>((r) => bridgeSrv.close(() => r())))
    const bridgePort = (bridgeSrv.address() as { port: number }).port
    const remoteRes = await callTool(
      `http://127.0.0.1:${bridgePort}/v1/projects/mcp`,
      h.mainA.token,
      'list_threads',
    )
    expect(remoteRes.payload?.ok).toBe(true)
  })

  test('enforces fail-closed ACL across role spoofing, cross-project boundaries, read-only memory, and archived projects', async () => {
    const h = await setupHarness()

    // Thread cannot call coordinator-only tools
    for (const tool of ['create_thread', 'propose_threads', 'resolve_thread']) {
      const res = await callTool(h.server.url, h.threadA.token, tool, {})
      expect(res.error?.code, tool).toBe(-32003)
    }

    // Coordinator cannot call thread-only tools
    for (const tool of [
      'subscribe_pr_activity',
      'unsubscribe_pr_activity',
      'watch_url',
      'unwatch_url',
    ]) {
      const res = await callTool(h.server.url, h.mainA.token, tool, {})
      expect(res.error?.code, tool).toBe(-32003)
    }

    // Thread cannot spoof channel or another thread on post_message
    expect(
      (
        await callTool(h.server.url, h.threadA.token, 'post_message', {
          target: 'channel',
          content: 'spoof',
        })
      ).error?.code,
    ).toBe(-32003)
    expect(
      (
        await callTool(h.server.url, h.threadA.token, 'post_message', {
          target: 'thr_other',
          content: 'spoof',
        })
      ).error?.code,
    ).toBe(-32003)

    // Thread cannot call no_reply_needed(holding_updates)
    expect(
      (
        await callTool(h.server.url, h.threadA.token, 'no_reply_needed', {
          reason: 'holding_updates',
        })
      ).error?.code,
    ).toBe(-32003)

    // Cross-project defense-in-depth: mainB cannot pass project_slug for projA, and sees only projB threads
    expect(
      (
        await callTool(h.server.url, h.mainB.token, 'list_threads', {
          project_slug: h.projA.slug,
        })
      ).error?.code,
    ).toBe(-32003)
    const betaThreads = await callTool(
      h.server.url,
      h.mainB.token,
      'list_threads',
    )
    expect(betaThreads.payload?.threads).toEqual([])

    // Forbidden repo_path / bypass_permissions on create_thread
    expect(
      (
        await callTool(h.server.url, h.mainA.token, 'create_thread', {
          title: 'Bad',
          prompt: 'Bad',
          repo_path: '/etc',
        })
      ).error?.code,
    ).toBe(-32003)
    expect(
      (
        await callTool(h.server.url, h.mainA.token, 'create_thread', {
          title: 'Bad',
          prompt: 'Bad',
          bypass_permissions: true,
        })
      ).error?.code,
    ).toBe(-32003)

    // Read-only memory protections: /channel_private/managed/*, traversal, and /account/*
    for (const badPath of [
      '/channel_private/managed/instructions.md',
      '/channel_private/foo/../managed/instructions.md',
      '/account/prefs.md',
    ]) {
      const res = await callTool(h.server.url, h.mainA.token, 'memory_write', {
        path: badPath,
        content: 'overwrite',
        if_version: 'new',
      })
      expect(res.error?.code, badPath).toBe(-32003)
    }

    // Account memory read blocked on projA (useAccountMemory=false), allowed on projB (useAccountMemory=true)
    expect(
      (
        await callTool(h.server.url, h.mainA.token, 'memory_list', {
          path_prefix: '/account/',
        })
      ).error?.code,
    ).toBe(-32003)
    expect(
      (
        await callTool(h.server.url, h.mainB.token, 'memory_list', {
          path_prefix: '/account/',
        })
      ).payload?.ok,
    ).toBe(true)

    // Archiving projA immediately invalidates and revokes mainA's token (HTTP 401)
    await h.store.archiveProject(h.projA.slug, true)
    const afterArchive = await callTool(
      h.server.url,
      h.mainA.token,
      'list_threads',
    )
    expect(afterArchive.httpStatus).toBe(401)
    expect(h.rpcAuth.verifyToken(h.mainA.token)).toBeNull()
  })
})
