import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { McpConnection } from '../../../src/mcp/connection.ts'

test('McpConnection initializes with the real @glows777/vela package version', async () => {
  const pkg = JSON.parse(
    readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'),
  ) as { version: string }
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair()
  const server = new Server(
    { name: 'version-probe', version: '1.0.0' },
    { capabilities: { tools: {} } },
  )
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }))
  await server.connect(serverTransport)

  const connection = new McpConnection({
    entry: {
      name: 'probe',
      config: { command: 'probe' },
      source: 'test',
    },
    cwd: process.cwd(),
    onTools: () => {},
    createTransport: async () => clientTransport,
  })
  try {
    await connection.connect()
    expect(server.getClientVersion()?.version).toBe(pkg.version)
    expect(server.getClientVersion()?.version).not.toBe('0.0.0')
  } finally {
    await connection.close()
    await server.close()
  }
})

async function within<T>(pending: Promise<T>, ms = 1500): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Test deadline exceeded')),
          ms,
        )
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

test('a failed close preserves the original MCP startup error', async () => {
  let closeAttempted = false
  const connection = new McpConnection({
    entry: { name: 'probe', config: { command: 'probe' }, source: 'test' },
    cwd: process.cwd(),
    onTools: () => {},
    createTransport: async () => ({
      async start() {
        throw new Error('startup failed')
      },
      async send() {},
      async close() {
        closeAttempted = true
        throw new Error('cleanup failed')
      },
    }),
  })
  try {
    await expect(within(connection.connect())).rejects.toThrow('startup failed')
    expect(closeAttempted).toBe(true)
    expect(connection.error).toContain('startup failed')
  } finally {
    await connection.close()
  }
})

test('stdio handshake timeout is in milliseconds and reaps the child', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vela-stdio-timeout-'))
  const pidFile = join(dir, 'pid')
  const connection = new McpConnection({
    entry: {
      name: 'local',
      source: 'test',
      config: {
        command: process.execPath,
        args: [
          '-e',
          `require("node:fs").writeFileSync("pid", String(process.pid)); process.stdin.resume()`,
        ],
        timeout: 400,
      },
    },
    cwd: dir,
    onTools: () => {},
  })
  try {
    await expect(within(connection.connect())).rejects.toThrow(/timed out/i)
    expect(connection.state).toBe('failed')
    const pid = Number(readFileSync(pidFile, 'utf8'))
    const deadline = performance.now() + 1500
    while (performance.now() < deadline) {
      try {
        process.kill(pid, 0)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return
        throw error
      }
      await Bun.sleep(10)
    }
    throw new Error(`stdio server ${pid} survived handshake timeout`)
  } finally {
    await connection.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

function remoteProbe(stall: string, timeout = 250) {
  const entered = Promise.withResolvers<void>()
  const aborted = Promise.withResolvers<void>()
  const unblock = Promise.withResolvers<void>()
  const cancelled = Promise.withResolvers<number>()
  const fastEntered = Promise.withResolvers<void>()
  const finishFast = Promise.withResolvers<void>()
  const seen: string[] = []
  let stalledId: number | undefined
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      if (req.method === 'GET') {
        if (stall !== 'endpoint') return new Response(null, { status: 405 })
        entered.resolve()
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(': connected\n\n'))
            },
            cancel() {
              aborted.resolve()
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' } },
        )
      }
      const { id, method, params } = (await req.json()) as {
        id: number
        method: string
        params: { protocolVersion: string; name: string; requestId: number }
      }
      seen.push(method)
      if (method === 'tools/call' && params.name === 'fast') {
        fastEntered.resolve()
        await finishFast.promise
      } else if (method === stall) {
        stalledId = id
        req.signal.addEventListener('abort', () => aborted.resolve(), {
          once: true,
        })
        entered.resolve()
        await unblock.promise
      }
      const reply = (result: unknown) =>
        Response.json({ jsonrpc: '2.0', id, result })
      switch (method) {
        case 'initialize':
          return reply({
            protocolVersion: params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'probe', version: '1' },
          })
        case 'tools/list':
          return reply({
            tools: ['slow', 'fast'].map((name) => ({
              name,
              inputSchema: { type: 'object' },
            })),
          })
        case 'tools/call':
          return reply({ content: [{ type: 'text', text: params.name }] })
        case 'notifications/cancelled':
          cancelled.resolve(params.requestId)
      }
      return new Response(null, { status: 202 })
    },
  })
  const connection = new McpConnection({
    entry: {
      name: 'remote',
      source: 'test',
      config: {
        type: stall === 'endpoint' ? 'sse' : 'streamable-http',
        url: `http://127.0.0.1:${server.port}/sse`,
        timeout,
      },
    },
    cwd: process.cwd(),
    onTools: () => {},
  })
  return {
    connection,
    seen,
    entered,
    aborted,
    cancelled,
    fastEntered,
    finishFast,
    get stalledId() {
      return stalledId
    },
    async dispose() {
      unblock.resolve()
      finishFast.resolve()
      await connection.close()
      await server.stop(true)
    },
  }
}

for (const stage of [
  'endpoint',
  'initialize',
  'notifications/initialized',
  'tools/list',
]) {
  test(`${stage} timeout closes the stalled HTTP request`, async () => {
    const probe = remoteProbe(stage)
    try {
      await expect(within(probe.connection.connect())).rejects.toThrow(
        /timed out/i,
      )
      expect(probe.connection.state).toBe('failed')
      await within(probe.entered.promise)
      await within(probe.aborted.promise)
    } finally {
      await probe.dispose()
    }
  })
}

test('closing during SSE startup settles the pending handshake immediately', async () => {
  const probe = remoteProbe('endpoint', 60_000)
  try {
    const opened = probe.connection
      .connect()
      .catch((error: Error) => error.message)
    await within(probe.entered.promise)
    await probe.connection.close()
    expect(await within(opened)).toContain('shut down')
    await within(probe.aborted.promise)
  } finally {
    await probe.dispose()
  }
})

for (const reason of ['timeout', 'abort']) {
  test(`tool ${reason} cancels its POST and keeps the shared connection usable`, async () => {
    const probe = remoteProbe('tools/call', reason === 'timeout' ? 250 : 60_000)
    try {
      const { connection } = probe
      await connection.connect()
      const controller = new AbortController()
      const slow = connection.callTool(
        'slow',
        {},
        { signal: controller.signal },
      )
      await within(probe.entered.promise)
      // Keep a second POST in flight during explicit cancellation.
      const parallel =
        reason === 'abort' ? connection.callTool('fast', {}, {}) : undefined
      if (parallel) {
        await within(probe.fastEntered.promise)
        controller.abort(new Error('caller stopped'))
      }
      await expect(within(slow)).rejects.toThrow(
        reason === 'timeout' ? /timed out/i : /caller stopped/,
      )
      expect(probe.stalledId).toBe(await within(probe.cancelled.promise))
      await within(probe.aborted.promise)
      expect(connection.state).toBe('connected')
      probe.finishFast.resolve()
      const fast = await within(parallel ?? connection.callTool('fast', {}, {}))
      expect(fast.content).toEqual([{ type: 'text', text: 'fast' }])
      expect(
        probe.seen.filter((method) => method === 'initialize'),
      ).toHaveLength(1)
    } finally {
      await probe.dispose()
    }
  })
}
