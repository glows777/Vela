import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { verifyMacUpdate } from '../src/main/updates/macos.ts'

function publicKey() {
  return generateKeyPairSync('ed25519')
    .publicKey.export({ type: 'spki', format: 'der' })
    .toString('base64')
}

const pin = publicKey()

test('Forge requires an explicit personal release with an Ed25519 pin and no signing keychain', () => {
  function build(env: Record<string, string>) {
    return Bun.spawnSync(
      [
        process.execPath,
        '-e',
        `const forge = require('./forge.config.cjs')
        await forge.hooks.prePackage(forge, 'darwin')
        console.log(JSON.stringify(forge.packagerConfig))`,
      ],
      {
        cwd: join(import.meta.dir, '..'),
        env: {
          HOME: process.env.HOME,
          TMPDIR: tmpdir(),
          VELA_DESKTOP_UPDATE_PUBLIC_KEY: pin,
          ...env,
        },
      },
    )
  }
  const release = { VELA_DESKTOP_RELEASE: '1' }
  const personal = { ...release, VELA_DESKTOP_MAC_SIGNING: 'personal' }
  expect(JSON.parse(build(personal).stdout.toString())).toMatchObject({
    appBundleId: 'dev.vela.desktop',
    osxSign: false,
    extendInfo: { VelaUpdateSigning: 'personal', VelaUpdatePublicKey: pin },
  })
  const dev = build({ VELA_DESKTOP_MAC_SIGNING: 'personal' })
  expect(JSON.parse(dev.stdout.toString()).appBundleId).toBe(
    'dev.vela.desktop.dev',
  )
  for (const env of [
    release,
    { ...release, VELA_DESKTOP_MAC_SIGNING: 'developer-id' },
    { ...release, VELA_DESKTOP_MAC_SIGNING: 'invalid' },
    { ...personal, VELA_DESKTOP_SIGNING_KEYCHAIN: 'unexpected' },
    { ...personal, VELA_DESKTOP_UPDATE_PUBLIC_KEY: '' },
    { ...personal, VELA_DESKTOP_UPDATE_PUBLIC_KEY: publicKey().slice(4) },
  ])
    expect(build(env).exitCode).not.toBe(0)
}, 15_000)

function bundle(dir: string, version: string, info = {}) {
  const root = join(dir, version, 'Vela.app')
  const build = join(root, 'Contents/Resources/app.asar.unpacked/.vite/build')
  const helper = join(root, 'Contents/Frameworks/Helper.app')
  mkdirSync(build, { recursive: true })
  writeFileSync(join(build, 'desktop-update.mjs'), JSON.stringify(pin))
  for (const app of [root, helper]) {
    const mac = join(app, 'Contents/MacOS')
    mkdirSync(mac, { recursive: true })
    copyFileSync('/usr/bin/true', join(mac, 'Vela'))
    const plist = join(app, 'Contents/Info.plist')
    writeFileSync(
      plist,
      JSON.stringify({
        CFBundleExecutable: 'Vela',
        CFBundlePackageType: 'APPL',
        CFBundleShortVersionString: version,
        ...(app === root
          ? {
              CFBundleIdentifier: 'dev.vela.desktop',
              VelaUpdateSigning: 'personal',
              VelaUpdatePublicKey: pin,
              ...info,
            }
          : { CFBundleIdentifier: 'dev.vela.desktop.helper' }),
      }),
    )
    execFileSync('/usr/bin/plutil', ['-convert', 'xml1', plist])
  }
  execFileSync(
    '/usr/bin/codesign',
    ['--force', '--deep', '--sign', '-', root],
    { stdio: 'pipe' },
  )
  return {
    root,
    version,
    cli: join(build, 'cli.mjs'),
    executable: join(root, 'Contents/MacOS/Vela'),
    helper: join(helper, 'Contents/MacOS/Vela'),
  }
}

test.skipIf(process.platform !== 'darwin')(
  'personal updates check the outer APPL identity and nested seals without exposing codesign commands',
  async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'Vela Mac update ')))
    try {
      const current = bundle(dir, '1.0.0')
      const next = bundle(dir, '1.1.0')
      const build = await Bun.build({
        entrypoints: [join(import.meta.dir, '../src/main/updates/macos.ts')],
        target: 'bun',
        outdir: dir,
        define: {
          __VELA_DESKTOP_MAC_SIGNING__: JSON.stringify('personal'),
          __VELA_DESKTOP_UPDATE_PUBLIC_KEY__: JSON.stringify(pin),
        },
      })
      const { verifyMacUpdate: verify } = await import(build.outputs[0]!.path)
      await verify(current, next)
      await expect(verifyMacUpdate(current, next)).rejects.toMatchObject({
        cause: expect.objectContaining({
          message: expect.stringContaining('Developer ID'),
        }),
      })
      for (const app of [
        bundle(dir, '1.2.0', { CFBundleIdentifier: 'dev.vela.desktop.dev' }),
        bundle(dir, '1.3.0', { VelaUpdateSigning: 'developer-id' }),
        bundle(dir, '1.4.0', { VelaUpdatePublicKey: publicKey() }),
        { ...next, version: '1.5.0' },
      ]) {
        const error = await verify(current, app).catch((cause: Error) => cause)
        expect(error.message).toMatch(
          /downloaded Vela app.*check for updates again/,
        )
        expect(error.message).not.toContain(dir)
        expect(error.message).not.toContain(pin)
        expect(error.cause.message).toContain('codesign')
      }
      writeFileSync(current.helper, 'tampered')
      await expect(verify(current, next)).rejects.toThrow(
        /installed Vela app.*Reinstall/,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
)
