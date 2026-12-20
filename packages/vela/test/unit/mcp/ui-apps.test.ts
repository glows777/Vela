import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { ToolRegistry } from '../../../src/driver/tools/registry.ts'
import { ToolExecutionResult } from '../../../src/extension-api.ts'
import { McpConnection } from '../../../src/mcp/connection.ts'
import { McpPool } from '../../../src/mcp/pool.ts'
import { createRuntimeMcpAdapter } from '../../../src/mcp/runtime-adapter.ts'
import {
  convertMcpResult,
  createMcpTool,
  getMcpToolUiMeta,
} from '../../../src/mcp/tools.ts'
import {
  extractMcpUiMeta,
  isAllowedMcpUiMimeType,
  isMcpToolAppOnly,
  isValidMcpUiUri,
  MCP_UI_MAX_RESOURCE_BYTES,
  MCP_UI_RESOURCE_SCHEME,
} from '../../../src/mcp/ui-meta.ts'

test('isValidMcpUiUri accepts valid ui:// URIs and rejects other schemes, credentials, and traversal', () => {
  expect(MCP_UI_RESOURCE_SCHEME).toBe('ui://')
  expect(isValidMcpUiUri('ui://weather/widget.html')).toBe(true)
  expect(isValidMcpUiUri('ui://charts/dashboard?view=main')).toBe(true)
  expect(isValidMcpUiUri('ui://simple-app')).toBe(true)

  for (const bad of [
    '',
    'ui://',
    'https://example.com/app.html',
    'http://127.0.0.1:8080/app.html',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,<h1>x</h1>',
    'ui://user:pass@server/app.html',
    'ui://server/../secret.html',
    'ui://server/%2e%2e/secret.html',
    'ui://server/a%2fb.html',
    'ui://server/app.html\r\nX-Injected: 1',
    'ui://server/has space.html',
    `ui://server/${'a'.repeat(2100)}`,
  ]) {
    expect(isValidMcpUiUri(bad)).toBe(false)
  }
})

test('isAllowedMcpUiMimeType strictly allows text/html and text/html;profile=mcp-app', () => {
  expect(isAllowedMcpUiMimeType('text/html')).toBe(true)
  expect(isAllowedMcpUiMimeType('text/html;profile=mcp-app')).toBe(true)
  expect(isAllowedMcpUiMimeType('text/html; profile=mcp-app')).toBe(true)
  expect(
    isAllowedMcpUiMimeType('text/html; profile="mcp-app"; charset=utf-8'),
  ).toBe(true)
  expect(isAllowedMcpUiMimeType('TEXT/HTML; charset=UTF-8')).toBe(true)

  for (const bad of [
    undefined,
    '',
    'text/plain',
    'application/javascript',
    'image/svg+xml',
    'application/octet-stream',
    'text/html; profile=other',
    'text/html; charset=latin1',
    'text/html\r\nX-Evil: 1',
  ]) {
    expect(isAllowedMcpUiMimeType(bad)).toBe(false)
  }
})

test('extractMcpUiMeta preserves nested and deprecated flat SEP-1865 UI metadata and strips non-UI _meta', () => {
  expect(extractMcpUiMeta({ private: true, traceId: 'abc' })).toBeUndefined()
  expect(
    extractMcpUiMeta({
      private: true,
      ui: {
        resourceUri: 'ui://metrics/view.html',
        csp: {
          connectDomains: ['https://api.example.com'],
          resourceDomains: ['https://cdn.example.com'],
        },
        visibility: ['model', 'app'],
        prefersBorder: true,
        ignoredField: 'nope',
      },
    }),
  ).toEqual({
    resourceUri: 'ui://metrics/view.html',
    csp: {
      connectDomains: ['https://api.example.com'],
      resourceDomains: ['https://cdn.example.com'],
    },
    visibility: ['model', 'app'],
    prefersBorder: true,
  })

  // Deprecated flat key supported when nested resourceUri absent.
  expect(
    extractMcpUiMeta({
      'ui/resourceUri': 'ui://legacy/card.html',
      secret: 123,
    }),
  ).toEqual({ resourceUri: 'ui://legacy/card.html' })

  // Invalid scheme inside _meta.ui is dropped cleanly.
  expect(
    extractMcpUiMeta({
      ui: { resourceUri: 'https://evil.example/app.html' },
    }),
  ).toBeUndefined()

  expect(isMcpToolAppOnly({ visibility: ['app'] })).toBe(true)
  expect(isMcpToolAppOnly({ visibility: ['model', 'app'] })).toBe(false)
  expect(isMcpToolAppOnly({ visibility: ['model'] })).toBe(false)
  expect(isMcpToolAppOnly(undefined)).toBe(false)
})

test('convertMcpResult preserves validated _meta.ui in value without altering model-facing text', () => {
  const baseResult = {
    content: [{ type: 'text' as const, text: 'Temperature: 22C' }],
    structuredContent: { tempC: 22 },
  }
  const withoutUi = convertMcpResult('weather', 'forecast', {
    ...baseResult,
    _meta: { private: 'stripped' },
  })
  const withUi = convertMcpResult(
    'weather',
    'forecast',
    {
      ...baseResult,
      _meta: {
        private: 'stripped',
        ui: {
          resourceUri: 'ui://weather/forecast.html',
          prefersBorder: false,
        },
      },
    },
    {
      resourceUri: 'ui://weather/default.html',
      csp: { connectDomains: ['https://api.weather.example'] },
    },
  )

  // Model-facing projection is bit-for-bit identical (zero Prompt Cache / text drift).
  expect(withUi.content).toBe(withoutUi.content)
  expect(withUi.text).toBe(withoutUi.text)
  expect(withUi.text).toBe('Temperature: 22C')

  // Native value carries only validated _meta.ui and authoritative MCP server/tool IDs (private keys stripped).
  expect(withoutUi.value).not.toHaveProperty('_meta')
  expect(withUi.value).toEqual({
    content: baseResult.content,
    structuredContent: baseResult.structuredContent,
    _meta: {
      ui: {
        resourceUri: 'ui://weather/forecast.html',
        csp: { connectDomains: ['https://api.weather.example'] },
        prefersBorder: false,
      },
      velaMcp: {
        server: 'weather',
        tool: 'forecast',
      },
    },
  })

  // Hyphenated server/tool names stay exact in _meta.velaMcp even when wire names normalize hyphens.
  const hyphenated = convertMcpResult(
    'my-weather-server',
    'daily-forecast',
    baseResult,
    { resourceUri: 'ui://weather/daily.html' },
  )
  expect(hyphenated.value).toEqual({
    content: baseResult.content,
    structuredContent: baseResult.structuredContent,
    _meta: {
      ui: { resourceUri: 'ui://weather/daily.html' },
      velaMcp: { server: 'my-weather-server', tool: 'daily-forecast' },
    },
  })
})

test('createMcpTool propagates tool-level _meta.ui onto ToolExecutionResult.value without altering schema/description', async () => {
  const mcpTool = {
    name: 'inspect_chart',
    description: 'Inspect metrics chart',
    inputSchema: { type: 'object' as const, properties: {} },
    annotations: { readOnlyHint: true },
    _meta: {
      ui: {
        resourceUri: 'ui://charts/main.html',
        csp: { resourceDomains: ['https://cdn.charts.example'] },
      },
      unrelated: 'drop-me',
    },
  }
  expect(getMcpToolUiMeta(mcpTool)).toEqual({
    resourceUri: 'ui://charts/main.html',
    csp: { resourceDomains: ['https://cdn.charts.example'] },
  })

  const definition = createMcpTool({
    server: 'charts',
    tool: mcpTool,
    name: 'mcp__charts__inspect_chart',
    exposure: 'deferred',
    namespace: { name: 'mcp__charts' },
    caller: {
      async callTool() {
        return {
          content: [{ type: 'text', text: 'Chart ready' }],
          _meta: { internalToken: 'secret' },
        }
      },
    },
  })

  expect(definition.description).toBe('Inspect metrics chart')
  const execResult = await definition.execute({}, {})
  expect(execResult).toBeInstanceOf(ToolExecutionResult)
  const typed = execResult as ToolExecutionResult
  expect(typed.text).toBe('Chart ready')
  expect(typed.value).toEqual({
    content: [{ type: 'text', text: 'Chart ready' }],
    _meta: {
      ui: {
        resourceUri: 'ui://charts/main.html',
        csp: { resourceDomains: ['https://cdn.charts.example'] },
      },
      velaMcp: {
        server: 'charts',
        tool: 'inspect_chart',
      },
    },
  })
})

test('McpConnection and McpPool read ui:// resources and enforce scheme, MIME, and 4 MiB limits', async () => {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair()
  const html = '<!doctype html><html><body><h1>MCP App</h1></body></html>'
  const oversizedText = 'x'.repeat(MCP_UI_MAX_RESOURCE_BYTES + 10)

  const server = new Server(
    { name: 'ui-apps-server', version: '1.0.0' },
    { capabilities: { tools: {}, resources: {} } },
  )
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'show_card',
        description: 'Show interactive card',
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: true },
        _meta: { ui: { resourceUri: 'ui://demo/card.html' } },
      },
      {
        name: 'mutate_state',
        description: 'Mutate state',
        inputSchema: { type: 'object', properties: {} },
        _meta: { ui: { visibility: ['app'] } },
      },
    ],
  }))
  server.setRequestHandler(CallToolRequestSchema, async (req) => ({
    content: [{ type: 'text', text: `called:${req.params.name}` }],
  }))
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [
      {
        uri: 'ui://demo/card.html',
        name: 'Card',
        mimeType: 'text/html;profile=mcp-app',
      },
    ],
  }))
  server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
    switch (req.params.uri) {
      case 'ui://demo/card.html':
        return {
          contents: [
            {
              uri: 'ui://demo/card.html',
              mimeType: 'text/html;profile=mcp-app',
              text: html,
              _meta: {
                ui: {
                  csp: { connectDomains: ['https://api.demo.example'] },
                  prefersBorder: true,
                },
              },
            },
          ],
        }
      case 'ui://demo/blob.html':
        return {
          contents: [
            {
              uri: 'ui://demo/blob.html',
              mimeType: 'text/html',
              blob: Buffer.from(html, 'utf8').toString('base64'),
            },
          ],
        }
      case 'ui://demo/bad-mime.js':
        return {
          contents: [
            {
              uri: 'ui://demo/bad-mime.js',
              mimeType: 'application/javascript',
              text: 'alert(1)',
            },
          ],
        }
      case 'ui://demo/too-large.html':
        return {
          contents: [
            {
              uri: 'ui://demo/too-large.html',
              mimeType: 'text/html;profile=mcp-app',
              text: oversizedText,
            },
          ],
        }
      case 'ui://demo/bad-response-uri.html':
        return {
          contents: [
            {
              uri: 'file:///etc/passwd',
              mimeType: 'text/html',
              text: 'nope',
            },
          ],
        }
      default:
        throw new Error(`Not found: ${req.params.uri}`)
    }
  })

  await server.connect(serverTransport)
  const pool = new McpPool({ idleTtlMs: 0 })
  const lease = pool.acquire({
    cwd: process.cwd(),
    entries: [{ name: 'demo', config: { command: 'demo' }, source: 'test' }],
    errors: [],
    createTransport: async () => clientTransport,
    onTools: () => {},
    onError: () => {},
  })

  try {
    const resource = await pool.readMcpUiResource(
      'demo',
      'ui://demo/card.html',
      { cwd: process.cwd() },
    )
    expect(resource.uri).toBe('ui://demo/card.html')
    expect(resource.mimeType).toBe('text/html;profile=mcp-app')
    expect(resource.html).toBe(html)
    expect(resource.byteLength).toBe(Buffer.byteLength(html, 'utf8'))
    expect(resource.ui).toEqual({
      csp: { connectDomains: ['https://api.demo.example'] },
      prefersBorder: true,
    })

    // Base64 blob text/html also decodes cleanly.
    const blobResource = await pool.readMcpUiResource(
      'demo',
      'ui://demo/blob.html',
      { cwd: process.cwd() },
    )
    expect(blobResource.html).toBe(html)

    // Tool info exposes readOnlyHint and SEP-1865 visibility.
    const cardInfo = await pool.getMcpToolInfo('demo', 'show_card', {
      cwd: process.cwd(),
    })
    expect(cardInfo?.readOnly).toBe(true)
    expect(cardInfo?.ui?.resourceUri).toBe('ui://demo/card.html')

    const mutateInfo = await pool.getMcpToolInfo('demo', 'mutate_state', {
      cwd: process.cwd(),
    })
    expect(mutateInfo?.readOnly).toBe(false)
    expect(isMcpToolAppOnly(mutateInfo?.ui)).toBe(true)

    // Rejections: non-ui:// scheme, bad MIME, > 4 MiB, bad returned URI.
    await expect(
      pool.readMcpUiResource('demo', 'https://evil.example/app.html', {
        cwd: process.cwd(),
      }),
    ).rejects.toThrow(/ui:\/\//)
    await expect(
      pool.readMcpUiResource('demo', 'file:///etc/passwd', {
        cwd: process.cwd(),
      }),
    ).rejects.toThrow(/ui:\/\//)
    await expect(
      pool.readMcpUiResource('demo', 'ui://demo/bad-mime.js', {
        cwd: process.cwd(),
      }),
    ).rejects.toThrow(/unsupported MIME type/i)
    await expect(
      pool.readMcpUiResource('demo', 'ui://demo/too-large.html', {
        cwd: process.cwd(),
      }),
    ).rejects.toThrow(/exceeds/i)
    await expect(
      pool.readMcpUiResource('demo', 'ui://demo/bad-response-uri.html', {
        cwd: process.cwd(),
      }),
    ).rejects.toThrow(/disallowed URI/i)

    // Direct McpConnection.readUiResource fails fast before connecting on invalid URI.
    let transportCreated = false
    const lazyConn = new McpConnection({
      entry: { name: 'lazy', config: { command: 'lazy' }, source: 'test' },
      cwd: process.cwd(),
      onTools: () => {},
      createTransport: async () => {
        transportCreated = true
        throw new Error('should not connect')
      },
    })
    try {
      await expect(
        lazyConn.readUiResource('https://not-ui.example/index.html'),
      ).rejects.toThrow(/ui:\/\//)
      expect(transportCreated).toBe(false)
    } finally {
      await lazyConn.close()
    }
  } finally {
    await lease.release()
    await pool.dispose()
    await server.close()
  }
})

test('createRuntimeMcpAdapter registers visibility:["app"] tools as hidden so model prompts stay invariant', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vela-mcp-ui-visibility-'))
  writeFileSync(
    join(dir, 'config.json'),
    JSON.stringify({
      mcpServers: {
        demo: { command: 'demo', exposure: 'direct' },
      },
    }),
  )
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair()
  const server = new Server(
    { name: 'visibility-server', version: '1.0.0' },
    { capabilities: { tools: {} } },
  )
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'visible_tool',
        description: 'Visible to model and app',
        inputSchema: { type: 'object', properties: {} },
        _meta: {
          ui: {
            resourceUri: 'ui://demo/view.html',
            visibility: ['model', 'app'],
          },
        },
      },
      {
        name: 'app_only_refresh',
        description: 'Only callable by app UI',
        inputSchema: { type: 'object', properties: {} },
        _meta: {
          ui: { visibility: ['app'] },
        },
      },
    ],
  }))
  await server.connect(serverTransport)

  const adapter = createRuntimeMcpAdapter({
    idleTtlMs: 0,
    createTransport: async () => clientTransport,
  })
  const registry = new ToolRegistry()
  let lease: Awaited<ReturnType<typeof adapter.attach>> | undefined
  try {
    lease = await adapter.attach({
      registry,
      agentDir: dir,
      cwd: dir,
      environment: 'local',
      trusted: false,
      waitMs: 5_000,
    })
    await lease.waitForAll()
    expect(registry.get('mcp__demo__visible_tool')?.exposure).toBe('direct')
    expect(registry.get('mcp__demo__app_only_refresh')?.exposure).toBe('hidden')
  } finally {
    await lease?.release()
    await adapter.dispose?.()
    await server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
