const { VitePlugin } = require('@electron-forge/plugin-vite')
const { execFileSync } = require('node:child_process')
const { dirname, join } = require('node:path')

const keychain = process.env.VELA_DESKTOP_SIGNING_KEYCHAIN

module.exports = {
  packagerConfig: {
    osxSign: keychain
      ? {
          keychain,
          identity: 'Developer ID Application:',
          continueOnError: false,
          optionsForFile: () => ({ hardenedRuntime: true }),
        }
      : false,
    icon: 'src/assets/icon',
    appCopyright: 'Copyright © 2026 glows777',
    extendInfo: {
      NSHumanReadableCopyright: 'Copyright © 2026 glows777',
    },
    asar: {
      unpackDir: '.vite/build/agents',
      unpack:
        '**/.vite/build/{cli.mjs,desktop-update.mjs,desktop.json,daemon.mjs,photon_rs_bg.wasm,guest.cjs}',
    },
    extraResource: [
      'src/assets/icon.png',
      'src/assets/fonts/Barlow-LICENSE.txt',
      'src/assets/fonts/JapaneseFonts-LICENSE.txt',
      join(
        dirname(require.resolve('@silvia-odwyer/photon-node')),
        'LICENSE.md',
      ),
      '../../README.md',
      '../../docs',
      '../../examples',
    ],
    appBundleId:
      process.env.VELA_DESKTOP_RELEASE === '1'
        ? 'dev.vela.desktop'
        : 'dev.vela.desktop.dev',
    appCategoryType: 'public.app-category.developer-tools',
  },
  hooks: {
    postPackage: async (_config, { platform, outputPaths }) => {
      if (platform !== 'darwin' || keychain) return
      for (const outputPath of outputPaths) {
        execFileSync('codesign', [
          '--force',
          '--deep',
          '--sign',
          '-',
          '--preserve-metadata=entitlements',
          join(outputPath, 'Vela.app'),
        ])
      }
    },
  },
  plugins: [
    new VitePlugin({
      build: [
        { entry: 'src/main/index.ts', config: 'vite.main.config.mjs' },
        {
          entry: '../../packages/vela/dist/cli/main.js',
          config: 'vite.cli.config.mjs',
        },
        {
          entry: 'src/main/updates/worker.ts',
          config: 'vite.update.config.mjs',
        },
        { entry: 'src/main/daemon.ts', config: 'vite.daemon.config.mjs' },
        { entry: 'src/preload/index.ts', config: 'vite.preload.config.mjs' },
      ],
      renderer: [{ name: 'main_window', config: 'vite.renderer.config.mjs' }],
    }),
  ],
}
