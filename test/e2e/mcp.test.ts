import { afterEach, expect, spyOn, test } from 'bun:test'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LanguageModelV4Prompt } from '@ai-sdk/provider'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import z from 'zod'
import { ToolRegistry } from '../../packages/vela/src/driver/tools/registry.ts'
import { createToolSearchTool } from '../../packages/vela/src/driver/tools/tool-search.ts'
import {
  createRuntime,
  type VelaLogger,
} from '../../packages/vela/src/index.ts'
import {
  type McpServerEntry,
  parseServers,
} from '../../packages/vela/src/mcp/config.ts'
import {
  createRuntimeMcpAdapter,
  McpPool,
} from '../../packages/vela/src/mcp/index.ts'
import {
  createFauxModel,
  fauxText,
  fauxToolCall,
  tempDir,
} from '../../packages/vela/src/testing/core/index.ts'
import { cleanupTestVelas, createTestVela } from '../support/vela.ts'

afterEach(cleanupTestVelas)

/** In-memory MCP servers by name: each connect starts a fresh server */
function servers(setups: Record<string, (server: McpServer) => void>) {
  const started: Record<string, number> = {}
  const live: Record<string, McpServer> = {}
  return {
    started,
    live,
    createTransport: async (entry: { name: string }) => {
      const setup = setups[entry.name]
      if (!setup) throw new Error(`no fake server ${entry.name}`)
      const server = new McpServer(
        { name: entry.name, version: '1.0.0' },
        {
          instructions: `Use ${entry.name} tools for ${entry.name} things.\nMore detail.`,
          capabilities: { tools: { listChanged: true } },
        },
      )
      setup(server)
      const [client, side] = InMemoryTransport.createLinkedPair()
      await server.connect(side)
      started[entry.name] = (started[entry.name] ?? 0) + 1
      live[entry.name] = server
      return client
    },
  }
}

const docs = (server: McpServer) => {
  server.registerTool(
    'search-pages',
    {
      description: 'Search documentation pages by keyword',
      inputSchema: { query: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ query }) => ({
      content: [{ type: 'text', text: `3 pages match ${query}` }],
    }),
  )
  server.registerTool(
    'delete-page',
    {
      description: 'Delete a documentation page',
      inputSchema: { id: z.string() },
    },
    async ({ id }) => ({
      content: [{ type: 'text', text: `page ${id} does not exist` }],
      isError: true,
    }),
  )
}

function observePool(
  pool: McpPool,
  cwd: string,
  mcpServers: Record<string, unknown>,
  createTransport: (entry: McpServerEntry, cwd: string) => Promise<Transport>,
) {
  const toolsByServer = new Map<string, string[]>()
  const { entries } = parseServers(mcpServers)
  const lease = pool.acquire({
    cwd,
    entries,
    errors: [],
    createTransport,
    onTools: (conn) => {
      toolsByServer.set(
        conn.name,
        conn.tools.map((t) => t.name),
      )
    },
    onError: () => {},
  })
  return {
    lease,
    tools: (server: string) => toolsByServer.get(server) ?? [],
    async waitFor(server: string, tool: string, present = true) {
      const deadline = Date.now() + 2000
      while ((toolsByServer.get(server)?.includes(tool) ?? false) !== present) {
        if (Date.now() > deadline) {
          throw Error(
            `MCP tool ${server}/${tool} present=${present} timed out: ${JSON.stringify(toolsByServer.get(server) ?? [])}`,
          )
        }
        await Bun.sleep(5)
      }
    },
  }
}

test('MCP tools are deferred under mcp__<server>__<tool>; tool_search loads them and calls reach the server', async () => {
  const fake = servers({ docs })
  const pool = new McpPool()
  const mcpServers = { docs: { command: 'unused' } }
  const t = createTestVela({
    files: { '.vela/config.json': JSON.stringify({ mcpServers }) },
    mcpAdapter: createRuntimeMcpAdapter({
      pool,
      createTransport: fake.createTransport,
    }),
    responses: [
      (req) => {
        expect(req.tools).not.toContain('mcp__docs__search_pages')
        expect(req.system).not.toContain('<mcp_servers>')
        return fauxToolCall('tool_search', { query: 'search pages', limit: 1 })
      },
      (req) => {
        expect(req.system).not.toContain('- mcp__docs')
        expect(JSON.stringify(req.prompt)).toContain('- mcp__docs')
        expect(req.system).not.toContain('mcp__docs__delete_page')
        expect(req.toolResults[0]!.output).toContain(
          'Use docs tools for docs things.\nMore detail.',
        )
        expect(req.tools).toContain('mcp__docs__search_pages')
        return fauxToolCall('mcp__docs__search_pages', { query: 'install' })
      },
      (req) => fauxText(`Result: ${req.toolResults[0]!.output}`),
    ],
  })
  const observer = observePool(pool, t.cwd, mcpServers, fake.createTransport)
  try {
    observer.lease.start()
    await observer.waitFor('docs', 'search-pages')
    await t.run('How do I install it?')
    expect(t.lastAssistantText()).toBe('Result: 3 pages match install')
    expect(observer.tools('docs')).toEqual(['search-pages', 'delete-page'])
  } finally {
    await observer.lease.release()
    await t.cleanup()
    await pool.dispose()
  }
})

test('an MCP isError result is an error result for the model', async () => {
  const fake = servers({ docs })
  const t = createTestVela({
    files: {
      '.vela/config.json': JSON.stringify({
        mcpServers: { docs: { command: 'unused', exposure: 'direct' } },
      }),
    },
    mcpAdapter: createRuntimeMcpAdapter({
      createTransport: fake.createTransport,
    }),
    responses: [
      (req) => {
        // direct: declared on the first prompt (the prompt waits for the server)
        expect(req.tools).toContain('mcp__docs__delete_page')
        return fauxToolCall('mcp__docs__delete_page', { id: 'x' })
      },
      (req) => fauxText(`Got: ${req.toolResults[0]!.output}`),
    ],
  })
  await t.run('Delete page x')
  const end = t
    .eventsOf('tool_finished')
    .find((e) => e.toolName === 'mcp__docs__delete_page')
  expect(end?.isError).toBe(true)
  expect(t.lastAssistantText()).toContain('page x does not exist')
})

test('toolExposure picks exposure per tool; hidden tools are unreachable', async () => {
  const fake = servers({ docs })
  const t = createTestVela({
    files: {
      '.vela/config.json': JSON.stringify({
        mcpServers: {
          docs: {
            command: 'unused',
            exposure: 'hidden',
            toolExposure: { 'search-*': 'direct' },
          },
        },
      }),
    },
    mcpAdapter: createRuntimeMcpAdapter({
      createTransport: fake.createTransport,
    }),
    responses: [
      (req) => {
        expect(req.tools).toContain('mcp__docs__search_pages')
        expect(req.tools).not.toContain('mcp__docs__delete_page')
        expect(req.system).not.toContain('mcp__docs (')
        return fauxText('ok')
      },
    ],
  })
  await t.run('hi')
})

test('progress notifications become tool_execution_update events', async () => {
  const fake = servers({
    slow: (server) =>
      server.registerTool(
        'build',
        { description: 'Build the project', inputSchema: {} },
        async (_args, extra) => {
          const progressToken = extra._meta?.progressToken
          if (progressToken !== undefined)
            await extra.sendNotification({
              method: 'notifications/progress',
              params: {
                progressToken,
                progress: 1,
                total: 2,
                message: 'compiling',
              },
            })
          return { content: [{ type: 'text', text: 'built' }] }
        },
      ),
  })
  const t = createTestVela({
    files: {
      '.vela/config.json': JSON.stringify({
        mcpServers: { slow: { command: 'unused', exposure: 'direct' } },
      }),
    },
    mcpAdapter: createRuntimeMcpAdapter({
      createTransport: fake.createTransport,
    }),
    responses: [fauxToolCall('mcp__slow__build', {}), fauxText('done')],
  })
  await t.run('build')
  expect(
    t.deltas.flatMap((d) => (d.type === 'tool_output_delta' ? [d.delta] : [])),
  ).toEqual(['compiling'])
})

test('tools/list_changed registers new tools; a dropped connection reconnects on the next call', async () => {
  let withNewTool = false
  const newTool = (server: McpServer) =>
    server.registerTool(
      'new-tool',
      { description: 'Added later', inputSchema: {} },
      async () => ({ content: [{ type: 'text', text: 'new' }] }),
    )
  const fake = servers({
    docs: (server) => {
      docs(server)
      if (withNewTool) newTool(server)
    },
  })
  const pool = new McpPool()
  const mcpServers = { docs: { command: 'unused', exposure: 'direct' } }
  const t = createTestVela({
    files: { '.vela/config.json': JSON.stringify({ mcpServers }) },
    mcpAdapter: createRuntimeMcpAdapter({
      pool,
      createTransport: fake.createTransport,
    }),
    responses: [fauxText('ready')],
  })
  const observer = observePool(pool, t.cwd, mcpServers, fake.createTransport)
  try {
    await t.run('hi')
    withNewTool = true
    newTool(fake.live.docs!)
    await observer.waitFor('docs', 'new-tool')
    expect(observer.tools('docs')).toContain('new-tool')

    // The server goes away: the next call connects again
    await fake.live.docs!.close()
    t.model.push(fauxToolCall('mcp__docs__new_tool', {}), (req) =>
      fauxText(`Got ${req.toolResults[0]!.output}`),
    )
    await t.run('use the new tool')
    expect(t.lastAssistantText()).toBe('Got new')
    expect(fake.started.docs).toBe(2)
  } finally {
    await observer.lease.release()
    await t.cleanup()
    await pool.dispose()
  }
})

test('configuration errors and failed servers are logged once; dispose closes connections', async () => {
  const fake = servers({ docs })
  const errors: string[] = []
  const logger: VelaLogger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: (msg) => errors.push(msg),
  }
  const t = createTestVela({
    files: {
      '.vela/config.json': JSON.stringify({
        mcpServers: {
          docs: { command: 'unused', exposure: 'direct' },
          broken: { command: 'unused' },
          // Invalid on purpose: checked at runtime, not only by types
          invalid: { url: 'https://example.com/mcp', type: 'ftp' },
          lazy: { command: 'unused', exposure: 'codemode' },
          off: { command: 'unused', enabled: false },
        },
      }),
    },
    mcpAdapter: createRuntimeMcpAdapter({
      createTransport: fake.createTransport,
      logger,
    }),
    responses: [fauxText('ok')],
  })
  await t.run('hi')
  const deadline = Date.now() + 2000
  while (!errors.some((line) => line.includes('no fake server broken'))) {
    if (Date.now() > deadline)
      throw Error(`Timed out waiting for broken server log: ${errors}`)
    await Bun.sleep(5)
  }
  expect(
    errors.some((line) => line.includes('MCP server "invalid": type must be')),
  ).toBe(true)
  expect(errors.some((line) => line.includes('Vela has no codemode yet'))).toBe(
    true,
  )
  expect(
    errors.some((line) =>
      line.includes(
        'MCP server "broken" failed to connect: no fake server broken',
      ),
    ),
  ).toBe(true)
  expect(fake.started.off).toBeUndefined()

  const docsServer = fake.live.docs!
  let closed = false
  docsServer.server.onclose = () => {
    closed = true
  }
  await t.cleanup()
  expect(closed).toBe(true)
})

test('direct wait avoids transient <mcp_servers> injection and dispose stops connects in progress', async () => {
  // Servers that never answer initialize
  const closed: string[] = []
  const hanging = async (entry: { name: string }): Promise<Transport> => {
    const transport: Transport = {
      start: async () => {},
      send: async () => {},
      close: async () => {
        closed.push(entry.name)
        transport.onclose?.()
      },
    }
    return transport
  }
  // A direct server that connects during the first prompt's wait
  const fake = servers({ docs })
  const createTransport = async (entry: McpServerEntry) => {
    if (entry.name !== 'docs') return hanging(entry)
    await Bun.sleep(50)
    return fake.createTransport(entry)
  }
  const t = createTestVela({
    files: {
      '.vela/config.json': JSON.stringify({
        mcpServers: {
          slow: { command: 'unused', description: 'Slow docs' },
          // Hidden, but one tool is deferred: still worth searching for
          partly: {
            command: 'unused',
            exposure: 'hidden',
            toolExposure: { 'search-*': 'deferred' },
          },
          gone: { command: 'unused', exposure: 'hidden' },
          docs: { command: 'unused', exposure: 'direct' },
        },
      }),
    },
    mcpAdapter: createRuntimeMcpAdapter({ createTransport }),
    responses: [
      (req) => {
        expect(req.system).not.toContain('<mcp_servers>')
        expect(JSON.stringify(req.prompt)).not.toContain('mcp__slow')
        expect(JSON.stringify(req.prompt)).not.toContain('mcp__partly')
        expect(req.tools).not.toContain('tool_search')
        expect(req.system).not.toContain('mcp__gone')
        expect(req.system).not.toContain('- mcp__docs')
        expect(req.tools).toContain('mcp__docs__search_pages')
        return fauxText('owner')
      },
    ],
  })
  await t.run('hi')
  expect(closed).toEqual([])
  await t.cleanup()
  expect(closed.sort()).toEqual(['gone', 'partly', 'slow'])
})

test('deferred MCP server connecting after turn 1 keeps the complete system prompt byte-identical', async () => {
  let releaseConnect!: () => void
  const gate = new Promise<void>((resolve) => {
    releaseConnect = resolve
  })
  const fake = servers({ docs })
  const pool = new McpPool()
  const mcpServers = {
    docs: { command: 'unused', description: 'Project docs' },
  }
  const createTransport = async (entry: McpServerEntry) => {
    await gate
    return fake.createTransport(entry)
  }
  const t = createTestVela({
    files: { '.vela/config.json': JSON.stringify({ mcpServers }) },
    mcpAdapter: createRuntimeMcpAdapter({ pool, createTransport }),
    responses: [
      (req) => {
        expect(JSON.stringify(req.prompt)).not.toContain('mcp__docs')
        expect(req.tools).not.toContain('tool_search')
        return fauxText('first')
      },
      (req) => {
        expect(JSON.stringify(req.prompt)).toContain(
          '- mcp__docs — Project docs',
        )
        expect(req.tools).toContain('tool_search')
        return fauxText('second')
      },
    ],
  })
  const observer = observePool(pool, t.cwd, mcpServers, createTransport)
  try {
    await t.run('first')
    releaseConnect()
    await observer.waitFor('docs', 'search-pages')
    await t.run('second')
    const [first, second] = t.model.calls
    expect(second!.system).toBe(first!.system)
  } finally {
    releaseConnect()
    await observer.lease.release()
    await t.cleanup()
    await pool.dispose()
  }
})

test.each(['deferred', 'direct'] as const)(
  'live %s MCP lists keep the standalone request prefix stable',
  async (exposure) => {
    const dir = tempDir()
    const ownerDir = join(dir.path, 'owner')
    mkdirSync(ownerDir, { recursive: true })
    const mcpServers = {
      docs: { command: 'unused', description: 'Project docs', exposure },
    }
    writeFileSync(join(ownerDir, 'config.json'), JSON.stringify({ mcpServers }))
    const server = new Server(
      { name: 'docs', version: '1' },
      { capabilities: { tools: { listChanged: true } } },
    )
    const listing = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let empty = false
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      listing.resolve()
      await release.promise
      return {
        tools: empty
          ? []
          : [{ name: 'lookup', inputSchema: { type: 'object' as const } }],
      }
    })
    const model = createFauxModel({
      responses: Array.from({ length: 6 }, () => fauxText('ok')),
    })
    const requests = spyOn(model, 'doStream')
    const pool = new McpPool()
    const createTransport = async () => {
      const [client, side] = InMemoryTransport.createLinkedPair()
      await server.connect(side)
      return client
    }
    const observer = observePool(pool, dir.path, mcpServers, createTransport)
    const runtime = createRuntime({
      agentDir: ownerDir,
      hostEnv: {},
      defaultModel: model,
      mcpAdapter: createRuntimeMcpAdapter({ pool, createTransport }),
    })
    try {
      await runtime.ready()
      const { id } = await runtime.sessions.create({
        location: { environment: 'local', cwd: dir.path },
      })
      const core = ['read', 'bash', 'edit', 'write']
      const name = 'mcp__docs__lookup'
      let firstCore: string | undefined
      const turn = async (extra: string[]) => {
        const text = `turn ${model.calls.length + 1}`
        await runtime.prompt(id, { text })
        await runtime.waitForIdle(id)
        const call = model.calls.at(-1)!
        expect(JSON.stringify(call.prompt)).toContain(text)
        expect(call.tools).toEqual([...core, ...extra])
        expect(call.system).toBe(model.calls[0]!.system)
        expect(call.system).not.toContain('mcp__docs')
        expect(call.system).not.toContain('tool_search')
        if (extra.includes('tool_search'))
          expect(JSON.stringify(call.prompt)).toContain('Project docs')
        const tools = requests.mock.calls.at(-1)![0].tools!
        // The provider puts its ephemeral breakpoint on the last tool, which changes on arrival.
        const definitions = JSON.stringify(
          tools
            .slice(0, 4)
            .map(
              ({
                name,
                description,
                inputSchema,
              }: {
                name: string
                description: string
                inputSchema: unknown
              }) => ({ name, description, inputSchema }),
            ),
        )
        firstCore ??= definitions
        expect(definitions).toBe(firstCore)
        expect(definitions.length).toBe(3994)
        expect(tools.at(-1)!.providerOptions?.anthropic?.cacheControl).toEqual({
          type: 'ephemeral',
        })
        return JSON.stringify(tools)
      }
      const prompt = (index: number): LanguageModelV4Prompt =>
        requests.mock.calls.at(index)![0].prompt
      const messages = (request: LanguageModelV4Prompt) =>
        request.map(({ role, content }) => ({ role, content }))
      const expectPrefix = () => {
        const previous = prompt(-2)
        expect(
          JSON.stringify(messages(prompt(-1).slice(0, previous.length))),
        ).toBe(JSON.stringify(messages(previous)))
      }
      let first: string | undefined
      if (exposure === 'deferred') {
        first = await turn([])
        await listing.promise
        await observer.waitFor('docs', 'lookup', false)
        expect(await turn([])).toBe(first)
      }
      release.resolve()
      const extra = [exposure === 'direct' ? name : 'tool_search']
      if (exposure === 'deferred')
        await observer.waitFor('docs', 'lookup', true)
      const connected = await turn(extra)
      if (exposure === 'deferred') expectPrefix()
      await observer.waitFor('docs', 'lookup', true)
      expect(await turn(extra)).toBe(connected)
      // The last message's cache marker moves, but its role and content must stay in the prefix.
      const before = prompt(-2)
      const after = prompt(-1)
      expect(messages(after.slice(0, before.length))).toEqual(messages(before))
      for (const request of [before, after]) {
        expect(
          request.at(-1)!.providerOptions?.anthropic?.cacheControl,
        ).toEqual({ type: 'ephemeral' })
      }
      expect(
        after[before.length - 1]!.providerOptions?.anthropic?.cacheControl,
      ).toBeUndefined()
      empty = true
      await server.sendToolListChanged()
      await observer.waitFor('docs', 'lookup', false)
      const removed = await turn([])
      if (exposure === 'deferred') {
        expectPrefix()
        expect(JSON.stringify(prompt(-1).at(-1))).toContain(
          'No deferred MCP tools are currently available',
        )
      }
      expect(removed).not.toBe(connected)
      if (first) expect(removed).toBe(first)
      if (exposure === 'deferred') {
        empty = false
        await server.sendToolListChanged()
        await observer.waitFor('docs', 'lookup', true)
        expect(await turn(extra)).toBe(connected)
        expectPrefix()
        expect(JSON.stringify(prompt(-1).at(-1))).toContain(
          '- mcp__docs — Project docs',
        )
      }
      expect(model.calls).toHaveLength(exposure === 'deferred' ? 6 : 3)
    } finally {
      release.resolve()
      requests.mockRestore()
      await observer.lease.release()
      await runtime.dispose()
      await pool.dispose()
      await server.close()
      dir.cleanup()
    }
  },
)

test('a deferred MCP update is replayed once after reopening the same session', async () => {
  const dir = tempDir()
  const ownerDir = join(dir.path, 'owner')
  mkdirSync(ownerDir, { recursive: true })
  const mcpServers = {
    docs: { command: 'unused', description: 'Project docs' },
  }
  writeFileSync(join(ownerDir, 'config.json'), JSON.stringify({ mcpServers }))
  const fake = servers({ docs })
  const model = createFauxModel({
    responses: [
      fauxText('first answer'),
      fauxText('second answer'),
      fauxText('third answer'),
    ],
  })
  const create = () => {
    const pool = new McpPool()
    const observer = observePool(
      pool,
      dir.path,
      mcpServers,
      fake.createTransport,
    )
    const runtime = createRuntime({
      agentDir: ownerDir,
      hostEnv: {},
      defaultModel: model,
      mcpAdapter: createRuntimeMcpAdapter({
        pool,
        createTransport: fake.createTransport,
      }),
    })
    return { pool, observer, runtime }
  }
  let instance = create()
  try {
    await instance.runtime.ready()
    const { id } = await instance.runtime.sessions.create({
      location: { environment: 'local', cwd: dir.path },
    })
    const turn = async (text: string) => {
      await instance.runtime.prompt(id, { text })
      await instance.runtime.waitForIdle(id)
    }
    await turn('first question')
    await instance.observer.waitFor('docs', 'search-pages')
    await turn('second question')
    const before = model.calls
      .at(-1)!
      .prompt.map(({ role, content }) => ({ role, content }))
    expect(JSON.stringify(before)).toContain('- mcp__docs — Project docs')
    await instance.observer.lease.release()
    await instance.runtime.dispose()
    await instance.pool.dispose()
    instance = create()
    await instance.runtime.ready()
    instance.observer.lease.start()
    await instance.observer.waitFor('docs', 'search-pages')
    await turn('third question')
    const after = model.calls
      .at(-1)!
      .prompt.map(({ role, content }) => ({ role, content }))
    expect(JSON.stringify(after.slice(0, before.length))).toBe(
      JSON.stringify(before),
    )
    const { messages } = await instance.runtime.sessions.messages({
      sessionId: id,
    })
    expect(
      messages
        .filter((m) => m.customType === 'mcp_deferred_tools')
        .every((m) => m.display === false),
    ).toBe(true)
    expect(
      messages.filter((m) => m.text.includes('- mcp__docs — Project docs')),
    ).toHaveLength(1)
  } finally {
    await instance.observer.lease.release()
    await instance.runtime.dispose()
    await instance.pool.dispose()
    dir.cleanup()
  }
})

test('the runtime MCP adapter keeps discovery order on list refresh and removes the last deferred tool', async () => {
  const dir = tempDir()
  await Bun.write(
    join(dir.path, 'config.json'),
    JSON.stringify({ mcpServers: { docs: { command: 'unused' } } }),
  )
  const server = new Server(
    { name: 'docs', version: '1' },
    { capabilities: { tools: { listChanged: true } } },
  )
  const release = Promise.withResolvers<void>()
  let list = ['a', 'b']
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    await release.promise
    return {
      tools: list.map((name) => ({
        name,
        inputSchema: { type: 'object' as const },
      })),
    }
  })
  const adapter = createRuntimeMcpAdapter({
    createTransport: async () => {
      const [client, side] = InMemoryTransport.createLinkedPair()
      await server.connect(side)
      return client
    },
  })
  const registry = new ToolRegistry()
  registry.enableToolSearch(createToolSearchTool)
  const lease = await adapter.attach({
    registry,
    agentDir: dir.path,
    cwd: dir.path,
    environment: 'local',
    trusted: false,
  })
  try {
    expect(registry.getAllTools()).toEqual([])
    release.resolve()
    await lease.waitForAll()
    const active = () => registry.toProviderTools().map((t) => t.name)
    expect(active()).toEqual(['tool_search'])
    await registry.searchTools('mcp__docs__b,mcp__docs__a')
    const loaded = ['tool_search', 'mcp__docs__b', 'mcp__docs__a']
    expect(active()).toEqual(loaded)
    for (list of [['a', 'b', 'c'], []]) {
      await server.sendToolListChanged()
      const deadline = Date.now() + 2000
      while (Boolean(registry.get('mcp__docs__c')) !== Boolean(list.length)) {
        if (Date.now() > deadline) throw Error('MCP refresh timed out')
        await Bun.sleep(5)
      }
      expect(active()).toEqual(list.length ? loaded : [])
    }
    expect(registry.getAllTools()).toEqual([])
  } finally {
    release.resolve()
    await lease.release()
    await adapter.dispose?.()
    await server.close()
    dir.cleanup()
  }
})

test('a stdio server: Vela starts the process, calls its tool and stops it on dispose', async () => {
  const pidFile = join(tmpdir(), `vela-mcp-${crypto.randomUUID()}.pid`)
  const t = createTestVela({
    mcp: true,
    files: {
      '.vela/config.json': JSON.stringify({
        mcpServers: {
          local: {
            command: process.execPath,
            args: [join(import.meta.dir, '../fixtures/mcp-echo-server.ts')],
            env: { ECHO_PREFIX: 'echo:', PID_FILE: pidFile },
            exposure: 'direct',
          },
        },
      }),
    },
    responses: [
      fauxToolCall('mcp__local__echo', { text: 'hi' }),
      (req) => fauxText(`Server said ${req.toolResults[0]!.output}`),
    ],
  })
  await t.run('echo hi')
  expect(t.lastAssistantText()).toBe('Server said echo:hi')
  const pid = Number(readFileSync(pidFile, 'utf8'))
  rmSync(pidFile)
  const alive = () => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  expect(alive()).toBe(true)
  await t.cleanup()
  for (let i = 0; i < 200 && alive(); i++) await Bun.sleep(10)
  expect(alive()).toBe(false)
})
