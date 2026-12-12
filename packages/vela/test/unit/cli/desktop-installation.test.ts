import { expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  currentDesktopInstallation,
  desktopDaemonCommand,
  requireWritableDesktop,
  resolveDesktopInstallation,
} from '../../../src/shared/desktop-installation.ts'

for (const platform of ['darwin', 'linux'] as const) {
  test(`resolves a relocated ${platform} Desktop by executable and rejects redirected entries`, () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'vela package ')))
    try {
      const mac = platform === 'darwin'
      const root = join(dir, mac ? 'Vela.app' : 'Vela-linux-x64')
      const exe = mac ? 'Contents/MacOS/Vela' : 'Vela'
      const resources = join(root, mac ? 'Contents/Resources' : 'resources')
      const build = join(resources, 'app.asar.unpacked/.vite/build')
      mkdirSync(build, { recursive: true })
      mkdirSync(dirname(join(root, exe)), { recursive: true })
      for (const file of [
        join(root, exe),
        join(resources, 'app.asar'),
        join(build, 'cli.mjs'),
        join(build, 'daemon.mjs'),
      ])
        writeFileSync(file, '')
      const manifest = join(build, 'desktop.json')
      writeFileSync(
        manifest,
        JSON.stringify({
          version: '1.2.3',
          coreVersion: '1.2.2',
          daemon: '/foreign',
        }),
      )
      const link = join(dir, 'alias')
      symlinkSync(join(root, exe), link)
      const app = resolveDesktopInstallation(link, platform)!
      expect(app).toMatchObject({
        root,
        resources,
        daemon: join(build, 'daemon.mjs'),
        version: '1.2.3',
        coreVersion: '1.2.2',
      })
      expect(() =>
        requireWritableDesktop({ ...app, root: '/tmp/temporary' }),
      ).toThrow('permanent')
      expect(() =>
        requireWritableDesktop({
          ...app,
          root: join('/Applications', 'AppTranslocation', 'Vela.app'),
        }),
      ).toThrow('permanent')
      writeFileSync(manifest, '{}')
      expect(() => resolveDesktopInstallation(link, platform)).toThrow(
        'versions',
      )
      writeFileSync(manifest, JSON.stringify(app))
      const moved = join(dir, mac ? 'New Vela.app' : 'New Vela')
      renameSync(root, moved)
      expect(resolveDesktopInstallation(link, platform)).toBeUndefined()
      const replacement = resolveDesktopInstallation(
        join(moved, exe),
        platform,
      )!
      expect(replacement.root).toBe(moved)
      renameSync(replacement.cli, join(dir, 'foreign'))
      symlinkSync(join(dir, 'foreign'), replacement.cli)
      expect(
        resolveDesktopInstallation(replacement.executable, platform),
      ).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

test('a standalone CLI never becomes a Desktop command from its environment', () => {
  expect(currentDesktopInstallation()).toBeUndefined()
  expect(desktopDaemonCommand()).toBeUndefined()
})
