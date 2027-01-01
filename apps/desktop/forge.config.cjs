const { VitePlugin } = require('@electron-forge/plugin-vite')
const { execFileSync } = require('node:child_process')
const { createPublicKey } = require('node:crypto')
const { chmod, copyFile, cp, mkdir } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { dirname, join, relative, resolve, sep } = require('node:path')

const release = process.env.VELA_DESKTOP_RELEASE === '1'
const keychain = process.env.VELA_DESKTOP_SIGNING_KEYCHAIN
const signing = process.env.VELA_DESKTOP_MAC_SIGNING ?? 'developer-id'
const pin = process.env.VELA_DESKTOP_UPDATE_PUBLIC_KEY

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
      ...(release && { VelaUpdateSigning: signing, VelaUpdatePublicKey: pin }),
    },
    asar: {
      unpackDir: '.vite/build/native',
      // ASAR matches absolute filenames. Start ** below TMPDIR so it never
      // has to match a hidden component of the temp path.
      unpack: `${resolve(tmpdir())}/**/.vite/build/{cli.mjs,desktop-update.mjs,desktop.json,photon_rs_bg.wasm,quickjs-ng.wasm,intelligent-ui-worker.mjs}`,
    },
    extraResource: [
      'src/assets/icon.png',
      'src/assets/fonts/Barlow-LICENSE.txt',
      'src/assets/fonts/Geist-LICENSE.txt',
      'src/assets/fonts/JapaneseFonts-LICENSE.txt',
      join(
        dirname(require.resolve('@silvia-odwyer/photon-node')),
        'LICENSE.md',
      ),
      '../../README.md',
      '../../docs',
      '../../examples',
    ],
    // Copy the self-contained Apache-2.0 @openartifactsai/cli runtime directly
    // into the packaged resources directory before integrity digest / signing
    // (zero temp staging directories and zero side effects in prePackage).
    afterCopyExtraResources: [
      async ({ buildPath, platform }) => {
        const oaCliDir = dirname(
          require.resolve('@openartifactsai/cli/package.json'),
        )
        const resourcesRoot =
          platform === 'darwin'
            ? join(buildPath, 'Vela.app/Contents/Resources')
            : join(buildPath, 'resources')
        await cp(oaCliDir, join(resourcesRoot, 'open-artifacts'), {
          recursive: true,
          verbatimSymlinks: true,
          filter: (src) =>
            !relative(oaCliDir, src).split(sep).includes('node_modules'),
        })
        if (platform === 'darwin') {
          const binDir = join(resourcesRoot, 'bin')
          await mkdir(binDir, { recursive: true })
          for (const [relSrc, name] of [
            ['native/screen-host/bin/vela-screen-host', 'vela-screen-host'],
            [
              'native/screen-control/bin/vela-screen-control',
              'vela-screen-control',
            ],
          ]) {
            const src = join(__dirname, relSrc)
            const dest = join(binDir, name)
            await copyFile(src, dest)
            await chmod(dest, 0o755)
          }
        }
      },
    ],
    appBundleId: release ? 'dev.vela.desktop' : 'dev.vela.desktop.dev',
    appCategoryType: 'public.app-category.developer-tools',
  },
  hooks: {
    // The bundled CLI runs outside ASAR. Keep pi-tui's native lookup path
    // beside cli.mjs, even when the app has no node_modules ancestors.
    packageAfterCopy: async (_config, buildPath, _version, platform, arch) => {
      if (platform !== 'darwin') return
      const entry = require.resolve('@earendil-works/pi-tui', {
        paths: [join(__dirname, '../../packages/vela')],
      })
      const helper = `native/darwin/prebuilds/darwin-${arch}/darwin-platform.node`
      const dest = join(buildPath, '.vite/build', helper)
      await mkdir(dirname(dest), { recursive: true })
      await copyFile(join(dirname(entry), '..', helper), dest)
    },
    prePackage: async (_config, platform) => {
      if (!release || platform !== 'darwin') return
      if (signing === 'developer-id' && !keychain)
        throw Error(
          'Developer ID releases require VELA_DESKTOP_SIGNING_KEYCHAIN.',
        )
      if (signing === 'personal' && keychain)
        throw Error(
          'Unset VELA_DESKTOP_SIGNING_KEYCHAIN for personal releases.',
        )
      if (signing !== 'personal' && signing !== 'developer-id')
        throw Error('Set VELA_DESKTOP_MAC_SIGNING to personal or developer-id.')
      try {
        const key = createPublicKey({
          key: Buffer.from(pin, 'base64'),
          format: 'der',
          type: 'spki',
        })
        if (
          key.asymmetricKeyType !== 'ed25519' ||
          key.export({ format: 'der', type: 'spki' }).toString('base64') !== pin
        )
          throw Error('Invalid Ed25519 key.')
      } catch (cause) {
        throw Error(
          'Set VELA_DESKTOP_UPDATE_PUBLIC_KEY to a base64 Ed25519 SPKI public key.',
          { cause },
        )
      }
    },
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
        { entry: 'src/preload/index.ts', config: 'vite.preload.config.mjs' },
        {
          entry: 'src/preload/notification-hud.ts',
          config: 'vite.notification-hud-preload.config.mjs',
        },
      ],
      renderer: [{ name: 'main_window', config: 'vite.renderer.config.mjs' }],
    }),
  ],
}
