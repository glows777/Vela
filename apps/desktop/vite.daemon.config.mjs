import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withEnvironment } from './build-environment.mjs'

const require = createRequire(import.meta.url)
const velaPackageJson = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../packages/vela/package.json',
)
const velaSdkVersion = JSON.parse(readFileSync(velaPackageJson, 'utf8')).version
const photonWasm = join(
  dirname(require.resolve('@silvia-odwyer/photon-node')),
  'photon_rs_bg.wasm',
)
const dockerGuest = join(
  dirname(velaPackageJson),
  'dist',
  'docker',
  'guest.cjs',
)

export const daemon = {
  resolve: {
    alias: {
      '@glows777/vela/internal': join(dirname(velaPackageJson), 'dist'),
    },
  },
  define: {
    __VELA_SDK_VERSION__: JSON.stringify(velaSdkVersion),
    __VELA_APP_VERSION__: JSON.stringify(
      JSON.parse(
        readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
      ).version,
    ),
  },
  plugins: [
    {
      name: 'local-agents',
      apply: 'build',
      buildStart() {
        const root = dirname(velaPackageJson)
        for (const file of [
          'dist/agents/claude-agent-acp.mjs',
          'dist/agents/codex-acp.mjs',
          'dist/agents/NOTICE.txt',
          'pi/runtime-control.mjs',
        ]) {
          this.emitFile({
            type: 'asset',
            fileName: `agents/${basename(file)}`,
            source: readFileSync(join(root, file)),
          })
        }
      },
    },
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
      name: 'docker-guest',
      apply: 'build',
      buildStart() {
        // Docker environments load guest.cjs from the unpacked daemon build directory.
        this.emitFile({
          type: 'asset',
          fileName: 'guest.cjs',
          source: readFileSync(dockerGuest),
        })
      },
    },
  ],
  build: {
    lib: {
      entry: 'src/main/daemon.ts',
      fileName: () => 'daemon.mjs',
      formats: ['es'],
    },
    rolldownOptions: {
      // Node 22.18 omits scheme-only `node:sqlite` from `builtinModules`, so Forge's default
      // externals miss it and Vite replaces it with a browser-compatibility stub in CI.
      external: ['node:sqlite'],
      output: {
        // Unpacked daemon.mjs executes directly via ELECTRON_RUN_AS_NODE=1 outside app.asar,
        // so all JS chunks and dynamic imports must stay inline in this single file.
        inlineDynamicImports: true,
        // Extension factories use their names to select configuration.
        keepNames: true,
        banner:
          "import { createRequire as __nodeCreateRequire } from 'node:module'; import { fileURLToPath as __nodeFileURLToPath } from 'node:url'; import { dirname as __nodeDirname } from 'node:path'; const require = __nodeCreateRequire(import.meta.url); const __filename = __nodeFileURLToPath(import.meta.url); const __dirname = __nodeDirname(__filename);",
      },
    },
  },
}
export default withEnvironment(daemon)
