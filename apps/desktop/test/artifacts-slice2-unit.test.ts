import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkDesktopSecurity } from '../scripts/check.ts'
import { dispatchArtifactsRequest } from '../src/main/artifacts/dispatch.ts'
import {
  createArtifactPopoutManager,
  isArtifactPopoutWindow,
  type PopoutWindowLike,
  registerArtifactPopoutWindow,
  safeBrowserExportFilename,
  shouldAllowPopoutNavigation,
} from '../src/main/artifacts/popout-model.ts'
import { createArtifactRegistry } from '../src/main/artifacts/registry.ts'
import {
  discoverSessionArtifacts,
  extractMarkdownCodeFences,
  isSubstantialInlineArtifact,
  matchInlineCodeArtifact,
} from '../src/renderer/artifacts/artifact-discovery.ts'
import {
  formatArtifactCommentMessage,
  formatArtifactFixMessage,
} from '../src/renderer/artifacts/artifact-types.ts'
import {
  clearMermaidSvgCache,
  renderMermaidSvg,
  sanitizeMermaidSvg,
} from '../src/renderer/artifacts/mermaid-renderer.ts'
import { readVelaThemeSnapshot } from '../src/renderer/artifacts/theme-sync.ts'
import { detectFilesPreviewKind } from '../src/shared/artifacts.ts'
import type { Message } from '../src/shared/bridge.ts'

const tempDirs: string[] = []

afterEach(async () => {
  clearMermaidSvgCache()
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

function makeMessage(id: string, overrides: Partial<Message> = {}): Message {
  return {
    id,
    sessionId: 's-test',
    role: 'assistant',
    text: '',
    createdAt: '2026-12-20T10:00:00.000Z',
    ...overrides,
  }
}

describe('mermaid@13.0.0 strict rendering & Paper & Ink theming', () => {
  test('renders flowchart and sequence diagrams with Light and Dark Paper & Ink themes', async () => {
    const light = readVelaThemeSnapshot('light')
    const dark = readVelaThemeSnapshot('dark')

    const flowLight = await renderMermaidSvg(
      'flowchart LR\n  A[User] --> B[Preview]\n  B --> C[Agent]',
      light,
    )
    const flowDark = await renderMermaidSvg(
      'flowchart LR\n  A[User] --> B[Preview]\n  B --> C[Agent]',
      dark,
    )
    expect(flowLight.svg.startsWith('<svg')).toBe(true)
    expect(flowDark.svg.startsWith('<svg')).toBe(true)
    expect(flowLight.diagramType).toContain('flowchart')
    // Light vs Dark Paper & Ink palettes must emit distinct background/node colors.
    expect(flowLight.svg).not.toBe(flowDark.svg)

    const seq = await renderMermaidSvg(
      'sequenceDiagram\n  Alice->>Bob: Review artifact\n  Bob-->>Alice: Looks good',
      light,
    )
    expect(seq.diagramType).toBe('sequence')
    expect(seq.svg).toContain('Review artifact')
  })

  test('enforces strict sanitization against script injection and javascript: click handlers', async () => {
    const light = readVelaThemeSnapshot('light')
    const res = await renderMermaidSvg(
      'flowchart LR\n  A["<img src=x onerror=alert(1)><script>alert(1)</script>Safe"] --> B[Done]\n  click A "javascript:alert(1)"',
      light,
    )
    expect(res.svg).not.toMatch(/<script\b/i)
    expect(res.svg).not.toMatch(/<foreignObject\b/i)
    expect(res.svg).not.toMatch(/\sonerror\s*=/i)
    expect(res.svg).not.toMatch(/javascript:/i)

    const stripped = sanitizeMermaidSvg(
      '<svg><script>alert(1)</script><g onclick="evil()"><a href="javascript:evil()">x</a></g><foreignObject>bad</foreignObject></svg>',
    )
    expect(stripped).not.toMatch(/<script|foreignObject|onclick|javascript:/i)
    expect(() => sanitizeMermaidSvg('<div>not svg</div>')).toThrow()
  })
})

describe('session artifact discovery across all 5 engines + Projects', () => {
  test('extracts code fences cleanly and distinguishes substantial artifacts from short snippets', () => {
    const md = [
      'Short snippet:',
      '```html',
      '<div class="hi">Hello</div>',
      '```',
      '',
      'Substantial prototype:',
      '```html',
      '<!doctype html>',
      '<html><head><title>Revenue Board</title></head><body><main><h1>Revenue</h1></main></body></html>',
      '```',
      '',
      '~~~mermaid',
      '%% title: Sync Pipeline',
      'flowchart LR',
      '  A --> B',
      '~~~',
    ].join('\n')

    const fences = extractMarkdownCodeFences(md)
    expect(fences).toHaveLength(3)
    expect(isSubstantialInlineArtifact('html', fences[0]!.content)).toBe(false)
    expect(isSubstantialInlineArtifact('html', fences[1]!.content)).toBe(true)
    expect(isSubstantialInlineArtifact('mermaid', fences[2]!.content)).toBe(
      true,
    )

    const discovered = discoverSessionArtifacts([
      makeMessage('m1', { text: md }),
    ])
    expect(discovered).toHaveLength(2)
    expect(discovered[0]).toMatchObject({
      title: 'Revenue Board',
      kind: 'html',
      kindLabel: 'Interactive',
      inlineBlockCard: true,
      version: 1,
      versionCount: 1,
    })
    expect(discovered[1]).toMatchObject({
      title: 'Sync Pipeline',
      kind: 'mermaid',
      kindLabel: 'Diagram',
      inlineBlockCard: false,
    })

    const matched = matchInlineCodeArtifact(discovered, {
      messageId: 'm1',
      language: 'html',
      source: fences[1]!.content,
    })
    expect(matched?.id).toBe(discovered[0]!.id)
  })

  test('discovers workspace deliverables across claude, codex, pi, agy, and vela tool calls with versioning', () => {
    const target = { kind: 'herdr' as const, address: 't-all' }
    const cwd = '/work/repo'
    const messages: Message[] = [
      // Claude Code: Write .html + Edit same .html in same turn (deduped)
      makeMessage('m-claude', {
        tools: [
          {
            id: 'c1',
            name: 'Write',
            input: { file_path: '/work/repo/demo/pricing.html' },
            status: 'done',
          },
          {
            id: 'c2',
            name: 'Edit',
            input: { file_path: '/work/repo/demo/pricing.html' },
            status: 'done',
          },
          {
            id: 'c3',
            name: 'Write',
            input: { file_path: '/work/repo/src/helper.ts' },
            status: 'done',
          },
          {
            id: 'c4',
            name: 'Write',
            input: { file_path: '/work/repo/broken.html' },
            status: 'error',
            isError: true,
          },
        ],
      }),
      // Codex: fileChange + apply_patch targeting .svg and .html (v2 of pricing.html)
      makeMessage('m-codex', {
        tools: [
          {
            id: 'x1',
            name: 'fileChange',
            input: {
              changes: [
                { path: 'demo/pricing.html' },
                { path: 'assets/architecture.svg' },
              ],
            },
            status: 'done',
          },
        ],
      }),
      // pi: write targeting .pdf
      makeMessage('m-pi', {
        tools: [
          {
            id: 'p1',
            name: 'write',
            input: { path: 'reports/q4-summary.pdf' },
            status: 'done',
          },
        ],
      }),
      // agy: write_to_file targeting outside-cwd brain/<id>/*.md with Content
      makeMessage('m-agy', {
        tools: [
          {
            id: 'a1',
            name: 'write_to_file',
            input: {
              TargetFile:
                '/Users/demo/.gemini/brain/conv-42/implementation_plan.md',
              Content:
                '# Architecture Plan\n\nAll services use strict isolation.',
            },
            status: 'done',
          },
        ],
      }),
      // vela: write_file targeting inline JSX + workspace PNG chart
      makeMessage('m-vela', {
        text: [
          'Here is the dashboard widget:',
          '```tsx',
          'export default function MetricsCard() {',
          '  const items = [1, 2, 3]',
          '  return (',
          '    <section className="card">',
          '      <h2>Metrics</h2>',
          '      <ul>{items.map((n) => <li key={n}>{n}</li>)}</ul>',
          '    </section>',
          '  )',
          '}',
          '```',
        ].join('\n'),
        tools: [
          {
            id: 'v1',
            name: 'write_file',
            input: { path: 'charts/latency.png' },
            status: 'done',
          },
        ],
      }),
    ]

    const items = discoverSessionArtifacts(messages, {
      workspaceTarget: target,
      workspaceCwd: cwd,
    })

    const titles = items.map((item) => item.title)
    expect(titles).toEqual([
      'pricing.html',
      'pricing.html',
      'architecture.svg',
      'q4-summary.pdf',
      'Architecture Plan',
      'Metrics Card',
      'latency.png',
    ])

    // pricing.html updated across 2 turns => v1 and v2 with versionCount 2
    expect(items[0]!.version).toBe(1)
    expect(items[0]!.versionCount).toBe(2)
    expect(items[1]!.version).toBe(2)
    expect(items[1]!.versionCount).toBe(2)
    // Single-revision artifacts keep versionCount 1 (no version pill shown)
    expect(items[2]!.versionCount).toBe(1)
    expect(items[3]!.kind).toBe('pdf')
    expect(items[4]!.kind).toBe('markdown')
    expect(items[4]!.source.kind).toBe('inline')
    expect(items[5]!.kind).toBe('jsx')
    expect(items[5]!.inlineBlockCard).toBe(true)
    expect(items[6]!.kind).toBe('image')
  })

  test('detectFilesPreviewKind matches FilesPanel rich preview extensions and excludes code-only files', () => {
    expect(detectFilesPreviewKind('demo/index.html')).toBe('html')
    expect(detectFilesPreviewKind('demo/page.htm')).toBe('html')
    expect(detectFilesPreviewKind('icons/logo.svg')).toBe('svg')
    expect(detectFilesPreviewKind('README.md')).toBe('markdown')
    expect(detectFilesPreviewKind('flow.mmd')).toBe('mermaid')
    expect(detectFilesPreviewKind('shot.png')).toBe('image')
    expect(detectFilesPreviewKind('photo.webp')).toBe('image')
    expect(detectFilesPreviewKind('deck.pdf')).toBe('pdf')
    expect(detectFilesPreviewKind('src/widget.tsx')).toBeNull()
    expect(detectFilesPreviewKind('src/index.ts')).toBeNull()
  })

  test('formats structured comment and runtime error Fix messages with zero internal plumbing', () => {
    const comment = formatArtifactCommentMessage({
      artifactTitle: 'Pricing Table',
      artifactPath: 'demo/pricing.html',
      selector: 'button.cta-primary',
      textExcerpt: 'Start trial',
      comment: 'Increase padding and contrast in dark mode.',
    })
    expect(comment).toContain('Pricing Table (demo/pricing.html)')
    expect(comment).toContain('button.cta-primary')
    expect(comment).toContain('Increase padding and contrast in dark mode.')
    expect(comment).not.toMatch(
      /vela-artifact:|SEP-1865|open-artifacts|mermaid@13/i,
    )

    const fix = formatArtifactFixMessage({
      artifactTitle: 'Dashboard',
      message: "Cannot read properties of undefined (reading 'map')",
      location: 'line 42:12',
      stack: 'TypeError: boom\n  at render (index.html:42:12)',
    })
    expect(fix).toContain('Dashboard')
    expect(fix).toContain('line 42:12')
    expect(fix).toContain("reading 'map'")
  })
})

describe('Pop-out BrowserWindow security policy, lifecycle, and leak-free cleanup', () => {
  function makeFakeWindow(): PopoutWindowLike & {
    destroyed: boolean
    focusedCount: number
    shownCount: number
    lastTitle: string
    emitClosed: () => void
  } {
    const listeners: Array<() => void> = []
    const win = {
      destroyed: false,
      focusedCount: 0,
      shownCount: 0,
      lastTitle: '',
      isDestroyed: () => win.destroyed,
      isMinimized: () => false,
      restore: () => {},
      show: () => {
        win.shownCount++
      },
      focus: () => {
        win.focusedCount++
      },
      setTitle: (t: string) => {
        win.lastTitle = t
      },
      close: () => {
        if (!win.destroyed) {
          win.destroyed = true
          win.emitClosed()
        }
      },
      destroy: () => {
        if (!win.destroyed) {
          win.destroyed = true
          win.emitClosed()
        }
      },
      on: (_event: 'closed', listener: () => void) => {
        listeners.push(listener)
      },
      emitClosed: () => {
        for (const fn of listeners.splice(0)) fn()
      },
    }
    return win
  }

  test('shouldAllowPopoutNavigation confines pop-out strictly to initial artifact URL load', () => {
    const token = 'a'.repeat(32)
    const otherToken = 'b'.repeat(32)
    const allowedUrl = `vela-artifact://${token}/index.html`

    expect(
      shouldAllowPopoutNavigation({
        url: allowedUrl,
        allowedUrl,
        isMainFrame: true,
        initialLoadPending: true,
      }),
    ).toBe(true)

    // Denied once initial load finishes
    expect(
      shouldAllowPopoutNavigation({
        url: allowedUrl,
        allowedUrl,
        isMainFrame: true,
        initialLoadPending: false,
      }),
    ).toBe(false)

    // Denied for external, loopback, cross-token, or subframe navigations
    for (const bad of [
      {
        url: 'https://example.com',
        isMainFrame: true,
        initialLoadPending: true,
      },
      {
        url: 'http://127.0.0.1:8080/api',
        isMainFrame: true,
        initialLoadPending: true,
      },
      {
        url: `vela-artifact://${otherToken}/index.html`,
        isMainFrame: true,
        initialLoadPending: true,
      },
      { url: allowedUrl, isMainFrame: false, initialLoadPending: true },
    ]) {
      expect(
        shouldAllowPopoutNavigation({
          ...bad,
          allowedUrl,
        }),
      ).toBe(false)
    }
  })

  test('pop-out manager reuses windows per token and auto-disposes on revoke, scope revoke, LRU eviction, and quit', async () => {
    const created: Array<ReturnType<typeof makeFakeWindow>> = []
    const manager = createArtifactPopoutManager(({ title }) => {
      const win = makeFakeWindow()
      win.lastTitle = title
      created.push(win)
      return win
    })

    const registry = createArtifactRegistry({
      maxEntries: 2,
      onRevoke: (token) => {
        manager.closeByToken(token)
      },
    })

    const h1 = registry.register({
      scope: 'herdr:t1',
      title: 'First',
      source: {
        kind: 'inline',
        messageId: 'm1',
        blockIndex: 0,
        language: 'html',
      },
      content: '<html><body>1</body></html>',
    })
    const h2 = registry.register({
      scope: 'herdr:t2',
      title: 'Second',
      source: {
        kind: 'inline',
        messageId: 'm2',
        blockIndex: 0,
        language: 'html',
      },
      content: '<html><body>2</body></html>',
    })

    const deps = {
      registry,
      openPopout: (handle: typeof h1, title?: string) =>
        manager.open(handle, title),
      closePopoutByToken: (token: string) => manager.closeByToken(token),
      closePopoutByScope: (scope: string) => manager.closeByScope(scope),
      openInBrowser: async () => true,
    }

    expect(
      await dispatchArtifactsRequest(
        { method: 'openPopout', token: h1.token, title: 'Custom Title' },
        deps,
      ),
    ).toBe(true)
    expect(manager.count()).toBe(1)
    expect(isArtifactPopoutWindow(created[0])).toBe(true)

    // Re-opening same token focuses existing window rather than leaking a duplicate
    expect(
      await dispatchArtifactsRequest(
        { method: 'openPopout', token: h1.token },
        deps,
      ),
    ).toBe(true)
    expect(created).toHaveLength(1)
    expect(created[0]!.focusedCount).toBe(1)

    // Open second popout, then trigger LRU eviction by registering a 3rd artifact
    expect(
      await dispatchArtifactsRequest(
        { method: 'openPopout', token: h2.token },
        deps,
      ),
    ).toBe(true)
    expect(manager.count()).toBe(2)

    const h3 = registry.register({
      scope: 'herdr:t2',
      title: 'Third',
      source: {
        kind: 'inline',
        messageId: 'm3',
        blockIndex: 0,
        language: 'html',
      },
      content: '<html><body>3</body></html>',
    })
    // h1 was evicted by LRU => its popout auto-destroyed!
    expect(created[0]!.destroyed).toBe(true)
    expect(manager.has(h1.token)).toBe(false)
    expect(manager.count()).toBe(1)

    // Open h3 then revoke scope 'herdr:t2' => both h2 & h3 popouts close (0 leaks)
    await dispatchArtifactsRequest(
      { method: 'openPopout', token: h3.token },
      deps,
    )
    expect(manager.count()).toBe(2)
    await dispatchArtifactsRequest(
      { method: 'revokeScope', scope: 'herdr:t2' },
      deps,
    )
    expect(manager.count()).toBe(0)
    expect(created.every((w) => w.destroyed)).toBe(true)

    // Unknown token fails loudly
    await expect(
      dispatchArtifactsRequest(
        { method: 'openPopout', token: '0'.repeat(32) },
        deps,
      ),
    ).rejects.toThrow(/Unknown artifact token/)

    // Direct registerArtifactPopoutWindow check
    const raw = {}
    registerArtifactPopoutWindow(raw)
    expect(isArtifactPopoutWindow(raw)).toBe(true)

    registry.dispose()
    manager.dispose()
  })

  test('safeBrowserExportFilename enforces safe preview extensions', () => {
    const token = 'abcdef0123456789abcdef0123456789'
    expect(safeBrowserExportFilename(token, 'demo/app.html', 'text/html')).toBe(
      'app-abcdef01.html',
    )
    expect(
      safeBrowserExportFilename(
        token,
        'evil.command',
        'application/octet-stream',
      ),
    ).toBe('evil-abcdef01.txt')
    expect(
      safeBrowserExportFilename(
        token,
        '../../escape.sh',
        'text/html; charset=utf-8',
      ),
    ).toBe('escape-abcdef01.html')
  })

  test('checkDesktopSecurity rejects weakened popout.ts guards, preload attachment, and wildcard img-src', async () => {
    const root = await mkdtemp(join(tmpdir(), 'vela-popout-sec-'))
    tempDirs.push(root)
    const files: Record<string, string> = {
      'src/main/index.ts': `
        registerArtifactScheme()
        app.whenReady().then(() => { installArtifactProtocol(s, r, p) })
        new BrowserWindow({ webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true } })
        w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
        w.webContents.on('will-navigate', (e) => e.preventDefault())
        w.webContents.on('will-frame-navigate', (e) => e.preventDefault())
        session.defaultSession.setPermissionRequestHandler((_c, _p, r) => r(false))
      `,
      'src/main/artifacts/protocol.ts': `
        protocol.registerSchemesAsPrivileged([{ scheme: 'vela-artifact', privileges: { standard: true } }])
        s.protocol.handle('vela-artifact', h)
      `,
      'src/main/artifacts/popout.ts': `
        new BrowserWindow({ webPreferences: { nodeIntegration: false, contextIsolation: true, preload: 'bad.cjs' } })
      `,
      'index.html':
        "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'self'; script-src 'self'; img-src 'self' https:; frame-src vela-artifact:\" />",
      'specimen.html':
        '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\'" />',
      'src/preload/index.ts': "contextBridge.exposeInMainWorld('vela', {})",
    }
    for (const [rel, content] of Object.entries(files)) {
      const abs = join(root, rel)
      await mkdir(join(abs, '..'), { recursive: true })
      await writeFile(abs, content, 'utf8')
    }

    const errors = (await checkDesktopSecurity(root)).join('\n')
    expect(errors).toContain(
      'popout.ts: missing Electron security guard (sandbox: true)',
    )
    expect(errors).toContain(
      'popout.ts: artifact pop-out windows must not attach a preload script',
    )
    expect(errors).toContain('index.html: CSP img-src must restrict')
  })
})
