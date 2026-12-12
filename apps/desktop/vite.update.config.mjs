import { withEnvironment } from './build-environment.mjs'
import { main } from './vite.main.config.mjs'

// The outliving Node entry must carry the same release trust anchor as Desktop.
export default withEnvironment({
  define: main.define,
  resolve: main.resolve,
  build: {
    lib: {
      entry: 'src/main/updates/worker.ts',
      fileName: () => 'desktop-update.mjs',
      formats: ['es'],
    },
    rolldownOptions: {
      external: ['node:sqlite'],
      output: {
        ...main.build.rolldownOptions.output,
        codeSplitting: false,
      },
    },
  },
})
