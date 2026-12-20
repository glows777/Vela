import { describe, expect, mock, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import * as velaTrust from '../../../packages/vela/src/db/trust.ts'
import * as velaMcpConfig from '../../../packages/vela/src/mcp/config.ts'
import { McpPool } from '../../../packages/vela/src/mcp/pool.ts'
import * as velaEnv from '../../../packages/vela/src/shared/environment.ts'

mock.module('@glows777/vela/internal/db/trust', () => velaTrust)
mock.module('@glows777/vela/internal/mcp/config', () => velaMcpConfig)
mock.module('@glows777/vela/internal/mcp/pool', () => ({ McpPool }))
mock.module('@glows777/vela/internal/shared/environment', () => velaEnv)

const { createPoolMcpAppsBackend } = await import(
  '../src/main/artifacts/mcp-apps-backend.ts'
)

async function createStubServer(label: string) {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair()
  const server = new Server(
    { name: `stub-${label}`, version: '1.0.0' },
    { capabilities: { tools: {}, resources: {} } },
  )
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'show',
        description: 'Show view',
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: true },
        _meta: { ui: { resourceUri: 'ui://demo/view.html' } },
      },
    ],
  }))
  server.setRequestHandler(CallToolRequestSchema, async (req) => ({
    content: [{ type: 'text', text: `${label}:${req.params.name}` }],
  }))
  server.setRequestHandler(ReadResourceRequestSchema, async (req) => ({
    contents: [
      {
        uri: req.params.uri,
        mimeType: 'text/html;profile=mcp-app',
        text: `<html><body>${label}</body></html>`,
      },
    ],
  }))
  await server.connect(serverTransport)
  return { server, clientTransport }
}

describe('createPoolMcpAppsBackend trust and config rotation', () => {
  test('does not load untrusted project .vela/config.json', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vela-mcp-apps-untrusted-'))
    const agentDir = join(dir, 'agent')
    const projectDir = join(dir, 'project')
    const velaDir = join(projectDir, '.vela')
    try {
      mkdirSync(agentDir, { recursive: true })
      mkdirSync(velaDir, { recursive: true })
      writeFileSync(
        join(velaDir, 'config.json'),
        JSON.stringify({
          mcpServers: {
            untrustedServer: { command: 'echo', args: ['should-not-run'] },
          },
        }),
      )
      const backend = createPoolMcpAppsBackend({
        getAgentDir: () => agentDir,
        skipUserConfig: true,
        idleTtlMs: 0,
      })
      try {
        await expect(
          backend.readUiResource('untrustedServer', 'ui://x/app.html', {
            cwd: projectDir,
          }),
        ).rejects.toThrow(/Unknown MCP server "untrustedServer"/i)
      } finally {
        await backend.dispose?.()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('rotates leases cleanly on config changes for the same cwd without ambiguity or lease leaks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vela-mcp-apps-rotate-'))
    const agentDir = join(dir, 'agent')
    const projectDir = join(dir, 'project')
    const servers: Server[] = []
    mkdirSync(agentDir, { recursive: true })
    mkdirSync(projectDir, { recursive: true })

    // Use a non-zero idleTtlMs to verify resolveConnection also stays unambiguous while the
    // superseded bucket sits idle before eviction.
    const pool = new McpPool({ idleTtlMs: 60_000 })
    const backend = createPoolMcpAppsBackend({
      pool,
      getAgentDir: () => agentDir,
      createTransport: async (entry) => {
        const version =
          'args' in entry.config && entry.config.args?.[0]
            ? entry.config.args[0]
            : 'unknown'
        const stub = await createStubServer(version)
        servers.push(stub.server)
        return stub.clientTransport
      },
    })

    try {
      writeFileSync(
        join(agentDir, 'config.json'),
        JSON.stringify({
          mcpServers: {
            demo: { command: 'demo', args: ['v1'] },
          },
        }),
      )
      const res1 = await backend.readUiResource('demo', 'ui://demo/view.html', {
        cwd: projectDir,
      })
      expect(res1.html).toContain('v1')
      expect(pool.size).toBe(1)

      // Mutate config.json for the same cwd -> new config hash; old lease MUST be released.
      writeFileSync(
        join(agentDir, 'config.json'),
        JSON.stringify({
          mcpServers: {
            demo: { command: 'demo', args: ['v2'] },
            extra: { command: 'extra', args: ['extra'] },
          },
        }),
      )
      const res2 = await backend.readUiResource('demo', 'ui://demo/view.html', {
        cwd: projectDir,
      })
      expect(res2.html).toContain('v2')

      // Repeated call with identical config reuses the active lease cleanly.
      const info2 = await backend.getToolInfo('demo', 'show', {
        cwd: projectDir,
      })
      expect(info2?.readOnly).toBe(true)

      // Removing all servers releases the active lease for projectDir and fails closed.
      writeFileSync(
        join(agentDir, 'config.json'),
        JSON.stringify({ mcpServers: {} }),
      )
      await expect(
        backend.readUiResource('demo', 'ui://demo/view.html', {
          cwd: projectDir,
        }),
      ).rejects.toThrow(/Unknown MCP server "demo"/i)
    } finally {
      await backend.dispose?.()
      await pool.dispose()
      await Promise.all(servers.map((server) => server.close()))
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('serializes concurrent cold lazy pool creation so all requests share one pool and dispose cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vela-mcp-apps-concurrent-'))
    const agentDir = join(dir, 'agent')
    const projectDir = join(dir, 'project')
    const servers: Server[] = []
    let transportCreates = 0
    mkdirSync(agentDir, { recursive: true })
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(
      join(agentDir, 'config.json'),
      JSON.stringify({
        mcpServers: {
          demo: { command: 'demo', args: ['shared'] },
        },
      }),
    )

    // Intentionally omit `pool` to exercise concurrent lazy McpPool initialization.
    const backend = createPoolMcpAppsBackend({
      getAgentDir: () => agentDir,
      idleTtlMs: 0,
      createTransport: async () => {
        transportCreates += 1
        const stub = await createStubServer(`conn-${transportCreates}`)
        servers.push(stub.server)
        return stub.clientTransport
      },
    })

    try {
      const [resource, info, toolResult] = await Promise.all([
        backend.readUiResource('demo', 'ui://demo/view.html', {
          cwd: projectDir,
        }),
        backend.getToolInfo('demo', 'show', { cwd: projectDir }),
        backend.callServerTool('demo', 'show', {}, { cwd: projectDir }),
      ])
      expect(transportCreates).toBe(1)
      expect(resource.html).toContain('conn-1')
      expect(info?.readOnly).toBe(true)
      expect(toolResult.content).toEqual([
        { type: 'text', text: 'conn-1:show' },
      ])
    } finally {
      await backend.dispose?.()
      await Promise.all(servers.map((server) => server.close()))
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
