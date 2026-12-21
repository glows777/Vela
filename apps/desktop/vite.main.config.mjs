import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { builtinModules, createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build as viteBuild } from 'vite'
import { withEnvironment } from './build-environment.mjs'
import { buildArtifactVendorBundles } from './scripts/artifact-vendor.mjs'

const require = createRequire(import.meta.url)
const desktopDir = dirname(fileURLToPath(import.meta.url))
const velaDesktopVersion = JSON.parse(
  readFileSync(join(desktopDir, 'package.json'), 'utf8'),
).version
const velaSdkVersion = JSON.parse(
  readFileSync(join(desktopDir, '../../packages/vela/package.json'), 'utf8'),
).version
const photonWasm = join(
  dirname(require.resolve('@silvia-odwyer/photon-node')),
  'photon_rs_bg.wasm',
)
const quickjsWasm = require.resolve(
  '@jitl/quickjs-ng-wasmfile-release-sync/wasm',
)
const nodeExternals = [
  ...builtinModules,
  ...builtinModules.map((mod) => `node:${mod}`),
]

export const main = {
  resolve: {
    alias: {
      '@glows777/vela/internal/desktop-installation': join(
        desktopDir,
        '../../packages/vela/dist/shared/desktop-installation.js',
      ),
      '@glows777/vela/internal': join(desktopDir, '../../packages/vela/dist'),
    },
  },
  define: {
    __VELA_APP_VERSION__: JSON.stringify(velaDesktopVersion),
    __VELA_DESKTOP_UPDATE_PUBLIC_KEY__: JSON.stringify(
      process.env.VELA_DESKTOP_UPDATE_PUBLIC_KEY ?? '',
    ),
    __VELA_DESKTOP_MAC_SIGNING__: JSON.stringify(
      process.env.VELA_DESKTOP_MAC_SIGNING ?? 'developer-id',
    ),
    __VELA_SDK_VERSION__: JSON.stringify(velaSdkVersion),
  },
  plugins: [
    {
      name: 'photon-wasm',
      apply: 'build',
      buildStart() {
        // Photon resolves this file beside its emitted JS at runtime.
        this.emitFile({
          type: 'asset',
          fileName: 'photon_rs_bg.wasm',
          source: readFileSync(photonWasm),
        })
      },
    },
    {
      name: 'quickjs-ng-wasm',
      apply: 'build',
      buildStart() {
        // QuickJS-NG WASM binary loaded offline by the Intelligent UI worker.
        this.emitFile({
          type: 'asset',
          fileName: 'quickjs-ng.wasm',
          source: readFileSync(quickjsWasm),
        })
      },
    },
    {
      name: 'intelligent-ui-worker',
      apply: 'build',
      async buildStart() {
        // Standalone Worker bundle unpacked beside quickjs-ng.wasm in dev and ASAR builds.
        const outDir = mkdtempSync(join(tmpdir(), 'vela-iui-worker-'))
        try {
          await viteBuild({
            root: desktopDir,
            configFile: false,
            logLevel: 'silent',
            resolve: {
              conditions: ['node', 'module', 'import', 'default'],
            },
            build: {
              outDir,
              emptyOutDir: false,
              target: 'node22',
              lib: {
                entry: join(
                  desktopDir,
                  'src/main/intelligent-ui/sandbox-worker.ts',
                ),
                fileName: () => 'intelligent-ui-worker.mjs',
                formats: ['es'],
              },
              rolldownOptions: {
                external: nodeExternals,
                output: {
                  codeSplitting: false,
                  banner:
                    "import { createRequire as __nodeCreateRequire } from 'node:module'; import { fileURLToPath as __nodeFileURLToPath } from 'node:url'; import { dirname as __nodeDirname } from 'node:path'; const require = __nodeCreateRequire(import.meta.url); const __filename = __nodeFileURLToPath(import.meta.url); const __dirname = __nodeDirname(__filename);",
                },
              },
            },
          })
          this.emitFile({
            type: 'asset',
            fileName: 'intelligent-ui-worker.mjs',
            source: readFileSync(join(outDir, 'intelligent-ui-worker.mjs')),
          })
        } finally {
          rmSync(outDir, { recursive: true, force: true })
        }
      },
    },
    {
      name: 'notification-hud-icons',
      apply: 'build',
      buildStart() {
        // Inline brand icons for the floating Alert HUD beside main.mjs in dev and ASAR builds.
        const hudAssets = [
          ['hud-icons/antigravity.svg', 'src/assets/agents/antigravity.svg'],
          ['hud-icons/claude.svg', 'src/assets/agents/claude.svg'],
          ['hud-icons/codex.svg', 'src/assets/agents/codex.svg'],
          ['hud-icons/pi.svg', 'src/assets/agents/pi.svg'],
          ['hud-icons/vela-icon-180.png', 'src/assets/vela-icon-180.png'],
        ]
        for (const [fileName, relSource] of hudAssets) {
          this.emitFile({
            type: 'asset',
            fileName,
            source: readFileSync(join(desktopDir, relSource)),
          })
        }
      },
    },
    {
      name: 'artifact-vendor-esm',
      apply: 'build',
      async buildStart() {
        // Offline browser ESM bundles for vela-artifact:// JSX/TSX previews (dev + ASAR).
        const bundles = await buildArtifactVendorBundles({ desktopDir })
        for (const [name, bytes] of bundles) {
          this.emitFile({
            type: 'asset',
            fileName: `artifact-vendor/${name}`,
            source: bytes,
          })
        }
      },
    },
  ],
  build: {
    lib: {
      entry: 'src/main/index.ts',
      fileName: () => 'main.mjs',
      formats: ['es'],
    },
    rolldownOptions: {
      // Node 22.18 omits scheme-only `node:sqlite` from `builtinModules`, so Forge's default
      // externals miss it and Vite replaces it with a browser-compatibility stub in CI.
      // `bufferutil` and `utf-8-validate` are optional native peer deps probed dynamically by `ws`.
      external: ['node:sqlite', 'bufferutil', 'utf-8-validate'],
      output: {
        // Extension factories use their names to select configuration.
        keepNames: true,
        banner:
          "import { createRequire as __nodeCreateRequire } from 'node:module'; import { fileURLToPath as __nodeFileURLToPath } from 'node:url'; import { dirname as __nodeDirname } from 'node:path'; const require = __nodeCreateRequire(import.meta.url); const __filename = __nodeFileURLToPath(import.meta.url); const __dirname = __nodeDirname(__filename);",
      },
    },
  },
}
export default withEnvironment(main)
