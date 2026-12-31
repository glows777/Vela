import { afterEach, describe, expect, mock, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createLocalExecutionEnv } from '../../../packages/vela/src/driver/execution/local.ts'
import { buildArtifactVendorBundles } from '../scripts/artifact-vendor.mjs'
import { buildArtifactCsp } from '../src/main/artifacts/csp.ts'
import { createArtifactRequestHandler } from '../src/main/artifacts/handler.ts'
import {
  buildArtifactImportMapJson,
  buildCompileErrorModule,
  buildJsxErrorHtml,
  buildJsxRuntimeHtml,
  isJsxArtifactPath,
  isTranspilableModulePath,
  transformJsxSource,
} from '../src/main/artifacts/jsx-transform.ts'
import { createArtifactRegistry } from '../src/main/artifacts/registry.ts'
import {
  ARTIFACT_IMPORT_MAP,
  ARTIFACT_VENDOR_FILES,
  ARTIFACT_VENDOR_MIME,
  type ArtifactVendorFilename,
  ArtifactVendorUnavailableError,
  createArtifactVendorLoader,
  resolveArtifactVendorDirs,
  resolveArtifactVendorFilename,
} from '../src/main/artifacts/vendor.ts'
import {
  ARTIFACT_BRIDGE_SOURCE,
  ARTIFACT_SCHEME,
} from '../src/shared/artifacts.ts'
import { makeLocalWorkspaceResolverDeps } from './support/fixtures.ts'

mock.module('@glows777/vela/internal/driver/execution/local', () => ({
  createLocalExecutionEnv,
}))

const { createArtifactWorkspaceProxy } = await import(
  '../src/main/artifacts/workspace-proxy.ts'
)

const DESKTOP_DIR = resolve(import.meta.dir, '..')
const tempDirs: string[] = []
const cleanupCallbacks: Array<() => void> = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function makeFakeVendorDir(): string {
  const dir = makeTempDir('vela-fake-vendor-')
  const vendorDir = join(dir, 'artifact-vendor')
  mkdirSync(vendorDir, { recursive: true })
  for (const file of ARTIFACT_VENDOR_FILES) {
    writeFileSync(
      join(vendorDir, file),
      `export const __vendor = ${JSON.stringify(file)};\nexport default {};\n`,
      'utf8',
    )
  }
  return dir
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

describe('JSX/TSX sucrase transpilation and importmap shell generation', () => {
  test('compiles TSX and JSX to automatic production ESM with zero unsafe-eval', () => {
    expect(isJsxArtifactPath('index.jsx')).toBe(true)
    expect(isJsxArtifactPath('src/Chart.TSX?v=1')).toBe(true)
    expect(isJsxArtifactPath('src/util.ts')).toBe(false)
    expect(isJsxArtifactPath('index.html')).toBe(false)
    expect(isTranspilableModulePath('src/util.ts')).toBe(true)
    expect(isTranspilableModulePath('src/Card.tsx')).toBe(true)
    expect(isTranspilableModulePath('src/app.js')).toBe(false)

    const tsx = `
      import { useState } from 'react'
      import { Sparkles } from 'lucide-react'
      interface CounterProps { start?: number }
      export default function Counter({ start = 1 }: CounterProps) {
        const [n, setN] = useState<number>(start)
        return <button onClick={() => setN(n + 1)}><Sparkles size={14} /> {n}</button>
      }
    `
    const res = transformJsxSource(tsx, 'Counter.tsx')
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.code).toContain('from "react/jsx-runtime"')
    expect(res.code).toContain("from 'lucide-react'")
    expect(res.code).not.toContain('interface CounterProps')
    expect(res.code).not.toContain('useState<number>')
    expect(res.code).not.toContain('eval(')

    // Verify generated importmap maps all required bare specifiers strictly to /_vendor/*.js.
    const parsedMap = JSON.parse(buildArtifactImportMapJson()) as {
      imports: Record<string, string>
    }
    expect(parsedMap.imports).toEqual(ARTIFACT_IMPORT_MAP)
    for (const target of Object.values(parsedMap.imports)) {
      expect(target.startsWith('/_vendor/')).toBe(true)
      expect(target.endsWith('.js')).toBe(true)
      expect(target).not.toContain('http://')
      expect(target).not.toContain('https://')
    }

    const html = buildJsxRuntimeHtml({
      title: 'Demo <script>alert(1)</script>',
      moduleUrl: '/index.tsx?vela-module=1',
    })
    expect(html).toContain('<script type="importmap">')
    expect(html).toContain('VelaArtifactErrorBoundary')
    expect(html).toContain('React.Suspense')
    expect(html).toContain('componentDidCatch')
    expect(html).toContain("new ErrorEvent('error'")
    expect(html).toContain('--vela-bg')
    expect(html).not.toContain('<title>Demo <script>')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).not.toContain('http://')
    expect(html).not.toContain('https://')

    // Verify component resolution supports React.memo, React.forwardRef, and React.lazy
    // object-valued exports (and prefers default memo over helper function exports).
    const resolverSrcMatch =
      /(const REACT_MEMO_TYPE[\s\S]*?function resolveArtifactComponent\(mod\)[\s\S]*?\n\})/.exec(
        html,
      )
    expect(resolverSrcMatch).not.toBeNull()
    const resolveComponent = new Function(
      'React',
      `${resolverSrcMatch![1]!}\nreturn resolveArtifactComponent`,
    )({
      isValidElement: (v: unknown) =>
        Boolean(
          v &&
            typeof v === 'object' &&
            (v as { $$typeof?: symbol }).$$typeof ===
              Symbol.for('react.transitional.element'),
        ),
    }) as (mod: Record<string, unknown>) => unknown

    const memoComp = { $$typeof: Symbol.for('react.memo'), type: () => null }
    const forwardRefComp = {
      $$typeof: Symbol.for('react.forward_ref'),
      render: () => null,
    }
    const lazyComp = {
      $$typeof: Symbol.for('react.lazy'),
      _payload: null,
    }
    const helperFn = () => 'not a component'
    expect(resolveComponent({ helper: helperFn, default: memoComp })).toBe(
      memoComp,
    )
    expect(resolveComponent({ default: forwardRefComp })).toBe(forwardRefComp)
    expect(resolveComponent({ default: lazyComp })).toBe(lazyComp)
    expect(resolveComponent({ App: memoComp })).toBe(memoComp)
    expect(resolveComponent({ Card: forwardRefComp })).toBe(forwardRefComp)
    expect(resolveComponent({ data: { plain: true } })).toBeNull()
  })

  test('renders graceful escaped compile-error HTML that dispatches ErrorEvent to the Slice 1 bridge', () => {
    const broken = 'export default function Bad() { return <div><span></div> }'
    const failed = transformJsxSource(broken, 'Bad.tsx')
    expect(failed.ok).toBe(false)
    if (failed.ok) return
    expect(failed.filePath).toBe('Bad.tsx')
    expect(failed.line).toBe(1)

    const errorHtml = buildJsxErrorHtml({
      ...failed,
      title: 'Broken </script><img src=x>',
    })
    expect(errorHtml).toContain('JSX/TSX compile error')
    expect(errorHtml).toContain('Bad.tsx:1')
    expect(errorHtml).not.toContain('</script><img src=x>')
    expect(errorHtml).toContain('&lt;/script&gt;&lt;img src=x&gt;')

    // Execute the inline error-reporting script to verify ErrorEvent payload reaches listeners.
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(errorHtml)
    expect(scriptMatch).not.toBeNull()
    const dispatched: Array<{ type: string; init: Record<string, unknown> }> =
      []
    class FakeErrorEvent {
      type: string
      init: Record<string, unknown>
      constructor(type: string, init: Record<string, unknown>) {
        this.type = type
        this.init = init
      }
    }
    const fakeWindow = {
      dispatchEvent(ev: { type: string; init: Record<string, unknown> }) {
        dispatched.push(ev)
      },
    }
    new Function('window', 'ErrorEvent', scriptMatch![1]!)(
      fakeWindow,
      FakeErrorEvent,
    )
    expect(dispatched).toHaveLength(1)
    expect(dispatched[0]!.type).toBe('error')
    expect(dispatched[0]!.init.filename).toBe('Bad.tsx')
    expect(dispatched[0]!.init.lineno).toBe(1)
    expect(String(dispatched[0]!.init.message)).toContain('Unexpected token')

    // Subresource compile error module throws cleanly with exact SyntaxError message.
    const errMod = buildCompileErrorModule(failed)
    expect(() => new Function(errMod)()).toThrow(SyntaxError)
  })
})

describe('vela-artifact:// JSX/TSX protocol serving, _vendor/* allowlist, and CSP parity', () => {
  test('serves inline TSX shell, transpiled module, companion TSX asset, and compile-error HTML with uniform strict CSP', async () => {
    const fakeMainDir = makeFakeVendorDir()
    const registry = createArtifactRegistry()
    cleanupCallbacks.push(() => registry.dispose())
    const handler = createArtifactRequestHandler(
      registry,
      createArtifactWorkspaceProxy({}),
      { mainDir: fakeMainDir, getParentOrigin: () => 'http://localhost:5173' },
    )

    const valid = registry.register({
      scope: 'session:jsx',
      title: 'Metric Card',
      source: {
        kind: 'inline',
        messageId: 'm1',
        blockIndex: 0,
        language: 'tsx',
      },
      content: `
        import { Badge } from './Badge.tsx'
        export default function Card() { return <Badge label="OK" /> }
      `,
      assets: {
        'Badge.tsx':
          'export function Badge({ label }: { label: string }) { return <span>{label}</span> }',
      },
    })

    // Top-level entry returns HTML shell with Slice 1 bridge + importmap + strict CSP.
    const shellRes = await handler({ method: 'GET', url: valid.url })
    expect(shellRes.status).toBe(200)
    expect(shellRes.headers.get('content-type')).toBe(
      'text/html; charset=utf-8',
    )
    expectUniformStrictHeaders(shellRes, false)
    const shellBody = await shellRes.text()
    expect(shellBody).toContain('data-vela-artifact-bridge="1"')
    expect(shellBody).toContain('<script type="importmap">')
    expect(shellBody).toContain('/index.tsx?vela-module=1')
    expect(shellBody).toContain(ARTIFACT_BRIDGE_SOURCE)

    // `?vela-module=1` returns transpiled ESM with strict JS MIME and NO bridge injection.
    const modRes = await handler({
      method: 'GET',
      url: `${valid.origin}/index.tsx?vela-module=1`,
    })
    expect(modRes.status).toBe(200)
    expect(modRes.headers.get('content-type')).toBe(ARTIFACT_VENDOR_MIME)
    expectUniformStrictHeaders(modRes, false)
    const modBody = await modRes.text()
    expect(modBody).toContain('from "react/jsx-runtime"')
    expect(modBody).toContain("from './Badge.tsx'")
    expect(modBody).not.toContain('data-vela-artifact-bridge')

    // Companion `.tsx` subresource transpiles automatically to ESM.
    const subRes = await handler({
      method: 'GET',
      url: `${valid.origin}/Badge.tsx`,
    })
    expect(subRes.status).toBe(200)
    expect(subRes.headers.get('content-type')).toBe(ARTIFACT_VENDOR_MIME)
    expectUniformStrictHeaders(subRes, false)
    const subBody = await subRes.text()
    expect(subBody).toContain('export function Badge')
    expect(subBody).not.toContain('{ label: string }')

    // Broken TSX inline entry returns graceful error HTML + Slice 1 bridge + strict CSP.
    const broken = registry.register({
      scope: 'session:jsx',
      title: 'Broken Widget',
      source: {
        kind: 'inline',
        messageId: 'm2',
        blockIndex: 0,
        language: 'tsx',
      },
      content: 'export default function Broken() { return <div><span></div> }',
    })
    const errRes = await handler({ method: 'GET', url: broken.url })
    expect(errRes.status).toBe(200)
    expect(errRes.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expectUniformStrictHeaders(errRes, false)
    const errBody = await errRes.text()
    expect(errBody).toContain('data-vela-artifact-bridge="1"')
    expect(errBody).toContain('JSX/TSX compile error')
    expect(errBody).toContain('index.tsx:1')

    // Per-token allowNetwork propagates identically to HTML shell and _vendor/* JS.
    registry.setNetwork(valid.token, true)
    const netHtml = await handler({ method: 'GET', url: valid.url })
    const netVendor = await handler({
      method: 'GET',
      url: `${valid.origin}/_vendor/react.js`,
    })
    expectUniformStrictHeaders(netHtml, true)
    expectUniformStrictHeaders(netVendor, true)
    // Sibling broken token stays strictly offline.
    expectUniformStrictHeaders(
      await handler({
        method: 'GET',
        url: `${broken.origin}/_vendor/react.js`,
      }),
      false,
    )
  })

  test('enforces _vendor/* fixed allowlist, blocks traversal/shadowing/unknown tokens, and handles workspace TSX', async () => {
    const fakeMainDir = makeFakeVendorDir()
    const repo = makeTempDir('vela-jsx-ws-')
    mkdirSync(join(repo, 'src/components'), { recursive: true })
    mkdirSync(join(repo, '_vendor'), { recursive: true })
    writeFileSync(
      join(repo, '_vendor/react.js'),
      'export const hijacked = true;\n',
    )
    writeFileSync(join(repo, '_vendor/evil.js'), 'export const evil = true;\n')
    writeFileSync(
      join(repo, 'src/components/Demo.tsx'),
      `import { fmt } from './fmt.ts'\nexport default function Demo() { return <div>{fmt(42)}</div> }\n`,
    )
    writeFileSync(
      join(repo, 'src/components/fmt.ts'),
      'export function fmt(n: number): string { return "#" + String(n) }\n',
    )

    const registry = createArtifactRegistry()
    cleanupCallbacks.push(() => registry.dispose())
    const handler = createArtifactRequestHandler(
      registry,
      createArtifactWorkspaceProxy(
        makeLocalWorkspaceResolverDeps(repo, 'local-1'),
      ),
      { mainDir: fakeMainDir },
    )
    const ws = registry.register({
      scope: 'session:ws-jsx',
      source: {
        kind: 'workspace',
        target: { kind: 'herdr', address: 'local-1' },
        path: 'src/components/Demo.tsx',
      },
    })

    // Workspace TSX root `/` and direct entry URL both serve HTML shell with root-absolute moduleUrl.
    for (const entryUrl of [`${ws.origin}/`, ws.url]) {
      const res = await handler({ method: 'GET', url: entryUrl })
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
      expectUniformStrictHeaders(res, false)
      expect(await res.text()).toContain(
        '/src/components/Demo.tsx?vela-module=1',
      )
    }

    // Workspace TSX module and imported `.ts` helper both transpile cleanly.
    const wsMod = await handler({
      method: 'GET',
      url: `${ws.origin}/src/components/Demo.tsx?vela-module=1`,
    })
    expect(wsMod.status).toBe(200)
    expect(wsMod.headers.get('content-type')).toBe(ARTIFACT_VENDOR_MIME)
    expect(await wsMod.text()).toContain('from "react/jsx-runtime"')

    const helperRes = await handler({
      method: 'GET',
      url: `${ws.origin}/src/components/fmt.ts`,
    })
    expect(helperRes.status).toBe(200)
    expect(helperRes.headers.get('content-type')).toBe(ARTIFACT_VENDOR_MIME)
    const helperBody = await helperRes.text()
    expect(helperBody).toContain('export function fmt(n)')
    expect(helperBody).not.toContain(': number')

    // All 5 allowlisted _vendor/* files serve trusted vendor bytes (workspace `_vendor/react.js` cannot shadow).
    for (const file of ARTIFACT_VENDOR_FILES) {
      expect(resolveArtifactVendorFilename(`_vendor/${file}`)).toBe(file)
      const res = await handler({
        method: 'GET',
        url: `${ws.origin}/_vendor/${file}`,
      })
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe(ARTIFACT_VENDOR_MIME)
      expectUniformStrictHeaders(res, false)
      const body = await res.text()
      expect(body).toContain(JSON.stringify(file))
      expect(body).not.toContain('hijacked')

      const headRes = await handler({
        method: 'HEAD',
        url: `${ws.origin}/_vendor/${file}`,
      })
      expect(headRes.status).toBe(200)
      expect(await headRes.text()).toBe('')
      expectUniformStrictHeaders(headRes, false)
    }

    // Non-allowlisted vendor paths return 404 (never fall through to workspace `_vendor/evil.js`).
    for (const badVendorPath of [
      '_vendor',
      '_vendor/evil.js',
      '_vendor/react.js.map',
      '_vendor/sub/react.js',
    ]) {
      expect(resolveArtifactVendorFilename(badVendorPath)).toBeNull()
      const res = await handler({
        method: 'GET',
        url: `${ws.origin}/${badVendorPath}`,
      })
      expect(res.status).toBe(404)
      expectUniformStrictHeaders(res, false)
    }

    // Traversal attempts targeting `_vendor/` return 403 with strict CSP.
    for (const traversalUrl of [
      `${ws.origin}/_vendor/../package.json`,
      `${ws.origin}/_vendor/%2e%2e/package.json`,
      `${ws.origin}/_vendor/..%5cpackage.json`,
      `${ws.origin}/_vendor/react.js%00.txt`,
    ]) {
      const res = await handler({ method: 'GET', url: traversalUrl })
      expect(res.status).toBe(403)
      expectUniformStrictHeaders(res, false)
    }

    // Unknown token cannot fetch `_vendor/react.js`.
    const unauthVendor = await handler({
      method: 'GET',
      url: `${ARTIFACT_SCHEME}://${'f'.repeat(32)}/_vendor/react.js`,
    })
    expect(unauthVendor.status).toBe(404)
    expectUniformStrictHeaders(unauthVendor, false)

    // Missing vendor bundle on disk fails loudly with 503 + strict CSP.
    const emptyMainDir = makeTempDir('vela-empty-vendor-')
    const missingHandler = createArtifactRequestHandler(
      registry,
      createArtifactWorkspaceProxy({}),
      { mainDir: emptyMainDir },
    )
    const missingRes = await missingHandler({
      method: 'GET',
      url: `${ws.origin}/_vendor/react.js`,
    })
    expect(missingRes.status).toBe(503)
    expectUniformStrictHeaders(missingRes, false)
  })
})

describe('real offline ESM vendor build and packaged asset resolution', () => {
  test('builds all 5 real browser ESM vendor bundles sharing one React singleton with zero require() and loads from packaged mainDir', async () => {
    const bundles = (await buildArtifactVendorBundles({
      desktopDir: DESKTOP_DIR,
      minify: false,
      useCache: false,
    })) as Map<ArtifactVendorFilename, Uint8Array>

    expect([...bundles.keys()].sort()).toEqual(
      [...ARTIFACT_VENDOR_FILES].sort(),
    )

    // Write bundles into a simulated packaged `app.asar/.vite/build/artifact-vendor` layout.
    const packagedMainDir = makeTempDir('vela-packaged-main-')
    const vendorOutDir = join(packagedMainDir, 'artifact-vendor')
    mkdirSync(vendorOutDir, { recursive: true })
    for (const [name, bytes] of bundles) {
      expect(bytes.byteLength).toBeGreaterThan(200)
      const text = Buffer.from(bytes).toString('utf8')
      // Browser ESM must never contain CJS runtime require() shims or unreplaced NODE_ENV.
      expect(text).not.toContain('__require(')
      expect(text).not.toContain('process.env.NODE_ENV')
      writeFileSync(join(vendorOutDir, name), bytes)
    }

    const reactCode = Buffer.from(bundles.get('react.js')!).toString('utf8')
    const jsxCode = Buffer.from(bundles.get('react-jsx-runtime.js')!).toString(
      'utf8',
    )
    const reactDomCode = Buffer.from(bundles.get('react-dom.js')!).toString(
      'utf8',
    )
    const reactDomClientCode = Buffer.from(
      bundles.get('react-dom-client.js')!,
    ).toString('utf8')
    const lucideCode = Buffer.from(bundles.get('lucide-react.js')!).toString(
      'utf8',
    )

    // Verify named ESM exports and shared singleton bare imports.
    expect(reactCode).toContain('useState')
    expect(reactCode).toContain('createElement')
    expect(jsxCode).toContain('jsx')
    expect(jsxCode).toContain('jsxs')
    expect(jsxCode).toContain('Fragment')
    expect(reactDomCode).toContain('from "react"')
    expect(reactDomCode).toContain('createPortal')
    expect(reactDomClientCode).toContain('from "react"')
    expect(reactDomClientCode).toContain('from "react-dom"')
    expect(reactDomClientCode).toContain('createRoot')
    expect(lucideCode).toContain('from "react"')
    expect(lucideCode).toContain('Sparkles')

    // Verify packaged mainDir resolution order, caching, error path, and clean dispose().
    const dirs = resolveArtifactVendorDirs({ mainDir: packagedMainDir })
    expect(dirs[0]).toBe(vendorOutDir)

    const loader = createArtifactVendorLoader({ mainDir: packagedMainDir })
    cleanupCallbacks.push(() => loader.dispose())
    const loaded1 = loader.load('react.js')
    const loaded2 = loader.load('react.js')
    expect(loaded1).toBe(loaded2)
    expect(loaded1).toEqual(bundles.get('react.js')!)

    loader.dispose()
    const missingLoader = createArtifactVendorLoader({
      vendorDirs: [makeTempDir('vela-no-vendor-')],
    })
    expect(() => missingLoader.load('react.js')).toThrow(
      ArtifactVendorUnavailableError,
    )
  })
})
