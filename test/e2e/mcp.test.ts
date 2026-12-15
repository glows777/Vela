import { afterEach, expect, test } from 'bun:test'
import { readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import z from 'zod'
import type { McpServerEntry } from '../../packages/vela/src/mcp/config.ts'
import { mcp } from '../../packages/vela/src/mcp/index.ts'
import {
  fauxText,
  fauxToolCall,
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

test('MCP tools are deferred under mcp__<server>__<tool>; tool_search loads them and calls reach the server', async () => {
  const fake = servers({ docs })
  const t = createTestVela({
    extensions: [
      mcp({
        servers: { docs: { command: 'unused' } },
        createTransport: fake.createTransport,
      }),
    ],
    responses: [
      (req) => {
        expect(req.tools).not.toContain('mcp__docs__search_pages')
        expect(req.system).not.toContain('<mcp_servers>')
        return fauxToolCall('tool_search', { query: 'search pages', limit: 1 })
      },
      (req) => {
        // The system prompt lists the configured deferred namespace statically, keeping <deferred_tools> immutable across connects
        expect(req.system).toContain('- mcp__docs')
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
  await t.run('How do I install it?')
  expect(t.lastAssistantText()).toBe('Result: 3 pages match install')
  const inspected = await t.runtime.sessions.inspect(t.sessionId)
  expect(inspected.allTools).toContain('mcp__docs__search_pages')
  expect(inspected.extensions.find((e) => e.name === 'mcp')?.tools).toEqual([
    'mcp__docs__search_pages',
    'mcp__docs__delete_page',
  ])
})

test('an MCP isError result is an error result for the model', async () => {
  const fake = servers({ docs })
  const t = createTestVela({
    extensions: [
      mcp({
        servers: { docs: { command: 'unused', exposure: 'direct' } },
        createTransport: fake.createTransport,
      }),
    ],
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
    extensions: [
      mcp({
        servers: {
          docs: {
            command: 'unused',
            exposure: 'hidden',
            toolExposure: { 'search-*': 'direct' },
          },
        },
        createTransport: fake.createTransport,
      }),
    ],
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
    extensions: [
      mcp({
        servers: { slow: { command: 'unused', exposure: 'direct' } },
        createTransport: fake.createTransport,
      }),
    ],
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
  const t = createTestVela({
    extensions: [
      mcp({
        servers: { docs: { command: 'unused', exposure: 'direct' } },
        createTransport: fake.createTransport,
      }),
    ],
    responses: [fauxText('ready')],
  })
  await t.run('hi')
  withNewTool = true
  newTool(fake.live.docs!)
  for (
    let i = 0;
    i < 100 &&
    !(await t.runtime.sessions.inspect(t.sessionId)).allTools.includes(
      'mcp__docs__new_tool',
    );
    i++
  )
    await Bun.sleep(5)
  expect((await t.runtime.sessions.inspect(t.sessionId)).allTools).toContain(
    'mcp__docs__new_tool',
  )

  // The server goes away: the next call connects again
  await fake.live.docs!.close()
  t.model.push(fauxToolCall('mcp__docs__new_tool', {}), (req) =>
    fauxText(`Got ${req.toolResults[0]!.output}`),
  )
  await t.run('use the new tool')
  expect(t.lastAssistantText()).toBe('Got new')
  expect(fake.started.docs).toBe(2)
})

test('configuration errors and failed servers are reported once; /mcp shows status; dispose closes connections', async () => {
  const fake = servers({ docs })
  const t = createTestVela({
    extensions: [
      mcp({
        servers: {
          docs: { command: 'unused' },
          broken: { command: 'unused' },
          // Invalid on purpose: checked at runtime, not only by types
          invalid: { url: 'https://example.com/mcp', type: 'ftp' } as never,
          lazy: { command: 'unused', exposure: 'codemode' } as never,
          off: { command: 'unused', enabled: false },
        },
        createTransport: fake.createTransport,
      }),
    ],
    responses: [
      fauxToolCall('tool_search', { query: 'pages' }),
      fauxText('ok'),
    ],
  })
  await t.run('hi')
  const notes = t.eventsOf('notify').map((e) => e.message)
  const reports = notes.filter((note) => note.startsWith('[mcp]'))
  // Configuration errors right away, failed connections once they settle
  expect(reports).toHaveLength(2)
  expect(reports[0]).toContain('MCP server "invalid": type must be')
  expect(reports[0]).toContain('Vela has no codemode yet')
  expect(reports[1]).toBe(
    '[mcp] MCP server "broken" failed to connect: no fake server broken\nRun /mcp for details.',
  )

  await t.run('/mcp')
  const statusNote = t.eventsOf('notify').at(-1)?.message ?? ''
  expect(statusNote).toContain(
    '- docs: connected, 2 tools, exposure deferred (options)',
  )
  expect(statusNote).toContain('- broken: failed, 0 tools')
  expect(statusNote).toContain('- off: disabled')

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
    extensions: [
      mcp({
        servers: {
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
        createTransport,
      }),
    ],
    responses: [
      (req) => {
        expect(req.system).not.toContain('<mcp_servers>')
        expect(req.system).toContain('- mcp__slow — Slow docs')
        expect(req.system).toContain('- mcp__partly')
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
  const t = createTestVela({
    extensions: [
      mcp({
        servers: {
          docs: { command: 'unused', description: 'Project docs' },
        },
        createTransport: async (entry) => {
          await gate
          return fake.createTransport(entry)
        },
      }),
    ],
    responses: [
      (req) => {
        expect(req.system).toContain('- mcp__docs — Project docs')
        return fauxText('first')
      },
      (req) => {
        expect(req.system).toContain('- mcp__docs — Project docs')
        return fauxText('second')
      },
    ],
  })
  await t.run('first')
  releaseConnect()
  for (
    let i = 0;
    i < 100 &&
    !(await t.runtime.sessions.inspect(t.sessionId)).allTools.includes(
      'mcp__docs__search_pages',
    );
    i++
  ) {
    await Bun.sleep(10)
  }
  expect((await t.runtime.sessions.inspect(t.sessionId)).allTools).toContain(
    'mcp__docs__search_pages',
  )
  await t.run('second')
  const [first, second] = t.model.calls
  expect(second!.system).toBe(first!.system)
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
