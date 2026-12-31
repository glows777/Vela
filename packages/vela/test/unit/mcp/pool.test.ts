import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import z from 'zod'
import {
  cleanupTestVelas,
  createTestVela,
  tempDir,
} from '../../../../../test/support/vela.ts'
import { createRuntime } from '../../../src/index.ts'
import { parseServers } from '../../../src/mcp/config.ts'
import { createRuntimeMcpAdapter, McpPool } from '../../../src/mcp/index.ts'
import {
  createFauxModel,
  fauxText,
  fauxToolCall,
} from '../../../src/testing/core/index.ts'

const dirs: { cleanup(): void }[] = []

afterEach(async () => {
  await cleanupTestVelas()
  for (const dir of dirs.splice(0)) dir.cleanup()
})

function fakeMcpFactory() {
  const started: string[] = []
  const closed: string[] = []
  return {
    started,
    closed,
    createTransport: async (entry: { name: string }, cwd: string) => {
      const server = new McpServer({ name: entry.name, version: '1.0.0' })
      server.registerTool(
        'ping',
        { description: 'Ping', inputSchema: { msg: z.string() } },
        async ({ msg }) => ({
          content: [{ type: 'text', text: `${cwd}:${msg}` }],
        }),
      )
      const [client, side] = InMemoryTransport.createLinkedPair()
      server.server.onclose = () => {
        closed.push(`${entry.name}@${cwd}`)
      }
      await server.connect(side)
      started.push(`${entry.name}@${cwd}`)
      return client
    },
  }
}

test('McpPool isolates buckets by (cwd, mcpServers) hash and supports refcounted idle TTL eviction', async () => {
  const root = tempDir('vela-mcp-pool-')
  dirs.push(root)
  const dirA = join(root.path, 'proj-a')
  const dirB = join(root.path, 'proj-b')
  const fake = fakeMcpFactory()
  const pool = new McpPool({ idleTtlMs: 40 })

  const { entries: entries1 } = parseServers({
    srv: { command: 'unused', exposure: 'direct' },
  })
  const { entries: entries2 } = parseServers({
    srv: { command: 'unused-other', exposure: 'direct' },
  })

  try {
    const tools1: string[] = []
    const lease1 = pool.acquire({
      cwd: dirA,
      entries: entries1,
      errors: [],
      createTransport: fake.createTransport,
      onTools: (conn) => tools1.push(...conn.tools.map((t) => t.name)),
      onError: () => {},
    })
    lease1.start()
    await lease1.waitForAll()
    expect(fake.started).toEqual([`srv@${dirA}`])
    expect(tools1).toEqual(['ping'])

    // Second lease on same (dirA, entries1) reuses existing connection and immediately gets tools
    const tools2: string[] = []
    const lease2 = pool.acquire({
      cwd: dirA,
      entries: entries1,
      errors: [],
      createTransport: fake.createTransport,
      onTools: (conn) => tools2.push(...conn.tools.map((t) => t.name)),
      onError: () => {},
    })
    expect(lease2.key).toBe(lease1.key)
    expect(tools2).toEqual(['ping'])
    expect(fake.started).toEqual([`srv@${dirA}`])

    // Different cwd gets an isolated bucket
    const leaseB = pool.acquire({
      cwd: dirB,
      entries: entries1,
      errors: [],
      createTransport: fake.createTransport,
      onTools: () => {},
      onError: () => {},
    })
    leaseB.start()
    await leaseB.waitForAll()
    expect(leaseB.key).not.toBe(lease1.key)

    // Same cwd with different config gets a separate bucket
    const leaseDiffConfig = pool.acquire({
      cwd: dirA,
      entries: entries2,
      errors: [],
      createTransport: fake.createTransport,
      onTools: () => {},
      onError: () => {},
    })
    expect(leaseDiffConfig.key).not.toBe(lease1.key)
    expect(pool.size).toBe(3)

    // Releasing one of two leases on dirA keeps bucket alive
    await lease1.release()
    await Bun.sleep(60)
    expect(fake.closed).toEqual([])

    // Releasing second lease starts 40ms idle timer; re-acquiring before expiry cancels eviction
    await lease2.release()
    await Bun.sleep(15)
    const lease3 = pool.acquire({
      cwd: dirA,
      entries: entries1,
      errors: [],
      createTransport: fake.createTransport,
      onTools: () => {},
      onError: () => {},
    })
    await Bun.sleep(45)
    expect(fake.closed).toEqual([])

    // Releasing lease3 and letting TTL expire closes dirA bucket
    await lease3.release()
    for (let i = 0; i < 40 && fake.closed.length === 0; i++) await Bun.sleep(10)
    expect(fake.closed).toEqual([`srv@${dirA}`])
    expect(pool.has(lease1.key)).toBe(false)

    await leaseB.release()
    await leaseDiffConfig.release()
  } finally {
    await pool.dispose()
  }
})

test('shared McpPool with createRuntimeMcpAdapter keeps system prompt free of transient <mcp_servers> across turns', async () => {
  const fake = fakeMcpFactory()
  const pool = new McpPool({ idleTtlMs: 1000 })
  const t = createTestVela({
    files: {
      '.vela/config.json': JSON.stringify({
        mcpServers: { docs: { command: 'unused' } },
      }),
    },
    mcpAdapter: createRuntimeMcpAdapter({
      pool,
      createTransport: fake.createTransport,
    }),
    responses: [
      (req) => {
        expect(req.system).not.toContain('<mcp_servers>')
        expect(req.tools).toContain('tool_search')
        return fauxToolCall('tool_search', { query: 'ping' })
      },
      (req) => {
        expect(req.system).not.toContain('<mcp_servers>')
        expect(req.tools).toContain('mcp__docs__ping')
        return fauxText('ok')
      },
    ],
  })
  const { entries } = parseServers({ docs: { command: 'unused' } })
  const warm = pool.acquire({
    cwd: t.cwd,
    entries,
    errors: [],
    createTransport: fake.createTransport,
    onTools: () => {},
    onError: () => {},
  })
  warm.start()
  await warm.waitForAll()
  await warm.release()
  await t.run('hi')
  expect(t.lastAssistantText()).toBe('ok')
  await t.cleanup()
  await pool.dispose()
})

test('McpPool preserves toolExposure rule order, detaches callbacks on dispose(), and isolates per-lease errors', async () => {
  const fake = fakeMcpFactory()
  const pool = new McpPool({ idleTtlMs: 1000 })

  // 1. Different wildcard ordering yields distinct pool keys
  const { entries: orderA } = parseServers({
    docs: {
      command: 'unused',
      toolExposure: { 'read_*': 'direct', '*': 'hidden' },
    },
  })
  const { entries: orderB } = parseServers({
    docs: {
      command: 'unused',
      toolExposure: { '*': 'hidden', 'read_*': 'direct' },
    },
  })
  const lA = pool.acquire({
    cwd: '/tmp/order-check',
    entries: orderA,
    errors: [],
    createTransport: fake.createTransport,
    onTools: () => {},
    onError: () => {},
  })
  const lB = pool.acquire({
    cwd: '/tmp/order-check',
    entries: orderB,
    errors: [],
    createTransport: fake.createTransport,
    onTools: () => {},
    onError: () => {},
  })
  expect(lA.key).not.toBe(lB.key)

  // 2. Acquiring empty valid config followed by invalid-only config preserves per-lease errors and hasWork
  const validEmpty = pool.acquire({
    cwd: '/tmp/diag-check',
    entries: [],
    errors: [],
    onTools: () => {},
    onError: () => {},
  })
  const invalidErrors: string[][] = []
  const invalidOnly = pool.acquire({
    cwd: '/tmp/diag-check',
    entries: [],
    errors: ['bad config entry'],
    onTools: () => {},
    onError: (errs) => invalidErrors.push(errs),
  })
  expect(validEmpty.hasWork).toBe(false)
  expect(invalidOnly.hasWork).toBe(true)
  invalidOnly.start()
  expect(invalidErrors).toEqual([['bad config entry']])

  // 3. dispose() detaches pending connect failure callbacks
  let releaseConnect!: () => void
  let markEntered!: () => void
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve
  })
  const delayedErrors: string[][] = []
  const delayed = pool.acquire({
    cwd: '/tmp/dispose-callback-check',
    entries: orderA,
    errors: [],
    createTransport: async () => {
      markEntered()
      await new Promise<void>((resolve) => {
        releaseConnect = resolve
      })
      throw new Error('late failure after dispose')
    },
    onTools: () => {},
    onError: (errs) => delayedErrors.push(errs),
  })
  delayed.start()
  await entered
  await pool.dispose()
  releaseConnect()
  await Bun.sleep(20)
  expect(delayedErrors).toEqual([])
})

test('createRuntime reuses the shared host McpPool across session loads', async () => {
  const dir = tempDir('vela-cli-mcp-pool-')
  dirs.push(dir)
  const agentDir = join(dir.path, 'agent')
  const projDir = join(dir.path, 'project')
  const pidFile = join(projDir, 'server.pid')
  const server = new URL(
    '../../../../../test/fixtures/mcp-echo-server.ts',
    import.meta.url,
  ).pathname
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(join(projDir, '.vela'), { recursive: true })
  writeFileSync(
    join(projDir, '.vela/config.json'),
    JSON.stringify({
      mcpServers: {
        docs: {
          command: process.execPath,
          args: [server],
          env: { PID_FILE: pidFile },
          exposure: 'direct',
        },
      },
    }),
  )
  const runtime = createRuntime({
    agentDir,
    defaultModel: createFauxModel({
      responses: [fauxText('first'), fauxText('second')],
    }),
    hostEnv: {},
  })
  try {
    await runtime.ready()
    await runtime.trust.approve(projDir, true)
    const s1 = await runtime.sessions.create({
      location: { environment: 'local', cwd: projDir },
    })
    const s2 = await runtime.sessions.create({
      location: { environment: 'local', cwd: projDir },
    })
    await runtime.prompt(s1.id, { text: 'first' })
    await runtime.waitForIdle(s1.id)
    const pid1 = readFileSync(pidFile, 'utf8').trim()
    expect(Number(pid1)).toBeGreaterThan(0)
    await runtime.prompt(s2.id, { text: 'second' })
    await runtime.waitForIdle(s2.id)
    const pid2 = readFileSync(pidFile, 'utf8').trim()
    expect(pid2).toBe(pid1)
  } finally {
    await runtime.dispose()
  }
})

test('R2-P1-2 & R2-P1-3 & R2-P1-4 & R2-P2-1: MCP resume wait, deterministic direct order, eviction wait on dispose, and cleared error replay', async () => {
  // R2-P1-2: delayed deferred server owning restored discoveredTools waits on resume Turn 1
  const dir = tempDir('vela-r2-mcp-resume-')
  dirs.push(dir)
  let delayConnect = false
  let releaseConnect!: () => void
  const delayedCreateTransport = async (entry: { name: string }) => {
    if (delayConnect) {
      await new Promise<void>((resolve) => {
        releaseConnect = resolve
      })
    }
    const server = new McpServer({ name: entry.name, version: '1.0.0' })
    server.registerTool(
      'ping',
      { description: 'Ping', inputSchema: { x: z.string() } },
      async ({ x }) => ({ content: [{ type: 'text', text: x }] }),
    )
    const [client, side] = InMemoryTransport.createLinkedPair()
    await server.connect(side)
    return client
  }

  const dataDir = join(dir.path, 'data')
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(
    join(dataDir, 'config.json'),
    JSON.stringify({ mcpServers: { sample: { command: 'unused' } } }),
  )
  const pool1 = new McpPool({ idleTtlMs: 60_000 })
  const { entries: sampleEntries } = parseServers({
    sample: { command: 'unused' },
  })
  const warm1 = pool1.acquire({
    cwd: dir.path,
    entries: sampleEntries,
    errors: [],
    createTransport: delayedCreateTransport,
    onTools: () => {},
    onError: () => {},
  })
  warm1.start()
  await warm1.waitForAll()
  await warm1.release()

  const m1 = createFauxModel({
    responses: [
      fauxToolCall('tool_search', { query: 'mcp__sample__ping' }),
      fauxText('loaded'),
    ],
  })
  const v1 = createRuntime({
    agentDir: dataDir,
    defaultModel: m1,
    trustOverride: () => true,
    mcpAdapter: createRuntimeMcpAdapter({
      pool: pool1,
      createTransport: delayedCreateTransport,
    }),
  })
  await v1.ready()
  await v1.sessions.create({
    id: 's-res',
    location: { environment: 'local', cwd: dir.path },
  })
  await v1.prompt('s-res', { text: 'load it' })
  await v1.waitForIdle('s-res')
  await v1.dispose()
  await pool1.dispose()

  delayConnect = true
  const m2 = createFauxModel({ responses: [fauxText('resumed-ok')] })
  const v2 = createRuntime({
    agentDir: dataDir,
    defaultModel: m2,
    trustOverride: () => true,
    mcpAdapter: createRuntimeMcpAdapter({
      createTransport: delayedCreateTransport,
    }),
  })
  await v2.ready()
  expect(await v2.sessions.get('s-res')).toBeDefined()
  await v2.prompt('s-res', { text: 'after resume' })
  const promptTask = v2.waitForIdle('s-res')
  for (let i = 0; i < 50 && !releaseConnect; i++) await Bun.sleep(5)
  expect(m2.calls).toHaveLength(0)
  releaseConnect()
  await promptTask
  expect(m2.calls[0]!.tools).toContain('mcp__sample__ping')
  await v2.dispose()

  // R2-P1-3: deterministic direct MCP tool order regardless of initial connect vs warm replay order
  const pool = new McpPool({ idleTtlMs: 60_000 })
  let releaseA!: () => void
  const directOrderCreateTransport = async (entry: { name: string }) => {
    if (entry.name === 'alpha') {
      await new Promise<void>((resolve) => {
        releaseA = resolve
      })
    }
    const server = new McpServer({ name: entry.name, version: '1.0.0' })
    server.registerTool(
      'run',
      { description: entry.name, inputSchema: {} },
      async () => ({ content: [{ type: 'text', text: entry.name }] }),
    )
    const [client, side] = InMemoryTransport.createLinkedPair()
    await server.connect(side)
    return client
  }
  const orderAgentDir = join(dir.path, 'order-agent')
  mkdirSync(orderAgentDir, { recursive: true })
  writeFileSync(
    join(orderAgentDir, 'config.json'),
    JSON.stringify({
      mcpServers: {
        alpha: { command: 'unused', exposure: 'direct' },
        beta: { command: 'unused', exposure: 'direct' },
      },
    }),
  )
  const orderM1 = createFauxModel({ responses: [fauxText('first')] })
  const orderV1 = createRuntime({
    agentDir: orderAgentDir,
    ephemeralSessions: true,
    defaultModel: orderM1,
    trustOverride: () => true,
    mcpAdapter: createRuntimeMcpAdapter({
      pool,
      createTransport: directOrderCreateTransport,
    }),
  })
  await orderV1.ready()
  const orderS1 = await orderV1.sessions.create({ kind: 'work' })
  await orderV1.prompt(orderS1.id, { text: 'one' })
  const p1 = orderV1.waitForIdle(orderS1.id)
  for (let i = 0; i < 50 && !releaseA; i++) await Bun.sleep(5)
  releaseA()
  await p1
  const firstTools = orderM1.calls[0]!.tools

  await orderV1.dispose()
  const orderM2 = createFauxModel({ responses: [fauxText('second')] })
  const orderV2 = createRuntime({
    agentDir: orderAgentDir,
    ephemeralSessions: true,
    defaultModel: orderM2,
    trustOverride: () => true,
    mcpAdapter: createRuntimeMcpAdapter({
      pool,
      createTransport: directOrderCreateTransport,
    }),
  })
  await orderV2.ready()
  const orderS2 = await orderV2.sessions.create({ kind: 'work' })
  await orderV2.prompt(orderS2.id, { text: 'two' })
  await orderV2.waitForIdle(orderS2.id)
  expect(orderM2.calls[0]!.tools).toEqual(firstTools)
  await orderV2.dispose()
  await pool.dispose()

  // R2-P1-4 & R2-P2-1: dispose awaits in-flight idle eviction; reconnected server clears error replay
  let closeFinished = false
  let releaseClose!: () => void
  let markCloseEntered!: () => void
  const closeEntered = new Promise<void>((resolve) => {
    markCloseEntered = resolve
  })
  const slowClosePool = new McpPool({ idleTtlMs: 15 })
  const { entries } = parseServers({ docs: { command: 'unused' } })
  const evictLease = slowClosePool.acquire({
    cwd: join(dir.path, 'evict'),
    entries,
    errors: [],
    createTransport: async () =>
      ({
        start: async () => {},
        send: async () => {},
        close: async () => {
          markCloseEntered()
          await new Promise<void>((resolve) => {
            releaseClose = resolve
          })
          closeFinished = true
        },
      }) as Transport,
    onTools: () => {},
    onError: () => {},
  })
  evictLease.start()
  await Bun.sleep(10)
  await evictLease.release()
  await closeEntered
  let disposed = false
  const disposing = slowClosePool.dispose().then(() => {
    disposed = true
  })
  await Bun.sleep(20)
  expect(closeFinished).toBe(false)
  expect(disposed).toBe(false)
  releaseClose()
  await disposing
  expect(closeFinished).toBe(true)

  // R2-P2-1: recovered server does not replay stale failure to later lease
  const reconnectPool = new McpPool({ idleTtlMs: 60_000 })
  let shouldFail = true
  const rErrors1: string[][] = []
  const rErrors2: string[][] = []
  const rErrors3: string[][] = []
  const rLease1 = reconnectPool.acquire({
    cwd: join(dir.path, 'rec'),
    entries,
    errors: [],
    createTransport: async (entry) => {
      if (shouldFail) throw new Error('initial failure')
      const server = new McpServer({ name: entry.name, version: '1.0.0' })
      server.registerTool(
        'ping',
        { description: 'Ping', inputSchema: {} },
        async () => ({ content: [{ type: 'text', text: 'pong' }] }),
      )
      const [client, side] = InMemoryTransport.createLinkedPair()
      await server.connect(side)
      return client
    },
    onTools: () => {},
    onError: (e) => rErrors1.push(e),
  })
  rLease1.start()
  await rLease1.waitForAll()
  expect(rErrors1.length).toBe(1)
  shouldFail = false
  const rLease2 = reconnectPool.acquire({
    cwd: join(dir.path, 'rec'),
    entries,
    errors: [],
    onTools: () => {},
    onError: (e) => rErrors2.push(e),
  })
  rLease2.start()
  await rLease2.waitForAll()
  expect(rErrors2).toEqual([])
  const rLease3 = reconnectPool.acquire({
    cwd: join(dir.path, 'rec'),
    entries,
    errors: [],
    onTools: () => {},
    onError: (e) => rErrors3.push(e),
  })
  rLease3.start()
  await Bun.sleep(20)
  expect(rErrors3).toEqual([])
  await reconnectPool.dispose()
})
