import { afterEach, describe, expect, test } from 'bun:test'
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer, request as httpRequest, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProjectChannelStore } from '../../src/main/projects/channel-store.ts'
import { ProjectEventWatcher } from '../../src/main/projects/event-watcher.ts'
import {
  type ProjectMcpRuntimePorts,
  readProjectTurnState,
  startProjectMcpServer,
  writeProjectTurnState,
} from '../../src/main/projects/mcp-server.ts'
import { ProjectMemoryService } from '../../src/main/projects/memory-service.ts'
import { ProjectRpcAuthService } from '../../src/main/projects/rpc-auth.ts'
import { handleProjectMcpHttpRequest } from '../../src/main/projects/rpc-http.ts'
import { ProjectStore } from '../../src/main/projects/store.ts'
import { BRIDGE_MAX_JSON_BYTES } from '../../src/shared/protocol/bridge-contract.ts'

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

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanupDirs.push(dir)
  return dir
}

async function callTool(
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
  const json = (await res.json()) as Record<string, unknown>
  const result = json.result as
    | {
        content?: Array<{ type: string; text: string }>
        isError?: boolean
        _meta?: { terminateTurn?: boolean }
      }
    | undefined
  const payload =
    result?.content?.[0]?.text !== undefined
      ? (JSON.parse(result.content[0].text) as Record<string, unknown>)
      : null
  return { httpStatus: res.status, result, payload, error: json.error }
}

function postRawHttp(params: {
  url: string
  headers: Record<string, string>
  body: Buffer | string
}): Promise<{ status: number; body: string }> {
  return new Promise((resolveReq, rejectReq) => {
    const parsed = new URL(params.url)
    let settled = false
    const done = (value: { status: number; body: string }) => {
      if (settled) return
      settled = true
      resolveReq(value)
    }
    const req = httpRequest(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: parsed.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...params.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          done({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      },
    )
    req.on('error', (err) => {
      // Server legitimately destroys socket right after flushing HTTP 413 on huge bodies.
      if (!settled) rejectReq(err)
    })
    req.end(params.body)
  })
}

describe('vela-project-mcp edge cases and security regressions', () => {
  test('resolve_thread preserves event subscriptions on failure/unwired handler and clears them only after success', async () => {
    const agentDir = makeTempDir('vela-mcp-resolve-')
    const store = new ProjectStore({ agentDir, env: {} })
    const channelStore = new ProjectChannelStore({ store })
    const memoryService = new ProjectMemoryService({ store })
    const rpcAuth = new ProjectRpcAuthService()
    const proj = await store.createProject({ name: 'Resolve Guard' })
    await store.mutateThreads(proj.slug, () => ({
      next: [
        {
          id: 'thr_1',
          title: 'Worker',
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
        new Response('ok', {
          status: 200,
          headers: { etag: '"e1"' },
        })) as typeof fetch,
    })
    closeables.push(() => eventWatcher.dispose())

    let mode: 'unwired' | 'reject' | 'succeed' = 'unwired'
    const ports: ProjectMcpRuntimePorts = {
      store,
      channelStore,
      memoryService,
      eventWatcher,
    }
    const server = await startProjectMcpServer({ rpcAuth, ports })
    closeables.push(() => server.close())

    const mainTok = rpcAuth.mintToken({
      projectId: proj.id,
      projectSlug: proj.slug,
      threadId: 'main_1',
      role: 'main',
    })
    const thrTok = rpcAuth.mintToken({
      projectId: proj.id,
      projectSlug: proj.slug,
      threadId: 'thr_1',
      role: 'thread',
    })

    // Thread registers a URL watch
    const watched = await callTool(server.url, thrTok.token, 'watch_url', {
      url: 'https://example.com/status',
    })
    expect(watched.payload?.ok).toBe(true)
    expect(
      (await eventWatcher.listSubscriptions(proj.slug, 'thr_1')).length,
    ).toBe(1)

    // Unwired resolveThread fails without clearing subscriptions
    const unwiredRes = await callTool(
      server.url,
      mainTok.token,
      'resolve_thread',
      { thread_id: 'thr_1', summary: 'Not wired yet' },
    )
    expect(unwiredRes.result?.isError).toBe(true)
    expect(
      (await eventWatcher.listSubscriptions(proj.slug, 'thr_1')).length,
    ).toBe(1)

    // Rejecting resolveThread fails without clearing subscriptions
    mode = 'reject'
    ports.resolveThread = async (input) => {
      if (mode === 'reject') throw new Error('simulated resolve failure')
      return { id: input.threadId, status: 'done' }
    }
    const rejectRes = await callTool(
      server.url,
      mainTok.token,
      'resolve_thread',
      { thread_id: 'thr_1', summary: 'Will fail' },
    )
    expect(rejectRes.result?.isError).toBe(true)
    expect(
      (await eventWatcher.listSubscriptions(proj.slug, 'thr_1')).length,
    ).toBe(1)

    // Succeeding resolveThread clears subscriptions
    mode = 'succeed'
    const okRes = await callTool(server.url, mainTok.token, 'resolve_thread', {
      thread_id: 'thr_1',
      summary: 'Resolved cleanly',
    })
    expect(okRes.payload?.ok).toBe(true)
    expect(okRes.payload?.cleared_subscriptions).toBe(1)
    expect(
      (await eventWatcher.listSubscriptions(proj.slug, 'thr_1')).length,
    ).toBe(0)
  })

  test('turn-state.json fails loudly on corrupt/symlink files and never reopens a closed turn on interim post_message', async () => {
    const agentDir = makeTempDir('vela-mcp-ts-')
    const store = new ProjectStore({ agentDir, env: {} })
    const channelStore = new ProjectChannelStore({ store })
    const memoryService = new ProjectMemoryService({ store })
    const rpcAuth = new ProjectRpcAuthService()
    const proj = await store.createProject({ name: 'Turn State Safety' })

    const sessionDir = makeTempDir('vela-mcp-ts-session-')
    const turnStateFile = join(sessionDir, 'turn-state.json')
    const server = await startProjectMcpServer({
      rpcAuth,
      ports: {
        store,
        channelStore,
        memoryService,
        resolveTurnStateFile: () => ({
          filePath: turnStateFile,
          rootBoundary: sessionDir,
        }),
      },
    })
    closeables.push(() => server.close())

    const mainTok = rpcAuth.mintToken({
      projectId: proj.id,
      projectSlug: proj.slug,
      threadId: 'main_1',
      role: 'main',
    })

    // 1. Stale terminated=true on an open turn IS cleared by interim post_message while preserving wakeId
    await writeProjectTurnState(turnStateFile, sessionDir, {
      wakeId: 'wake_42',
      closed: false,
      terminated: true,
      reason: null,
      updatedAt: 1000,
    })
    const interimOpen = await callTool(
      server.url,
      mainTok.token,
      'post_message',
      { target: 'channel', content: 'Working...', last_message: false },
    )
    expect(interimOpen.payload?.ok).toBe(true)
    const afterInterimOpen = await readProjectTurnState(
      turnStateFile,
      sessionDir,
    )
    expect(afterInterimOpen?.wakeId).toBe('wake_42')
    expect(afterInterimOpen?.closed).toBe(false)
    expect(afterInterimOpen?.terminated).toBe(false)

    // 2. Closing turn + sequential/concurrent interim post_message NEVER reopens closed:true or clears terminated:true
    const closed = await callTool(server.url, mainTok.token, 'post_message', {
      target: 'channel',
      content: 'Final answer.',
      last_message: true,
    })
    expect(closed.payload?.ok).toBe(true)
    const lateInterim = await callTool(
      server.url,
      mainTok.token,
      'post_message',
      { target: 'channel', content: 'Late interim', last_message: false },
    )
    expect(lateInterim.payload?.ok).toBe(true)
    const afterLate = await readProjectTurnState(turnStateFile, sessionDir)
    expect(afterLate?.wakeId).toBe('wake_42')
    expect(afterLate?.closed).toBe(true)
    expect(afterLate?.terminated).toBe(true)

    // Reset open turn and fire concurrent close + interim calls -> close always wins
    await writeProjectTurnState(turnStateFile, sessionDir, {
      wakeId: 'wake_99',
      closed: false,
      terminated: false,
      reason: null,
      updatedAt: 2000,
    })
    await Promise.all([
      callTool(server.url, mainTok.token, 'no_reply_needed', {
        reason: 'nothing_to_add',
      }),
      callTool(server.url, mainTok.token, 'post_message', {
        target: 'channel',
        content: 'Parallel interim',
        last_message: false,
      }),
    ])
    const afterRace = await readProjectTurnState(turnStateFile, sessionDir)
    expect(afterRace?.wakeId).toBe('wake_99')
    expect(afterRace?.closed).toBe(true)
    expect(afterRace?.terminated).toBe(true)

    // 3. Corrupt JSON fails loudly without clobbering the file
    writeFileSync(turnStateFile, '{corrupt json', 'utf8')
    const corruptRes = await callTool(
      server.url,
      mainTok.token,
      'no_reply_needed',
      { reason: 'nothing_to_add' },
    )
    expect(corruptRes.result?.isError).toBe(true)
    expect(readFileSync(turnStateFile, 'utf8')).toBe('{corrupt json')

    // 4. Symlinked turn-state.json fails loudly without modifying the symlink target
    rmSync(turnStateFile)
    const outsideDir = makeTempDir('vela-mcp-ts-outside-')
    const outsideFile = join(outsideDir, 'victim.json')
    writeFileSync(outsideFile, 'UNTOUCHED', 'utf8')
    symlinkSync(outsideFile, turnStateFile)
    const symlinkRes = await callTool(
      server.url,
      mainTok.token,
      'no_reply_needed',
      { reason: 'nothing_to_add' },
    )
    expect(symlinkRes.result?.isError).toBe(true)
    expect(readFileSync(outsideFile, 'utf8')).toBe('UNTOUCHED')
  })

  test('returns clean HTTP 413 on oversized MCP bodies and HTTP 403 on Browser Origin over Bridge /v1/projects/mcp', async () => {
    const agentDir = makeTempDir('vela-mcp-http-')
    const store = new ProjectStore({ agentDir, env: {} })
    const channelStore = new ProjectChannelStore({ store })
    const memoryService = new ProjectMemoryService({ store })
    const rpcAuth = new ProjectRpcAuthService()
    const proj = await store.createProject({ name: 'HTTP Guards' })
    const ports: ProjectMcpRuntimePorts = {
      store,
      channelStore,
      memoryService,
    }
    const server = await startProjectMcpServer({ rpcAuth, ports })
    closeables.push(() => server.close())

    const bridgeSrv: Server = createServer((req, res) => {
      if (req.url === '/v1/projects/mcp') {
        void handleProjectMcpHttpRequest({ req, res, rpcAuth, ports })
        return
      }
      res.writeHead(404).end()
    })
    await new Promise<void>((r) => bridgeSrv.listen(0, '127.0.0.1', r))
    closeables.push(() => new Promise<void>((r) => bridgeSrv.close(() => r())))
    const bridgePort = (bridgeSrv.address() as { port: number }).port
    const bridgeUrl = `http://127.0.0.1:${bridgePort}/v1/projects/mcp`

    const mainTok = rpcAuth.mintToken({
      projectId: proj.id,
      projectSlug: proj.slug,
      threadId: 'main_1',
      role: 'main',
    })

    // Bridge /v1/projects/mcp rejects Browser Origin header with HTTP 403
    const originRes = await fetch(bridgeUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${mainTok.token}`,
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    })
    expect(originRes.status).toBe(403)

    // Oversized body (> BRIDGE_MAX_JSON_BYTES) returns clean HTTP 413 on both local /mcp and Bridge /v1/projects/mcp
    const oversizedPayload = Buffer.from(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'post_message',
          arguments: {
            target: 'channel',
            content: 'x'.repeat(BRIDGE_MAX_JSON_BYTES + 2048),
          },
        },
      }),
      'utf8',
    )
    for (const targetUrl of [server.url, bridgeUrl]) {
      const res413 = await postRawHttp({
        url: targetUrl,
        headers: { Authorization: `Bearer ${mainTok.token}` },
        body: oversizedPayload,
      })
      expect(res413.status, targetUrl).toBe(413)
      const parsed = JSON.parse(res413.body) as {
        error?: { code?: number; message?: string }
      }
      expect(parsed.error?.code).toBe(-32600)
      expect(parsed.error?.message).toContain('limit')
    }
  })

  test('subscribe_pr_activity resolves configured repo_id via project.repos label or ports.resolvePrRepo and errors clearly when unmapped', async () => {
    const agentDir = makeTempDir('vela-mcp-repo-')
    const store = new ProjectStore({ agentDir, env: {} })
    const channelStore = new ProjectChannelStore({ store })
    const memoryService = new ProjectMemoryService({ store })
    const rpcAuth = new ProjectRpcAuthService()
    const proj = await store.createProject({
      name: 'Repo Resolution',
      repos: [
        {
          id: 'repo_gh',
          path: '/tmp/vela',
          machine: null,
          defaultBranch: 'main',
          label: 'glows777/Vela',
        },
        {
          id: 'repo_local',
          path: '/tmp/local',
          machine: null,
          defaultBranch: 'main',
          label: 'Local Only Repo',
        },
      ],
    })
    const seenEndpoints: string[] = []
    const eventWatcher = new ProjectEventWatcher({
      root: store.root,
      runGhApi: async (req) => {
        seenEndpoints.push(req.endpoint)
        if (req.endpoint.endsWith('/pulls/42')) {
          return {
            status: 200,
            etag: '"pr42"',
            data: {
              state: 'open',
              merged: false,
              head: { sha: 'deadbeef' },
              title: 'Resolve repo_id',
            },
          }
        }
        return { status: 200, data: [] }
      },
    })
    closeables.push(() => eventWatcher.dispose())

    const ports: ProjectMcpRuntimePorts = {
      store,
      channelStore,
      memoryService,
      eventWatcher,
    }
    const server = await startProjectMcpServer({ rpcAuth, ports })
    closeables.push(() => server.close())

    const thrTok = rpcAuth.mintToken({
      projectId: proj.id,
      projectSlug: proj.slug,
      threadId: 'thr_1',
      role: 'thread',
    })

    // Resolves repo_id whose label is owner/repo
    const byLabel = await callTool(
      server.url,
      thrTok.token,
      'subscribe_pr_activity',
      { repo: 'repo_gh', pr_number: 42 },
    )
    expect(byLabel.payload?.ok).toBe(true)
    expect(
      seenEndpoints.some((e) => e.includes('repos/glows777/Vela/pulls/42')),
    ).toBe(true)

    // Unmapped local repo_id fails loudly with actionable guidance
    const unmapped = await callTool(
      server.url,
      thrTok.token,
      'subscribe_pr_activity',
      { repo: 'repo_local', pr_number: 42 },
    )
    expect(unmapped.result?.isError).toBe(true)
    expect(String(unmapped.payload?.message ?? '')).toContain('repo_local')
    expect(String(unmapped.payload?.message ?? '')).toContain('owner/repo')

    // Optional ports.resolvePrRepo overrides mapping cleanly
    ports.resolvePrRepo = async (_slug, repoOrId) => {
      if (repoOrId === 'repo_local') return 'glows777/Vela'
      throw new Error(`Unknown repo ${repoOrId}`)
    }
    const byPort = await callTool(
      server.url,
      thrTok.token,
      'subscribe_pr_activity',
      { repo: 'repo_local', pr_number: 42 },
    )
    expect(byPort.payload?.ok).toBe(true)
  })
})
