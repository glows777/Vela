import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withEnvironment } from './build-environment.mjs'

const require = createRequire(import.meta.url)
const velaPackageJson = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../packages/vela/package.json',
)
const coreVersion = JSON.parse(readFileSync(velaPackageJson, 'utf8')).version
const version = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
).version
const photonWasm = join(
  dirname(require.resolve('@silvia-odwyer/photon-node')),
  'photon_rs_bg.wasm',
)

// Bundle the standalone CLI and its adjacent Photon WASM + Desktop version metadata.
export default withEnvironment({
  resolve: {
    alias: {
      '@glows777/vela/internal': join(dirname(velaPackageJson), 'dist'),
    },
  },
  define: {
    __VELA_SDK_VERSION__: JSON.stringify(coreVersion),
    __VELA_APP_VERSION__: JSON.stringify(version),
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
      name: 'desktop-versions',
      buildStart() {
        this.emitFile({
          type: 'asset',
          fileName: 'desktop.json',
          source: JSON.stringify({ version, coreVersion }),
        })
      },
    },
  ],
  build: {
    lib: {
      entry: '../../packages/vela/dist/cli/main.js',
      fileName: () => 'cli.mjs',
      formats: ['es'],
    },
    rolldownOptions: {
      // Node 22.18 omits scheme-only `node:sqlite` from `builtinModules`, so Forge's default
      // externals miss it and Vite replaces it with a browser-compatibility stub in CI.
      external: ['node:sqlite'],
      output: {
        // Unpacked cli.mjs executes directly via ELECTRON_RUN_AS_NODE=1 outside app.asar,
        // so all JS chunks and dynamic imports must stay inline in this single file.
        inlineDynamicImports: true,
        // Extension factories use their names to select configuration.
        keepNames: true,
        banner:
          "import { createRequire as __nodeCreateRequire } from 'node:module'; import { fileURLToPath as __nodeFileURLToPath } from 'node:url'; import { dirname as __nodeDirname } from 'node:path'; const require = __nodeCreateRequire(import.meta.url); const __filename = __nodeFileURLToPath(import.meta.url); const __dirname = __nodeDirname(__filename); delete process.env.ELECTRON_RUN_AS_NODE;",
      },
    },
  },
})
