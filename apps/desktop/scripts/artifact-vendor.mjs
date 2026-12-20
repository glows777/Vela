/**
 * Builds self-contained offline browser ESM vendor modules for `vela-artifact://`
 * JSX/TSX previews using the React 19 and lucide-react packages already installed
 * in `apps/desktop`. All 5 modules share a single `react` / `react-dom` singleton
 * via `<script type="importmap">` with zero CJS `require()` calls and zero CDN fetches.
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'vite'

export const ARTIFACT_VENDOR_FILES = [
  'react.js',
  'react-jsx-runtime.js',
  'react-dom.js',
  'react-dom-client.js',
  'lucide-react.js',
]

const VALID_IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/
const EXT_BRIDGE_PREFIX = '\0vela-artifact-ext:'

/** In-process build cache keyed by desktopDir + minify so dev rebuilds stay instant. */
const buildCache = new Map()

function buildCjsProxyEntry(desktopRequire, pkgName) {
  const loaded = desktopRequire(pkgName)
  const keys = Object.keys(loaded).filter(
    (key) => key !== 'default' && VALID_IDENTIFIER_RE.test(key),
  )
  const namedExports = keys
    .map((key) => `export const ${key} = __mod.${key};`)
    .join('\n')
  return `import __mod from ${JSON.stringify(pkgName)};\nexport default __mod;\n${namedExports}\n`
}

/**
 * Compiles all 5 offline browser ESM vendor bundles and returns a Map of
 * filename -> Uint8Array (e.g. `react.js`, `lucide-react.js`).
 */
export async function buildArtifactVendorBundles({
  desktopDir,
  minify = true,
  useCache = true,
}) {
  const cacheKey = `${desktopDir}\0${minify ? 'min' : 'raw'}`
  if (useCache && buildCache.has(cacheKey)) {
    return buildCache.get(cacheKey)
  }

  const desktopRequire = createRequire(join(desktopDir, 'package.json'))
  const specs = [
    {
      name: 'react',
      code: buildCjsProxyEntry(desktopRequire, 'react'),
      external: [],
    },
    {
      name: 'react-jsx-runtime',
      code: buildCjsProxyEntry(desktopRequire, 'react/jsx-runtime'),
      external: ['react'],
    },
    {
      name: 'react-dom',
      code: buildCjsProxyEntry(desktopRequire, 'react-dom'),
      external: ['react'],
    },
    {
      name: 'react-dom-client',
      code: buildCjsProxyEntry(desktopRequire, 'react-dom/client'),
      external: ['react', 'react-dom'],
    },
    {
      name: 'lucide-react',
      code: "export * from 'lucide-react';",
      external: ['react'],
    },
  ]

  const outDir = mkdtempSync(join(tmpdir(), 'vela-artifact-vendor-'))
  try {
    const result = new Map()
    for (const spec of specs) {
      const entryId = `\0vela-artifact-entry:${spec.name}`
      const extSet = new Set(spec.external)
      await build({
        root: desktopDir,
        configFile: false,
        logLevel: 'silent',
        define: {
          'process.env.NODE_ENV': JSON.stringify('production'),
        },
        plugins: [
          {
            name: 'vela-artifact-vendor-bridge',
            enforce: 'pre',
            resolveId(id, importer) {
              if (
                id.endsWith(`/${spec.name}-entry`) ||
                id === `${spec.name}-entry`
              ) {
                return entryId
              }
              if (
                extSet.has(id) &&
                importer &&
                !importer.startsWith(EXT_BRIDGE_PREFIX)
              ) {
                return `${EXT_BRIDGE_PREFIX}${id}`
              }
              return null
            },
            load(id) {
              if (id === entryId) return spec.code
              if (id.startsWith(EXT_BRIDGE_PREFIX)) {
                const pkg = id.slice(EXT_BRIDGE_PREFIX.length)
                return `import __d from ${JSON.stringify(pkg)}; export default __d; export * from ${JSON.stringify(pkg)};`
              }
              return null
            },
          },
        ],
        build: {
          outDir,
          emptyOutDir: false,
          minify,
          target: 'es2022',
          lib: {
            entry: `${spec.name}-entry`,
            formats: ['es'],
            fileName: () => `${spec.name}.js`,
          },
          rolldownOptions: {
            external: (id, importer) =>
              extSet.has(id) &&
              Boolean(importer?.startsWith(EXT_BRIDGE_PREFIX)),
          },
        },
      })

      const fileName = `${spec.name}.js`
      const buf = readFileSync(join(outDir, fileName))
      result.set(
        fileName,
        new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
      )
    }

    if (useCache) buildCache.set(cacheKey, result)
    return result
  } finally {
    rmSync(outDir, { recursive: true, force: true })
  }
}
