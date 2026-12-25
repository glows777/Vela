import { basename, extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const PROBE_TARGETS = [
  { suffix: 'src/renderer/app.tsx', name: 'App' },
  { suffix: 'src/renderer/frame/sidebar.tsx', name: 'Sidebar' },
  { suffix: 'src/renderer/frame/header-bar.tsx', name: 'HeaderBar' },
  { suffix: 'src/renderer/home/home.tsx', name: 'Home' },
  { suffix: 'src/renderer/project/project-page.tsx', name: 'ProjectPage' },
  { suffix: 'src/renderer/session/session-view.tsx', name: 'SessionView' },
  {
    suffix: 'src/renderer/frame/app-palette.ts',
    name: 'buildAppPaletteItems',
  },
  { suffix: 'src/renderer/format.ts', name: 'visibleMessages' },
]

function scalingProbePlugin() {
  return {
    name: 'scaling-probe',
    enforce: 'pre',
    transform(code, id) {
      const cleanId = id.split('?', 1)[0].replaceAll('\\', '/')
      if (!/\.(?:ts|tsx)$/.test(cleanId)) return undefined
      const target = PROBE_TARGETS.find((item) => cleanId.endsWith(item.suffix))
      if (!target) return undefined
      const marker = `export function ${target.name}(`
      if (!code.includes(marker)) {
        throw new Error(`Missing ${marker} in ${cleanId}`)
      }
      const renamed = code.replace(marker, `function __orig_${target.name}(`)
      const wrapper = `\nexport function ${target.name}(...args: Parameters<typeof __orig_${target.name}>) { (globalThis as { __scalingProbe?: { hit: (k: string, a: unknown[]) => void } }).__scalingProbe?.hit(${JSON.stringify(target.name)}, args); return __orig_${target.name}(...args) }\n`
      return { code: renamed + wrapper, map: null }
    },
  }
}

export default defineConfig(({ mode }) => {
  const entry = process.env.VELA_TEST_ENTRY ?? 'src/renderer/main.tsx'
  const outName = process.env.VELA_TEST_NAME ?? basename(entry, extname(entry))
  const nodeEnv = mode === 'development' ? 'development' : 'production'

  return {
    base: './',
    define: { 'process.env.NODE_ENV': JSON.stringify(nodeEnv) },
    resolve: {
      preserveSymlinks: false,
      alias: { '@': fileURLToPath(new URL('./src/renderer', import.meta.url)) },
    },
    plugins: [
      tailwindcss(),
      react(),
      ...(process.env.VELA_SCALING_PROBE === '1' ? [scalingProbePlugin()] : []),
    ],
    build: {
      emptyOutDir: false,
      cssCodeSplit: false,
      minify: nodeEnv === 'production',
      assetsInlineLimit: (filePath) =>
        /\.(?:woff2?|ttf|otf|eot)$/i.test(filePath) ? false : undefined,
      rolldownOptions: {
        input: entry,
        output: {
          format: 'iife',
          codeSplitting: false,
          entryFileNames: `${outName}.js`,
          assetFileNames: (info) =>
            info.names?.[0]?.endsWith('.css')
              ? `${outName}.css`
              : 'assets/[name]-[hash][extname]',
        },
      },
    },
  }
})
