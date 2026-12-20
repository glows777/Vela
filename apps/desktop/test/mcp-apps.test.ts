import { afterEach, describe, expect, mock, test } from 'bun:test'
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
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import * as velaTrust from '../../../packages/vela/src/db/trust.ts'
import * as velaMcpConfig from '../../../packages/vela/src/mcp/config.ts'
import { McpPool } from '../../../packages/vela/src/mcp/pool.ts'
import * as velaEnv from '../../../packages/vela/src/shared/environment.ts'
import { buildArtifactCsp } from '../src/main/artifacts/csp.ts'
import { dispatchArtifactsRequest } from '../src/main/artifacts/dispatch.ts'
import { createArtifactRequestHandler } from '../src/main/artifacts/handler.ts'
import { createArtifactRegistry } from '../src/main/artifacts/registry.ts'
import { attachMcpAppBridge } from '../src/renderer/artifacts/mcp-app-bridge.ts'
import { McpAppFrame } from '../src/renderer/artifacts/mcp-app-frame.tsx'
import type { McpAppHandle, McpAppsBridge } from '../src/shared/mcp-apps.ts'

mock.module('@glows777/vela/internal/db/trust', () => velaTrust)
mock.module('@glows777/vela/internal/mcp/config', () => velaMcpConfig)
mock.module('@glows777/vela/internal/mcp/pool', () => ({ McpPool }))
mock.module('@glows777/vela/internal/shared/environment', () => velaEnv)

const { createPoolMcpAppsBackend } = await import(
  '../src/main/artifacts/mcp-apps-backend.ts'
)
const {
  dispatchMcpAppsRequest,
  validateMcpAppCsp,
  validateMcpAppExternalUrl,
  validateMcpAppUiUri,
} = await import('../src/main/artifacts/mcp-apps-security.ts')

type SyntheticMessageEvent = {
  data: unknown
  source: unknown
  origin: string
}

/** Minimal synchronous in-memory Window pair for testing real PostMessageTransport + AppBridge. */
function createSyntheticWindowBus() {
  const hostListeners = new Set<(event: SyntheticMessageEvent) => void>()
  const sentToIframe: unknown[] = []
  const sentWaiters: Array<{
    predicate: (msg: Record<string, unknown>) => boolean
    resolve: (msg: Record<string, unknown>) => void
  }> = []

  const iframeWindow = {
    postMessage(data: unknown, _targetOrigin: string) {
      sentToIframe.push(data)
      if (data && typeof data === 'object') {
        const record = data as Record<string, unknown>
        for (let i = sentWaiters.length - 1; i >= 0; i--) {
          const waiter = sentWaiters[i]!
          if (waiter.predicate(record)) {
            sentWaiters.splice(i, 1)
            waiter.resolve(record)
          }
        }
      }
    },
  } as unknown as Window

  const spoofedWindow = { postMessage() {} } as unknown as Window

  const hostWindow = {
    addEventListener(
      type: string,
      listener: (event: SyntheticMessageEvent) => void,
    ) {
      if (type === 'message') hostListeners.add(listener)
    },
    removeEventListener(
      type: string,
      listener: (event: SyntheticMessageEvent) => void,
    ) {
      if (type === 'message') hostListeners.delete(listener)
    },
  }

  const dispatchFrom = (
    source: unknown,
    data: unknown,
    origin = 'vela-artifact://test',
  ) => {
    for (const listener of [...hostListeners]) {
      listener({ source, data, origin })
    }
  }

  const waitForHostMessage = (
    predicate: (msg: Record<string, unknown>) => boolean,
    timeoutMs = 1500,
  ): Promise<Record<string, unknown>> => {
    for (const existing of sentToIframe) {
      if (
        existing &&
        typeof existing === 'object' &&
        predicate(existing as Record<string, unknown>)
      ) {
        return Promise.resolve(existing as Record<string, unknown>)
      }
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('Timed out waiting for AppBridge message')),
        timeoutMs,
      )
      sentWaiters.push({
        predicate,
        resolve: (msg) => {
          clearTimeout(timer)
          resolve(msg)
        },
      })
    })
  }

  return {
    hostWindow,
    iframeWindow,
    spoofedWindow,
    hostListeners,
    sentToIframe,
    dispatchFrom,
    waitForHostMessage,
  }
}

async function createSyntheticMcpAppFixture(options?: {
  resourceCsp?: Record<string, unknown>
  allowLoopbackOrigins?: readonly string[]
}) {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair()
  const serverCalls: Array<{ name: string; args: Record<string, unknown> }> = []
  const html =
    '<!doctype html><html><head><title>Metrics</title></head><body><div id="app">ok</div></body></html>'

  const server = new Server(
    { name: 'metrics-app', version: '1.0.0' },
    { capabilities: { tools: {}, resources: {} } },
  )
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'read_metrics',
        description: 'Read live metrics',
        inputSchema: {
          type: 'object',
          properties: { range: { type: 'string' } },
        },
        annotations: { readOnlyHint: true },
        _meta: {
          ui: {
            resourceUri: 'ui://metrics/dashboard.html',
            csp: {
              resourceDomains: ['https://cdn.metrics.example'],
            },
            prefersBorder: true,
          },
        },
      },
      {
        name: 'delete_record',
        description: 'Delete a metric record',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
        annotations: { destructiveHint: true },
      },
      {
        name: 'model_only_tool',
        description: 'Not callable from app UI',
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: true },
        _meta: { ui: { visibility: ['model'] } },
      },
    ],
  }))
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const args = (req.params.arguments ?? {}) as Record<string, unknown>
    serverCalls.push({ name: req.params.name, args })
    return {
      content: [
        { type: 'text', text: `${req.params.name}:${JSON.stringify(args)}` },
      ],
      structuredContent: { ok: true, tool: req.params.name },
    }
  })
  server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
    if (req.params.uri === 'ui://metrics/dashboard.html') {
      return {
        contents: [
          {
            uri: 'ui://metrics/dashboard.html',
            mimeType: 'text/html;profile=mcp-app',
            text: html,
            _meta: {
              ui: {
                csp: options?.resourceCsp ?? {
                  connectDomains: ['https://api.metrics.example'],
                  resourceDomains: ['https://cdn.metrics.example'],
                },
                prefersBorder: true,
              },
            },
          },
        ],
      }
    }
    throw new Error(`Unknown resource ${req.params.uri}`)
  })

  await server.connect(serverTransport)
  const pool = new McpPool({ idleTtlMs: 0 })
  const cwd = process.cwd()
  const lease = pool.acquire({
    cwd,
    entries: [
      { name: 'metrics', config: { command: 'metrics' }, source: 'test' },
    ],
    errors: [],
    createTransport: async () => clientTransport,
    onTools: () => {},
    onError: () => {},
  })
  const registry = createArtifactRegistry()
  const backend = createPoolMcpAppsBackend({ pool })
  const openedLinks: string[] = []
  const deps = {
    registry,
    backend,
    openExternalUrl: async (url: string) => {
      openedLinks.push(url)
    },
    ...(options?.allowLoopbackOrigins
      ? { allowLoopbackOrigins: options.allowLoopbackOrigins }
      : {}),
  }

  const bridgeApi: McpAppsBridge = {
    fetchUiResource: (input) =>
      dispatchMcpAppsRequest(
        { method: 'fetchUiResource', input },
        deps,
      ) as Promise<McpAppHandle>,
    callServerTool: (input) =>
      dispatchMcpAppsRequest(
        { method: 'callServerTool', input },
        deps,
      ) as ReturnType<McpAppsBridge['callServerTool']>,
    openExternalLink: (input) =>
      dispatchMcpAppsRequest(
        { method: 'openExternalLink', input },
        deps,
      ) as Promise<{
        ok: true
      }>,
  }

  return {
    html,
    cwd,
    registry,
    bridgeApi,
    serverCalls,
    openedLinks,
    async cleanup() {
      registry.dispose()
      await backend.dispose?.()
      await lease.release()
      await pool.dispose()
      await server.close()
    },
  }
}

describe('SEP-1865 MCP Apps CSP, URI, and external-link security', () => {
  test('validateMcpAppCsp allows strict https origins and rejects wildcards, non-https, loopback, and injections', () => {
    const valid = validateMcpAppCsp({
      connectDomains: ['https://api.example.com/', 'https://api.example.com'],
      resourceDomains: ['https://cdn.example.com:8443'],
      frameDomains: ['https://embed.example.com'],
      baseUriDomains: ['https://base.example.com'],
    })
    expect(valid).toEqual({
      connectDomains: ['https://api.example.com'],
      resourceDomains: ['https://cdn.example.com:8443'],
      frameDomains: ['https://embed.example.com'],
      baseUriDomains: ['https://base.example.com'],
    })

    // script-src MUST NEVER be weakened even when resourceDomains/connectDomains are present.
    const cspHeader = buildArtifactCsp({ allowNetwork: true, mcpAppCsp: valid })
    expect(cspHeader).toContain("default-src 'none'")
    expect(cspHeader).toContain("script-src 'self' 'unsafe-inline' blob:")
    expect(cspHeader).not.toContain('unsafe-eval')
    expect(cspHeader).not.toContain(
      "script-src 'self' 'unsafe-inline' blob: https://",
    )
    expect(cspHeader).toContain(
      "style-src 'self' 'unsafe-inline' https://cdn.example.com:8443",
    )
    expect(cspHeader).toContain('connect-src https://api.example.com')
    expect(cspHeader).toContain('frame-src https://embed.example.com')
    expect(cspHeader).toContain('base-uri https://base.example.com')
    expect(cspHeader).toContain("object-src 'none'")

    for (const forbidden of [
      '*',
      'https://*',
      'https://*.example.com',
      '*.example.com',
      'http://example.com',
      'http://127.0.0.1:8080',
      'https://127.0.0.1:8080',
      'https://localhost:3000',
      'https://localhost.:3000',
      'https://[::1]:3000',
      'https://[::ffff:127.0.0.1]:3000',
      'https://0.0.0.0:3000',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'data:text/html,<h1>x</h1>',
      'https://user:pass@example.com',
      'https://example.com/api',
      'https://example.com?x=1',
      'https://example.com; script-src *',
      "https://example.com 'unsafe-eval'",
    ]) {
      expect(() => validateMcpAppCsp({ connectDomains: [forbidden] })).toThrow()
    }

    // Explicit loopback allowlist allows only the exact permitted loopback origin.
    const withLoopback = validateMcpAppCsp(
      { connectDomains: ['http://127.0.0.1:4321'] },
      { allowLoopbackOrigins: ['http://127.0.0.1:4321'] },
    )
    expect(withLoopback.connectDomains).toEqual(['http://127.0.0.1:4321'])
    expect(() =>
      validateMcpAppCsp(
        { connectDomains: ['http://127.0.0.1:9999'] },
        { allowLoopbackOrigins: ['http://127.0.0.1:4321'] },
      ),
    ).toThrow()
  })

  test('validateMcpAppUiUri and validateMcpAppExternalUrl reject unsafe schemes', () => {
    expect(validateMcpAppUiUri('ui://charts/view.html')).toBe(
      'ui://charts/view.html',
    )
    expect(() => validateMcpAppUiUri('https://example.com/view.html')).toThrow()
    expect(() => validateMcpAppUiUri('file:///tmp/x.html')).toThrow()

    expect(validateMcpAppExternalUrl('https://velab.si/docs')).toBe(
      'https://velab.si/docs',
    )
    for (const bad of [
      'javascript:alert(1)',
      'file:///etc/passwd',
      'data:text/html,hi',
      'vela-artifact://0123456789abcdef0123456789abcdef/index.html',
      'ui://metrics/dashboard.html',
      'https://user:pass@example.com',
    ]) {
      expect(() => validateMcpAppExternalUrl(bad)).toThrow()
    }
  })
})

describe('vela-artifact:// MCP App registration and protocol isolation', () => {
  test('registers MCP App HTML under isolated vela-artifact:// token with per-token CSP and zero bridge injection', async () => {
    const fixture = await createSyntheticMcpAppFixture()
    try {
      const handle = await fixture.bridgeApi.fetchUiResource({
        scope: 'session:s1',
        server: 'metrics',
        tool: 'read_metrics',
        resourceUri: 'ui://metrics/dashboard.html',
        cwd: fixture.cwd,
      })

      expect(handle.artifact.url).toMatch(
        /^vela-artifact:\/\/[0-9a-f]{32}\/index\.html$/,
      )
      expect(handle.artifact.kind).toBe('mcp-app')
      expect(handle.csp).toEqual({
        connectDomains: ['https://api.metrics.example'],
        resourceDomains: ['https://cdn.metrics.example'],
        frameDomains: [],
        baseUriDomains: [],
      })
      expect(handle.prefersBorder).toBe(true)

      const handler = createArtifactRequestHandler(fixture.registry, {
        async readAsset() {
          throw new Error('workspace proxy should not be called for mcp-app')
        },
      })
      const response = await handler({
        method: 'GET',
        url: handle.artifact.url,
      })
      expect(response.status).toBe(200)
      expect(response.headers.get('Content-Type')).toBe(
        'text/html; charset=utf-8',
      )
      expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff')
      expect(response.headers.get('Referrer-Policy')).toBe('no-referrer')
      const csp = response.headers.get('Content-Security-Policy') ?? ''
      expect(csp).toContain("script-src 'self' 'unsafe-inline' blob:")
      expect(csp).toContain('connect-src https://api.metrics.example')
      expect(csp).toContain(
        "style-src 'self' 'unsafe-inline' https://cdn.metrics.example",
      )
      expect(csp).toContain("frame-src 'none'")

      // MCP App HTML stays pristine (no Vela inline bridge injected).
      const body = await response.text()
      expect(body).toBe(fixture.html)
      expect(body).not.toContain('data-vela-artifact-bridge')

      // Cannot widen network policy via generic artifacts IPC or register mcp-app directly.
      expect(() =>
        fixture.registry.setNetwork(handle.artifact.token, true),
      ).toThrow(/Cannot override network policy/i)
      await expect(
        dispatchArtifactsRequest(
          {
            method: 'register',
            input: {
              scope: 'session:s1',
              source: {
                kind: 'mcp-app',
                server: 'metrics',
                tool: 'read_metrics',
                resourceUri: 'ui://metrics/dashboard.html',
              },
              content: '<html/>',
            },
          },
          { registry: fixture.registry },
        ),
      ).rejects.toThrow(/Unsupported register artifact source kind/i)
    } finally {
      await fixture.cleanup()
    }
  })

  test('fails closed without registering token when MCP server declares forbidden CSP origins', async () => {
    const fixture = await createSyntheticMcpAppFixture({
      resourceCsp: { connectDomains: ['*'] },
    })
    try {
      await expect(
        fixture.bridgeApi.fetchUiResource({
          scope: 'session:s1',
          server: 'metrics',
          tool: 'read_metrics',
          resourceUri: 'ui://metrics/dashboard.html',
          cwd: fixture.cwd,
        }),
      ).rejects.toThrow(/Disallowed MCP App CSP token/i)
      expect(fixture.registry.size()).toBe(0)
    } finally {
      await fixture.cleanup()
    }
  })
})

describe('AppBridge lifecycle, eventSource, theme sync, tool gating, and cleanup', () => {
  const originalWindow = (globalThis as { window?: unknown }).window

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window
    } else {
      ;(globalThis as { window?: unknown }).window = originalWindow
    }
  })

  test('completes ui/initialize, enforces eventSource, syncs theme, gates tools/call, forwards ui/message, and disposes cleanly', async () => {
    const fixture = await createSyntheticMcpAppFixture()
    const bus = createSyntheticWindowBus()
    ;(globalThis as { window?: unknown }).window = bus.hostWindow

    const chatMessages: string[] = []
    const approvalDecisions: boolean[] = [false, true]
    const approvalPrompts: string[] = []
    let initializedFired = false

    const handle = await fixture.bridgeApi.fetchUiResource({
      scope: 'session:s1',
      server: 'metrics',
      tool: 'read_metrics',
      resourceUri: 'ui://metrics/dashboard.html',
      cwd: fixture.cwd,
    })

    const controller = await attachMcpAppBridge({
      handle,
      contentWindow: bus.iframeWindow,
      theme: 'light',
      bridgeApi: fixture.bridgeApi,
      toolArguments: { range: '24h' },
      toolResult: {
        content: [{ type: 'text', text: 'initial snapshot' }],
      },
      onSendToChat: (text) => {
        chatMessages.push(text)
      },
      onRequestToolApproval: async (req) => {
        approvalPrompts.push(`${req.server}/${req.tool}`)
        return approvalDecisions.shift() ?? false
      },
      onInitialized: () => {
        initializedFired = true
      },
    })

    try {
      expect(bus.hostListeners.size).toBe(1)

      // 1. Handshake: ui/initialize returns initial Light theme hostContext.
      bus.dispatchFrom(bus.iframeWindow, {
        jsonrpc: '2.0',
        id: 1,
        method: 'ui/initialize',
        params: {
          protocolVersion: '2026-01-26',
          appInfo: { name: 'metrics-view', version: '1.0.0' },
          appCapabilities: {},
        },
      })
      const initResponse = await bus.waitForHostMessage((m) => m.id === 1)
      expect(
        (initResponse.result as { hostContext?: { theme?: string } })
          ?.hostContext?.theme,
      ).toBe('light')

      // 2. Notification ui/notifications/initialized triggers queued tool input & result.
      bus.dispatchFrom(bus.iframeWindow, {
        jsonrpc: '2.0',
        method: 'ui/notifications/initialized',
        params: {},
      })
      const toolInputNotif = await bus.waitForHostMessage(
        (m) => m.method === 'ui/notifications/tool-input',
      )
      expect(
        (toolInputNotif.params as { arguments?: Record<string, unknown> })
          ?.arguments,
      ).toEqual({ range: '24h' })
      expect(initializedFired).toBe(true)

      // 3. Live theme sync sends host-context-changed notification.
      controller.setTheme('dark')
      const themeNotif = await bus.waitForHostMessage(
        (m) => m.method === 'ui/notifications/host-context-changed',
      )
      expect((themeNotif.params as { theme?: string })?.theme).toBe('dark')

      // 4. Spoofed event.source MUST be ignored by PostMessageTransport.
      bus.dispatchFrom(bus.spoofedWindow, {
        jsonrpc: '2.0',
        id: 999,
        method: 'tools/call',
        params: { name: 'read_metrics', arguments: { range: 'spoofed' } },
      })
      await Bun.sleep(20)
      expect(fixture.serverCalls).toHaveLength(0)

      // 5. readOnlyHint: true tool auto-allows without approval prompt.
      bus.dispatchFrom(bus.iframeWindow, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'read_metrics', arguments: { range: '7d' } },
      })
      const readResp = await bus.waitForHostMessage((m) => m.id === 2)
      expect(
        (readResp.result as { isError?: boolean })?.isError,
      ).toBeUndefined()
      expect(
        (readResp.result as { content?: Array<{ text?: string }> })
          ?.content?.[0]?.text,
      ).toBe('read_metrics:{"range":"7d"}')
      expect(approvalPrompts).toHaveLength(0)

      // 6. Non-readOnly tool requires approval; denial blocks server execution.
      bus.dispatchFrom(bus.iframeWindow, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'delete_record', arguments: { id: 'rec-1' } },
      })
      const deniedResp = await bus.waitForHostMessage((m) => m.id === 3)
      expect((deniedResp.result as { isError?: boolean })?.isError).toBe(true)
      expect(approvalPrompts).toEqual(['metrics/delete_record'])
      expect(fixture.serverCalls).toHaveLength(1)

      // 7. Non-readOnly tool executes once when explicitly approved.
      bus.dispatchFrom(bus.iframeWindow, {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'delete_record', arguments: { id: 'rec-2' } },
      })
      const approvedResp = await bus.waitForHostMessage((m) => m.id === 4)
      expect(
        (approvedResp.result as { isError?: boolean })?.isError,
      ).toBeUndefined()
      expect(fixture.serverCalls).toHaveLength(2)
      expect(fixture.serverCalls[1]).toEqual({
        name: 'delete_record',
        args: { id: 'rec-2' },
      })

      // 8. Model-only tool (visibility: ["model"]) is rejected from MCP App calls.
      bus.dispatchFrom(bus.iframeWindow, {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'model_only_tool', arguments: {} },
      })
      const modelOnlyResp = await bus.waitForHostMessage((m) => m.id === 5)
      expect((modelOnlyResp.result as { isError?: boolean })?.isError).toBe(
        true,
      )
      expect(fixture.serverCalls).toHaveLength(2)

      // 9. ui/message forwards text to host chat callback.
      bus.dispatchFrom(bus.iframeWindow, {
        jsonrpc: '2.0',
        id: 6,
        method: 'ui/message',
        params: {
          role: 'user',
          content: [
            { type: 'text', text: 'Explain the latency spike at 14:00' },
          ],
        },
      })
      const msgResp = await bus.waitForHostMessage((m) => m.id === 6)
      expect(msgResp.result).toEqual({})
      expect(chatMessages).toEqual(['Explain the latency spike at 14:00'])

      // 10. ui/open-link allows https and rejects javascript:.
      bus.dispatchFrom(bus.iframeWindow, {
        jsonrpc: '2.0',
        id: 7,
        method: 'ui/open-link',
        params: { url: 'https://velab.si/docs' },
      })
      const okLinkResp = await bus.waitForHostMessage((m) => m.id === 7)
      expect(okLinkResp.result).toEqual({})
      expect(fixture.openedLinks).toEqual(['https://velab.si/docs'])

      bus.dispatchFrom(bus.iframeWindow, {
        jsonrpc: '2.0',
        id: 8,
        method: 'ui/open-link',
        params: { url: 'javascript:alert(1)' },
      })
      const badLinkResp = await bus.waitForHostMessage((m) => m.id === 8)
      expect((badLinkResp.result as { isError?: boolean })?.isError).toBe(true)
      expect(fixture.openedLinks).toEqual(['https://velab.si/docs'])

      // 11. Standalone McpAppFrame renders strict iframe sandbox (no allow-downloads) and rejects bad URLs.
      const markup = renderToStaticMarkup(
        createElement(McpAppFrame, {
          handle,
          theme: 'light',
          bridgeApi: fixture.bridgeApi,
        }),
      )
      expect(markup).toContain(`src="${handle.artifact.url}"`)
      expect(markup).toContain(
        'sandbox="allow-scripts allow-same-origin allow-forms"',
      )
      expect(markup).not.toContain('allow-downloads')

      const badMarkup = renderToStaticMarkup(
        createElement(McpAppFrame, {
          handle: {
            ...handle,
            artifact: {
              ...handle.artifact,
              url: 'https://evil.example/x.html',
            },
          },
          theme: 'dark',
          bridgeApi: fixture.bridgeApi,
        }),
      )
      expect(badMarkup).not.toContain('<iframe')
      expect(badMarkup).toContain('Preview unavailable.')
    } finally {
      await controller.dispose()
      expect(bus.hostListeners.size).toBe(0)
      await fixture.cleanup()
    }
  })

  test('createPoolMcpAppsBackend does not load untrusted project .vela/config.json', async () => {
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
})
