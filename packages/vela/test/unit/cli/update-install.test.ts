import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const name = '@glows777/vela'
const from = '1.0.0'
const target = '1.1.0'

// Real CLI update command, registry requests, SHA-512 verification, and global npm/bun managers.
function archive(home: string, version: string) {
  const root = join(home, 'package')
  const write = (file: string, body: string) =>
    writeFileSync(join(root, file), body)
  for (const dir of ['cli', 'updates', 'shared'])
    mkdirSync(join(root, 'dist', dir), { recursive: true })
  const manifest = {
    name,
    version,
    type: 'module',
    bin: { vela: 'dist/cli/main.js' },
  }
  write('package.json', JSON.stringify(manifest))
  const transpiler = new Bun.Transpiler({ loader: 'ts', target: 'node' })
  for (const file of ['environment', 'version']) {
    write(
      `dist/shared/${file}.js`,
      transpiler.transformSync(
        readFileSync(
          join(import.meta.dir, '../../../src/shared', `${file}.ts`),
          'utf8',
        ),
      ),
    )
  }
  for (const file of ['error', 'update', 'update-install']) {
    const source = readFileSync(
      join(import.meta.dir, '../../../src/cli', `${file}.ts`),
      'utf8',
    )
    write(
      `dist/cli/${file}.js`,
      transpiler
        .transformSync(source)
        .replaceAll('.ts"', '.js"')
        .replaceAll(".ts'", ".js'"),
    )
  }
  write(
    'dist/cli/main.js',
    `#!/usr/bin/env node
import { runUpdateCommand } from './update.js'
if (process.argv[2]==='--version') console.log(process.env.BAD_BIN && '${version}' === '${target}' ? 'wrong' : '${version}')
else {
  const ui = { print: console.log, confirm: async () => true }
  const auto = process.argv[2]==='auto' ? process.env.HOME : undefined
  process.exitCode = await runUpdateCommand(ui, process.argv[2]!=='install', auto)
}`,
  )
  chmodSync(join(root, 'dist/cli/main.js'), 0o755)
  write(
    'dist/shared/desktop-installation.js',
    'export const currentDesktopInstallation = () => undefined\n',
  )
  write(
    'dist/updates/coordinator.js',
    'export const readUpdate = () => undefined\n',
  )
  const result = Bun.spawnSync(['tar', '-czf', '-', 'package'], {
    cwd: home,
    env: { PATH: process.env.PATH, HOME: home, COPYFILE_DISABLE: '1' },
  })
  if (result.exitCode) throw new Error(result.stderr.toString())
  return { manifest, bytes: result.stdout }
}

for (const kind of ['npm', 'bun'])
  test.skipIf(process.platform === 'win32')(
    `${kind} updates only its own global and verifies the selected binary`,
    async () => {
      const home = realpathSync(mkdtempSync(join(tmpdir(), 'vela-update-')))
      const prefix = join(home, 'global')
      const bin = join(prefix, 'bin', 'vela')
      const releases = [from, target].map((version) => archive(home, version))
      let requests = 0
      let broken = false
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(req) {
          requests++
          const url = new URL(req.url)
          const tag = decodeURIComponent(url.pathname).split('/')[3]
          const versions = releases.map(({ manifest, bytes }) => ({
            ...manifest,
            dist: {
              tarball: `${url.origin}/${manifest.version}.tgz`,
              integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
            },
          }))
          const tar = releases.find(
            (r) => url.pathname === `/${r.manifest.version}.tgz`,
          )
          if (tar)
            return new Response(
              broken && tar.manifest.version === target ? 'corrupt' : tar.bytes,
            )
          if (tag)
            return Response.json(
              versions.find(
                (r) => r.version === (tag === 'latest' ? target : tag),
              ),
            )
          return Response.json({
            name,
            'dist-tags': { latest: target },
            versions: Object.fromEntries(versions.map((v) => [v.version, v])),
          })
        },
      })
      const env = {
        HOME: home,
        VELA_DIR: join(home, 'agent'),
        PATH: `${join(prefix, 'bin')}:${process.env.PATH}`,
        BUN_INSTALL: prefix,
        npm_config_prefix: prefix,
        npm_config_registry: server.url.href,
        npm_config_audit: 'false',
        npm_config_fund: 'false',
        npm_config_update_notifier: 'false',
      }
      const run = async (cmd: string[], extra?: Record<string, string>) => {
        const child = Bun.spawn(cmd, {
          cwd: home,
          env: { ...env, ...extra },
          stdout: 'pipe',
          stderr: 'pipe',
          stdin: 'ignore',
        })
        const [code, out, err] = await Promise.all([
          child.exited,
          child.stdout.text(),
          child.stderr.text(),
        ])
        return { code, text: out + err }
      }
      try {
        const setup = await run([
          kind,
          kind === 'npm' ? 'install' : 'add',
          '-g',
          '--ignore-scripts',
          `--registry=${server.url.href}`,
          `${name}@${from}`,
        ])
        expect(setup.code, setup.text).toBe(0)
        const before = requests
        expect(
          (await run([bin, 'auto'], { VELA_SKIP_VERSION_CHECK: '1' })).text,
        ).toBe('')
        expect(
          (await run([bin, 'check'], { VELA_OFFLINE: '1' })).text,
        ).toContain('VELA_OFFLINE')
        expect(requests).toBe(before)
        for (let i = 0; i < 2; i++)
          expect((await run([bin, 'auto'])).text).toContain('/update')
        expect(requests).toBe(before + 1)
        expect((await run([bin, 'check'])).text).toContain(`Target: ${target}`)
        expect(existsSync(env.VELA_DIR)).toBe(false)
        const shadow = join(home, 'vela')
        writeFileSync(shadow, '#!/bin/sh\nexit 90\n', { mode: 0o755 })
        expect(
          (await run([bin, 'install'], { PATH: `${home}:${env.PATH}` })).text,
        ).toContain('PATH selects')
        broken = true
        expect((await run([bin, 'install'])).text).toContain('SHA-512')
        broken = false
        expect((await run([bin, '--version'])).text.trim()).toBe(from)
        const failed = await run([bin, 'install'], { BAD_BIN: '1' })
        expect(failed.code).not.toBe(0)
        expect(failed.text).toContain('does not report')
        expect((await run([bin, '--version'])).text.trim()).toBe(from)
        const result = await run([bin, 'install'])
        expect(result.code, result.text).toBe(0)
        expect(result.text).toContain(
          `Updated Vela ${kind} global to ${target}`,
        )
        expect((await run([bin, '--version'])).text.trim()).toBe(target)
        expect((await run([bin, 'check'])).text).toContain('up to date')
        server.stop(true)
        const unreachable = await run([bin, 'install'])
        expect(unreachable.code).not.toBe(0)
      } finally {
        server.stop(true)
        rmSync(home, { recursive: true, force: true })
      }
    },
    90000,
  )
