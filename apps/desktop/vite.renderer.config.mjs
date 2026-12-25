import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  resolve: {
    // Forge preserves symlinks; Bun's isolated dependencies need real package paths.
    preserveSymlinks: false,
    alias: { '@': fileURLToPath(new URL('./src/renderer', import.meta.url)) },
  },
  plugins: [tailwindcss(), react()],
  optimizeDeps: { entries: ['index.html', 'specimen.html'] },
  server: { host: '127.0.0.1' },
  build: {
    // Keep all bundled fonts (including small KaTeX woff2 files) as 'self' assets for font-src 'self' CSP.
    assetsInlineLimit: (filePath) =>
      /\.(?:woff2?|ttf|otf|eot)$/i.test(filePath) ? false : undefined,
    rollupOptions: { input: 'index.html' },
  },
})
