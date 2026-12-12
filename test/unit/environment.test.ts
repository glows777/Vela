import { expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  builtCheckout,
  checkoutBuild,
  isolatedPath,
} from '../../packages/vela/src/shared/environment.ts'

test('a dist stamp identifies the matching source only until the built daemon changes', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vela-build-')))
  try {
    const core = join(root, 'packages/vela')
    for (const path of [
      'packages/vela/src',
      'packages/vela/dist',
      'packages/vela/.cache',
      'apps/desktop/src/main',
    ])
      mkdirSync(join(root, path), { recursive: true })
    for (const path of [
      'bun.lock',
      'apps/desktop/src/main/daemon.ts',
      'apps/desktop/vite.daemon.config.mjs',
      'packages/vela/src/server.ts',
    ])
      writeFileSync(join(root, path), '')
    const server = join(core, 'dist/server.js')
    writeFileSync(server, 'first')
    const source = checkoutBuild(root)
    const output = checkoutBuild(root, 'dist')
    writeFileSync(
      join(core, '.cache/dev-build.json'),
      JSON.stringify({ source: source.revision, output: output.revision }),
    )
    expect(builtCheckout(root)).toEqual(source)
    writeFileSync(server, 'second')
    expect(builtCheckout(root).id).toBe(source.id)
    expect(builtCheckout(root).revision).not.toBe(source.revision)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test.skipIf(process.platform === 'win32')(
  'a missing Electron profile under a symlink to another run is rejected without creating it',
  () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'vela-profile-')))
    try {
      const first = join(root, 'first')
      const second = join(root, 'second')
      mkdirSync(first)
      mkdirSync(second)
      symlinkSync(second, join(first, 'alias'))
      expect(() =>
        isolatedPath(first, join(first, 'alias', 'profile')),
      ).toThrow('outside isolated')
      expect(existsSync(join(second, 'profile'))).toBe(false)
      expect(isolatedPath(first, join(first, 'profile'))).toBe(
        join(first, 'profile'),
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)
