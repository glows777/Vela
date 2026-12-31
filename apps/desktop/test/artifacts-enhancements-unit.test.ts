import { describe, expect, test } from 'bun:test'
import { buildArtifactCsp } from '../src/main/artifacts/csp.ts'
import { dispatchArtifactsRequest } from '../src/main/artifacts/dispatch.ts'
import { createArtifactRequestHandler } from '../src/main/artifacts/handler.ts'
import { buildMcpAppPopoutHostHtml } from '../src/main/artifacts/mcp-app-popout.ts'
import {
  artifactPopoutUrlKey,
  createArtifactPopoutManager,
  isArtifactPopoutWindow,
  isValidOpenArtifactsPopoutUrl,
  type PopoutWindowLike,
  shouldAllowPopoutNavigation,
  shouldAllowUrlPopoutNavigation,
} from '../src/main/artifacts/popout-model.ts'
import { createArtifactRegistry } from '../src/main/artifacts/registry.ts'
import {
  isArtifactExportableKind,
  offsetPickedElementRect,
  type SessionArtifactItem,
  saveArtifactItem,
  suggestedArtifactSaveName,
} from '../src/renderer/artifacts/artifact-types.ts'
import { computeMarkdownSelectionPillPosition } from '../src/renderer/artifacts/markdown-artifact-stage.tsx'
import {
  buildMarkdownPopoutHtml,
  openMarkdownPopout,
  sanitizeMarkdownPopoutHtmlFragment,
  sanitizeMarkdownPopoutHtmlString,
} from '../src/renderer/artifacts/markdown-popout.ts'
import { readVelaThemeSnapshot } from '../src/renderer/artifacts/theme-sync.ts'

class FakePopoutWindow implements PopoutWindowLike {
  destroyed = false
  minimized = false
  focusCount = 0
  showCount = 0
  title: string
  readonly listeners = new Set<() => void>()

  constructor(title: string) {
    this.title = title
  }

  isDestroyed() {
    return this.destroyed
  }

  isMinimized() {
    return this.minimized
  }

  restore() {
    this.minimized = false
  }

  show() {
    this.showCount += 1
  }

  focus() {
    this.focusCount += 1
  }

  setTitle(next: string) {
    this.title = next
  }

  close() {
    if (this.destroyed) return
    this.destroyed = true
    for (const fn of [...this.listeners]) fn()
  }

  destroy() {
    this.close()
  }

  on(_event: 'closed', listener: () => void) {
    this.listeners.add(listener)
  }
}

describe('Issue #1166: Open Artifacts openPopoutUrl security & lifecycle', () => {
  const activeOrigin = 'http://127.0.0.1:4123'
  const validEmbedUrl = `${activeOrigin}/a/oa-roadmap-1?oa_view=ticket-1`

  test('isValidOpenArtifactsPopoutUrl strictly enforces loopback origin, port, zero credentials, and zero control chars', () => {
    expect(isValidOpenArtifactsPopoutUrl(validEmbedUrl, activeOrigin)).toBe(
      true,
    )
    expect(isValidOpenArtifactsPopoutUrl(validEmbedUrl, undefined)).toBe(true)

    // Fail closed when daemon is disconnected (null)
    expect(isValidOpenArtifactsPopoutUrl(validEmbedUrl, null)).toBe(false)

    // Reject wrong port / mismatched daemon origin
    expect(
      isValidOpenArtifactsPopoutUrl(
        'http://127.0.0.1:9999/a/oa-roadmap-1?oa_view=t1',
        activeOrigin,
      ),
    ).toBe(false)

    // Reject external, non-loopback, localhost alias, scheme, credentials, missing port, and controls
    for (const badUrl of [
      'https://evil.example/a/1',
      'http://192.168.1.5:4123/a/1',
      'http://localhost:4123/a/1',
      'http://[::1]:4123/a/1',
      'https://127.0.0.1:4123/a/1',
      'http://127.0.0.1/a/1',
      'http://user:pass@127.0.0.1:4123/a/1',
      'file:///etc/passwd',
      'javascript:alert(1)',
      `${validEmbedUrl}\r\nX-Injected: 1`,
      '',
    ]) {
      expect(isValidOpenArtifactsPopoutUrl(badUrl, activeOrigin)).toBe(false)
      expect(isValidOpenArtifactsPopoutUrl(badUrl, undefined)).toBe(false)
    }
  })

  test('shouldAllowUrlPopoutNavigation permits initial embed URL and exact-port daemon subframes only', () => {
    expect(
      shouldAllowUrlPopoutNavigation({
        url: validEmbedUrl,
        allowedUrl: validEmbedUrl,
        daemonOrigin: activeOrigin,
        isMainFrame: true,
        initialLoadPending: true,
        isInitiatedByMainFrame: true,
      }),
    ).toBe(true)

    // Subsequent main-frame navigation is always denied
    expect(
      shouldAllowUrlPopoutNavigation({
        url: validEmbedUrl,
        allowedUrl: validEmbedUrl,
        daemonOrigin: activeOrigin,
        isMainFrame: true,
        initialLoadPending: false,
        isInitiatedByMainFrame: true,
      }),
    ).toBe(false)

    // Main-frame navigation to a different URL or external origin is denied
    expect(
      shouldAllowUrlPopoutNavigation({
        url: 'https://evil.example/',
        allowedUrl: validEmbedUrl,
        daemonOrigin: activeOrigin,
        isMainFrame: true,
        initialLoadPending: true,
        isInitiatedByMainFrame: true,
      }),
    ).toBe(false)

    // Open Artifacts type/frame sandbox subframes on matching daemon port are allowed
    expect(
      shouldAllowUrlPopoutNavigation({
        url: 'http://deck.type.localhost:4123/index.html',
        allowedUrl: validEmbedUrl,
        daemonOrigin: activeOrigin,
        isMainFrame: false,
        initialLoadPending: false,
        isInitiatedByMainFrame: true,
        parentFrameUrl: validEmbedUrl,
      }),
    ).toBe(true)
    expect(
      shouldAllowUrlPopoutNavigation({
        url: 'http://widget.frame.localhost:4123/frame.html',
        allowedUrl: validEmbedUrl,
        daemonOrigin: activeOrigin,
        isMainFrame: false,
        initialLoadPending: false,
        isInitiatedByMainFrame: false,
        frameUrl: 'about:blank',
        parentFrameUrl: validEmbedUrl,
      }),
    ).toBe(true)

    // Wrong port or external subframe is denied
    expect(
      shouldAllowUrlPopoutNavigation({
        url: 'http://deck.type.localhost:9999/index.html',
        allowedUrl: validEmbedUrl,
        daemonOrigin: activeOrigin,
        isMainFrame: false,
        initialLoadPending: false,
        isInitiatedByMainFrame: true,
        parentFrameUrl: validEmbedUrl,
      }),
    ).toBe(false)
    expect(
      shouldAllowUrlPopoutNavigation({
        url: 'https://evil.example/embed',
        allowedUrl: validEmbedUrl,
        daemonOrigin: activeOrigin,
        isMainFrame: false,
        initialLoadPending: false,
        isInitiatedByMainFrame: true,
        parentFrameUrl: validEmbedUrl,
      }),
    ).toBe(false)
  })

  test('dispatchArtifactsRequest + PopoutManager validate, deduplicate by (scope, artifactId), and dispose on closeByScope', async () => {
    const registry = createArtifactRegistry()
    const createdWindows: Array<{
      url: string
      daemonOrigin: string
      win: FakePopoutWindow
    }> = []

    const manager = createArtifactPopoutManager(
      ({ title }) => new FakePopoutWindow(title),
      {
        createUrlPopoutWindow: ({ url, daemonOrigin, title }) => {
          const win = new FakePopoutWindow(title)
          createdWindows.push({ url, daemonOrigin, win })
          return win
        },
      },
    )

    let currentOrigin: string | null = activeOrigin
    const deps = {
      registry,
      getOpenArtifactsOrigin: () => currentOrigin,
      openPopoutUrl: (input: Parameters<typeof manager.openUrl>[0]) =>
        manager.openUrl(input),
      closePopoutByScope: (scope: string) => {
        manager.closeByScope(scope)
      },
    }

    expect(artifactPopoutUrlKey('herdr:t1', 'oa-roadmap-1')).toBe(
      'herdr:t1\0url\0oa-roadmap-1',
    )

    // Valid openPopoutUrl succeeds
    await expect(
      dispatchArtifactsRequest(
        {
          method: 'openPopoutUrl',
          input: {
            scope: 'herdr:t1',
            artifactId: 'oa-roadmap-1',
            url: validEmbedUrl,
            title: 'Q4 Roadmap',
          },
        },
        deps,
      ),
    ).resolves.toBe(true)
    expect(manager.count()).toBe(1)
    expect(createdWindows).toHaveLength(1)
    expect(isArtifactPopoutWindow(createdWindows[0]!.win)).toBe(true)

    // Re-opening same (scope, artifactId) deduplicates & focuses existing window
    createdWindows[0]!.win.minimized = true
    await expect(
      dispatchArtifactsRequest(
        {
          method: 'openPopoutUrl',
          input: {
            scope: 'herdr:t1',
            artifactId: 'oa-roadmap-1',
            url: `${activeOrigin}/a/oa-roadmap-1?oa_view=ticket-2`,
            title: 'Q4 Roadmap v2',
          },
        },
        deps,
      ),
    ).resolves.toBe(true)
    expect(createdWindows).toHaveLength(1)
    expect(createdWindows[0]!.win.minimized).toBe(false)
    expect(createdWindows[0]!.win.focusCount).toBe(1)
    expect(createdWindows[0]!.win.title).toBe('Q4 Roadmap v2')

    // Rejects wrong origin, external URL, credentials, and disconnected daemon
    await expect(
      dispatchArtifactsRequest(
        {
          method: 'openPopoutUrl',
          input: {
            scope: 'herdr:t1',
            artifactId: 'oa-2',
            url: 'http://127.0.0.1:9999/a/2',
          },
        },
        deps,
      ),
    ).rejects.toThrow(/disallowed Open Artifacts pop-out URL/i)

    await expect(
      dispatchArtifactsRequest(
        {
          method: 'openPopoutUrl',
          input: {
            scope: 'herdr:t1',
            artifactId: 'oa-3',
            url: 'https://evil.example/a/3',
          },
        },
        deps,
      ),
    ).rejects.toThrow(/disallowed Open Artifacts pop-out URL/i)

    currentOrigin = null
    await expect(
      dispatchArtifactsRequest(
        {
          method: 'openPopoutUrl',
          input: {
            scope: 'herdr:t1',
            artifactId: 'oa-4',
            url: validEmbedUrl,
          },
        },
        deps,
      ),
    ).rejects.toThrow(/disallowed Open Artifacts pop-out URL/i)

    // revokeScope closes the URL pop-out cleanly
    await dispatchArtifactsRequest(
      { method: 'revokeScope', scope: 'herdr:t1' },
      deps,
    )
    expect(manager.count()).toBe(0)
    expect(createdWindows[0]!.win.destroyed).toBe(true)
  })
})

describe('Issue #1166: Read-only MCP App pop-out security, CSP, and token lifecycle', () => {
  test('clones MCP App into read-only host + child tokens with strict CSP, escapes </script>, and cleans up both tokens', async () => {
    let popoutRef: ReturnType<typeof createArtifactPopoutManager> | undefined
    const registry = createArtifactRegistry({
      onRevoke: (token) => {
        popoutRef?.closeByToken(token)
      },
    })

    const mcpHandle = registry.registerMcpApp({
      scope: 'session:s1',
      title: 'Inspect Metrics',
      source: {
        kind: 'mcp-app',
        server: 'analytics',
        tool: 'inspect_metrics',
        resourceUri: 'ui://analytics/dashboard.html',
      },
      html: '<html><body><h1>Telemetry</h1></body></html>',
      csp: { connectDomains: ['https://api.metrics.example'] },
    })
    const inlineHandle = registry.register({
      scope: 'session:s1',
      title: 'Inline HTML',
      source: {
        kind: 'inline',
        messageId: 'm1',
        blockIndex: 0,
        language: 'html',
      },
      content: '<h1>Hello</h1>',
    })

    // Generic registry.clone still rejects mcp-app tokens directly
    expect(() => registry.clone(mcpHandle.token)).toThrow(/cannot be cloned/i)

    const popped: Array<{
      hostUrl: string
      childUrl: string
      hostToken: string
      childToken: string
      win: FakePopoutWindow
    }> = []

    const manager = createArtifactPopoutManager(
      ({ title }) => new FakePopoutWindow(title),
      {
        onReleaseToken: (token) => {
          registry.revoke(token)
        },
        getSnapshotSignature: (token) => {
          const entry = registry.peek(token)
          return entry?.mode === 'mcp-app'
            ? `${Buffer.from(entry.bytes).toString('utf8')}\0${JSON.stringify(entry.mcpAppCsp)}`
            : undefined
        },
        prepareMcpAppPopout: (input) => {
          const childHandle = registry.cloneMcpAppForPopout(
            input.sourceHandle.token,
          )
          const src = input.sourceHandle.source
          if (src.kind !== 'mcp-app') throw new Error('unexpected')
          const html = buildMcpAppPopoutHostHtml({
            childUrl: childHandle.url,
            childOrigin: childHandle.origin,
            title: input.title ?? input.sourceHandle.title,
            theme: input.theme,
            toolArguments: input.toolArguments,
            toolResult: input.toolResult,
          })
          const hostHandle = registry.registerMcpAppPopoutHost({
            scope: input.sourceHandle.scope,
            title: input.title ?? input.sourceHandle.title,
            html,
            childOrigin: childHandle.origin,
            source: src,
          })
          return { hostHandle, childHandle }
        },
        createMcpAppPopoutWindow: ({ hostHandle, childHandle, title }) => {
          const win = new FakePopoutWindow(title)
          popped.push({
            hostUrl: hostHandle.url,
            childUrl: childHandle.url,
            hostToken: hostHandle.token,
            childToken: childHandle.token,
            win,
          })
          return win
        },
      },
    )
    popoutRef = manager

    const deps = {
      registry,
      openPopout: () => true,
      openInBrowser: async () => true,
      readText: async () => 'text',
      saveFile: async () => ({ saved: true }),
      copyImage: async () => true,
      openMcpAppPopout: (input: Parameters<typeof manager.openMcpApp>[0]) =>
        manager.openMcpApp(input),
      closePopoutByScope: (scope: string) => {
        manager.closeByScope(scope)
      },
    }

    // Rejects non-mcp-app token and bad theme
    await expect(
      dispatchArtifactsRequest(
        { method: 'openMcpAppPopout', input: { token: inlineHandle.token } },
        deps,
      ),
    ).rejects.toThrow(/MCP App artifact token/i)
    await expect(
      dispatchArtifactsRequest(
        {
          method: 'openMcpAppPopout',
          input: { token: mcpHandle.token, theme: 'neon' },
        },
        deps,
      ),
    ).rejects.toThrow(/theme must be/i)

    // Opens read-only MCP App pop-out cleanly
    await expect(
      dispatchArtifactsRequest(
        {
          method: 'openMcpAppPopout',
          input: {
            token: mcpHandle.token,
            title: 'Metrics </script><script>alert(1)</script>',
            theme: 'dark',
            toolArguments: { window: '24h' },
            toolResult: {
              content: [{ type: 'text', text: '</script>p95=42ms' }],
              structuredContent: { p95Ms: 42 },
            },
          },
        },
        deps,
      ),
    ).resolves.toBe(true)

    expect(popped).toHaveLength(1)
    const { hostToken, childToken, hostUrl, childUrl, win } = popped[0]!
    expect(hostToken).not.toBe(mcpHandle.token)
    expect(childToken).not.toBe(mcpHandle.token)

    // Verify protocol handler serves host with strict frame-src + zero bridge injection
    // and child with exact MCP App CSP + zero bridge injection
    const handler = createArtifactRequestHandler(registry, {
      async readAsset() {
        throw new Error('unexpected workspace read')
      },
    })
    const hostRes = await handler({ method: 'GET', url: hostUrl })
    expect(hostRes.status).toBe(200)
    const hostCsp = hostRes.headers.get('Content-Security-Policy') ?? ''
    expect(hostCsp).toContain(`frame-src vela-artifact://${childToken}`)
    expect(hostCsp).toContain("connect-src 'none'")
    const hostBody = await hostRes.text()
    expect(hostBody).not.toContain('data-vela-artifact-bridge')
    expect(hostBody).not.toContain('</script><script>alert(1)')
    expect(hostBody).toContain('Read-only pop-out window')

    const childRes = await handler({ method: 'GET', url: childUrl })
    expect(childRes.status).toBe(200)
    expect(childRes.headers.get('Content-Security-Policy')).toContain(
      'connect-src https://api.metrics.example',
    )
    expect(await childRes.text()).not.toContain('data-vela-artifact-bridge')

    // Internal MCP App pop-out host token is omitted from list() and fails closed across all registry/IPC entrypoints
    expect(registry.list().some((h) => h.token === hostToken)).toBe(false)
    expect(
      (
        (await dispatchArtifactsRequest({ method: 'list' }, deps)) as Array<{
          token: string
        }>
      ).some((h) => h.token === hostToken),
    ).toBe(false)
    expect(() => registry.setNetwork(hostToken, true)).toThrow(
      /internal pop-out host/i,
    )
    expect(() => registry.clone(hostToken)).toThrow(/internal pop-out host/i)
    expect(() =>
      registry.update({ token: hostToken, content: '<h1>hijacked</h1>' }),
    ).toThrow(/internal pop-out host/i)
    await expect(
      dispatchArtifactsRequest(
        {
          method: 'update',
          input: { token: hostToken, content: '<h1>hijacked</h1>' },
        },
        deps,
      ),
    ).rejects.toThrow(/internal pop-out host/i)
    await expect(
      dispatchArtifactsRequest(
        { method: 'openPopout', token: hostToken },
        deps,
      ),
    ).rejects.toThrow(/internal pop-out host/i)
    await expect(
      dispatchArtifactsRequest(
        { method: 'saveFile', input: { token: hostToken } },
        deps,
      ),
    ).rejects.toThrow(/internal pop-out host/i)
    await expect(
      dispatchArtifactsRequest(
        { method: 'copyImage', input: { token: hostToken } },
        deps,
      ),
    ).rejects.toThrow(/internal pop-out host/i)
    await expect(
      dispatchArtifactsRequest(
        { method: 'openInBrowser', token: hostToken },
        deps,
      ),
    ).rejects.toThrow(/internal pop-out host/i)
    await expect(
      dispatchArtifactsRequest({ method: 'readText', token: hostToken }, deps),
    ).rejects.toThrow(/internal pop-out host/i)

    // Navigation guard allows ONLY host main frame + exact direct child iframe
    expect(
      shouldAllowPopoutNavigation({
        url: hostUrl,
        allowedUrl: hostUrl,
        allowedChildUrl: childUrl,
        isMainFrame: true,
        initialLoadPending: true,
      }),
    ).toBe(true)
    expect(
      shouldAllowPopoutNavigation({
        url: childUrl,
        allowedUrl: hostUrl,
        allowedChildUrl: childUrl,
        isMainFrame: false,
        initialLoadPending: false,
        isDirectChildOfMainFrame: true,
      }),
    ).toBe(true)
    expect(
      shouldAllowPopoutNavigation({
        url: childUrl,
        allowedUrl: hostUrl,
        allowedChildUrl: childUrl,
        isMainFrame: false,
        initialLoadPending: false,
        isDirectChildOfMainFrame: false,
      }),
    ).toBe(false)
    expect(
      shouldAllowPopoutNavigation({
        url: inlineHandle.url,
        allowedUrl: hostUrl,
        allowedChildUrl: childUrl,
        isMainFrame: false,
        initialLoadPending: false,
        isDirectChildOfMainFrame: true,
      }),
    ).toBe(false)

    // Re-opening the exact same snapshot focuses the existing window without cloning again
    await expect(
      dispatchArtifactsRequest(
        {
          method: 'openMcpAppPopout',
          input: {
            token: mcpHandle.token,
            title: 'Metrics </script><script>alert(1)</script>',
            theme: 'dark',
            toolArguments: { window: '24h' },
            toolResult: {
              content: [{ type: 'text', text: '</script>p95=42ms' }],
              structuredContent: { p95Ms: 42 },
            },
          },
        },
        deps,
      ),
    ).resolves.toBe(true)
    expect(popped).toHaveLength(1)
    expect(manager.count()).toBe(1)

    // Opening a different revision snapshot refreshes the open pop-out and revokes old tokens
    await expect(
      dispatchArtifactsRequest(
        {
          method: 'openMcpAppPopout',
          input: {
            token: mcpHandle.token,
            title: 'Metrics v2',
            theme: 'dark',
            toolArguments: { window: '1h' },
            toolResult: {
              content: [{ type: 'text', text: 'p95=18ms' }],
              structuredContent: { p95Ms: 18 },
            },
          },
        },
        deps,
      ),
    ).resolves.toBe(true)
    expect(popped).toHaveLength(2)
    expect(manager.count()).toBe(1)
    expect(win.isDestroyed()).toBe(true)
    expect(registry.peek(hostToken)).toBeUndefined()
    expect(registry.peek(childToken)).toBeUndefined()
    const refreshed = popped[1]!
    expect(registry.peek(refreshed.hostToken)).toBeDefined()
    expect(registry.peek(refreshed.childToken)).toBeDefined()

    // Reloading the MCP server's UI resource with changed HTML refreshes the pop-out
    // even when theme, toolArguments, and toolResult stay identical
    const reloadedMcpHandle = registry.registerMcpApp({
      scope: 'session:s1',
      title: 'Inspect Metrics',
      source: {
        kind: 'mcp-app',
        server: 'analytics',
        tool: 'inspect_metrics',
        resourceUri: 'ui://analytics/dashboard.html',
      },
      html: '<html><body><h1>Telemetry v2 UI</h1></body></html>',
      csp: { connectDomains: ['https://api.metrics.example'] },
    })
    await expect(
      dispatchArtifactsRequest(
        {
          method: 'openMcpAppPopout',
          input: {
            token: reloadedMcpHandle.token,
            title: 'Metrics v2',
            theme: 'dark',
            toolArguments: { window: '1h' },
            toolResult: {
              content: [{ type: 'text', text: 'p95=18ms' }],
              structuredContent: { p95Ms: 18 },
            },
          },
        },
        deps,
      ),
    ).resolves.toBe(true)
    expect(popped).toHaveLength(3)
    expect(manager.count()).toBe(1)
    expect(refreshed.win.isDestroyed()).toBe(true)
    expect(registry.peek(refreshed.hostToken)).toBeUndefined()
    expect(registry.peek(refreshed.childToken)).toBeUndefined()
    const reloadedPopout = popped[2]!

    // Revoking panel's original MCP App tokens does NOT close the refreshed pop-out
    registry.revoke(mcpHandle.token)
    registry.revoke(reloadedMcpHandle.token)
    expect(manager.count()).toBe(1)
    expect(registry.peek(reloadedPopout.hostToken)).toBeDefined()
    expect(registry.peek(reloadedPopout.childToken)).toBeDefined()

    // Closing the pop-out window revokes BOTH host and child tokens cleanly
    reloadedPopout.win.close()
    expect(manager.count()).toBe(0)
    expect(registry.peek(reloadedPopout.hostToken)).toBeUndefined()
    expect(registry.peek(reloadedPopout.childToken)).toBeUndefined()

    // CSP helper rejects non-artifact allowedFrameOrigin
    expect(() =>
      buildArtifactCsp({
        allowNetwork: false,
        allowedFrameOrigin: 'https://evil.example',
      }),
    ).toThrow(/Disallowed artifact frame origin/i)
  })
})

describe('Issue #1166: Markdown pop-out sanitization, selection pill clamping, Save As names, and viewport comment offset', () => {
  test('sanitizeMarkdownPopoutHtmlFragment strips scripts, iframes, event handlers, and unsafe hrefs while keeping semantics and Mermaid SVG', () => {
    const dirty = [
      '<h1 onclick="alert(1)">Architecture</h1>',
      '<p>Read <a href="https://velab.si/docs" onmouseover="steal()">docs</a> and <a href="javascript:alert(2)">bad</a> and <a href="java&#x09;script:alert(3)">encoded</a> and <a href="data:text/html,<script>x</script>">data</a> and <a href="#section-2">jump</a>.</p>',
      '<script>window.evil = true</script>',
      '<scr<script>ipt>alert(4)</scr</script>ipt>',
      '<iframe src="https://evil.example"></iframe>',
      '<img src="data:image/svg+xml;base64,PHN2Zz4=" alt="bad-svg" onerror="alert(5)" />',
      '<img src="data:image/png;base64,iVBORw0KGgo=" alt="ok-png" />',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 40"><script>alert(6)</script><foreignObject>bad</foreignObject><rect width="100" height="40" onclick="alert(7)" /><a href="javascript:alert(8)"><text x="10" y="20">Node</text></a></svg>',
      '<button type="button" onclick="x()">Copy</button>',
    ].join('\n')

    const clean = sanitizeMarkdownPopoutHtmlFragment(dirty)
    const lower = clean.toLowerCase()
    expect(lower).not.toContain('<script')
    expect(lower).not.toContain('<iframe')
    expect(lower).not.toContain('<foreignobject')
    expect(lower).not.toContain('<button')
    expect(lower).not.toContain('onclick=')
    expect(lower).not.toContain('onmouseover=')
    expect(lower).not.toContain('onerror=')
    expect(lower).not.toContain('javascript:')
    expect(lower).not.toContain('data:text/html')
    expect(lower).not.toContain('data:image/svg+xml')

    // Preserves safe headings, links, raster PNG data URLs, and Mermaid SVG geometry
    expect(clean).toContain('<h1>Architecture</h1>')
    expect(clean).toContain(
      '<a href="https://velab.si/docs" rel="noopener noreferrer">docs</a>',
    )
    expect(clean).toContain(
      '<a href="#section-2" rel="noopener noreferrer">jump</a>',
    )
    expect(clean).toContain(
      '<img src="data:image/png;base64,iVBORw0KGgo=" alt="ok-png" />',
    )
    expect(clean).toContain('<svg')
    expect(clean).toContain('<text x="10" y="20">Node</text>')

    // Full pop-out HTML document has zero script tags and uses theme appearance
    const darkTheme = readVelaThemeSnapshot('dark')
    const doc = buildMarkdownPopoutHtml(dirty, darkTheme, 'Release Spec')
    expect(doc.toLowerCase()).not.toContain('<script')
    expect(doc).toContain('data-theme="dark"')
    expect(doc).toContain('<title>Release Spec</title>')

    // Regression tests for nested-tag re-formation, slash-delimited attributes, and HTML-in-SVG breakouts
    for (const payload of [
      '<<foo>script>alert(1)<<foo>/script>',
      '<svg/onload=alert(1)></svg>',
      '<svg><img/src=x/onerror=alert(1)></svg>',
      '<svg><a/href="javascript:alert(1)">click</a></svg>',
    ]) {
      for (const out of [
        sanitizeMarkdownPopoutHtmlFragment(payload),
        sanitizeMarkdownPopoutHtmlString(payload),
      ]) {
        const outLower = out.toLowerCase()
        expect(outLower).not.toContain('<script')
        expect(outLower).not.toContain('onerror=')
        expect(outLower).not.toContain('onload=')
        expect(outLower).not.toContain('javascript:')
      }
    }
  })

  test('openMarkdownPopout always revokes transient token in finally even when openPopout rejects', async () => {
    const revoked: string[] = []
    const token = 'a'.repeat(32)
    const bridge = {
      async register() {
        return {
          token,
          scope: 's1',
          url: `vela-artifact://${token}/index.html`,
          origin: `vela-artifact://${token}`,
          kind: 'html' as const,
          title: 'Spec',
          mime: 'text/html; charset=utf-8',
          allowNetwork: false,
          source: {
            kind: 'inline' as const,
            messageId: 'markdown-popout:md-1',
            blockIndex: 0,
            language: 'html' as const,
          },
          createdAt: 1,
          updatedAt: 1,
        }
      },
      async openPopout() {
        throw new Error('window creation failed')
      },
      async revoke(t: string) {
        revoked.push(t)
        return true
      },
    }

    await expect(
      openMarkdownPopout({
        bridge,
        scope: 's1',
        artifactId: 'md-1',
        title: 'Spec',
        htmlFragment: '<h1>Hello</h1>',
        theme: readVelaThemeSnapshot('light'),
      }),
    ).rejects.toThrow(/window creation failed/)
    expect(revoked).toEqual([token])
  })

  test('computeMarkdownSelectionPillPosition clamps floating Comment pill inside stage bounds', () => {
    expect(
      computeMarkdownSelectionPillPosition(
        { x: 200, y: 120, width: 80, height: 18 },
        { width: 640, height: 480 },
      ),
    ).toEqual({ left: 192, top: 84 })

    // Near top edge flips below selection; near right edge clamps inward
    expect(
      computeMarkdownSelectionPillPosition(
        { x: 610, y: 10, width: 60, height: 18 },
        { width: 640, height: 480 },
      ),
    ).toEqual({ left: 536, top: 36 })
  })

  test('suggestedArtifactSaveName handles every artifact kind', () => {
    const makeItem = (
      kind: SessionArtifactItem['kind'],
      title: string,
      source: SessionArtifactItem['source'],
    ): SessionArtifactItem => ({
      id: 'id-1',
      groupKey: 'g-1',
      version: 1,
      versionCount: 1,
      title,
      kind,
      kindLabel: kind,
      source,
      codeLanguage: kind,
      messageId: 'm1',
      inlineBlockCard: false,
    })

    expect(
      suggestedArtifactSaveName(
        makeItem('markdown', 'Release Notes', {
          kind: 'inline',
          messageId: 'm1',
          blockIndex: 0,
          language: 'markdown',
          content: '# Hi',
        }),
      ),
    ).toBe('release-notes.md')
    expect(
      suggestedArtifactSaveName(
        makeItem('mermaid', 'Pipeline Flow', {
          kind: 'inline',
          messageId: 'm1',
          blockIndex: 0,
          language: 'mermaid',
          content: 'flowchart LR\nA-->B',
        }),
      ),
    ).toBe('pipeline-flow.mmd')
    expect(
      suggestedArtifactSaveName(
        makeItem('jsx', 'Release Counter', {
          kind: 'inline',
          messageId: 'm1',
          blockIndex: 0,
          language: 'tsx',
          content: 'export default () => null',
        }),
      ),
    ).toBe('release-counter.tsx')
    expect(
      suggestedArtifactSaveName(
        makeItem('pdf', 'Summary Report', {
          kind: 'workspace',
          target: { kind: 'herdr', address: 'local-1' },
          path: 'docs/summary.pdf',
          mime: 'application/pdf',
        }),
      ),
    ).toBe('summary.pdf')

    expect(isArtifactExportableKind('html')).toBe(true)
    expect(isArtifactExportableKind('jsx')).toBe(true)
    expect(isArtifactExportableKind('markdown')).toBe(true)
    expect(isArtifactExportableKind('mermaid')).toBe(true)
    expect(isArtifactExportableKind('svg')).toBe(true)
    expect(isArtifactExportableKind('image')).toBe(true)
    expect(isArtifactExportableKind('pdf')).toBe(true)
    expect(isArtifactExportableKind('open-artifacts')).toBe(false)
    expect(isArtifactExportableKind('mcp-app')).toBe(false)
  })

  test('#1171 translates picked bounds from both centered and scaled iframes into canvas coordinates', () => {
    const picked = {
      selector: 'button#cta',
      textExcerpt: 'Ship now',
      rect: { x: 24, y: 40, width: 120, height: 32 },
    }
    const canvas = { left: 100, top: 52 }
    expect(
      offsetPickedElementRect(
        picked,
        { left: 320, top: 88, width: 390, height: 640 },
        canvas,
        { width: 390, height: 640 },
      ),
    ).toEqual({
      ...picked,
      rect: { x: 244, y: 76, width: 120, height: 32 },
    })

    // Distinct ratios catch using the horizontal scale for both axes.
    expect(
      offsetPickedElementRect(
        picked,
        { left: 116.5, top: 88.25, width: 384, height: 600 },
        canvas,
        { width: 768, height: 800 },
      ),
    ).toEqual({
      ...picked,
      rect: { x: 28.5, y: 66.25, width: 60, height: 24 },
    })

    // A collapsed iframe falls back to unscaled offsets instead of NaN.
    expect(
      offsetPickedElementRect(
        picked,
        { left: 320, top: 88, width: 0, height: 0 },
        canvas,
        { width: 0, height: 0 },
      ),
    ).toEqual({
      ...picked,
      rect: { x: 244, y: 76, width: 120, height: 32 },
    })
  })

  test('saveArtifactItem streams workspace markdown/mermaid via transient workspace token (no 512 KiB truncation) and always revokes token', async () => {
    const registry = createArtifactRegistry()
    const saveCalls: unknown[] = []
    const revokedTokens: string[] = []
    let failNextSave = false
    let cancelNextSave = false

    const bridge = {
      async register(input: Parameters<typeof registry.register>[0]) {
        return registry.register(input)
      },
      async saveFile(input: unknown) {
        saveCalls.push(input)
        if (failNextSave) {
          failNextSave = false
          throw new Error('disk full')
        }
        if (cancelNextSave) {
          cancelNextSave = false
          return { saved: false }
        }
        return { saved: true, path: '/tmp/out' }
      },
      async revoke(token: string) {
        revokedTokens.push(token)
        return registry.revoke(token)
      },
    }

    const makeItem = (
      kind: SessionArtifactItem['kind'],
      title: string,
      source: SessionArtifactItem['source'],
    ): SessionArtifactItem => ({
      id: `id-${title}`,
      groupKey: `g-${title}`,
      version: 1,
      versionCount: 1,
      title,
      kind,
      kindLabel: kind,
      source,
      codeLanguage: kind,
      messageId: 'm1',
      inlineBlockCard: false,
    })

    const wsMd = makeItem('markdown', 'large-spec.md', {
      kind: 'workspace',
      target: { kind: 'herdr', address: 'local-1' },
      path: 'brain/conv-1/large-spec.md',
      mime: 'text/markdown; charset=utf-8',
    })
    const wsMmd = makeItem('mermaid', 'large-flow.mmd', {
      kind: 'workspace',
      target: { kind: 'herdr', address: 'local-1' },
      path: 'docs/large-flow.mmd',
      mime: 'text/plain; charset=utf-8',
    })
    const inlineMd = makeItem('markdown', 'Inline Spec', {
      kind: 'inline',
      messageId: 'm1',
      blockIndex: 0,
      language: 'markdown',
      content: '# Full Inline Spec',
    })

    const neverResolveText = async () => {
      throw new Error(
        'workspaceInspector.readFile preview must not be used for workspace Save As',
      )
    }

    // 1. Workspace Markdown registers transient workspace token -> saveFile({ token }) -> revokes token
    const mdRes = await saveArtifactItem({
      bridge,
      scope: 'session:s1',
      item: wsMd,
      activeHandle: null,
      resolveSourceText: neverResolveText,
    })
    expect(mdRes).toEqual({ saved: true, path: '/tmp/out' })
    expect(registry.size()).toBe(0)
    expect(revokedTokens).toHaveLength(1)
    expect(saveCalls[0]).toEqual({
      token: revokedTokens[0],
      suggestedName: 'large-spec.md',
    })

    // 2. Workspace Mermaid on user cancel still revokes transient token cleanly
    cancelNextSave = true
    const mmdCancel = await saveArtifactItem({
      bridge,
      scope: 'session:s1',
      item: wsMmd,
      activeHandle: null,
      resolveSourceText: neverResolveText,
    })
    expect(mmdCancel).toEqual({ saved: false })
    expect(registry.size()).toBe(0)
    expect(revokedTokens).toHaveLength(2)
    expect(saveCalls[1]).toEqual({
      token: revokedTokens[1],
      suggestedName: 'large-flow.mmd',
    })

    // 3. Workspace Markdown when saveFile throws still revokes transient token in finally
    failNextSave = true
    await expect(
      saveArtifactItem({
        bridge,
        scope: 'session:s1',
        item: wsMd,
        activeHandle: null,
        resolveSourceText: neverResolveText,
      }),
    ).rejects.toThrow(/disk full/)
    expect(registry.size()).toBe(0)
    expect(revokedTokens).toHaveLength(3)

    // 4. Inline Markdown saves in-memory text without registering a workspace token
    const inlineRes = await saveArtifactItem({
      bridge,
      scope: 'session:s1',
      item: inlineMd,
      activeHandle: null,
      resolveSourceText: async () => '# Full Inline Spec',
    })
    expect(inlineRes).toEqual({ saved: true, path: '/tmp/out' })
    expect(revokedTokens).toHaveLength(3)
    expect(saveCalls[3]).toEqual({
      suggestedName: 'inline-spec.md',
      text: '# Full Inline Spec',
      mime: 'text/markdown; charset=utf-8',
    })
  })

  test('openMarkdownPopout refreshes open pop-out when captured Markdown content changes and revokes stale tokens', async () => {
    const registry = createArtifactRegistry()
    const createdWindows: Array<{
      token: string
      title: string
      win: FakePopoutWindow
    }> = []
    const manager = createArtifactPopoutManager(
      ({ handle, title }) => {
        const win = new FakePopoutWindow(title)
        createdWindows.push({ token: handle.token, title, win })
        return win
      },
      {
        cloneToken: (sourceToken) => registry.clone(sourceToken),
        onReleaseToken: (ownedToken) => {
          registry.revoke(ownedToken)
        },
        getSnapshotSignature: (token) => {
          const entry = registry.peek(token)
          return entry?.mode === 'inline'
            ? Buffer.from(entry.bytes).toString('utf8')
            : undefined
        },
      },
    )

    try {
      const bridge = {
        register: async (input: ArtifactRegisterInput) =>
          registry.register(input),
        openPopout: async (token: string, title?: string) => {
          const handle = registry.list().find((h) => h.token === token)
          if (!handle) throw new Error('missing handle')
          return manager.open(handle, title)
        },
        revoke: async (token: string) => registry.revoke(token),
      }

      const theme: VelaThemeSnapshot = {
        appearance: 'light',
        theme: 'light',
        accent: 'teal',
        palette: 'paper',
        tokens: {},
      }

      // 1. Initial Markdown pop-out opens window #1
      await openMarkdownPopout({
        bridge,
        scope: 'session:s1',
        artifactId: 'ws:docs/architecture.md',
        title: 'architecture.md',
        htmlFragment: '<h1>Version 1</h1>',
        theme,
      })
      expect(createdWindows).toHaveLength(1)
      expect(manager.count()).toBe(1)
      const first = createdWindows[0]!
      expect(registry.size()).toBe(1)

      // 2. Identical capture focuses window #1 without cloning a new window
      await openMarkdownPopout({
        bridge,
        scope: 'session:s1',
        artifactId: 'ws:docs/architecture.md',
        title: 'architecture.md',
        htmlFragment: '<h1>Version 1</h1>',
        theme,
      })
      expect(createdWindows).toHaveLength(1)
      expect(first.win.focusCount).toBe(1)
      expect(registry.size()).toBe(1)

      // 3. Reloaded / edited Markdown capture replaces window #1 and revokes its stale cloned token
      await openMarkdownPopout({
        bridge,
        scope: 'session:s1',
        artifactId: 'ws:docs/architecture.md',
        title: 'architecture.md',
        htmlFragment: '<h1>Version 2</h1>',
        theme,
      })
      expect(createdWindows).toHaveLength(2)
      expect(manager.count()).toBe(1)
      expect(first.win.isDestroyed()).toBe(true)
      expect(registry.peek(first.token)).toBeUndefined()
      const second = createdWindows[1]!
      const secondEntry = registry.peek(second.token)
      expect(
        secondEntry?.mode === 'inline' &&
          Buffer.from(secondEntry.bytes).toString('utf8'),
      ).toContain('Version 2')
      expect(registry.size()).toBe(1)

      second.win.close()
      expect(manager.count()).toBe(0)
      expect(registry.size()).toBe(0)
    } finally {
      manager.dispose()
    }
  })
})
