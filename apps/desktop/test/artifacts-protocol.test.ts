import { afterEach, describe, expect, mock, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path, { join } from 'node:path'
import { createLocalExecutionEnv } from '../../../packages/vela/src/driver/execution/local.ts'
import { checkDesktopSecurity } from '../scripts/check.ts'
import {
  buildArtifactBridgeScript,
  buildArtifactCsp,
  injectArtifactBridge,
} from '../src/main/artifacts/csp.ts'
import {
  createArtifactRequestHandler,
  shouldAllowFrameNavigation,
} from '../src/main/artifacts/handler.ts'
import {
  type ArtifactRegistry,
  createArtifactRegistry,
  DEFAULT_MAX_ARTIFACT_TOKENS,
  isValidArtifactToken,
} from '../src/main/artifacts/registry.ts'
import {
  ARTIFACT_BRIDGE_SOURCE,
  ARTIFACT_MAX_BYTES,
  ARTIFACT_MIME_TYPES,
  ARTIFACT_SCHEME,
  type ArtifactBridgeEvent,
  type ArtifactHostCommand,
  type ArtifactInlineLanguage,
  type ArtifactRecord,
  type ArtifactSessionHandle,
  detectPreviewableKind,
  getArtifactMimeType,
  isAllowedArtifactMime,
} from '../src/shared/artifacts.ts'
import type { WorkspaceInspectorTarget } from '../src/shared/workspace-inspector.ts'

mock.module('@glows777/vela/internal/driver/execution/local', () => ({
  createLocalExecutionEnv,
}))

const { createArtifactWorkspaceProxy } = await import(
  '../src/main/artifacts/workspace-proxy.ts'
)

const tempDirs: string[] = []
const cleanupCallbacks: Array<() => void> = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function registerInline(
  registry: ArtifactRegistry,
  content: string,
  opts: {
    scope?: string
    language?: ArtifactInlineLanguage
    messageId?: string
    assets?: Record<string, string>
  } = {},
): ArtifactSessionHandle {
  return registry.register({
    scope: opts.scope ?? 'session:s1',
    source: {
      kind: 'inline',
      messageId: opts.messageId ?? 'm1',
      blockIndex: 0,
      language: opts.language ?? 'html',
    },
    content,
    ...(opts.assets ? { assets: opts.assets } : {}),
  })
}

function registerWorkspace(
  registry: ArtifactRegistry,
  relPath: string,
  target: WorkspaceInspectorTarget = { kind: 'session', sessionId: 's1' },
  scope = 'session:ws',
): ArtifactSessionHandle {
  return registry.register({
    scope,
    source: { kind: 'workspace', target, path: relPath },
  })
}

function expectUniformStrictHeaders(
  response: Response,
  allowNetwork = false,
): void {
  expect(response.headers.get('content-security-policy')).toBe(
    buildArtifactCsp({ allowNetwork }),
  )
  expect(response.headers.get('x-content-type-options')).toBe('nosniff')
  expect(response.headers.get('referrer-policy')).toBe('no-referrer')
  expect(response.headers.get('cache-control')).toBe('no-store')
}

afterEach(() => {
  for (const fn of cleanupCallbacks.splice(0)) fn()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('shared artifact detection and MIME helpers', () => {
  test('detects previewable kinds, maps safe MIME types, and rejects MIME header injection', () => {
    const kindCases: Array<[string, ReturnType<typeof detectPreviewableKind>]> =
      [
        ['demo/index.html', 'html'],
        ['demo/page.HTM', 'html'],
        ['icons/logo.svg', 'svg'],
        ['docs/plan.md', 'markdown'],
        ['diagrams/arch.mmd', 'mermaid'],
        ['ui/widget.tsx', 'jsx'],
        ['charts/plot.png', 'image'],
        ['charts/photo.webp', 'image'],
        ['reports/q4.pdf', 'pdf'],
        ['src/app.js', null],
        ['src/style.css', null],
        ['Makefile', null],
      ]
    for (const [filePath, expected] of kindCases) {
      expect(detectPreviewableKind(filePath)).toBe(expected)
    }

    expect(getArtifactMimeType('app.js')).toBe('text/javascript; charset=utf-8')
    expect(getArtifactMimeType('app.mjs')).toBe(
      'text/javascript; charset=utf-8',
    )
    expect(getArtifactMimeType('style.css')).toBe('text/css; charset=utf-8')
    expect(getArtifactMimeType('data.json')).toBe(
      'application/json; charset=utf-8',
    )
    expect(getArtifactMimeType('font.woff2')).toBe('font/woff2')
    expect(getArtifactMimeType('pic.png')).toBe('image/png')
    expect(getArtifactMimeType('doc.pdf')).toBe('application/pdf')
    expect(getArtifactMimeType('unknown.xyz')).toBe('application/octet-stream')
    expect(ARTIFACT_MIME_TYPES.svg).toBe('image/svg+xml')
    expect(ARTIFACT_MAX_BYTES).toBe(8 * 1024 * 1024)

    expect(isAllowedArtifactMime('text/html; charset=utf-8')).toBe(true)
    expect(
      isAllowedArtifactMime('text/html\r\nContent-Security-Policy: *'),
    ).toBe(false)
    expect(isAllowedArtifactMime('application/x-shockwave-flash')).toBe(false)

    const record: ArtifactRecord = {
      id: 'rec-1',
      scope: 'session:s1',
      title: 'Demo',
      kind: 'html',
      source: {
        kind: 'inline',
        messageId: 'm1',
        blockIndex: 0,
        language: 'html',
      },
      createdAt: 1,
      updatedAt: 1,
    }
    const bridgeEvent: ArtifactBridgeEvent = {
      source: ARTIFACT_BRIDGE_SOURCE,
      token: 'a'.repeat(32),
      type: 'error',
      message: 'boom',
    }
    const hostCmd: ArtifactHostCommand = {
      source: ARTIFACT_BRIDGE_SOURCE,
      type: 'pick-mode',
      enabled: true,
    }
    expect(record.kind).toBe('html')
    expect(bridgeEvent.source).toBe(ARTIFACT_BRIDGE_SOURCE)
    expect(hostCmd.enabled).toBe(true)
  })
})

describe('vela-artifact:// isolation, method guards, uniform CSP, and LRU lifecycle', () => {
  test('mints opaque 128-bit hex tokens, isolates siblings, rejects unknown tokens (404) and non-GET/HEAD (405)', async () => {
    const registry = createArtifactRegistry()
    cleanupCallbacks.push(() => registry.dispose())
    const handler = createArtifactRequestHandler(
      registry,
      createArtifactWorkspaceProxy({}),
    )

    const h1 = registerInline(
      registry,
      '<html><head></head><body>1</body></html>',
      { assets: { 'app.js': 'console.log("one")' } },
    )
    const h2 = registerInline(
      registry,
      '<html><head></head><body>2</body></html>',
      { messageId: 'm2' },
    )

    expect(isValidArtifactToken(h1.token)).toBe(true)
    expect(isValidArtifactToken(h2.token)).toBe(true)
    expect(h1.token).not.toBe(h2.token)
    expect(h1.origin).toBe(`${ARTIFACT_SCHEME}://${h1.token}`)
    expect(h1.origin).not.toBe(h2.origin)
    expect(DEFAULT_MAX_ARTIFACT_TOKENS).toBe(64)

    const crossAsset = await handler({
      method: 'GET',
      url: `${h2.origin}/app.js`,
    })
    expect(crossAsset.status).toBe(404)
    expectUniformStrictHeaders(crossAsset, false)

    const h1Asset = await handler({
      method: 'GET',
      url: `${h1.origin}/app.js`,
    })
    expect(h1Asset.status).toBe(200)
    expect(h1Asset.headers.get('content-type')).toBe(
      'text/javascript; charset=utf-8',
    )
    expect(await h1Asset.text()).toBe('console.log("one")')
    expectUniformStrictHeaders(h1Asset, false)

    const headRes = await handler({ method: 'HEAD', url: h1.url })
    expect(headRes.status).toBe(200)
    expect(await headRes.text()).toBe('')
    expectUniformStrictHeaders(headRes, false)

    for (const badUrl of [
      `${ARTIFACT_SCHEME}://${'0'.repeat(32)}/index.html`,
      `${ARTIFACT_SCHEME}://not-a-hex-token/index.html`,
      `${ARTIFACT_SCHEME}://user@${h1.token}/index.html`,
      `${ARTIFACT_SCHEME}://${h1.token}:8080/index.html`,
    ]) {
      const res = await handler({ method: 'GET', url: badUrl })
      expect(res.status).toBe(404)
      expectUniformStrictHeaders(res, false)
    }

    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
      const res = await handler({ method, url: h1.url })
      expect(res.status).toBe(405)
      expect(res.headers.get('allow')).toBe('GET, HEAD')
      expectUniformStrictHeaders(res, false)
    }
  })

  test('enforces uniform strict CSP on 1KB AND 512KB+ payloads and 413 above cap', async () => {
    const repo = makeTempDir('vela-art-size-')
    const smallHtml = `<!doctype html><html><head></head><body>${'a'.repeat(1024)}</body></html>`
    const largeHtml = `<!doctype html><html><head></head><body>${'b'.repeat(600 * 1024)}</body></html>`
    writeFileSync(join(repo, 'small.html'), smallHtml)
    writeFileSync(join(repo, 'large.html'), largeHtml)
    writeFileSync(join(repo, 'too-big.html'), 'x'.repeat(2048))

    const registry = createArtifactRegistry()
    cleanupCallbacks.push(() => registry.dispose())
    const handler = createArtifactRequestHandler(
      registry,
      createArtifactWorkspaceProxy({ resolveSessionCwd: async () => repo }),
    )

    for (const handle of [
      registerInline(registry, smallHtml, { messageId: 'm1' }),
      registerInline(registry, largeHtml, { messageId: 'm2' }),
      registerWorkspace(registry, 'small.html'),
      registerWorkspace(registry, 'large.html'),
    ]) {
      const res = await handler({ method: 'GET', url: handle.url })
      expect(res.status).toBe(200)
      expectUniformStrictHeaders(res, false)
      expect(await res.text()).toContain('data-vela-artifact-bridge="1"')
    }

    const cappedHandler = createArtifactRequestHandler(
      registry,
      createArtifactWorkspaceProxy(
        { resolveSessionCwd: async () => repo },
        { maxBytes: 1024 },
      ),
    )
    const oversized = registerWorkspace(registry, 'too-big.html')
    const tooBigRes = await cappedHandler({
      method: 'GET',
      url: oversized.url,
    })
    expect(tooBigRes.status).toBe(413)
    expectUniformStrictHeaders(tooBigRes, false)
  })

  test('scopes allowNetwork toggle strictly to one token and locks error responses down', async () => {
    const registry = createArtifactRegistry()
    cleanupCallbacks.push(() => registry.dispose())
    const handler = createArtifactRequestHandler(
      registry,
      createArtifactWorkspaceProxy({}),
    )

    const tokenA = registerInline(
      registry,
      '<html><head></head><body>A</body></html>',
    )
    const tokenB = registerInline(
      registry,
      '<html><head></head><body>B</body></html>',
      { messageId: 'm2' },
    )

    expect(
      (await handler({ method: 'GET', url: tokenA.url })).headers.get(
        'content-security-policy',
      ),
    ).toContain("connect-src 'none'")

    expect(registry.setNetwork(tokenA.token, true).allowNetwork).toBe(true)

    const cspA = (
      await handler({ method: 'GET', url: tokenA.url })
    ).headers.get('content-security-policy')!
    const cspB = (
      await handler({ method: 'GET', url: tokenB.url })
    ).headers.get('content-security-policy')!

    expect(cspA).toContain('connect-src https: http://127.0.0.1:*')
    expect(cspA).toContain("img-src 'self' https: data: blob:")
    expect(cspA).toContain("default-src 'none'")
    expect(cspA).toContain("form-action 'none'")
    expect(cspA).toContain("base-uri 'none'")
    expect(cspA).toContain("object-src 'none'")

    expect(cspB).toContain("connect-src 'none'")
    expect(cspB).toContain("img-src 'self' data: blob:")
    expect(cspB).not.toContain('https:')

    const errRes = await handler({
      method: 'GET',
      url: `${tokenA.origin}/missing.js`,
    })
    expect(errRes.status).toBe(404)
    expectUniformStrictHeaders(errRes, false)
  })

  test('enforces LRU eviction order, in-place update, scope revocation, and dispose cleanup', () => {
    const registry = createArtifactRegistry({ maxEntries: 3 })
    cleanupCallbacks.push(() => registry.dispose())

    const a = registerInline(registry, '<p>A</p>', { scope: 'scope-a' })
    const b = registerInline(registry, '<p>B</p>', { scope: 'scope-a' })
    const c = registerInline(registry, '<svg></svg>', {
      scope: 'scope-b',
      language: 'svg',
    })

    expect(registry.get(a.token)?.token).toBe(a.token)

    const d = registerInline(registry, 'graph TD; A-->B;', {
      scope: 'scope-b',
      language: 'mermaid',
    })
    expect(registry.size()).toBe(3)
    expect(registry.peek(b.token)).toBeUndefined()
    expect(registry.peek(a.token)).toBeDefined()
    expect(registry.peek(c.token)).toBeDefined()
    expect(registry.peek(d.token)).toBeDefined()

    const updatedA = registry.update({
      token: a.token,
      title: 'Updated A',
      content: '<p>A v2</p>',
    })
    expect(updatedA.title).toBe('Updated A')
    expect(registry.list('scope-b')).toHaveLength(2)
    expect(registry.revokeScope('scope-b')).toBe(2)
    expect(registry.list('scope-b')).toHaveLength(0)
    expect(registry.revoke(a.token)).toBe(true)
    expect(registry.revoke(a.token)).toBe(false)
    expect(registry.size()).toBe(0)
  })
  test('confines subframe navigation via will-frame-navigate policy (blocks loopback SSRF, cross-token jumps, and redirects)', () => {
    const tokA = 'a'.repeat(32)
    const tokB = 'b'.repeat(32)
    const urlA = `${ARTIFACT_SCHEME}://${tokA}/index.html`
    const urlA2 = `${ARTIFACT_SCHEME}://${tokA}/page2.html`
    const urlB = `${ARTIFACT_SCHEME}://${tokB}/index.html`
    const loopback1 = 'http://127.0.0.1:4321/a/1?oa_view=ticket'
    const loopback1Next = 'http://127.0.0.1:4321/a/1/next'
    const loopback2 = 'http://127.0.0.1:9999/admin'

    // Main-frame initiated iframe mounts: allow only vela-artifact://, loopback, about:blank.
    expect(
      shouldAllowFrameNavigation({
        url: urlA,
        isMainFrame: false,
        isInitiatedByMainFrame: true,
        frameUrl: 'about:blank',
      }),
    ).toBe(true)
    expect(
      shouldAllowFrameNavigation({
        url: loopback1,
        isMainFrame: false,
        isInitiatedByMainFrame: true,
        frameUrl: 'about:blank',
      }),
    ).toBe(true)
    expect(
      shouldAllowFrameNavigation({
        url: 'about:blank',
        isMainFrame: false,
        isInitiatedByMainFrame: true,
        frameUrl: urlA,
      }),
    ).toBe(true)
    expect(
      shouldAllowFrameNavigation({
        url: 'https://evil.example/',
        isMainFrame: false,
        isInitiatedByMainFrame: true,
      }),
    ).toBe(false)
    expect(
      shouldAllowFrameNavigation({
        url: 'file:///etc/passwd',
        isMainFrame: false,
        isInitiatedByMainFrame: true,
      }),
    ).toBe(false)

    // Subframe-initiated and meta-refresh (initiator=null) from vela-artifact://<tokA>:
    // allow ONLY same-origin vela-artifact://<tokA>; block loopback SSRF, cross-token, external.
    expect(
      shouldAllowFrameNavigation({
        url: urlA2,
        isMainFrame: false,
        isInitiatedByMainFrame: false,
        frameUrl: urlA,
        initiatorUrl: urlA,
      }),
    ).toBe(true)
    expect(
      shouldAllowFrameNavigation({
        url: urlA2,
        isMainFrame: false,
        isInitiatedByMainFrame: false,
        frameUrl: 'about:blank',
        initiatorUrl: urlA,
      }),
    ).toBe(true)
    for (const blocked of [
      { url: loopback2, frameUrl: urlA, initiatorUrl: urlA },
      { url: loopback2, frameUrl: urlA, initiatorUrl: null },
      { url: loopback2, frameUrl: 'about:blank', initiatorUrl: urlA },
      { url: urlB, frameUrl: urlA, initiatorUrl: urlA },
      { url: 'https://evil.example', frameUrl: urlA, initiatorUrl: urlA },
      { url: loopback1Next, frameUrl: loopback1, initiatorUrl: urlA },
      { url: loopback2, frameUrl: loopback1, initiatorUrl: loopback1 },
      { url: urlA, frameUrl: loopback1, initiatorUrl: loopback1 },
      { url: urlA, frameUrl: '', initiatorUrl: null },
    ]) {
      expect(
        shouldAllowFrameNavigation({
          isMainFrame: false,
          isInitiatedByMainFrame: false,
          ...blocked,
        }),
      ).toBe(false)
    }

    // Same-origin loopback navigation (e.g. open-artifacts embed on fixed port) is allowed.
    expect(
      shouldAllowFrameNavigation({
        url: loopback1Next,
        isMainFrame: false,
        isInitiatedByMainFrame: false,
        frameUrl: loopback1,
        initiatorUrl: loopback1,
      }),
    ).toBe(true)
  })
})

describe('HTML bridge script injection, origin scoping, and runtime execution', () => {
  test('injects bridge ONLY into HTML, executes error/theme/pick handlers, and never exposes window.vela', async () => {
    const token = 'a'.repeat(32)
    const parentOrigin = 'http://localhost:5173'
    const script = buildArtifactBridgeScript({ token, parentOrigin })
    expect(script).not.toContain('window.vela')
    expect(script).not.toContain('ipcRenderer')
    expect(() =>
      buildArtifactBridgeScript({ token, parentOrigin: 'javascript:alert(1)' }),
    ).toThrow(TypeError)

    const posted: Array<{ msg: unknown; origin: string }> = []
    const winListeners = new Map<string, Array<(ev: unknown) => void>>()
    const docListeners = new Map<string, Array<(ev: unknown) => void>>()
    const props = new Map<string, string>()
    const parentStub = {
      postMessage(msg: unknown, origin: string) {
        posted.push({ msg, origin })
      },
    }
    class FakeElement {
      nodeType = 1
      tagName = 'BUTTON'
      id = 'save-btn'
      className = ''
      textContent = 'Save changes'
      parentElement = null
      getBoundingClientRect() {
        return { x: 10, y: 20, width: 80, height: 32, left: 10, top: 20 }
      }
    }
    const fakeDocument = {
      documentElement: {
        dataset: {} as Record<string, string>,
        style: {
          colorScheme: '',
          cursor: '',
          setProperty: (k: string, v: string) => props.set(k, v),
        },
      },
      body: null,
      addEventListener(type: string, fn: (ev: unknown) => void) {
        docListeners.set(type, [...(docListeners.get(type) ?? []), fn])
      },
    }
    const fakeWindow = {
      parent: parentStub,
      addEventListener(type: string, fn: (ev: unknown) => void) {
        winListeners.set(type, [...(winListeners.get(type) ?? []), fn])
      },
    }
    new Function('window', 'document', 'Element', script)(
      fakeWindow,
      fakeDocument,
      FakeElement,
    )

    for (const fn of winListeners.get('error') ?? []) {
      fn({ message: 'ReferenceError: x is not defined', lineno: 7, colno: 2 })
    }
    for (const fn of winListeners.get('unhandledrejection') ?? []) {
      fn({ reason: new Error('fetch blocked') })
    }
    expect(posted).toHaveLength(2)
    expect(posted[0]).toEqual({
      origin: parentOrigin,
      msg: {
        source: ARTIFACT_BRIDGE_SOURCE,
        token,
        type: 'error',
        message: 'ReferenceError: x is not defined',
        filename: undefined,
        lineno: 7,
        colno: 2,
        stack: undefined,
      },
    })
    expect((posted[1]!.msg as { message: string }).message).toBe(
      'fetch blocked',
    )

    // Foreign-origin message ignored; parent theme applies ONLY --vela-* CSS tokens.
    for (const fn of winListeners.get('message') ?? []) {
      fn({
        source: parentStub,
        origin: 'https://evil.example',
        data: {
          source: ARTIFACT_BRIDGE_SOURCE,
          type: 'theme',
          appearance: 'dark',
          tokens: { '--vela-bg': '#000' },
        },
      })
    }
    expect(props.size).toBe(0)

    for (const fn of winListeners.get('message') ?? []) {
      fn({
        source: parentStub,
        origin: parentOrigin,
        data: {
          source: ARTIFACT_BRIDGE_SOURCE,
          type: 'theme',
          appearance: 'dark',
          tokens: { '--vela-bg': '#111', '--evil': 'red', background: 'blue' },
        },
      })
      fn({
        source: parentStub,
        origin: parentOrigin,
        data: {
          source: ARTIFACT_BRIDGE_SOURCE,
          type: 'pick-mode',
          enabled: true,
        },
      })
    }
    expect(fakeDocument.documentElement.dataset.theme).toBe('dark')
    expect(props.get('--vela-bg')).toBe('#111')
    expect(props.has('--evil')).toBe(false)
    expect(props.has('background')).toBe(false)

    let prevented = false
    for (const fn of docListeners.get('click') ?? []) {
      fn({
        target: new FakeElement(),
        preventDefault: () => {
          prevented = true
        },
        stopPropagation: () => {},
      })
    }
    expect(prevented).toBe(true)
    expect(posted[2]).toEqual({
      origin: parentOrigin,
      msg: {
        source: ARTIFACT_BRIDGE_SOURCE,
        token,
        type: 'pick',
        selector: 'button#save-btn',
        textExcerpt: 'Save changes',
        rect: { x: 10, y: 20, width: 80, height: 32 },
      },
    })

    const doc =
      '<!doctype html><html><head><title>T</title></head><body>Hi</body></html>'
    const injected = injectArtifactBridge(doc, { token, parentOrigin })
    expect(injected).toContain('<head><script data-vela-artifact-bridge="1">')
    expect(injectArtifactBridge(injected, { token, parentOrigin })).toBe(
      injected,
    )
    expect(
      injectArtifactBridge('<div>Bare</div>', { token }).startsWith(
        '<script data-vela-artifact-bridge="1">',
      ),
    ).toBe(true)

    const registry = createArtifactRegistry()
    cleanupCallbacks.push(() => registry.dispose())
    const handler = createArtifactRequestHandler(
      registry,
      createArtifactWorkspaceProxy({}),
      { getParentOrigin: () => parentOrigin },
    )
    const svg = registerInline(
      registry,
      '<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>',
      { language: 'svg' },
    )
    const svgRes = await handler({ method: 'GET', url: svg.url })
    expect(svgRes.headers.get('content-type')).toBe('image/svg+xml')
    expect(await svgRes.text()).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>',
    )
  })
})

describe('checkDesktopSecurity artifact protocol and CSP guards', () => {
  function makeSecurityFixture(
    overrides: Record<string, string | null>,
  ): string {
    const root = makeTempDir('vela-art-sec-')
    const base: Record<string, string | null> = {
      'src/main/index.ts': `
        registerArtifactScheme()
        app.whenReady().then(() => { installArtifactProtocol(session.defaultSession, r, p) })
        new BrowserWindow({ webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true } })
        window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
        window.webContents.on('will-navigate', (e) => e.preventDefault())
        window.webContents.on('will-frame-navigate', (e) => e.preventDefault())
        session.defaultSession.setPermissionRequestHandler((_c, _p, r) => r(false))
      `,
      'src/main/artifacts/protocol.ts': `
        protocol.registerSchemesAsPrivileged([{ scheme: ARTIFACT_SCHEME, privileges: { standard: true, secure: true } }])
        targetSession.protocol.handle(ARTIFACT_SCHEME, handler)
      `,
      'index.html':
        '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\'; frame-src vela-artifact: http://127.0.0.1:*" />',
      'specimen.html':
        '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\'" />',
      'src/preload/index.ts':
        "contextBridge.exposeInMainWorld('vela', { ping: () => true })",
    }
    for (const [rel, content] of Object.entries({ ...base, ...overrides })) {
      if (content === null) continue
      const abs = join(root, rel)
      mkdirSync(path.dirname(abs), { recursive: true })
      writeFileSync(abs, content, 'utf8')
    }
    return root
  }

  test('rejects wildcard frame-src, weakened script-src, late scheme registration, and missing protocol handler', async () => {
    const cases: Array<[Record<string, string | null>, string]> = [
      [
        {
          'index.html':
            '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\'; frame-src *" />',
        },
        'CSP frame-src must not allow wildcards or untrusted origins (*)',
      ],
      [
        {
          'index.html':
            '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\'; frame-src vela-artifact: https:" />',
        },
        'https:',
      ],
      [
        {
          'index.html':
            '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\' vela-artifact:; frame-src vela-artifact:" />',
        },
        "script-src must restrict to 'self'",
      ],
      [
        {
          'index.html':
            '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\'; FRAME-SRC *" />',
        },
        'CSP frame-src must not allow wildcards or untrusted origins (*)',
      ],
      [
        {
          'index.html':
            '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\'; child-src *" />',
        },
        'CSP child-src must not allow wildcards or untrusted origins (*)',
      ],
      [
        {
          'index.html':
            "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'self'; script-src 'self'; script-src-elem 'unsafe-inline'\" />",
        },
        "CSP script-src-elem must restrict to 'self' or 'none'",
      ],
      [
        {
          'index.html':
            "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'self'; script-src 'self'; script-src-attr 'unsafe-inline'\" />",
        },
        "CSP script-src-attr must restrict to 'none'",
      ],
      [
        {
          'src/main/index.ts': `
            registerArtifactScheme()
            app.whenReady().then(() => { installArtifactProtocol(session.defaultSession, r, p) })
            new BrowserWindow({ webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true } })
            window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
            window.webContents.on('will-navigate', (e) => e.preventDefault())
            session.defaultSession.setPermissionRequestHandler((_c, _p, r) => r(false))
          `,
        },
        'will-frame-navigate',
      ],
      [
        {
          'src/main/index.ts': `
            app.whenReady().then(() => { registerArtifactScheme(); installArtifactProtocol(session.defaultSession, r, p) })
            new BrowserWindow({ webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true } })
            window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
            window.webContents.on('will-navigate', (e) => e.preventDefault())
            window.webContents.on('will-frame-navigate', (e) => e.preventDefault())
            session.defaultSession.setPermissionRequestHandler((_c, _p, r) => r(false))
          `,
        },
        'registerArtifactScheme() must be called before app.whenReady()',
      ],
      [
        { 'src/main/artifacts/protocol.ts': null },
        'src/main/artifacts/protocol.ts: missing vela-artifact protocol handler',
      ],
    ]
    for (const [overrides, expected] of cases) {
      const dir = makeSecurityFixture(overrides)
      expect((await checkDesktopSecurity(dir)).join('\n')).toContain(expected)
    }
  })
})
