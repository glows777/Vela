import { withEnvironment } from './build-environment.mjs'
import { daemon } from './vite.daemon.config.mjs'

const version = JSON.parse(daemon.define.__VELA_APP_VERSION__)
const coreVersion = JSON.parse(daemon.define.__VELA_SDK_VERSION__)

// Share the daemon's Node bundle settings and its adjacent WASM and guest assets.
export default withEnvironment({
  define: daemon.define,
  plugins: [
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
      ...daemon.build.rolldownOptions,
      output: {
        ...daemon.build.rolldownOptions.output,
        banner: `${daemon.build.rolldownOptions.output.banner} delete process.env.ELECTRON_RUN_AS_NODE;`,
      },
    },
  },
})
