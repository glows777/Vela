import { rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { build, createServer } from 'vite'

const root = process.argv[2]
if (!root) {
  console.error('Expected desktop root path as argv[2]')
  process.exit(1)
}

const req = createRequire(join(root, 'package.json'))
const electronPath = String(req('electron'))
const forge = req('./forge.config.cjs')
const vitePlugin = forge.plugins.find(
  (plugin) => plugin.name === 'vite' && plugin.config,
)
if (!vitePlugin?.config) {
  throw new Error('Missing VitePlugin configuration in forge.config.cjs')
}

const pluginViteDir = join(root, 'node_modules/@electron-forge/plugin-vite')
const { default: ViteConfigGenerator } = await import(
  join(pluginViteDir, 'dist/ViteConfig.js')
)
const { viteDevServerUrls } = await import(
  join(pluginViteDir, 'dist/config/vite.base.config.js')
)

await rm(join(root, '.vite'), { recursive: true, force: true })
const generator = new ViteConfigGenerator(vitePlugin.config, root, false)

const servers = []
const shutdown = async (code = 0) => {
  await Promise.all(servers.map((server) => server.close().catch(() => {})))
  process.exit(code)
}
process.once('SIGTERM', () => {
  void shutdown(0)
})
process.once('SIGINT', () => {
  void shutdown(0)
})

try {
  const rendererConfigs = await generator.getRendererConfig()
  for (const rendererConfig of rendererConfigs) {
    const server = await createServer({
      configFile: false,
      logLevel: 'error',
      ...rendererConfig,
      server: {
        ...rendererConfig.server,
        host: '127.0.0.1',
        port: 0,
        strictPort: false,
      },
    })
    await server.listen()
    servers.push(server)
  }

  const devServerUrl = viteDevServerUrls.MAIN_WINDOW_VITE_DEV_SERVER_URL
  if (!devServerUrl) {
    throw new Error(
      'Vite renderer dev server started without publishing MAIN_WINDOW_VITE_DEV_SERVER_URL',
    )
  }

  const buildConfigs = await generator.getBuildConfigs()
  // Build `main` after the parallel batch so `main` and `daemon` never race on `photon_rs_bg.wasm`.
  const [mainConfig, ...otherConfigs] = buildConfigs
  await Promise.all(
    otherConfigs.map((cfg) =>
      build({
        configFile: false,
        logLevel: 'error',
        clearScreen: false,
        ...cfg,
        build: { ...cfg.build, watch: null },
      }),
    ),
  )
  if (mainConfig) {
    await build({
      configFile: false,
      logLevel: 'error',
      clearScreen: false,
      ...mainConfig,
      build: { ...mainConfig.build, watch: null },
    })
  }

  process.stdout.write(
    `READY ${JSON.stringify({ electronPath, devServerUrl })}\n`,
  )
} catch (error) {
  console.error(error)
  await shutdown(1)
}
